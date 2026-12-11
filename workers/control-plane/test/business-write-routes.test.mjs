import test from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { resetCognitoJwksCacheForTests } from "../src/cognito-verifier.mjs";
import { handleConfirmCheckout } from "../src/business-write-routes.mjs";

globalThis.crypto ??= webcrypto;

// Money-domain write segment, isolated: Cognito token -> D1 binding ->
// quote confirmation (order + wallet hold + allocations + ledger +
// receipts in one epoch-fenced batch) against the synthetic fixture D1.
// No production D1, no production traffic, no BWH identity route.

const ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_PortalPool";
const SUB = "11111111-2222-3333-4444-555555555555";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "portal-key", kty: "RSA", use: "sig", alg: "RS256" };
const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
function jwt(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    sub: SUB, iss: ISSUER, client_id: "portalclient123", token_use: "access",
    scope: "openid profile", iat: now - 60, exp: now + 3600, ...overrides,
  };
  const h = b64({ alg: "RS256", kid: "portal-key", typ: "JWT" });
  const p = b64(claims);
  const sign = createSign("RSA-SHA256");
  sign.update(`${h}.${p}`);
  return `${h}.${p}.${sign.sign(privateKey).toString("base64url")}`;
}
const fetcher = async () => new Response(JSON.stringify({ keys: [jwk] }), {
  headers: { "content-type": "application/json" },
});
const options = { fetcher };

async function setup(t, { bindingStatus = "active", accountStatus = "active" } = {}) {
  const f = await fixture(t);
  await f.db.prepare(`CREATE TABLE platform_identity_bindings (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, issuer_ref TEXT NOT NULL,
    subject_ref TEXT NOT NULL, status TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
    revoked_at_ms INTEGER)`).run();
  const nowMs = Date.now();
  await f.db.prepare(`INSERT INTO platform_identity_bindings VALUES
    ('idb_synth0001','acct','cognito-portal',?, ?, ?, ?, ?)`)
    .bind(SUB, bindingStatus, nowMs, nowMs, bindingStatus === "revoked" ? nowMs : null).run();
  if (accountStatus !== "active") {
    await f.db.prepare("UPDATE platform_accounts SET status=? WHERE id='acct'").bind(accountStatus).run();
  }
  const env = {
    CONTROL_DB: f.db,
    COGNITO_PORTAL_ISSUER: ISSUER,
    COGNITO_PORTAL_CLIENT_IDS: "portalclient123",
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
  };
  return { ...f, env };
}

function request({ token = jwt(), quoteRef = "quotea", key = "confirm-key-0001", epoch = "3" } = {}) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (key) headers["idempotency-key"] = key;
  if (epoch) headers["x-writer-epoch"] = epoch;
  return new Request("https://worker.test/v1/me/checkout/confirm", {
    method: "POST", headers, body: JSON.stringify({ quoteRef }),
  });
}

const committed = { version: 1, held: 55, orders: 1, holds: 1, allocations: 4, ledger: 4, commerceReceipts: 1, walletReceipts: 1, events: 1, consumed: 1, gate: 21 };
const clean = { version: 0, held: 0, orders: 0, holds: 0, allocations: 0, ledger: 0, commerceReceipts: 0, walletReceipts: 0, events: 0, consumed: 0, gate: 0 };

test("Cognito-bound confirm creates order+hold atomically; replay does not double-hold", async (t) => {
  resetCognitoJwksCacheForTests();
  const { env, state } = await setup(t);
  const res = await handleConfirmCheckout(request(), env, options);
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.match(body.order.orderRef, /^order_[a-f0-9]{32}$/);
  assert.equal(body.order.paymentStatus, "held");
  assert.deepEqual(await state(), committed);

  const replay = await handleConfirmCheckout(request(), env, options);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.equal((await replay.json()).order.orderRef, body.order.orderRef);
  assert.deepEqual(await state(), committed);
});

test("same idempotency key with a different quote is a 409, no second hold", async (t) => {
  resetCognitoJwksCacheForTests();
  const { env, state } = await setup(t);
  assert.equal((await handleConfirmCheckout(request(), env, options)).status, 201);
  const conflict = await handleConfirmCheckout(request({ quoteRef: "quoteb" }), env, options);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, "idempotency_key_reused");
  assert.deepEqual(await state(), committed);
});

