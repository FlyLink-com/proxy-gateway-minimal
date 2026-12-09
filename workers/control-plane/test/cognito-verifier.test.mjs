import test from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, webcrypto } from "node:crypto";
import {
  verifyCognitoAccessToken,
  resetCognitoJwksCacheForTests,
} from "../src/cognito-verifier.mjs";

globalThis.crypto ??= webcrypto;

const now = 1796700000;
const PORTAL_ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_PortalPool";
const ADMIN_ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_AdminPool";
const P = {
  sub: "11111111-2222-3333-4444-555555555555",
  iss: PORTAL_ISSUER,
  client_id: "portalclient123",
  token_use: "access",
  scope: "openid profile",
  auth_time: now - 60,
  iat: now - 60,
  exp: now + 3600,
  username: "acct-synth-1",
};
const A = {
  ...P,
  sub: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  iss: ADMIN_ISSUER,
  client_id: "adminclient123",
  scope: "openid profile",
  amr: ["mfa"],
};
const env = {
  COGNITO_PORTAL_ISSUER: PORTAL_ISSUER,
  COGNITO_PORTAL_CLIENT_IDS: "portalclient123",
  COGNITO_ADMIN_ISSUER: ADMIN_ISSUER,
  COGNITO_ADMIN_CLIENT_IDS: "adminclient123",
  COGNITO_ADMIN_REQUIRE_MFA: "true",
};

const b64 = (x) => Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64url");
function makeKeys(kid) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    kid,
    privateKey,
    jwk: { ...publicKey.export({ format: "jwk" }), kid, kty: "RSA", use: "sig", alg: "RS256" },
  };
}
const portal = makeKeys("portal-key");
const admin = makeKeys("admin-key");
function token(key, claims, hdr = {}) {
  const h = b64({ alg: "RS256", kid: key.kid, typ: "JWT", ...hdr });
  const p = b64(claims);
  const sign = createSign("RSA-SHA256");
  sign.update(`${h}.${p}`);
  return `${h}.${p}.${sign.sign(key.privateKey).toString("base64url")}`;
}
function request(jwt) {
  return new Request("https://worker.test/v1/me", {
    headers: jwt ? { authorization: `Bearer ${jwt}` } : {},
  });
}
function fixtureFetch(metrics) {
  return async (url) => {
    metrics?.push(url);
    const keys = url.startsWith(PORTAL_ISSUER) ? [portal.jwk] : [admin.jwk];
    return new Response(JSON.stringify({ keys }), {
      headers: { "content-type": "application/json" },
    });
  };
}
async function verify(surface, jwt, { config = env, fetcher = fixtureFetch(), clock = now } = {}) {
  return verifyCognitoAccessToken(request(jwt), config, surface, { fetcher, nowSeconds: clock });
}
async function rejected(promise, label) {
  await assert.rejects(promise, (e) => {
    assert.equal(e.message, "unauthorized", label);
    assert.ok(!JSON.stringify(e).includes(P.sub), label);
    return true;
  }, label);
}

test("accepts Cognito portal/admin access tokens and isolates pools", async () => {
  resetCognitoJwksCacheForTests();
  const fetcher = fixtureFetch();
  const pc = await verify("portal", token(portal, P), { fetcher });
  assert.equal(pc.subject, P.sub);
  assert.equal(pc.clientId, "portalclient123");
  assert.equal(pc.mfaSatisfied, false);
  const ac = await verify("admin", token(admin, A), { fetcher });
  assert.equal(ac.mfaSatisfied, true);
  assert.deepEqual(ac.authenticationMethods, ["mfa"]);
  // Cross-pool tokens never verify on the other surface.
  await rejected(verify("admin", token(portal, P), { fetcher }));
  await rejected(verify("portal", token(admin, A), { fetcher }));
  await rejected(verify("admin", token(portal, { ...A, iss: PORTAL_ISSUER }), { fetcher }));
});

test("denies id token, wrong client/azp/aud, expired, future, bad scope", async () => {
  resetCognitoJwksCacheForTests();
  const fetcher = fixtureFetch();
  const cases = [
    { ...P, token_use: "id", aud: P.client_id },
    { ...P, client_id: "unapproved" },
    { ...P, azp: "otherclient" },
    { ...P, aud: "https://api.example.test" },
    { ...P, aud: ["a", "b"] },
    { ...P, exp: now - 500 },
    { ...P, iat: now + 500 },
    { ...P, nbf: now + 500 },
    { ...P, exp: now + 999999 },
    { ...P, scope: "openid profile!" },
    { ...P, sub: "user@example.test" },
    { ...P, iss: "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_Other" },
  ];
  for (const [i, claims] of cases.entries()) {
    await rejected(verify("portal", token(portal, claims), { fetcher }), `case ${i}`);
  }
  await rejected(verify("portal", token(portal, P, { alg: "HS256" }), { fetcher }));
  await rejected(verify("portal", token(portal, P, { jku: "https://evil.example.test/k" }), { fetcher }));
  await rejected(verify("portal", null, { fetcher }));
  const good = token(portal, P);
  await rejected(verify("portal", good.slice(0, -2) + "aa", { fetcher }));
});

