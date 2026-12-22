import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import {
  handleCreateReferralLink, handleReferralTouch,
} from "../src/referral-entry-routes.mjs";
import { resolveRelayMoneyRoute, relayForwardHeaders } from "../src/relay-money-entry.mjs";
import { createRelayMoneyHandler } from "../src/relay-money-handler.mjs";

globalThis.crypto ??= webcrypto;

// Referral entry writes: portal link creation + touch capture in
// the Worker, plus the relay whitelist for Admin money writes,
// referral link and touch. Synthetic fixture D1 only.

const CODE = "A".repeat(32);
const authenticator = async () => ({ account: { id: "acct", status: "active" } });

async function setup(t) {
  const f = await fixture(t);
  const now = new Date().toISOString();
  for (const sql of [
    `CREATE TABLE platform_referral_policies (
      policy_ref TEXT NOT NULL, version INTEGER NOT NULL, effective_at TEXT NOT NULL UNIQUE,
      policy_json TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(policy_ref, version))`,
    `CREATE TABLE platform_referral_profiles (
      account_id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL, created_at TEXT NOT NULL)`,
    `CREATE TABLE platform_referral_touches (
      token_digest TEXT PRIMARY KEY, referrer_id TEXT NOT NULL,
      observed_at TEXT NOT NULL, expires_at TEXT NOT NULL)`,
  ]) await f.db.prepare(sql).run();
  await f.db.batch([
    f.db.prepare(`INSERT INTO platform_referral_policies VALUES('policy1',1,'2026-01-01T00:00:00.000Z',?,'digest')`)
      .bind(JSON.stringify({
        policyRef: "policy1", version: 1,
        effectiveAt: "2026-01-01T00:00:00.000Z", rateBps: 2000,
        rounding: "floor", attributionDays: 60, confirmationDays: 7,
      })),
    f.db.prepare("INSERT INTO platform_referral_profiles VALUES('other',?,'active',?)")
      .bind(CODE, now),
  ]);
  const env = {
    CONTROL_DB: f.db,
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
  };
  return { ...f, env };
}

function linkRequest() {
  return new Request("https://worker.test/v1/me/referral/link", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
}

test("referral link creates profile once and returns client contract", async (t) => {
  const { env, db } = await setup(t);
  const first = await handleCreateReferralLink(linkRequest(), env, { authenticator });
  assert.equal(first.status, 200);
  const body = await first.json();
  assert.equal(body.profile.eligible, true);
  assert.match(body.profile.linkPath, /^\/r\/[A-Za-z0-9_-]{32}$/);
  assert.equal(body.profile.policy.rateBps, 2000);
  assert.equal(body.profile.attributionDays, 60);
  const replay = await handleCreateReferralLink(linkRequest(), env, { authenticator });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).profile.linkPath, body.profile.linkPath);
  const count = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_referral_profiles WHERE account_id='acct'").first();
  assert.equal(count.n, 1);

  const unauthenticated = await handleCreateReferralLink(linkRequest(), env, {
    authenticator: async () => ({ response: new Response("{}", { status: 401 }) }),
  });
  assert.equal(unauthenticated.status, 401);
  assert.deepEqual(await unauthenticated.json(), { error: "invalid_session" });

  const closed = await handleCreateReferralLink(
    linkRequest(), { ...env, BUSINESS_WRITE_ISOLATION_MODE: "production" },
    { authenticator });
  assert.equal(closed.status, 503);
});

test("referral touch captures digest, sets cookie, prefetch/invalid write nothing", async (t) => {
  const { env, db } = await setup(t);
  const res = await handleReferralTouch(
    new Request(`https://worker.test/r/${CODE}`), env, CODE);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "https://flinkvpn.com/#new-user");
  const cookie = res.headers.get("set-cookie");
  assert.match(cookie, /^__Host-PortalReferral=[A-Za-z0-9_-]{32}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=5184000$/);
  const rows = await db.prepare(
    "SELECT referrer_id, length(token_digest) AS digest_len FROM platform_referral_touches").all();
  assert.deepEqual(rows.results, [{ referrer_id: "other", digest_len: 64 }]);

  for (const [request, code] of [
    [new Request(`https://worker.test/r/${CODE}`, { headers: { purpose: "prefetch" } }), CODE],
    [new Request("https://worker.test/r/short"), "short"],
    [new Request(`https://worker.test/r/${"B".repeat(32)}`), "B".repeat(32)],
  ]) {
    const skipped = await handleReferralTouch(request, env, code);
    assert.equal(skipped.status, 303);
    assert.equal(skipped.headers.get("set-cookie"), null);
  }
  const count = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_referral_touches").first();
  assert.equal(count.n, 1);
});

