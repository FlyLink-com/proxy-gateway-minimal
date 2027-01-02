import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { handleRegistrationProvision } from "../src/registration-routes.mjs";
import { resolveRelayMoneyRoute, relayForwardHeaders } from "../src/relay-money-entry.mjs";

globalThis.crypto ??= webcrypto;

// Self-service registration provisioning: account + cognito-portal
// binding + referral binding in one epoch-fenced batch, idempotent
// replay, duplicate-email refusal. Synthetic fixture D1 only.

async function setup(t) {
  const f = await fixture(t);
  for (const sql of [
    `ALTER TABLE platform_accounts ADD COLUMN owner_ref TEXT NOT NULL DEFAULT ''`,
    `ALTER TABLE platform_accounts ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}'`,
    `CREATE TABLE platform_identity_bindings (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, issuer_ref TEXT NOT NULL,
      subject_ref TEXT NOT NULL, status TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
      revoked_at_ms INTEGER)`,
    `CREATE UNIQUE INDEX platform_identity_bindings_active_subject_idx
      ON platform_identity_bindings(issuer_ref, subject_ref) WHERE status='active'`,
    `CREATE TABLE platform_referral_profiles (
      account_id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL, created_at TEXT NOT NULL)`,
    `CREATE TABLE platform_referral_touches (
      token_digest TEXT PRIMARY KEY, referrer_id TEXT NOT NULL,
      observed_at TEXT NOT NULL, expires_at TEXT NOT NULL)`,
    `CREATE TABLE platform_referral_bindings (
      account_id TEXT PRIMARY KEY, referrer_id TEXT,
      touch_digest TEXT, registered_at TEXT NOT NULL)`,
  ]) await f.db.prepare(sql).run();
  const env = { CONTROL_DB: f.db, BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only" };
  return { ...f, env };
}

function provisionRequest(email, headers = {}) {
  return new Request("https://worker.test/v1/me/registration/provision", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ email }),
  });
}
const verifier = async () => ({ subject: "sub-new-user" });

test("provision creates account, binding and unattributed referral row once", async (t) => {
  const { env, db } = await setup(t);
  const first = await handleRegistrationProvision(
    provisionRequest("New@Example.com"), env, { verifier });
  assert.equal(first.status, 201);
  assert.equal((await first.json()).registration.replayed, false);

  const binding = await db.prepare(
    `SELECT account_id FROM platform_identity_bindings
      WHERE issuer_ref='cognito-portal' AND subject_ref='sub-new-user' AND status='active'`,
  ).first();
  assert.ok(binding.account_id);
  const account = await db.prepare(
    "SELECT status, metadata_json FROM platform_accounts WHERE id=?",
  ).bind(binding.account_id).first();
  assert.equal(account.status, "active");
  const metadata = JSON.parse(account.metadata_json);
  assert.equal(metadata.registrationSource, "self_service_cognito");
  assert.equal(metadata.loginRef, "new@example.com");
  const referral = await db.prepare(
    "SELECT referrer_id FROM platform_referral_bindings WHERE account_id=?",
  ).bind(binding.account_id).first();
  assert.equal(referral.referrer_id, null);

  const replay = await handleRegistrationProvision(
    provisionRequest("new@example.com"), env, { verifier });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).registration.replayed, true);
  const count = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_identity_bindings WHERE subject_ref='sub-new-user'",
  ).first();
  assert.equal(count.n, 1);
});

test("provision creates the coin wallet in the same batch, exactly once", async (t) => {
  const { env, db } = await setup(t);
  const first = await handleRegistrationProvision(
    provisionRequest("wallet@example.com"), env, { verifier });
  assert.equal(first.status, 201);
  const binding = await db.prepare(
    `SELECT account_id FROM platform_identity_bindings
      WHERE issuer_ref='cognito-portal' AND subject_ref='sub-new-user' AND status='active'`,
  ).first();
  const wallets = (await db.prepare(
    "SELECT wallet_ref, status, version FROM platform_coin_wallets WHERE account_id=?",
  ).bind(binding.account_id).all()).results;
  assert.equal(wallets.length, 1);
  assert.equal(wallets[0].status, "active");
  assert.equal(wallets[0].version, 0);
  assert.match(wallets[0].wallet_ref, /^wallet_[a-f0-9]{24}$/);

  // Replay returns the existing account and must not duplicate
  // or replace the wallet.
  const replay = await handleRegistrationProvision(
    provisionRequest("wallet@example.com"), env, { verifier });
  assert.equal(replay.status, 200);
  const after = (await db.prepare(
    "SELECT wallet_ref FROM platform_coin_wallets WHERE account_id=?",
  ).bind(binding.account_id).all()).results;
  assert.equal(after.length, 1);
  assert.equal(after[0].wallet_ref, wallets[0].wallet_ref);
});

test("provision attributes a valid referral touch", async (t) => {
  const { env, db } = await setup(t);
  const token = "B".repeat(32);
  const digest = [...new Uint8Array(await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(token)))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  const now = new Date();
  await db.batch([
    db.prepare("INSERT INTO platform_referral_profiles VALUES('other',?,'active',?)")
      .bind("C".repeat(32), now.toISOString()),
    db.prepare("INSERT INTO platform_referral_touches VALUES(?,'other',?,?)")
      .bind(digest, now.toISOString(),
        new Date(now.getTime() + 86400000).toISOString()),
  ]);
  const response = await handleRegistrationProvision(
    provisionRequest("ref@example.com", { "x-referral-token": token }),
    env, { verifier });
  assert.equal(response.status, 201);
  const referral = await db.prepare(
    "SELECT referrer_id, touch_digest FROM platform_referral_bindings",
  ).first();
  assert.equal(referral.referrer_id, "other");
  assert.equal(referral.touch_digest, digest);
});

test("provision refuses duplicate email and bad token", async (t) => {
  const { env } = await setup(t);
  const first = await handleRegistrationProvision(
    provisionRequest("dup@example.com"), env, { verifier });
  assert.equal(first.status, 201);
  const duplicate = await handleRegistrationProvision(
    provisionRequest("dup@example.com"), env,
    { verifier: async () => ({ subject: "sub-other" }) });
  assert.equal(duplicate.status, 409);
  const unauthenticated = await handleRegistrationProvision(
    provisionRequest("x@example.com"), env,
    { verifier: async () => { throw new Error("bad"); } });
  assert.equal(unauthenticated.status, 401);
});

test("relay whitelist carries provision and referral token header", () => {
  const route = resolveRelayMoneyRoute("/api/write/v1/me/registration/provision", "");
  assert.equal(route.workerPath, "/v1/me/registration/provision");
  assert.equal(route.kind, "user_write");
  const headers = relayForwardHeaders("user_write", {
    authorization: "Bearer x",
    "idempotency-key": "k".repeat(20),
    "x-referral-token": "D".repeat(32),
    cookie: "secret",
  });
  assert.equal(headers["x-referral-token"], "D".repeat(32));
  assert.equal(headers.cookie, undefined);
});
