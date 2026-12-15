import test from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { resetCognitoJwksCacheForTests } from "../src/cognito-verifier.mjs";
import {
  handleConfirmCheckout, handleIssueQuote, handleSchedulerTick,
} from "../src/business-write-routes.mjs";
import {
  claimNextFulfillmentCommandIsolated, entitlementEffectNotifier,
  processFulfillmentCommandIsolated, runSchedulerTickIsolated,
} from "../src/commerce/checkout-entitlement-scheduler-isolated.mjs";

globalThis.crypto ??= webcrypto;

// Entitlement effect + scheduler, isolated: quote -> confirm -> tick
// (claim/capture) -> entitlement generated -> desired-state notifier
// applied -> delivered receipt. The notifier is a synthetic double:
// the real edge desired-state chain is not ported and not faked.

const ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_PortalPool";
const SUB = "11111111-2222-3333-4444-555555555555";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "portal-key", kty: "RSA", use: "sig", alg: "RS256" };
const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
function jwt() {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    sub: SUB, iss: ISSUER, client_id: "portalclient123", token_use: "access",
    scope: "openid profile", iat: now - 60, exp: now + 3600,
  };
  const h = b64({ alg: "RS256", kid: "portal-key", typ: "JWT" });
  const p = b64(claims);
  const sign = createSign("RSA-SHA256");
  sign.update(`${h}.${p}`);
  return `${h}.${p}.${sign.sign(privateKey).toString("base64url")}`;
}
const options = {
  fetcher: async () => new Response(JSON.stringify({ keys: [jwk] }), {
    headers: { "content-type": "application/json" },
  }),
};

async function setup(t) {
  resetCognitoJwksCacheForTests();
  const f = await fixture(t);
  const nowMs = Date.now();
  const now = new Date().toISOString();
  await f.db.batch([
    f.db.prepare(`CREATE TABLE platform_identity_bindings (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, issuer_ref TEXT NOT NULL,
      subject_ref TEXT NOT NULL, status TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
      revoked_at_ms INTEGER)`),
    // Real platform_entitlements shape (stage2 source manifest DDL).
    f.db.prepare(`CREATE TABLE platform_entitlements (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, plan TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active','expired','revoked','suspended')),
      valid_from TEXT NOT NULL, valid_until TEXT NOT NULL,
      max_artifacts INTEGER NOT NULL DEFAULT 1, max_devices INTEGER NOT NULL DEFAULT 1,
      traffic_limit_bytes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`),
  ]);
  await f.db.prepare(`INSERT INTO platform_identity_bindings VALUES
    ('idb_synth0001','acct','cognito-portal',?,'active',?,?,NULL)`)
    .bind(SUB, nowMs, nowMs).run();
  await f.db.batch([
    f.db.prepare(`INSERT INTO platform_coin_commerce_offer_versions
      (offer_version_ref,offer_ref,version,status,category,title_zh,title_en,summary_zh,summary_en,
       important_notices_zh_json,important_notices_en_json,base_coin_units,reference_currency,
       reference_amount_minor,accepted_coin_types_json,delivery_kind,traffic_gb,never_expires,created_at,published_at)
      VALUES('offerv2','offer2',1,'published','data_pack','pack','pack','pack','pack','["notice"]','["notice"]',
       55,'CNY',55,'["bonus_coins","paid_coins","reward_coins"]','data_pack',1,1,?,?)`).bind(now, now),
    f.db.prepare("INSERT INTO checkout_fixture_purchase_catalog VALUES('offerv2',1)"),
  ]);
  const env = {
    CONTROL_DB: f.db,
    COGNITO_PORTAL_ISSUER: ISSUER,
    COGNITO_PORTAL_CLIENT_IDS: "portalclient123",
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    CONTROL_PLANE_WRITE_TOKEN: "synthetic-write-token",
  };
  return { ...f, env };
}