test("aud naming exactly the client and configured audience are accepted", async () => {
  resetCognitoJwksCacheForTests();
  const fetcher = fixtureFetch();
  const withAud = await verify("portal", token(portal, { ...P, aud: P.client_id }), { fetcher });
  assert.equal(withAud.subject, P.sub);
  const audienceEnv = { ...env, COGNITO_PORTAL_AUDIENCE: "https://api.flylink.example" };
  const rs = await verify(
    "portal",
    token(portal, { ...P, aud: "https://api.flylink.example", scope: "openid flylink/read" }),
    { config: audienceEnv, fetcher },
  );
  assert.equal(rs.subject, P.sub);
  await rejected(verify("portal", token(portal, P), { config: audienceEnv, fetcher }));
});

test("required scope and admin MFA evidence fail closed", async () => {
  resetCognitoJwksCacheForTests();
  const fetcher = fixtureFetch();
  const scoped = { ...env, COGNITO_PORTAL_REQUIRED_SCOPE: "flylink/read" };
  await rejected(verify("portal", token(portal, P), { config: scoped, fetcher }));
  const ok = await verify(
    "portal",
    token(portal, { ...P, scope: "openid flylink/read" }),
    { config: scoped, fetcher },
  );
  assert.ok(ok.scopes.includes("flylink/read"));
  // Admin surface requires MFA evidence in this fixture config.
  const { amr, ...noMfa } = A;
  await rejected(verify("admin", token(admin, noMfa), { fetcher }));
  await rejected(verify("admin", token(admin, { ...A, amr: ["otp"] }), { fetcher }));
  const acr = await verify("admin", token(admin, { ...noMfa, acr: "mfa" }), { fetcher });
  assert.equal(acr.mfaSatisfied, true);
});

test("refuses malformed or shared surface configuration", async () => {
  resetCognitoJwksCacheForTests();
  const fetcher = fixtureFetch();
  const jwt = token(portal, P);
  for (const config of [
    { ...env, COGNITO_PORTAL_ISSUER: "https://example.test/pool" },
    { ...env, COGNITO_PORTAL_ISSUER: `${PORTAL_ISSUER}/` },
    { ...env, COGNITO_PORTAL_CLIENT_IDS: "" },
    { ...env, COGNITO_ADMIN_ISSUER: PORTAL_ISSUER },
    { ...env, COGNITO_ADMIN_CLIENT_IDS: "portalclient123" },
    { ...env, COGNITO_PORTAL_REQUIRE_MFA: "yes" },
  ]) {
    await rejected(verify("portal", jwt, { config, fetcher }));
  }
});

test("JWKS unknown kid refresh is throttled and errors fail closed", async () => {
  resetCognitoJwksCacheForTests();
  const calls = [];
  const fetcher = fixtureFetch(calls);
  await rejected(verify("portal", token({ ...portal, kid: "unknown-one" }, P), { fetcher }));
  await rejected(verify("portal", token({ ...portal, kid: "unknown-two" }, P), { fetcher }));
  assert.equal(calls.length, 2);
  assert.ok(calls[0].endsWith("/.well-known/jwks.json"));
  resetCognitoJwksCacheForTests();
  await rejected(verify("portal", token(portal, P), {
    fetcher: async () => { throw new Error("unavailable"); },
  }));
});

test("accepts standard-base64 kid containing + / and = padding (production pool shape)", async () => {
  resetCognitoJwksCacheForTests();
  const b64Kid = makeKeys("ab+cd/ef==");
  const fetcher = async () => new Response(JSON.stringify({ keys: [b64Kid.jwk] }), {
    headers: { "content-type": "application/json" },
  });
  const claims = await verify("portal", token(b64Kid, P), { fetcher });
  assert.equal(claims.subject, P.sub);
  // Characters outside both base64 alphabets still fail closed.
  for (const kid of ["bad kid", "bad.kid", "bad!kid", "bad\\kid"]) {
    resetCognitoJwksCacheForTests();
    await rejected(verify("portal", token({ ...b64Kid, kid }, P), { fetcher }), kid);
  }
});
