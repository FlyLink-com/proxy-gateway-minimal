import test from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, webcrypto } from "node:crypto";
import { getAdminSession, logoutAdminSession, requireAdminFreshSession, requireAdminMoneySession } from "../src/admin-auth.mjs";
import { resetCognitoJwksCacheForTests } from "../src/cognito-verifier.mjs";

globalThis.crypto ??= webcrypto;
const nowS = Math.floor(Date.now() / 1000);
const ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_AdminPool";
const SUB = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "admin-key", kty: "RSA", use: "sig", alg: "RS256" };
const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
function token(claims = {}) {
  const h = b64({ alg: "RS256", kid: "admin-key", typ: "JWT" });
  const p = b64({
    sub: SUB, iss: ISSUER, client_id: "adminclient123", token_use: "access",
    scope: "openid profile", auth_time: nowS - 60, iat: nowS - 60, exp: nowS + 900,
    username: SUB, ...claims,
  });
  const sign = createSign("RSA-SHA256");
  sign.update(`${h}.${p}`);
  return `${h}.${p}.${sign.sign(privateKey).toString("base64url")}`;
}
const fetcher = async () => new Response(JSON.stringify({ keys: [jwk] }), {
  headers: { "content-type": "application/json" },
});
function fakeDb({ bound = true, accountStatus = "active", metadataJson = null } = {}) {
  return {
    prepare(sql) {
      return {
        bind() { return this; },
        async all() {
          if (sql.includes("platform_identity_bindings")) {
            return { results: bound ? [{
              id: "idb_adminsynth1", account_id: "acct-admin-1",
              issuer_ref: "cognito-admin", subject_ref: SUB, status: "active",
              created_at_ms: 1, updated_at_ms: 1, revoked_at_ms: null,
            }] : [] };
          }
          return { results: [] };
        },
        async first() {
          if (sql.includes("platform_accounts")) {
            return { id: "acct-admin-1", status: accountStatus, metadata_json: metadataJson, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" };
          }
          return null;
        },
      };
    },
  };
}
function env(overrides = {}) {
  return {
    COGNITO_ADMIN_ISSUER: ISSUER,
    COGNITO_ADMIN_CLIENT_IDS: "adminclient123",
    CONTROL_DB: fakeDb(),
    ...overrides,
  };
}
function request(jwt, method = "GET") {
  return new Request("https://worker.test/v1/auth/admin/identity", {
    method,
    headers: jwt ? { authorization: `Bearer ${jwt}` } : {},
  });
}

test("Cognito Admin token with active binding resolves the admin session", async () => {
  resetCognitoJwksCacheForTests();
  const res = await getAdminSession(request(token()), env(), { fetcher });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.authenticated, true);
  assert.equal(body.actor.surface, "admin");
  assert.deepEqual(body.actor.scopes, ["wallet.write"]);
  assert.equal(body.mfaFresh, true);
});

test("missing Admin Cognito configuration fails closed 503, bad token 401, unbound 403", async () => {
  resetCognitoJwksCacheForTests();
  assert.equal((await getAdminSession(request(token()), {}, { fetcher })).status, 503);
  assert.equal((await getAdminSession(request(null), env(), { fetcher })).status, 401);
  assert.equal((await getAdminSession(request(token({ sub: "bbbbbbbb-cccc-dddd-eeee-ffffffffffff" })),
    env({ CONTROL_DB: fakeDb({ bound: false }) }), { fetcher })).status, 403);
  assert.equal((await getAdminSession(request(token()),
    env({ CONTROL_DB: fakeDb({ accountStatus: "suspended" }) }), { fetcher })).status, 403);
});

test("money session requires fresh auth_time; stale authentication is forbidden", async () => {
  resetCognitoJwksCacheForTests();
  const fresh = await requireAdminMoneySession(request(token(), "POST"), env(), { fetcher });
  assert.equal(fresh.actor.surface, "admin");
  const stale = await requireAdminMoneySession(
    request(token({ auth_time: nowS - 3600, iat: nowS - 60 }), "POST"), env(), { fetcher });
  assert.equal(stale.response.status, 403);
  const noAuthTime = await requireAdminMoneySession(
    request(token({ auth_time: undefined }), "POST"), env(), { fetcher });
  assert.equal(noAuthTime.response.status, 403);
});

test("logout is stateless and configuration-gated", async () => {
  assert.equal((await logoutAdminSession(request(null, "POST"), env())).status, 200);
  assert.equal((await logoutAdminSession(request(null, "POST"), {})).status, 503);
});

test("support_agent never inherits wallet.write: no scope minted, money session refused", async () => {
  resetCognitoJwksCacheForTests();
  const agentEnv = env({ CONTROL_DB: fakeDb({
    metadataJson: JSON.stringify({ support_role: "support_agent" }),
  }) });
  const res = await getAdminSession(request(token()), agentEnv, { fetcher });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.actor.scopes, []);
  const money = await requireAdminMoneySession(request(token(), "POST"), agentEnv, { fetcher });
  assert.equal(money.response.status, 403);
  assert.equal((await money.response.json()).error.code, "admin_money_forbidden");
});

test("fresh session: support_agent passes with fresh MFA, no wallet scope; stale refused", async () => {
  resetCognitoJwksCacheForTests();
  const agentEnv = env({ CONTROL_DB: fakeDb({
    metadataJson: JSON.stringify({ support_role: "support_agent" }),
  }) });
  const fresh = await requireAdminFreshSession(request(token(), "POST"), agentEnv, { fetcher });
  assert.equal(fresh.actor.surface, "admin");
  assert.deepEqual(fresh.actor.scopes, []);
  assert.equal(fresh.actor.supportRole, "support_agent");
  const stale = await requireAdminFreshSession(
    request(token({ auth_time: nowS - 16 * 60, iat: nowS - 60 }), "POST"), agentEnv, { fetcher });
  assert.equal(stale.response.status, 403);
  assert.equal((await stale.response.json()).error.code, "admin_fresh_mfa_required");
  const noAuthTime = await requireAdminFreshSession(
    request(token({ auth_time: undefined }), "POST"), agentEnv, { fetcher });
  assert.equal(noAuthTime.response.status, 403);
});
