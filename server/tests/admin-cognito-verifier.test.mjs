import assert from "node:assert/strict";
import test from "node:test";
import { createSign, generateKeyPairSync } from "node:crypto";
import {
  resetAdminCognitoJwksCacheForTests,
  verifyAdminCognitoBearer,
} from "../services/platform/admin-cognito-verifier.mjs";

const ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_AdminPool";
const SUB = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const env = {
  COGNITO_ADMIN_ISSUER: ISSUER,
  COGNITO_ADMIN_CLIENT_IDS: "adminclient123",
  COGNITO_ADMIN_SUBJECTS: SUB,
};
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "admin-key", kty: "RSA", use: "sig", alg: "RS256" };
const nowS = Math.floor(Date.now() / 1000);
const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
function token(claims = {}) {
  const h = b64({ alg: "RS256", kid: "admin-key", typ: "JWT" });
  const p = b64({
    sub: SUB, iss: ISSUER, client_id: "adminclient123", token_use: "access",
    auth_time: nowS - 60, iat: nowS - 60, exp: nowS + 900, ...claims,
  });
  const sign = createSign("RSA-SHA256");
  sign.update(`${h}.${p}`);
  return `${h}.${p}.${sign.sign(privateKey).toString("base64url")}`;
}
const fetchImpl = async () => new Response(JSON.stringify({ keys: [jwk] }), {
  headers: { "content-type": "application/json" },
});

test("allowlisted Cognito Admin token verifies to an active totp session", async () => {
  resetAdminCognitoJwksCacheForTests();
  const session = await verifyAdminCognitoBearer(`Bearer ${token()}`, { env, fetchImpl });
  assert.equal(session.status, "active");
  assert.equal(session.authMethod, "totp");
  assert.equal(session.operatorRef, `cognito-admin:${SUB}`);
});

test("non-allowlisted subject, id token, wrong client and expired token fail closed", async () => {
  resetAdminCognitoJwksCacheForTests();
  for (const claims of [
    { sub: "bbbbbbbb-cccc-dddd-eeee-ffffffffffff" },
    { token_use: "id" },
    { client_id: "otherclient" },
    { exp: nowS - 3600 },
    { iss: "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_Other" },
  ]) {
    assert.equal(await verifyAdminCognitoBearer(`Bearer ${token(claims)}`, { env, fetchImpl }), null);
  }
  assert.equal(await verifyAdminCognitoBearer(undefined, { env, fetchImpl }), null);
  assert.equal(await verifyAdminCognitoBearer("Bearer not-a-jwt", { env, fetchImpl }), null);
});
