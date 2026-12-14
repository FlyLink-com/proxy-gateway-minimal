// Giftcard mall purchase (2026-12-14): paid-coins-only debit,
// issuance, buyer-cannot-claim, my-gifts, link reissue. Synthetic
// Miniflare D1 with real migrations; no real account is charged.
import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { createWorker } from "./helpers.mjs";
import {
  handlePurchaseGiftcard, handleMyGifts, handleReissueGiftcard,
  handleRedeemGiftcard, handlePreviewGiftcard, isGiftcardPath,
} from "../src/giftcard-routes.mjs";

globalThis.crypto ??= webcrypto;
const NOW_MS = Date.UTC(2026, 11, 14, 12, 0, 0);
const DAY_MS = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
let mf; let db; let env;
const as = (id) => ({
  nowMs: NOW_MS,
  authenticator: async () => ({ account: { id } }),
});
function req(path, { method = "POST", body, key } = {}) {
  const headers = { "content-type": "application/json" };
  if (key) headers["idempotency-key"] = key;
  return new Request(`https://worker.test${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function call(handler, request, options, ref) {
  const res = await handler(request, env, options, ref);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* noop */ }
  return { status: res.status, json, text };
}
async function seedAccount(id, lots) {
  const old = iso(NOW_MS - 30 * DAY_MS);
  await db.prepare(
    `INSERT INTO platform_accounts(id,owner_ref,status,created_at,updated_at,metadata_json)
     VALUES(?,?,'active',?,?,'{}')`).bind(id, `owner-${id}`, old, old).run();
  await db.prepare(
    `INSERT INTO platform_coin_wallets(wallet_ref,account_id,status,version,created_at,updated_at)
     VALUES(?,?,'active',0,?,?)`).bind(`wallet-${id}`, id, old, old).run();
  for (const [i, lot] of lots.entries()) {
    await db.prepare(
      `INSERT INTO platform_coin_operation_receipts(operation_ref,wallet_ref,actor_scope,
          operation_type,idempotency_key_digest,request_digest,status,
          previous_wallet_version,resulting_wallet_version,resulting_wallet_status,
          result_ref,safe_result_code,created_at,completed_at)
        VALUES(?,?,'seed','seed',?,?,'succeeded',0,0,'active',?,'seeded',?,?)`,
    ).bind(`seedop-${id}-${i}`, `wallet-${id}`, `d-${id}-${i}`, `r-${id}-${i}`,
      `lot-${id}-${i}`, old, old).run();
    await db.batch([db.prepare(
      `INSERT INTO platform_coin_credit_origins(credit_origin_ref,wallet_ref,coin_type,
          source_type,source_ref,source_digest,operation_ref,lot_ref,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`,
    ).bind(`origin-${id}-${i}`, `wallet-${id}`, lot.type, lot.source,
      `src-${id}-${i}`, `dig-${id}-${i}`, `seedop-${id}-${i}`, `lot-${id}-${i}`, old),
    db.prepare(
      `INSERT INTO platform_coin_lots(lot_ref,wallet_ref,coin_type,credit_origin_ref,
          issued_units,pending_units,available_units,held_units,consumed_units,
          reversed_units,expired_units,source_type,source_ref,policy_ref,
          policy_version,expires_at,created_at,updated_at)
        VALUES(?,?,?,?,?,0,?,0,0,0,0,?,?,?, ?,?,?,?)`,
    ).bind(`lot-${id}-${i}`, `wallet-${id}`, lot.type, `origin-${id}-${i}`,
      lot.units, lot.units, lot.source, `src-${id}-${i}`,
      lot.type === "reward_coins" ? "policy-1" : null,
      lot.type === "reward_coins" ? 1 : null,
      lot.type === "bonus_coins" ? iso(NOW_MS + 7 * DAY_MS) : null,
      old, old)]);
  }
}

test.before(async () => {
  const worker = await createWorker({ seed: false });
  mf = worker.mf; db = worker.db;
  env = { CONTROL_DB: db, BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only" };
  await db.prepare(
    `INSERT INTO platform_writer_authority_global(singleton,authority,phase,epoch,changed_at,receipt_ref)
     VALUES(1,'D1','D1_ACTIVE',21,'2026-12-10T00:00:00.000Z','synth-21')`).run();
  await db.prepare(
    "INSERT OR REPLACE INTO checkout_candidate_marker VALUES(1,'synthetic_only')").run();
  await db.prepare(
    `INSERT INTO platform_coin_commerce_offer_versions VALUES(
      'offerv_plan_30d_50gb_monthly_v1','offer_plan_30d_50gb_monthly',1,'published',
      'plan','50 GB 月度套餐','50GB monthly','s','s','["n"]','["n"]',20,'CNY',2000,
      '["bonus_coins","paid_coins","reward_coins"]','subscription_plan',30,50,NULL,0,0,?,?,NULL)`,
  ).bind(iso(NOW_MS - DAY_MS), iso(NOW_MS - DAY_MS)).run();
  await db.prepare(
    `INSERT INTO platform_edge_registered_nodes(node_ref,provider_ref,region_ref,role_ref,
        channel_refs_json,image_manifest_ref,release_ref,lifecycle,status,
        first_boot_packet_ref,registered_at,updated_at,metadata_json)
      VALUES('node-auto','p','us','edge','[]','img','rel','live','active','boot',?,?,?)`,
  ).bind(iso(NOW_MS - DAY_MS), iso(NOW_MS - DAY_MS),
    JSON.stringify({ autoIssuance: true })).run();
  // Buyer: 15 paid + 100 gift bonus + 50 reward. Price is 20 paid.
  await seedAccount("acct-buyer", [
    { type: "paid_coins", units: 15, source: "recharge" },
    { type: "bonus_coins", units: 100, source: "giftcard_coins_grant" },
    { type: "reward_coins", units: 50, source: "referral" },
  ]);
  await seedAccount("acct-rich", [
    { type: "paid_coins", units: 100, source: "recharge" },
    { type: "bonus_coins", units: 100, source: "giftcard_coins_grant" },
  ]);
  await seedAccount("acct-friend", []);
});
test.after(async () => { if (mf) await mf.dispose(); });

const buy = (id, key, body = { offerRef: "offer_plan_30d_50gb_monthly", themeId: "black-gold" }) =>
  call(handlePurchaseGiftcard, req("/v1/me/giftcard/purchase", { body, key }), as(id));

test("routes mounted", () => {
  assert.equal(isGiftcardPath("/v1/me/giftcard/purchase"), true);
  assert.equal(isGiftcardPath("/v1/me/giftcard/my-gifts"), true);
  assert.equal(isGiftcardPath(`/v1/me/giftcard/my-gifts/gfp_${"a".repeat(32)}/reissue`), true);
});

test("gift/reward coins cannot fund purchase (anti-loop)", async () => {
  const res = await buy("acct-buyer", "buy-key-0001");
  assert.equal(res.status, 402, res.text);
  assert.equal(res.json.error.code, "insufficient_paid_coins");
  const row = await db.prepare(
    "SELECT count(*) AS n FROM platform_giftcard_purchases").first();
  assert.equal(row.n, 0);
});

let purchase;
test("purchase debits paid coins only and issues a claimable card", async () => {
  const res = await buy("acct-rich", "buy-key-0002");
  assert.equal(res.status, 201, res.text);
  purchase = res.json.purchase;
  assert.equal(purchase.priceCoins, 20);
  assert.match(purchase.code, /^[A-Za-z0-9_-]{32}$/);
  const lots = await db.prepare(
    `SELECT coin_type,available_units,consumed_units FROM platform_coin_lots
      WHERE wallet_ref='wallet-acct-rich' ORDER BY coin_type`).all();
  assert.deepEqual(lots.results, [
    { coin_type: "bonus_coins", available_units: 100, consumed_units: 0 },
    { coin_type: "paid_coins", available_units: 80, consumed_units: 20 },
  ]);
  const ledger = await db.prepare(
    `SELECT operation,amount_units FROM platform_coin_ledger_entries
      WHERE wallet_ref='wallet-acct-rich'`).all();
  assert.deepEqual(ledger.results,
    [{ operation: "giftcard_purchase_debit", amount_units: 20 }]);
  const preview = await call(handlePreviewGiftcard,
    req("/v1/giftcard/preview", { body: { code: purchase.code } }), as("acct-friend"));
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.json.preview.themeId, "black-gold");
});

test("replay rotates code, never double-debits", async () => {
  const res = await buy("acct-rich", "buy-key-0002");
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.purchase.replayed, true);
  assert.notEqual(res.json.purchase.code, purchase.code);
  const oldPreview = await call(handlePreviewGiftcard,
    req("/v1/giftcard/preview", { body: { code: purchase.code } }), as("acct-friend"));
  assert.equal(oldPreview.status, 400);
  purchase = res.json.purchase;
  const wallet = await db.prepare(
    "SELECT version FROM platform_coin_wallets WHERE account_id='acct-rich'").first();
  assert.equal(wallet.version, 1);
});

test("buyer cannot claim own card; friend can", async () => {
  const own = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", { body: { code: purchase.code } }), as("acct-rich"));
  assert.equal(own.status, 400, own.text);
  const friend = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", { body: { code: purchase.code } }), as("acct-friend"));
  assert.ok([200, 202].includes(friend.status), friend.text);
});

test("my-gifts lists purchase with claimed status", async () => {
  const res = await call(handleMyGifts,
    req("/v1/me/giftcard/my-gifts", { method: "GET" }), as("acct-rich"));
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.stats.sent, 1);
  assert.equal(res.json.stats.claimed, 1);
  assert.equal(res.json.items[0].status, "claimed");
  assert.ok(!res.text.includes(purchase.code));
});

test("reissue rotates unclaimed card; claimed card refused", async () => {
  const second = await buy("acct-rich", "buy-key-0003");
  assert.equal(second.status, 201, second.text);
  const re = await call(handleReissueGiftcard,
    req(`/v1/me/giftcard/my-gifts/${second.json.purchase.purchaseRef}/reissue`, { body: {} }),
    as("acct-rich"), second.json.purchase.purchaseRef);
  assert.equal(re.status, 200, re.text);
  assert.notEqual(re.json.purchase.code, second.json.purchase.code);
  const claimed = await call(handleReissueGiftcard,
    req(`/v1/me/giftcard/my-gifts/${purchase.purchaseRef}/reissue`, { body: {} }),
    as("acct-rich"), purchase.purchaseRef);
  assert.equal(claimed.status, 409);
  const stranger = await call(handleReissueGiftcard,
    req(`/v1/me/giftcard/my-gifts/${second.json.purchase.purchaseRef}/reissue`, { body: {} }),
    as("acct-friend"), second.json.purchase.purchaseRef);
  assert.equal(stranger.status, 409);
});