test("relay whitelist covers admin money writes, referral link and touch", async () => {
  assert.deepEqual(resolveRelayMoneyRoute(
    "/api/write/v1/admin/user-commerce/settlement-rate"),
  {
    workerPath: "/v1/admin/user-commerce/settlement-rate",
    kind: "admin_write", method: "PUT",
  });
  assert.equal(resolveRelayMoneyRoute(
    "/api/write/v1/admin/user-commerce/reward-clawbacks").method, "POST");
  assert.equal(resolveRelayMoneyRoute(
    "/api/write/v1/me/referral/link").workerPath, "/v1/me/referral/link");
  assert.deepEqual(resolveRelayMoneyRoute(
    `/api/write/v1/referral/touch/${CODE}`),
  { workerPath: `/r/${CODE}`, kind: "referral_touch", method: "GET" });
  assert.equal(resolveRelayMoneyRoute("/api/write/v1/referral/touch/short"), null);
  assert.equal(resolveRelayMoneyRoute(
    "/api/write/v1/admin/user-commerce/settlement-rate", "?x=1"), null);
  // Admin money writes forward Bearer + Idempotency-Key only,
  // like giftcard/support: the Worker requireAdminMoneySession
  // reads the Cognito Bearer and there is no cookie session, so
  // cookie/Origin/referral token must never forward.
  assert.deepEqual(
    relayForwardHeaders("admin_write", {
      cookie: "session=must-not-forward",
      origin: "https://admin.example.test",
      authorization: "Bearer synthetic-admin-token",
      "idempotency-key": "admin-write-key-00000001",
      "x-referral-token": "A".repeat(32),
    }),
    {
      "content-type": "application/json",
      authorization: "Bearer synthetic-admin-token",
      "idempotency-key": "admin-write-key-00000001",
    });
  // No Idempotency-Key sent (current BWH proxy / settlement-rate):
  // the header stays absent, Bearer still forwards.
  assert.deepEqual(
    relayForwardHeaders("admin_write", {
      authorization: "Bearer synthetic-admin-token",
      cookie: "session=must-not-forward",
    }),
    {
      "content-type": "application/json",
      authorization: "Bearer synthetic-admin-token",
    });

  const seen = [];
  const handler = createRelayMoneyHandler({
    env: {
      AGENT_FRONT_SECRET: "synthetic-ingress-key",
      CF_ACCESS_CLIENT_ID: "synthetic-access-id",
      CF_ACCESS_CLIENT_SECRET: "synthetic-access-secret",
      WORKER_ORIGIN: "https://worker.example.invalid",
    },
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), init });
      return new Response(null, {
        status: 303,
        headers: {
          location: "https://flinkvpn.com/#new-user",
          "set-cookie": "__Host-PortalReferral=token; Path=/",
        },
      });
    },
  });
  const touch = await handler(new Request(
    `https://relay.example.invalid/api/write/v1/referral/touch/${CODE}`,
    { headers: { "x-flylink-ingress-key": "synthetic-ingress-key" } }));
  assert.equal(touch.status, 303);
  assert.equal(touch.headers.get("location"), "https://flinkvpn.com/#new-user");
  assert.match(touch.headers.get("set-cookie"), /^__Host-PortalReferral=/);
  assert.equal(seen[0].url, `https://worker.example.invalid/r/${CODE}`);
  assert.equal(seen[0].init.method, "GET");
  assert.equal(seen[0].init.body, undefined);

  const wrongMethod = await handler(new Request(
    "https://relay.example.invalid/api/write/v1/admin/user-commerce/settlement-rate",
    {
      method: "POST",
      headers: { "x-flylink-ingress-key": "synthetic-ingress-key" },
      body: "{}",
    }));
  assert.equal(wrongMethod.status, 404);

  // Handler level: an Admin money write reaches the Worker with
  // Bearer + Idempotency-Key, cookie/Origin/ingress stripped.
  const adminWrite = await handler(new Request(
    "https://relay.example.invalid/api/write/v1/admin/user-commerce/reward-clawbacks",
    {
      method: "POST",
      headers: {
        "x-flylink-ingress-key": "synthetic-ingress-key",
        authorization: "Bearer synthetic-admin-token",
        "idempotency-key": "admin-write-key-00000001",
        cookie: "session=must-not-forward",
        origin: "https://admin.example.test",
        "content-type": "application/json",
      },
      body: "{}",
    }));
  assert.equal(adminWrite.status, 303);
  assert.equal(seen.at(-1).url,
    "https://worker.example.invalid/v1/admin/user-commerce/reward-clawbacks");
  assert.equal(seen.at(-1).init.method, "POST");
  assert.equal(seen.at(-1).init.headers.authorization,
    "Bearer synthetic-admin-token");
  assert.equal(seen.at(-1).init.headers["idempotency-key"],
    "admin-write-key-00000001");
  assert.equal(seen.at(-1).init.headers.cookie, undefined);
  assert.equal(seen.at(-1).init.headers.origin, undefined);
  assert.equal(seen.at(-1).init.headers["x-flylink-ingress-key"], undefined);
});
