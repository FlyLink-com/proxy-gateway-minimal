// Desktop web-login callback (2026-12-22 contract): flag gate,
// confirm (Cognito-only, idempotency conflict), redeem single-use
// + PKCE/state + expiry + attempts cap, fldt_ gate on
// authenticatePortalAccount, refresh rotation + reuse revocation,
// revoke, and the relay whitelist/header contract. Synthetic
// accounts only; nothing touches production.
import assert from "node:assert/strict";
import test from "node:test";
import { webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { handleDesktopLogin } from "../src/desktop-login-routes.mjs";
import { authenticatePortalAccount } from "../src/business-read-routes.mjs";
import {
  relayForwardHeaders, resolveRelayMoneyRoute,
} from "../src/relay-money-entry.mjs";

globalThis.crypto ??= webcrypto;
const NOW = Date.parse("2026-12-22T12:00:00Z");
const EMAIL = "user@example.com";

async function makeEnv(t, { enabled = true } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(`
    CREATE TABLE platform_accounts (
      id TEXT PRIMARY KEY, status TEXT NOT NULL,
      created_at TEXT, updated_at TEXT);
    CREATE TABLE platform_identity_bindings (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL,
      issuer_ref TEXT NOT NULL, subject_ref TEXT NOT NULL,
      status TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL, revoked_at_ms INTEGER);
    INSERT INTO platform_accounts VALUES
      ('acct','active','2026-01-01','2026-01-01'),
      ('other','active','2026-01-01','2026-01-01');
    INSERT INTO platform_identity_bindings VALUES
      ('idb_1','acct','cognito-portal','sub-1','active',1,1,NULL);
  `);
  const migration = await readFile(
    new URL("../migrations/0034_desktop_web_login_slice.sql", import.meta.url),
    "utf8");
  sqlite.exec(migration);
  sqlite.exec(migration); // re-apply is a no-op
  const wrap = (stmt, params) => ({
    bind: (...next) => wrap(stmt, next),
    run: async () => ({ meta: { changes: Number(stmt.run(...params).changes) } }),
    all: async () => ({ results: stmt.all(...params) }),
    first: async () => stmt.get(...params) ?? null,
  });
  const db = { prepare: (sql) => wrap(sqlite.prepare(sql), []) };
  const env = {
    CONTROL_DB: db,
    ...(enabled ? { DESKTOP_WEB_LOGIN_ENABLED: "true" } : {}),
  };
  const options = {
    nowMs: NOW,
    authenticator: async () => ({
      account: { id: "acct", status: "active" },
      actor: { subject: "sub-1", expiresAt: Math.floor(NOW / 1000) + 300 },
      bindingId: "idb_1",
    }),
  };
  return { env, options, sqlite, db };
}
const req = (path, body, headers = {}) => new Request(
  `https://worker.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
const b64url43 = (byte) => Buffer.alloc(32, byte).toString("base64url");
async function pkce(verifier) {
  const digest = await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(verifier));
  return Buffer.from(digest).toString("base64url");
}
let idemSeq = 0;
async function confirm(env, options, over = {}) {
  const verifier = over.verifier ?? b64url43(7);
  const state = over.state ?? b64url43(9);
  const res = await handleDesktopLogin(req("/v1/desktop-login/confirm", {
    state,
    codeChallenge: over.codeChallenge ?? await pkce(verifier),
    redirectPort: over.redirectPort ?? 49152,
    email: over.email ?? EMAIL,
    ...(over.extraBody ?? {}),
  }, {
    "idempotency-key": over.idempotencyKey
      ?? `confirm-key-${String(++idemSeq).padStart(8, "0")}`,
  }), env, over.options ?? options);
  return { res, verifier, state };
}
const redeem = (env, options, body) =>
  handleDesktopLogin(req("/v1/desktop-login/redeem", body), env, options);
async function login(env, options) {
  const { res, verifier, state } = await confirm(env, options);
  assert.equal(res.status, 200, await res.clone().text());
  const { code } = await res.json();
  const redeemed = await redeem(env, options,
    { code, codeVerifier: verifier, state });
  assert.equal(redeemed.status, 200, await redeemed.clone().text());
  return redeemed.json();
}

test("flag off: all four endpoints 503, zero writes, fldt_ rejected", async (t) => {
  const { env, options, sqlite } = await makeEnv(t, { enabled: false });
  const { res } = await confirm(env, options);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "desktop_login_unavailable");
  for (const [path, body] of [
    ["/v1/desktop-login/redeem",
      { code: b64url43(1), codeVerifier: b64url43(2), state: b64url43(3) }],
    ["/v1/desktop-login/refresh", { refreshToken: `fldtr_${b64url43(4)}` }],
    ["/v1/desktop-login/revoke", { refreshToken: `fldtr_${b64url43(4)}` }],
  ]) {
    const r = await handleDesktopLogin(req(path, body), env, options);
    assert.equal(r.status, 503, path);
    assert.equal(r.headers.get("cache-control"), "no-store");
  }
  assert.equal(sqlite.prepare(
    "SELECT COUNT(*) n FROM platform_desktop_login_codes").get().n, 0);
  assert.equal(sqlite.prepare(
    "SELECT COUNT(*) n FROM platform_desktop_sessions").get().n, 0);
  const auth = await authenticatePortalAccount(new Request(
    "https://worker.test/v1/me",
    { headers: { authorization: `Bearer fldt_${b64url43(5)}` } }),
  env, options);
  assert.equal(auth.response.status, 401);
});

test("confirm+redeem: session shape, hash-only storage, single use", async (t) => {
  const { env, options, sqlite } = await makeEnv(t);
  const { res, verifier, state } = await confirm(env, options);
  assert.equal(res.status, 200);
  const { code, expiresAtMs } = await res.json();
  assert.match(code, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(expiresAtMs, NOW + 5 * 60 * 1000);
  const codeRow = sqlite.prepare(
    "SELECT * FROM platform_desktop_login_codes").get();
  assert.ok(!JSON.stringify(codeRow).includes(code));
  assert.ok(!JSON.stringify(codeRow).includes(state));
  assert.equal(codeRow.redirect_port, 49152);
  assert.equal(codeRow.binding_id, "idb_1");

  const redeemed = await redeem(env, options,
    { code, codeVerifier: verifier, state });
  assert.equal(redeemed.status, 200);
  const session = await redeemed.json();
  assert.match(session.accessToken, /^fldt_[A-Za-z0-9_-]{43}$/);
  assert.match(session.refreshToken, /^fldtr_[A-Za-z0-9_-]{43}$/);
  assert.equal(session.expiresInSeconds, 900);
  assert.equal(session.accountId, "acct");
  assert.equal(session.email, EMAIL);
  const sessionRow = sqlite.prepare(
    "SELECT * FROM platform_desktop_sessions").get();
  const stored = JSON.stringify(sessionRow);
  assert.ok(!stored.includes(session.accessToken));
  assert.ok(!stored.includes(session.refreshToken));
  assert.equal(sessionRow.refresh_expires_at_ms,
    NOW + 30 * 24 * 60 * 60 * 1000);

  const replay = await redeem(env, options,
    { code, codeVerifier: verifier, state });
  assert.equal(replay.status, 401);
  assert.equal((await replay.json()).error.code, "desktop_login_invalid");
  assert.equal(sqlite.prepare(
    "SELECT COUNT(*) n FROM platform_desktop_sessions").get().n, 1);
});

test("fldt_ gate: valid session authenticates, malformed/unknown/expired 401", async (t) => {
  const { env, options, sqlite } = await makeEnv(t);
  const session = await login(env, options);
  const me = (token, opts = options) => authenticatePortalAccount(
    new Request("https://worker.test/v1/me",
      { headers: { authorization: `Bearer ${token}` } }), env, opts);
  const auth = await me(session.accessToken);
  assert.equal(auth.account.id, "acct");
  assert.equal(auth.bindingId, "idb_1");
  assert.equal(auth.actor.subject, "sub-1");
  assert.equal(auth.actor.desktopWeb, true);
  assert.equal(auth.actor.expiresAt, Math.floor(NOW / 1000) + 900);
  assert.equal((await me("fldt_short")).response.status, 401);
  assert.equal((await me(`fldt_${b64url43(42)}`)).response.status, 401);
  // Refresh token is not an access token.
  assert.equal((await me(session.refreshToken)).response.status, 401);
  const later = { ...options, nowMs: NOW + 16 * 60 * 1000 };
  assert.equal((await me(session.accessToken, later)).response.status, 401);
  // Binding revoked after minting: session dies with it.
  sqlite.exec(`UPDATE platform_identity_bindings
    SET status='revoked', revoked_at_ms=2, updated_at_ms=2`);
  assert.equal((await me(session.accessToken)).response.status, 401);
});

test("redeem guards: wrong verifier/state burn attempts, cap at 5, expiry", async (t) => {
  const { env, options, sqlite } = await makeEnv(t);
  const { res, verifier, state } = await confirm(env, options);
  const { code } = await res.json();
  for (let i = 0; i < 4; i++) {
    const bad = await redeem(env, options,
      { code, codeVerifier: b64url43(99), state });
    assert.equal(bad.status, 401);
  }
  const badState = await redeem(env, options,
    { code, codeVerifier: verifier, state: b64url43(98) });
  assert.equal(badState.status, 401);
  assert.equal(sqlite.prepare(
    "SELECT attempts FROM platform_desktop_login_codes").get().attempts, 5);
  // Even the correct pair is dead once attempts are exhausted.
  const dead = await redeem(env, options,
    { code, codeVerifier: verifier, state });
  assert.equal(dead.status, 401);

  const second = await confirm(env, options);
  const { code: code2 } = await second.res.json();
  const expired = await redeem(env,
    { ...options, nowMs: NOW + 5 * 60 * 1000 + 1 },
    { code: code2, codeVerifier: second.verifier, state: second.state });
  assert.equal(expired.status, 401);
  const unknown = await redeem(env, options,
    { code: b64url43(77), codeVerifier: verifier, state });
  assert.equal(unknown.status, 401);
  assert.equal((await unknown.json()).error.code, "desktop_login_invalid");
});

test("confirm guards: fldt_/iso actor, bad port/body, idempotency conflict", async (t) => {
  const { env, options } = await makeEnv(t);
  for (const actor of [
    { subject: "sub-1", desktopWeb: true },
    { subject: "iso:user", iso: true },
  ]) {
    const { res } = await confirm(env, options, {
      options: {
        ...options,
        authenticator: async () => ({
          account: { id: "acct", status: "active" }, actor,
          bindingId: "idb_1",
        }),
      },
    });
    assert.equal(res.status, 401);
  }
  assert.equal((await confirm(env, options, { redirectPort: 80 })).res.status, 400);
  assert.equal((await confirm(env, options, { redirectPort: 70000 })).res.status, 400);
  assert.equal((await confirm(env, options, { email: "not-an-email" })).res.status, 400);
  assert.equal((await confirm(env, options,
    { extraBody: { accountId: "other" } })).res.status, 400);
  const key = "confirm-key-duplicate-01";
  assert.equal((await confirm(env, options,
    { idempotencyKey: key })).res.status, 200);
  const dup = await confirm(env, options, { idempotencyKey: key });
  assert.equal(dup.res.status, 409);
  assert.equal((await dup.res.json()).error.code, "desktop_login_invalid");
});

test("refresh rotates, old reuse revokes whole session, revoke is idempotent", async (t) => {
  const { env, options } = await makeEnv(t);
  const first = await login(env, options);
  const refresh = (token, opts = options) => handleDesktopLogin(
    req("/v1/desktop-login/refresh", { refreshToken: token }), env, opts);
  const rotatedRes = await refresh(first.refreshToken,
    { ...options, nowMs: NOW + 10 * 60 * 1000 });
  assert.equal(rotatedRes.status, 200);
  const rotated = await rotatedRes.json();
  assert.notEqual(rotated.accessToken, first.accessToken);
  assert.notEqual(rotated.refreshToken, first.refreshToken);
  assert.equal(rotated.expiresInSeconds, 900);
  // Rotated session still authenticates.
  const auth = await authenticatePortalAccount(new Request(
    "https://worker.test/v1/me",
    { headers: { authorization: `Bearer ${rotated.accessToken}` } }),
  env, { ...options, nowMs: NOW + 10 * 60 * 1000 });
  assert.equal(auth.account.id, "acct");
  // Reuse of the rotated-out refresh AFTER the 120 s grace
  // revokes everything, with reason=reuse.
  const reuse = await refresh(first.refreshToken,
    { ...options, nowMs: NOW + 10 * 60 * 1000 + 121 * 1000 });
  assert.equal(reuse.status, 401);
  assert.equal((await reuse.json()).error.reason, "reuse");
  const afterRevoke = await refresh(rotated.refreshToken,
    { ...options, nowMs: NOW + 10 * 60 * 1000 + 122 * 1000 });
  assert.equal(afterRevoke.status, 401);
  assert.equal((await afterRevoke.json()).error.reason, "revoked");
  const deadAuth = await authenticatePortalAccount(new Request(
    "https://worker.test/v1/me",
    { headers: { authorization: `Bearer ${rotated.accessToken}` } }),
  env, options);
  assert.equal(deadAuth.response.status, 401);

  const second = await login(env, options);
  const revoke = (token) => handleDesktopLogin(
    req("/v1/desktop-login/revoke", { refreshToken: token }), env, options);
  assert.equal((await revoke(second.refreshToken)).status, 200);
  const revokedRefresh = await refresh(second.refreshToken);
  assert.equal(revokedRefresh.status, 401);
  assert.equal((await revokedRefresh.json()).error.reason, "revoked");
  // Unknown but well-formed: still ok, no existence oracle.
  assert.equal((await revoke(`fldtr_${b64url43(55)}`)).status, 200);
  assert.equal((await revoke("fldtr_short")).status, 401);
  // Absolute 30 d cap: rotation never extends it.
  const third = await login(env, options);
  const atCap = await refresh(third.refreshToken,
    { ...options, nowMs: NOW + 30 * 24 * 60 * 60 * 1000 + 1 });
  assert.equal(atCap.status, 401);
  assert.equal((await atCap.json()).error.reason, "expired");
});

test("refresh prev grace: lost-response retry within 120 s survives", async (t) => {
  const { env, options, sqlite } = await makeEnv(t);
  const first = await login(env, options);
  const refresh = (token, nowMs) => handleDesktopLogin(
    req("/v1/desktop-login/refresh", { refreshToken: token }),
    env, { ...options, nowMs });
  // Rotation happens server-side but the response is lost:
  // the client still holds first.refreshToken.
  const lost = await refresh(first.refreshToken, NOW + 60 * 1000);
  assert.equal(lost.status, 200);
  const lostPair = await lost.json();
  // Retry with the prev token inside the grace: fresh pair,
  // session NOT revoked.
  const retry = await refresh(first.refreshToken, NOW + 90 * 1000);
  assert.equal(retry.status, 200, await retry.clone().text());
  const retryPair = await retry.json();
  assert.notEqual(retryPair.refreshToken, first.refreshToken);
  assert.notEqual(retryPair.refreshToken, lostPair.refreshToken);
  assert.equal(sqlite.prepare(
    "SELECT revoked_at_ms FROM platform_desktop_sessions").get()
    .revoked_at_ms, null);
  // The pair from the lost response is now prev; presenting it
  // inside its own grace also survives (two holders converge).
  const converge = await refresh(lostPair.refreshToken, NOW + 100 * 1000);
  assert.equal(converge.status, 200);
  // Boundary: exactly at grace end still accepted, 1 ms past
  // the last rotation + grace is reuse and revokes.
  const current = await converge.json();
  const next = await refresh(current.refreshToken, NOW + 200 * 1000);
  assert.equal(next.status, 200);
  const nextPair = await next.json();
  const atEdge = await refresh(current.refreshToken,
    NOW + 200 * 1000 + 120 * 1000);
  assert.equal(atEdge.status, 200);
  const edgePair = await atEdge.json();
  const pastEdge = await refresh(nextPair.refreshToken,
    NOW + 200 * 1000 + 120 * 1000 + 120 * 1000 + 1);
  assert.equal(pastEdge.status, 401);
  assert.equal((await pastEdge.json()).error.reason, "reuse");
  const dead = await refresh(edgePair.refreshToken,
    NOW + 200 * 1000 + 240 * 1000 + 2);
  assert.equal(dead.status, 401);
  assert.equal((await dead.json()).error.reason, "revoked");
});

test("refresh concurrent same token: loser does not revoke winner", async (t) => {
  const { env, options, sqlite } = await makeEnv(t);
  const first = await login(env, options);
  const refresh = (token, nowMs) => handleDesktopLogin(
    req("/v1/desktop-login/refresh", { refreshToken: token }),
    env, { ...options, nowMs });
  const [a, b] = await Promise.all([
    refresh(first.refreshToken, NOW + 60 * 1000),
    refresh(first.refreshToken, NOW + 60 * 1000),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.ok(statuses.includes(200), `statuses ${statuses}`);
  assert.equal(sqlite.prepare(
    "SELECT revoked_at_ms FROM platform_desktop_sessions").get()
    .revoked_at_ms, null);
  // Whichever pair(s) were issued, the session is still alive:
  // a follow-up refresh with an issued token inside grace works.
  const issued = [];
  for (const res of [a, b]) {
    if (res.status === 200) issued.push((await res.json()).refreshToken);
  }
  let alive = false;
  for (const token of issued) {
    const follow = await refresh(token, NOW + 70 * 1000);
    if (follow.status === 200) { alive = true; break; }
  }
  assert.ok(alive, "winner session must survive concurrent refresh");
  assert.equal(sqlite.prepare(
    "SELECT revoked_at_ms FROM platform_desktop_sessions").get()
    .revoked_at_ms, null);
});

test("relay whitelist: desktop_login kind, confirm-only auth forwarding", () => {
  for (const action of ["confirm", "redeem", "refresh", "revoke"]) {
    const route = resolveRelayMoneyRoute(
      `/api/write/v1/desktop-login/${action}`);
    assert.deepEqual({ ...route }, {
      workerPath: `/v1/desktop-login/${action}`,
      kind: "desktop_login", method: "POST",
    });
    assert.equal(resolveRelayMoneyRoute(
      `/api/write/v1/desktop-login/${action}`, "?x=1"), null);
  }
  assert.equal(resolveRelayMoneyRoute("/api/write/v1/desktop-login/other"), null);
  const headers = {
    authorization: "Bearer cognito-token",
    "idempotency-key": "confirm-key-00000001",
    cookie: "session=secret",
  };
  const confirmRoute = resolveRelayMoneyRoute(
    "/api/write/v1/desktop-login/confirm");
  assert.deepEqual(relayForwardHeaders("desktop_login", headers, confirmRoute), {
    "content-type": "application/json",
    authorization: "Bearer cognito-token",
    "idempotency-key": "confirm-key-00000001",
  });
  for (const action of ["redeem", "refresh", "revoke"]) {
    const route = resolveRelayMoneyRoute(
      `/api/write/v1/desktop-login/${action}`);
    assert.deepEqual(relayForwardHeaders("desktop_login", headers, route),
      { "content-type": "application/json" }, action);
  }
  // No route context fails closed to content-type only.
  assert.deepEqual(relayForwardHeaders("desktop_login", headers),
    { "content-type": "application/json" });
});
