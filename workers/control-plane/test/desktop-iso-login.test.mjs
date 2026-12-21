// BE-GRANT-01 isolated-only login (Yi 2026-12-20): success,
// wrong password/username, non-isolated fail-closed, expired and
// tampered token rejection, and iso token passing the shared
// authenticatePortalAccount gate into entitlements. Synthetic
// credential only; nothing touches production Cognito or data.
import assert from "node:assert/strict";
import test from "node:test";
import { pbkdf2Sync, webcrypto } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { handleDesktopGrant } from "../src/desktop-grant-routes.mjs";
import { handleMyEntitlements } from "../src/business-read-routes.mjs";
import { mintIsoToken, parseIsoLoginConfig } from "../src/desktop-iso-auth.mjs";

globalThis.crypto ??= webcrypto;
const NOW = Date.parse("2026-12-20T12:00:00Z");
const PASSWORD = "synthetic-iso-password";
const SECRET = "synthetic-iso-secret-0123456789abcdef";
const LOGIN_JSON = JSON.stringify({
  username: "iso-tester",
  password_pbkdf2: `pbkdf2-sha256$100000$${"00".repeat(16)}$${pbkdf2Sync(PASSWORD, Buffer.alloc(16), 100000, 32, "sha256").toString("hex")}`,
  account_id: "acct-iso-1",
});

function makeEnv(t, over = {}) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(`
    CREATE TABLE platform_accounts (
      id TEXT PRIMARY KEY, status TEXT NOT NULL,
      created_at TEXT, updated_at TEXT);
    CREATE TABLE platform_entitlements (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, plan TEXT NOT NULL,
      status TEXT NOT NULL, valid_from TEXT NOT NULL, valid_until TEXT NOT NULL,
      max_devices INTEGER NOT NULL DEFAULT 1,
      traffic_limit_bytes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO platform_accounts VALUES
      ('acct-iso-1','active','2026-12-20T00:00:00.000Z','2026-12-20T00:00:00.000Z');
    INSERT INTO platform_entitlements VALUES
      ('ent-iso-1','acct-iso-1','monthly','active',
       '2026-12-20T00:00:00.000Z','2027-12-20T00:00:00.000Z',2,0,
       '2026-12-20T00:00:00.000Z','2026-12-20T00:00:00.000Z');
  `);
  const wrap = (stmt, params) => ({
    bind: (...next) => wrap(stmt, next),
    run: async () => ({ meta: { changes: Number(stmt.run(...params).changes) } }),
    all: async () => ({ results: stmt.all(...params) }),
    first: async () => stmt.get(...params) ?? null,
  });
  return {
    CONTROL_DB: { prepare: (sql) => wrap(sqlite.prepare(sql), []) },
    DESKTOP_GRANT_MODE: "isolated",
    DESKTOP_ISO_LOGIN_JSON: LOGIN_JSON,
    DESKTOP_ISO_AUTH_SECRET: SECRET,
    ...over,
  };
}
const loginReq = (body) => new Request("https://worker.test/api/desktop/iso-login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const entReq = (token) => new Request("https://worker.test/v1/me/entitlements", {
  headers: token ? { authorization: `Bearer ${token}` } : {},
});
async function login(env) {
  const res = await handleDesktopGrant(
    loginReq({ username: "iso-tester", password: PASSWORD }),
    env, { nowMs: NOW });
  assert.equal(res.status, 200);
  return res.json();
}

test("iso login success: HS256 token, iso iss, TTL <= 2h", async (t) => {
  const env = makeEnv(t);
  const body = await login(env);
  assert.equal(body.token_type, "Bearer");
  assert.equal(body.account_id, "acct-iso-1");
  const [h, p] = body.access_token.split(".");
  const head = JSON.parse(Buffer.from(h, "base64url").toString());
  const claims = JSON.parse(Buffer.from(p, "base64url").toString());
  assert.deepEqual(head, { alg: "HS256", typ: "JWT" });
  assert.equal(claims.iss, "flylink-desktop-iso");
  assert.equal(claims.sub, "acct-iso-1");
  assert.ok(claims.exp - claims.iat > 0 && claims.exp - claims.iat <= 7200);
  assert.ok(!JSON.stringify(body).includes(PASSWORD));
  assert.ok(!JSON.stringify(body).includes(SECRET));
});

test("wrong password and wrong username both 401, indistinguishable", async (t) => {
  const env = makeEnv(t);
  for (const body of [
    { username: "iso-tester", password: "wrong-password" },
    { username: "nobody", password: PASSWORD },
  ]) {
    const res = await handleDesktopGrant(loginReq(body), env, { nowMs: NOW });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, "invalid_credentials");
  }
});

test("non-isolated mode: login 503 and iso token never accepted", async (t) => {
  const isoEnv = makeEnv(t);
  const { access_token } = await login(isoEnv);
  for (const over of [
    { DESKTOP_GRANT_MODE: undefined },
    { DESKTOP_GRANT_MODE: "production" },
    { DESKTOP_ISO_LOGIN_JSON: undefined },
    { DESKTOP_ISO_AUTH_SECRET: "short" },
  ]) {
    const env = makeEnv(t, over);
    const res = await handleDesktopGrant(
      loginReq({ username: "iso-tester", password: PASSWORD }),
      env, { nowMs: NOW });
    assert.equal(res.status, 503);
    const ent = await handleMyEntitlements(entReq(access_token), env, { nowMs: NOW });
    assert.notEqual(ent.status, 200);
  }
});

test("expired and tampered tokens rejected at entitlements gate", async (t) => {
  const env = makeEnv(t);
  const config = parseIsoLoginConfig(env);
  const { token: expired } = await mintIsoToken(config, NOW - 2 * 3600 * 1000);
  const res1 = await handleMyEntitlements(entReq(expired), env, { nowMs: NOW });
  assert.notEqual(res1.status, 200);

  const { access_token } = await login(env);
  const [h, p, s] = access_token.split(".");
  const claims = JSON.parse(Buffer.from(p, "base64url").toString());
  claims.sub = "acct-other";
  const forged = `${h}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${s}`;
  const res2 = await handleMyEntitlements(entReq(forged), env, { nowMs: NOW });
  assert.notEqual(res2.status, 200);
  const flipped = `${h}.${p}.${s.slice(0, -1)}${s.endsWith("A") ? "B" : "A"}`;
  const res3 = await handleMyEntitlements(entReq(flipped), env, { nowMs: NOW });
  assert.notEqual(res3.status, 200);
});

test("iso token passes entitlements auth for the isolated account", async (t) => {
  const env = makeEnv(t);
  const { access_token } = await login(env);
  const res = await handleMyEntitlements(entReq(access_token), env, { nowMs: NOW });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.entitlements.length, 1);
  assert.equal(body.entitlements[0].id, "ent-iso-1");
  const anon = await handleMyEntitlements(entReq(null), env, { nowMs: NOW });
  assert.notEqual(anon.status, 200);
});