test("unbound, revoked, suspended and unauthenticated write nothing", async (t) => {
  resetCognitoJwksCacheForTests();
  const unbound = await setup(t);
  await unbound.db.prepare("DELETE FROM platform_identity_bindings").run();
  const r1 = await handleConfirmCheckout(request(), unbound.env, options);
  assert.equal(r1.status, 403);
  assert.deepEqual(await unbound.state(), clean);

  const revoked = await setup(t, { bindingStatus: "revoked" });
  assert.equal((await handleConfirmCheckout(request(), revoked.env, options)).status, 403);
  assert.deepEqual(await revoked.state(), clean);

  const suspended = await setup(t, { accountStatus: "suspended" });
  const r3 = await handleConfirmCheckout(request(), suspended.env, options);
  assert.equal(r3.status, 403);
  assert.equal((await r3.json()).error.code, "account_not_active");
  assert.deepEqual(await suspended.state(), clean);

  const anon = await setup(t);
  assert.equal((await handleConfirmCheckout(request({ token: null }), anon.env, options)).status, 401);
  assert.deepEqual(await anon.state(), clean);
});

test("isolation gate and header validation fail closed; epoch is server-injected", async (t) => {
  resetCognitoJwksCacheForTests();
  const { env, state } = await setup(t);

  const notEnabled = await handleConfirmCheckout(
    request(), { ...env, BUSINESS_WRITE_ISOLATION_MODE: undefined }, options,
  );
  assert.equal(notEnabled.status, 503);
  assert.equal((await notEnabled.json()).error.code, "business_write_not_enabled");

  const noKey = await handleConfirmCheckout(request({ key: null }), env, options);
  assert.equal(noKey.status, 400);
  assert.equal((await noKey.json()).error.code, "invalid_idempotency_key");
  assert.deepEqual(await state(), clean);

  // Server-injected epoch (2026-12-08): a stale/forged header is
  // ignored, and no header at all is fine — the epoch comes from
  // the D1 GLOBAL authority row (fixture global epoch 21; the old
  // Agent row stays 3 and is never read by this gate).
  const staleHeader = await handleConfirmCheckout(request({ epoch: "2" }), env, options);
  assert.equal(staleHeader.status, 201);
  const noHeaderReplay = await handleConfirmCheckout(request({ epoch: null }), env, options);
  assert.equal(noHeaderReplay.status, 200);
  assert.equal(noHeaderReplay.headers.get("idempotency-replayed"), "true");
  assert.deepEqual(await state(), committed);
});

test("server epoch injection fails closed when D1 is not the active writer", async (t) => {
  resetCognitoJwksCacheForTests();
  const { env, db, state } = await setup(t);
  // The money gate reads the GLOBAL row now: flipping the old Agent
  // row would no longer fail it. Flip the global row instead
  // (D1_ACTIVE/21 -> RECOVERY/22, a legal +1 transition).
  await db.prepare(
    "UPDATE platform_writer_authority_global SET phase='RECOVERY', epoch=22 WHERE singleton=1",
  ).run();
  const res = await handleConfirmCheckout(request({ epoch: "4" }), env, options);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "writer_authority_global_not_d1");
  assert.deepEqual(await state(), clean);
});

test("binding revoked between auth and batch rolls the whole write back", async (t) => {
  resetCognitoJwksCacheForTests();
  const f = await setup(t);
  // Revoke after the route's auth read, before the fenced batch commits:
  // the in-batch identity clause must reject and leave no partial money rows.
  const db = {
    prepare: f.db.prepare.bind(f.db),
    async batch(stmts) {
      await f.db.prepare(
        "UPDATE platform_identity_bindings SET status='revoked', revoked_at_ms=?",
      ).bind(Date.now()).run();
      return f.db.batch(stmts);
    },
  };
  const res = await handleConfirmCheckout(request(), { ...f.env, CONTROL_DB: db }, options);
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error.code, "checkout_identity_changed");
  assert.deepEqual(await f.state(), clean);
});