function request(path, body, key) {
  return new Request("https://worker.test" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${jwt()}`,
      "idempotency-key": key,
      "x-writer-epoch": "3",
    },
    body: JSON.stringify(body),
  });
}

async function quoteConfirmAndWait(env) {
  const q = await handleIssueQuote(
    request("/v1/me/checkout/quote", { offerRef: "offer2" }, "quote-key-000001"), env, options);
  assert.equal(q.status, 201);
  const { quote } = await q.json();
  const c = await handleConfirmCheckout(
    request("/v1/me/checkout/confirm", { quoteRef: quote.quoteRef }, "confirm-key-0001"), env, options);
  assert.equal(c.status, 201);
  const { order } = await c.json();
  await new Promise((resolve) => setTimeout(resolve, 3200)); // cancel window 3s
  return order;
}

const count = async (db, sql) => (await db.prepare(sql).first()).n;

test("tick: capture -> entitlement -> desired-state applied -> delivered receipt, once", async (t) => {
  const { env, db } = await setup(t);
  const order = await quoteConfirmAndWait(env);
  const calls = [];
  const notifier = { notify: async (input) => { calls.push(input); return { status: "applied" }; } };
  const summary = await runSchedulerTickIsolated({ db, epoch: 21, notifier });
  assert.deepEqual(summary, {
    recoveredHolds: 0, capturesClaimed: 1, capturesProcessed: 1, capturesDeferred: 0,
    commandsClaimed: 1, commandsDelivered: 1, commandsFailed: 0, commandsDeferred: 0,
    entitlementsPromoted: 0,
    fulfillmentSkippedNoNotifier: false,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].orderRef, order.orderRef);
  const entitlement = await db.prepare("SELECT * FROM platform_entitlements").first();
  assert.equal(entitlement.account_id, "acct");
  assert.equal(entitlement.plan, "offerv2");
  assert.equal(entitlement.status, "active");
  assert.equal(entitlement.traffic_limit_bytes, 1024 ** 3);
  assert.equal(calls[0].entitlementRef, entitlement.id);
  const command = await db.prepare(
    "SELECT status,attempt_count,lease_token_hash FROM platform_coin_commerce_fulfillment_commands").first();
  assert.equal(command.status, "delivered");
  assert.equal(command.attempt_count, 1);
  assert.equal(command.lease_token_hash, null);
  assert.equal(await count(db,
    "SELECT count(*) AS n FROM platform_coin_commerce_fulfillment_receipts WHERE status='delivered'"), 1);
  assert.equal(await count(db,
    "SELECT count(*) AS n FROM platform_coin_commerce_order_events WHERE event_type='fulfillment_delivered'"), 1);

  const again = await runSchedulerTickIsolated({ db, epoch: 21, notifier });
  assert.equal(again.commandsClaimed, 0);
  assert.equal(calls.length, 1);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_entitlements"), 1);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_coin_commerce_fulfillment_receipts"), 1);
});

test("desired-state pending defers without receipt; retry delivers, entitlement stays one", async (t) => {
  const { env, db } = await setup(t);
  await quoteConfirmAndWait(env);
  let calls = 0;
  const notifier = {
    notify: async () => { calls += 1; return { status: calls === 1 ? "pending" : "applied" }; },
  };
  const first = await runSchedulerTickIsolated({ db, epoch: 21, notifier });
  assert.equal(first.commandsDeferred, 1);
  assert.equal(first.commandsDelivered, 0);
  const pending = await db.prepare(
    "SELECT status,attempt_count,lease_token_hash FROM platform_coin_commerce_fulfillment_commands").first();
  assert.equal(pending.status, "pending");
  assert.equal(pending.attempt_count, 1);
  assert.equal(pending.lease_token_hash, null);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_entitlements"), 1);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_coin_commerce_fulfillment_receipts"), 0);

  const second = await runSchedulerTickIsolated({ db, epoch: 21, notifier });
  assert.equal(second.commandsDelivered, 1);
  assert.equal(calls, 2);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_entitlements"), 1);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_coin_commerce_fulfillment_receipts"), 1);
});

test("concurrent ticks claim the command once (lease CAS), notify once", async (t) => {
  const { env, db } = await setup(t);
  await quoteConfirmAndWait(env);
  let calls = 0;
  const notifier = {
    notify: async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { status: "applied" };
    },
  };
  const [a, b] = await Promise.all([
    runSchedulerTickIsolated({ db, epoch: 21, notifier }),
    runSchedulerTickIsolated({ db, epoch: 21, notifier }),
  ]);
  assert.equal(a.commandsDelivered + b.commandsDelivered, 1);
  assert.equal(calls, 1);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_entitlements"), 1);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_coin_commerce_fulfillment_receipts"), 1);
  const consumed = await db.prepare(
    "SELECT coalesce(sum(consumed_units),0) AS n FROM platform_coin_lots").first();
  assert.equal(consumed.n, 55);
});

test("duplicate delivery after lease expiry: notify twice, entitlement and receipt once", async (t) => {
  const { env, db } = await setup(t);
  await quoteConfirmAndWait(env);
  // Capture first (no notifier tick leaves the command pending).
  await runSchedulerTickIsolated({ db, epoch: 21 });
  const first = await claimNextFulfillmentCommandIsolated({ db, epoch: 21, leaseMs: 60_000 });
  assert.ok(first);
  let calls = 0;
  const applied = { notify: async () => { calls += 1; return { status: "applied" }; } };
  const slowNotifier = {
    notify: async () => {
      calls += 1;
      // Lease expires mid-notify; a second claimer delivers first.
      await db.prepare(
        "UPDATE platform_coin_commerce_fulfillment_commands SET lease_until=? WHERE command_ref=?")
        .bind(new Date(Date.now() - 1000).toISOString(), first.commandRef).run();
      const second = await claimNextFulfillmentCommandIsolated({ db, epoch: 21, leaseMs: 60_000 });
      assert.ok(second);
      assert.equal(second.leaseGeneration, first.leaseGeneration + 1);
      const inner = await processFulfillmentCommandIsolated(
        { db, epoch: 21, command: second, notifier: applied });
      assert.equal(inner.status, "delivered");
      return { status: "applied" };
    },
  };
  const outer = await processFulfillmentCommandIsolated(
    { db, epoch: 21, command: first, notifier: slowNotifier });
  assert.equal(outer.status, "delivered"); // readback, not a second effect
  assert.equal(calls, 2);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_entitlements"), 1);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_coin_commerce_fulfillment_receipts"), 1);
  assert.equal(await count(db,
    "SELECT count(*) AS n FROM platform_coin_commerce_order_events WHERE event_type='fulfillment_delivered'"), 1);
});

test("notifier failure fails the command with a safe code and event, no receipt", async (t) => {
  const { env, db } = await setup(t);
  await quoteConfirmAndWait(env);
  const notifier = { notify: async () => { throw Object.assign(new Error("boom"), { code: "edge_down" }); } };
  const summary = await runSchedulerTickIsolated({ db, epoch: 21, notifier });
  assert.equal(summary.commandsFailed, 1);
  const command = await db.prepare(
    "SELECT status,safe_failure_code,lease_token_hash FROM platform_coin_commerce_fulfillment_commands").first();
  assert.equal(command.status, "failed");
  assert.equal(command.safe_failure_code, "fulfillment_handler_failed");
  assert.equal(command.lease_token_hash, null);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_coin_commerce_fulfillment_receipts"), 0);
  assert.equal(await count(db,
    "SELECT count(*) AS n FROM platform_coin_commerce_order_events WHERE event_type='fulfillment_failed'"), 1);
  // Entitlement was generated before notify; it is not silently revoked.
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_entitlements"), 1);
});

test("expired hold recovery releases lots and closes the order exactly once", async (t) => {
  const { db } = await setup(t);
  const past = new Date(Date.now() - 3_600_000).toISOString();
  const now = new Date().toISOString();
  await db.batch([
    db.prepare(`INSERT INTO platform_coin_commerce_quotes VALUES(
      'quote_expired_hold','acct','offerv1',0,30,0,'available',0,
      '[{"coinType":"paid_coins","amountUnits":30}]','{}','{}','consumed',?,?,?)`)
      .bind(past, now, past),
    db.prepare(`INSERT INTO platform_coin_holds VALUES(
      'hold_expired1','wallet','product_purchase','order_expired1',30,'active',?,?,?)`)
      .bind(past, past, past),
    db.prepare(`INSERT INTO platform_coin_commerce_orders VALUES(
      'order_expired1','acct','quote_expired_hold','offerv1','hold_expired1',30,
      '{"category":"data_pack","delivery":{"kind":"data_pack"},"offerVersionRef":"offerv1"}',
      '[{"coinType":"paid_coins","amountUnits":30}]','held',?,?,?)`)
      .bind(past, past, past),
    db.prepare(`INSERT INTO platform_coin_hold_allocations VALUES(
      'alloc_expired1','hold_expired1','paid',1,30,?)`).bind(past),
    db.prepare("UPDATE platform_coin_lots SET available_units=0,held_units=30 WHERE lot_ref='paid'"),
  ]);
  const summary = await runSchedulerTickIsolated({ db, epoch: 21 });
  assert.equal(summary.recoveredHolds, 1);
  const order = await db.prepare(
    "SELECT payment_status FROM platform_coin_commerce_orders WHERE order_ref='order_expired1'").first();
  assert.equal(order.payment_status, "cancelled");
  const hold = await db.prepare(
    "SELECT status FROM platform_coin_holds WHERE hold_ref='hold_expired1'").first();
  assert.equal(hold.status, "expired");
  const lot = await db.prepare(
    "SELECT available_units,held_units FROM platform_coin_lots WHERE lot_ref='paid'").first();
  assert.deepEqual([lot.available_units, lot.held_units], [30, 0]);
  const again = await runSchedulerTickIsolated({ db, epoch: 21 });
  assert.equal(again.recoveredHolds, 0);
  assert.equal(await count(db,
    "SELECT count(*) AS n FROM platform_coin_operation_receipts WHERE safe_result_code='hold_expired'"), 1);
});

test("no notifier: tick captures but never claims or fakes delivery; manual route is gated", async (t) => {
  const { env, db } = await setup(t);
  await quoteConfirmAndWait(env);
  const summary = await runSchedulerTickIsolated({ db, epoch: 21 });
  assert.equal(summary.capturesProcessed, 1);
  assert.equal(summary.fulfillmentSkippedNoNotifier, true);
  assert.equal(summary.commandsClaimed, 0);
  const command = await db.prepare(
    "SELECT status,attempt_count FROM platform_coin_commerce_fulfillment_commands").first();
  assert.deepEqual([command.status, command.attempt_count], ["pending", 0]);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_entitlements"), 0);

  const tickReq = (token) => new Request("https://worker.test/v1/internal/checkout/scheduler/tick", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "x-writer-epoch": "3" },
  });
  assert.equal((await handleSchedulerTick(tickReq("wrong"), env, options)).status, 401);
  const ok = await handleSchedulerTick(tickReq("synthetic-write-token"), env, options);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).scheduler.fulfillmentSkippedNoNotifier, true);
  const gated = await handleSchedulerTick(
    tickReq("synthetic-write-token"), { ...env, BUSINESS_WRITE_ISOLATION_MODE: undefined }, options);
  assert.equal(gated.status, 503);
});

test("isolation marker off: tick fails closed with zero writes", async (t) => {
  const { env, db } = await setup(t);
  await quoteConfirmAndWait(env);
  await db.prepare("UPDATE checkout_candidate_marker SET mode='off' WHERE singleton=1").run();
  await assert.rejects(
    runSchedulerTickIsolated({ db, epoch: 21, notifier: { notify: async () => ({ status: "applied" }) } }),
    /checkout_isolation_required/);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_coin_commerce_fulfillment_commands"), 0);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_entitlements"), 0);
  const order = await db.prepare("SELECT payment_status FROM platform_coin_commerce_orders").first();
  assert.equal(order.payment_status, "held");
});

test("subscription_plan command delivers monthly entitlement via effect notifier", async (t) => {
  const { env, db } = await setup(t);
  await quoteConfirmAndWait(env);
  const captureOnly = await runSchedulerTickIsolated({ db, epoch: 21 });
  assert.equal(captureOnly.capturesProcessed, 1);
  // Re-shape the captured command into a captured monthly plan order
  // (50 GB / 30 days), the production shape that stayed pending.
  await db.prepare(`UPDATE platform_coin_commerce_fulfillment_commands
    SET payload_json=?`).bind(JSON.stringify({
      offerVersionRef: "offerv2",
      delivery: { kind: "subscription_plan", durationDays: 30,
        monthlyTrafficGb: 50, trafficGb: null, neverExpires: false },
    })).run();
  const summary = await runSchedulerTickIsolated(
    { db, epoch: 21, notifier: entitlementEffectNotifier });
  assert.equal(summary.commandsClaimed, 1);
  assert.equal(summary.commandsDelivered, 1);
  const entitlement = await db.prepare("SELECT * FROM platform_entitlements").first();
  assert.equal(entitlement.plan, "offerv2");
  assert.equal(entitlement.status, "active");
  assert.equal(entitlement.traffic_limit_bytes, 50 * 1024 ** 3);
  const command = await db.prepare(
    "SELECT status FROM platform_coin_commerce_fulfillment_commands").first();
  assert.equal(command.status, "delivered");
});

test("monthly bought on annual queues behind it; promotion rebinds after annual ends", async (t) => {
  const { env, db } = await setup(t);
  const now = new Date();
  const annualUntil = new Date(now.getTime() + 200 * 86_400_000).toISOString();
  await db.batch([
    db.prepare(`INSERT INTO platform_entitlements
      (id,account_id,plan,status,valid_from,valid_until,max_artifacts,max_devices,
       traffic_limit_bytes,created_at,updated_at)
      VALUES('ent_annual','acct','offerv_plan_365d_200gb_monthly_v1','active',?,?,1,1,?, ?,?)`)
      .bind(now.toISOString(), annualUntil, 200 * 1024 ** 3, now.toISOString(), now.toISOString()),
    db.prepare(`CREATE TABLE subscription_tenants (
      id TEXT PRIMARY KEY, status TEXT NOT NULL, expires_at TEXT NOT NULL,
      updated_at TEXT NOT NULL)`),
    db.prepare(`CREATE TABLE platform_portal_access_requests (
      id TEXT PRIMARY KEY, portal_user_ref TEXT NOT NULL, status TEXT NOT NULL,
      entitlement_ref TEXT, tenant_id TEXT, valid_until TEXT, expires_at TEXT,
      updated_at TEXT NOT NULL)`),
    db.prepare(`CREATE TABLE platform_issuance_requests (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, entitlement_id TEXT NOT NULL,
      status TEXT NOT NULL, updated_at TEXT NOT NULL)`),
    db.prepare("INSERT INTO subscription_tenants VALUES('tenant1','active',?,?)")
      .bind(annualUntil, now.toISOString()),
    db.prepare(`INSERT INTO platform_portal_access_requests
      VALUES('req1','acct','delivered','ent_annual','tenant1',?,?,?)`)
      .bind(annualUntil, annualUntil, now.toISOString()),
    db.prepare("INSERT INTO platform_issuance_requests VALUES('iss1','acct','ent_annual','issued',?)")
      .bind(now.toISOString()),
    // Permanent data pack must not block the queue (valid_until 9999).
    db.prepare(`INSERT INTO platform_entitlements
      (id,account_id,plan,status,valid_from,valid_until,max_artifacts,max_devices,
       traffic_limit_bytes,created_at,updated_at)
      VALUES('ent_pack','acct','offerv_pack_10gb_v1','active',?,
       '9999-12-31T23:59:59.999Z',1,1,?, ?,?)`)
      .bind(now.toISOString(), 10 * 1024 ** 3, now.toISOString(), now.toISOString()),
    db.prepare(`CREATE TABLE platform_usage_rollups (
      edge_credential_ref TEXT PRIMARY KEY, account_id TEXT, entitlement_id TEXT,
      upload_bytes INTEGER, download_bytes INTEGER, total_bytes INTEGER,
      cycle_started_at TEXT, cycle_baseline_upload_bytes INTEGER,
      cycle_baseline_download_bytes INTEGER, cycle_baseline_total_bytes INTEGER,
      updated_at TEXT)`),
    db.prepare(`INSERT INTO platform_usage_rollups VALUES
      ('cred1','acct','ent_annual',100,200,300,?,0,0,0,?)`)
      .bind(now.toISOString(), now.toISOString()),
  ]);
  await quoteConfirmAndWait(env);
  await runSchedulerTickIsolated({ db, epoch: 21 });
  await db.prepare(`UPDATE platform_coin_commerce_fulfillment_commands
    SET payload_json=?`).bind(JSON.stringify({
      offerVersionRef: "offerv2",
      delivery: { kind: "subscription_plan", durationDays: 30,
        monthlyTrafficGb: 50, trafficGb: null, neverExpires: false },
    })).run();
  const summary = await runSchedulerTickIsolated(
    { db, epoch: 21, notifier: entitlementEffectNotifier });
  assert.equal(summary.commandsDelivered, 1);
  assert.equal(summary.entitlementsPromoted, 0);
  const monthly = await db.prepare(
    "SELECT * FROM platform_entitlements WHERE plan='offerv2'").first();
  assert.equal(monthly.valid_from, annualUntil);
  assert.equal(Date.parse(monthly.valid_until) - Date.parse(annualUntil), 30 * 86_400_000);
  const tenant = await db.prepare("SELECT expires_at FROM subscription_tenants").first();
  assert.equal(tenant.expires_at, monthly.valid_until);

  // Annual ends, queued monthly comes into window: tick rebinds.
  const past = new Date(Date.now() - 86_400_000).toISOString();
  const future = new Date(Date.now() + 29 * 86_400_000).toISOString();
  await db.batch([
    db.prepare("UPDATE platform_entitlements SET valid_until=? WHERE id='ent_annual'").bind(past),
    db.prepare("UPDATE platform_entitlements SET valid_from=?,valid_until=? WHERE id=?")
      .bind(past, future, monthly.id),
  ]);
  const promoted = await runSchedulerTickIsolated(
    { db, epoch: 21, notifier: entitlementEffectNotifier });
  assert.equal(promoted.entitlementsPromoted, 1);
  const req = await db.prepare(
    "SELECT entitlement_ref,valid_until FROM platform_portal_access_requests").first();
  assert.equal(req.entitlement_ref, monthly.id);
  const iss = await db.prepare(
    "SELECT entitlement_id FROM platform_issuance_requests").first();
  assert.equal(iss.entitlement_id, monthly.id);
  const rollup = await db.prepare("SELECT * FROM platform_usage_rollups").first();
  assert.equal(rollup.entitlement_id, monthly.id);
  assert.equal(rollup.cycle_baseline_total_bytes, 300);
  const again = await runSchedulerTickIsolated(
    { db, epoch: 21, notifier: entitlementEffectNotifier });
  assert.equal(again.entitlementsPromoted, 0);
});
