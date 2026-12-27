// Admin site-wide recharge ledger (/api/admin/recharge-ledger/*)
// against a real Miniflare D1 with minimal fixture tables carrying
// exactly the columns the routes read. Session is injected
// (sessionValidator) through handleAdminBackend, so dispatch +
// actor plumbing are covered, not just the module. Read-only: no
// writes, no deployment, no real payment.
import assert from "node:assert/strict";
import test from "node:test";
import { Miniflare } from "miniflare";
import { handleAdminBackend } from "../src/admin-backend-routes.mjs";

const NOW = Date.parse("2026-12-27T12:00:00.000Z");

const DDL = [
  `CREATE TABLE platform_accounts (
     id TEXT PRIMARY KEY, owner_ref TEXT, status TEXT,
     created_at TEXT, updated_at TEXT, metadata_json TEXT)`,
  `CREATE TABLE platform_payment_orders (
     payment_order_ref TEXT PRIMARY KEY, account_id TEXT NOT NULL,
     expected_paid_coin_units INTEGER NOT NULL, amount_minor INTEGER NOT NULL,
     currency TEXT NOT NULL, currency_exponent INTEGER NOT NULL,
     payment_method TEXT NOT NULL, status TEXT NOT NULL,
     latest_receipt_ref TEXT, wallet_operation_ref TEXT, wallet_lot_ref TEXT,
     provider_order_ref TEXT, expires_at TEXT NOT NULL,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE platform_payment_receipts (
     receipt_ref TEXT PRIMARY KEY, payment_order_ref TEXT NOT NULL,
     canonical_state TEXT NOT NULL, accepted_at TEXT NOT NULL)`,
  `CREATE TABLE platform_coin_wallets (
     wallet_ref TEXT PRIMARY KEY, account_id TEXT NOT NULL,
     status TEXT NOT NULL, version INTEGER NOT NULL)`,
  `CREATE TABLE platform_coin_lots (
     lot_ref TEXT PRIMARY KEY, wallet_ref TEXT NOT NULL, coin_type TEXT,
     available_units INTEGER NOT NULL DEFAULT 0,
     pending_units INTEGER NOT NULL DEFAULT 0,
     held_units INTEGER NOT NULL DEFAULT 0, expires_at TEXT)`,
  `CREATE TABLE platform_coin_ledger_entries (
     entry_ref TEXT PRIMARY KEY, wallet_ref TEXT, lot_ref TEXT,
     operation TEXT, amount_units INTEGER, occurred_at TEXT)`,
];

// Scenario: acct-a paid via a credited alipay sibling (ord-sibling,
// ¥30/30 Coins) while the original aggregate order (ord-original,
// same amount) stayed unpaid and expired — revenue must count ¥30
// once. acct-b: credited wechat ¥50, a pending wechat ¥30, a
// reconciliation_required alipay ¥20, a failed ¥10. acct-a balance:
// paid 25 available + bonus 10 unexpired + bonus 7 expired +
// reward 5, held/pending on the paid lot excluded => 40 spendable.
const SEED = [
  `INSERT INTO platform_accounts VALUES
     ('acct-a','owner-a','active','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z',
      '{"loginRef":"alice@example.com"}'),
     ('acct-b','owner-b','active','2026-12-02T00:00:00.000Z','2026-12-02T00:00:00.000Z',
      '{"loginRef":"bob@test.cn"}')`,
  `INSERT INTO platform_payment_orders VALUES
     ('ord-original','acct-a',30,3000,'CNY',2,'alipay','expired',
      NULL,NULL,NULL,NULL,'2026-12-20T10:30:00.000Z',
      '2026-12-20T10:00:00.000Z','2026-12-20T11:00:00.000Z'),
     ('ord-sibling','acct-a',30,3000,'CNY',2,'alipay','credited',
      'rcpt-1','op-1','lot-a-paid','xsd-order-1','2026-12-20T10:35:00.000Z',
      '2026-12-20T10:05:00.000Z','2026-12-20T10:06:00.000Z'),
     ('ord-wechat-ok','acct-b',50,5000,'CNY',2,'wechat_pay','credited',
      'rcpt-2','op-2','lot-b-paid','xsd-order-2','2026-12-21T09:30:00.000Z',
      '2026-12-21T09:00:00.000Z','2026-12-21T09:02:00.000Z'),
     ('ord-pending','acct-b',30,3000,'CNY',2,'wechat_pay','pending',
      NULL,NULL,NULL,NULL,'2026-12-26T09:30:00.000Z',
      '2026-12-26T09:00:00.000Z','2026-12-26T09:00:00.000Z'),
     ('ord-recon','acct-b',20,2000,'CNY',2,'alipay','reconciliation_required',
      NULL,NULL,NULL,'xsd-order-3','2026-12-25T09:30:00.000Z',
      '2026-12-25T09:00:00.000Z','2026-12-25T09:10:00.000Z'),
     ('ord-failed','acct-b',10,1000,'CNY',2,'alipay','failed_no_charge',
      NULL,NULL,NULL,NULL,'2026-12-24T09:30:00.000Z',
      '2026-12-24T09:00:00.000Z','2026-12-24T09:05:00.000Z'),
     ('ord-old','acct-a',30,3000,'CNY',2,'alipay','credited',
      'rcpt-0','op-0','lot-a-old','xsd-order-0','2026-10-01T10:30:00.000Z',
      '2026-10-01T10:00:00.000Z','2026-10-01T10:01:00.000Z')`,
  // ord-sibling also has an earlier non-success receipt; paidAt must
  // be the payment_succeeded one, never updated_at.
  `INSERT INTO platform_payment_receipts VALUES
     ('rcpt-0','ord-old','payment_succeeded','2026-10-01T10:01:00.000Z'),
     ('rcpt-x','ord-sibling','pending','2026-12-20T10:05:30.000Z'),
     ('rcpt-1','ord-sibling','payment_succeeded','2026-12-20T10:05:45.000Z'),
     ('rcpt-2','ord-wechat-ok','payment_succeeded','2026-12-21T09:01:30.000Z')`,
  `INSERT INTO platform_coin_wallets VALUES
     ('wallet-a','acct-a','active',5), ('wallet-b','acct-b','active',3)`,
  `INSERT INTO platform_coin_lots VALUES
     ('lot-a-paid','wallet-a','paid_coins',25,4,3,NULL),
     ('lot-a-bonus','wallet-a','bonus_coins',10,0,0,'2027-06-01T00:00:00.000Z'),
     ('lot-a-bonus-exp','wallet-a','bonus_coins',7,0,0,'2026-12-01T00:00:00.000Z'),
     ('lot-a-reward','wallet-a','reward_coins',5,0,0,NULL),
     ('lot-b-paid','wallet-b','paid_coins',50,0,0,NULL)`,
  `INSERT INTO platform_coin_ledger_entries VALUES
     ('entry-0','wallet-a','lot-a-old','credit',30,'2026-10-01T10:01:05.000Z'),
     ('entry-1','wallet-a','lot-a-paid','credit',30,'2026-12-20T10:05:50.000Z'),
     ('entry-2','wallet-b','lot-b-paid','credit',50,'2026-12-21T09:01:35.000Z'),
     ('entry-3','wallet-a','lot-a-paid','held_to_consumed',5,'2026-12-22T00:00:00.000Z')`,
];

async function setup(extraSeed = []) {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: ["CONTROL_DB"],
  });
  const db = await mf.getD1Database("CONTROL_DB");
  await db.batch([...DDL, ...SEED, ...extraSeed].map((s) => db.prepare(s)));
  const env = { CONTROL_DB: db };
  const call = async (path, actor) => {
    const response = await handleAdminBackend(
      new Request(`https://admin.test${path}`),
      env,
      { now: NOW, sessionValidator: async () => ({ actor }) },
    );
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* CSV */ }
    return { status: response.status, headers: response.headers, body, text };
  };
  return { mf, db, call };
}

const ADMIN = {
  subject: "admin-1", accountRef: "acct-admin", scopes: ["wallet.write"],
  supportRole: "admin",
  authTime: Math.floor(NOW / 1000) - 60, expiresAt: Math.floor(NOW / 1000) + 3600,
};
const SUPPORT = { ...ADMIN, subject: "support-1", scopes: [], supportRole: "support_agent" };
const RANGE = "from=2026-12-01T00:00:00.000Z&to=2027-01-01T00:00:00.000Z";
const LIST = `/api/admin/recharge-ledger/orders?${RANGE}`;

test("list: rows, time口径, masked email, balance口径, sibling nulls", async (t) => {
  const { mf, call } = await setup();
  t.after(() => mf.dispose());
  const res = await call(LIST, ADMIN);
  assert.equal(res.status, 200);
  assert.equal(res.body.schemaVersion, "admin-recharge-ledger/v1");
  // Default order: created_at DESC; ord-old is outside the range.
  assert.deepEqual(res.body.items.map((i) => i.orderId), [
    "ord-pending", "ord-recon", "ord-failed",
    "ord-wechat-ok", "ord-sibling", "ord-original",
  ]);
  const sibling = res.body.items.find((i) => i.orderId === "ord-sibling");
  assert.equal(sibling.accountId, "acct-a");
  assert.equal(sibling.email, "al***@example.com");
  assert.equal(sibling.amountCny, "30.00");
  assert.equal(sibling.amountMinor, 3000);
  assert.equal(sibling.expectedCoins, 30);
  assert.equal(sibling.creditedCoins, 30);
  assert.equal(sibling.paymentMethod, "alipay");
  assert.equal(sibling.status, "credited");
  assert.equal(sibling.createdAt, "2026-12-20T10:05:00.000Z");
  assert.equal(sibling.paidAt, "2026-12-20T10:05:45.000Z");
  assert.equal(sibling.creditedAt, "2026-12-20T10:05:50.000Z");
  assert.equal(sibling.currentBalanceCoins, 40);
  assert.equal(sibling.providerOrderRef, "xsd-order-1");
  assert.equal(sibling.siblingGroupId, null);
  assert.equal(sibling.isSiblingRetry, null);
  const pending = res.body.items.find((i) => i.orderId === "ord-pending");
  assert.equal(pending.paidAt, null);
  assert.equal(pending.creditedAt, null);
  assert.equal(pending.creditedCoins, null);
  assert.equal(pending.currentBalanceCoins, 50);
  assert.ok(!JSON.stringify(res.body).includes("alice@example.com"));
});

test("summary: credited-only revenue, sibling not double-counted, channels, buckets", async (t) => {
  const { mf, call } = await setup();
  t.after(() => mf.dispose());
  const res = await call(LIST, ADMIN);
  const s = res.body.summary;
  assert.equal(s.totalCount, 6);
  assert.equal(s.creditedCount, 2);
  // ¥30 sibling + ¥50 wechat; expired original ¥30 not counted.
  assert.equal(s.creditedAmountCny, "80.00");
  assert.equal(s.creditedAmountMinor, 8000);
  assert.deepEqual(s.byPaymentMethod.wechat_pay, {
    creditedCount: 1, creditedAmountCny: "50.00", creditedAmountMinor: 5000,
  });
  assert.deepEqual(s.byPaymentMethod.alipay, {
    creditedCount: 1, creditedAmountCny: "30.00", creditedAmountMinor: 3000,
  });
  assert.equal(s.pendingPaymentCount, 1);
  assert.equal(s.paymentVerifiedCount, 0);
  assert.equal(s.failedCount, 1);
  assert.equal(s.expiredCount, 1);
  assert.equal(s.reconciliationRequiredCount, 1);
});

test("filters: status list, method, q by email/order/account, amount range, date range", async (t) => {
  const { mf, call } = await setup();
  t.after(() => mf.dispose());
  const byStatus = await call(`${LIST}&status=credited,pending`, ADMIN);
  assert.deepEqual(byStatus.body.items.map((i) => i.orderId),
    ["ord-pending", "ord-wechat-ok", "ord-sibling"]);
  assert.equal(byStatus.body.summary.totalCount, 3);
  const byMethod = await call(`${LIST}&paymentMethod=wechat_pay`, ADMIN);
  assert.deepEqual(byMethod.body.items.map((i) => i.orderId),
    ["ord-pending", "ord-wechat-ok"]);
  const byEmail = await call(`${LIST}&q=ALICE@EXAMPLE`, ADMIN);
  assert.deepEqual(byEmail.body.items.map((i) => i.orderId),
    ["ord-sibling", "ord-original"]);
  const byOrder = await call(`${LIST}&q=ord-recon`, ADMIN);
  assert.deepEqual(byOrder.body.items.map((i) => i.orderId), ["ord-recon"]);
  const byAccount = await call(`${LIST}&q=acct-b`, ADMIN);
  assert.equal(byAccount.body.summary.totalCount, 4);
  const byAmount = await call(`${LIST}&amountMinCny=25&amountMaxCny=30.00`, ADMIN);
  assert.deepEqual(byAmount.body.items.map((i) => i.orderId),
    ["ord-pending", "ord-sibling", "ord-original"]);
  const wide = await call(
    "/api/admin/recharge-ledger/orders?from=2026-09-01T00:00:00.000Z&to=2027-01-01T00:00:00.000Z",
    ADMIN,
  );
  assert.equal(wide.body.summary.totalCount, 7);
  assert.equal(wide.body.summary.creditedAmountCny, "110.00");
  for (const bad of [
    `${LIST}&status=nope`, `${LIST}&paymentMethod=card`,
    `${LIST}&amountMinCny=30&amountMaxCny=10`, `${LIST}&amountMinCny=1.234`,
    `${LIST}&limit=101`, `${LIST}&cursor=garbage!!`,
    "/api/admin/recharge-ledger/orders?from=2026-12-01T00:00:00.000Z",
    "/api/admin/recharge-ledger/orders?from=2025-01-01T00:00:00.000Z&to=2027-01-01T00:00:00.000Z",
    `${LIST}&unknown=1`,
  ]) {
    const res = await call(bad, ADMIN);
    assert.equal(res.status, 400, bad);
    assert.equal(res.body.error, "invalid_query", bad);
  }
});

test("pagination: cursor walks all rows once, no 100-row error", async (t) => {
  const { mf, call } = await setup();
  t.after(() => mf.dispose());
  const seen = [];
  let cursor = null;
  for (let page = 0; page < 5; page += 1) {
    const res = await call(
      `${LIST}&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      ADMIN,
    );
    assert.equal(res.status, 200);
    seen.push(...res.body.items.map((i) => i.orderId));
    cursor = res.body.nextCursor;
    if (!cursor) break;
  }
  assert.equal(cursor, null);
  assert.deepEqual(seen, [
    "ord-pending", "ord-recon", "ord-failed",
    "ord-wechat-ok", "ord-sibling", "ord-original",
  ]);
});

test("permissions: support_agent reads masked list, export forbidden; admin exports CSV", async (t) => {
  const { mf, call } = await setup();
  t.after(() => mf.dispose());
  const list = await call(LIST, SUPPORT);
  assert.equal(list.status, 200);
  assert.equal(
    list.body.items.find((i) => i.orderId === "ord-sibling").email,
    "al***@example.com",
  );
  const denied = await call(
    `/api/admin/recharge-ledger/orders/export.csv?${RANGE}`, SUPPORT,
  );
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, "recharge_export_forbidden");
  const csv = await call(
    `/api/admin/recharge-ledger/orders/export.csv?${RANGE}&status=credited`,
    ADMIN,
  );
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get("content-type"), /text\/csv/);
  assert.match(csv.headers.get("content-disposition"), /recharge-ledger-20261227\.csv/);
  const lines = csv.text.replace(/^\uFEFF/, "").trim().split("\r\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^order_id,account_id,email_masked,amount_cny,/);
  assert.ok(lines.some((l) => l.startsWith("ord-sibling,acct-a,al***@example.com,30.00,")));
  assert.ok(!csv.text.includes("alice@example.com"));
  const unknown = await call("/api/admin/recharge-ledger/nope", ADMIN);
  assert.equal(unknown.status, 404);
});

test("export cap: >5000 rows is 413 export_too_large, narrowed filter succeeds", async (t) => {
  const bulk = [];
  for (let i = 0; i < 5001; i += 1) {
    bulk.push(`('bulk-${i}','acct-b',10,1000,'CNY',2,'alipay','pending',
      NULL,NULL,NULL,NULL,'2026-12-15T01:00:00.000Z',
      '2026-12-15T00:00:00.000Z','2026-12-15T00:00:00.000Z')`);
  }
  const { mf, call } = await setup([
    `INSERT INTO platform_payment_orders VALUES ${bulk.join(",")}`,
  ]);
  t.after(() => mf.dispose());
  const tooBig = await call(
    `/api/admin/recharge-ledger/orders/export.csv?${RANGE}`, ADMIN,
  );
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.body.error, "export_too_large");
  const narrowed = await call(
    `/api/admin/recharge-ledger/orders/export.csv?${RANGE}&status=credited`,
    ADMIN,
  );
  assert.equal(narrowed.status, 200);
  // List still pages fine over the bulk set.
  const list = await call(`${LIST}&limit=5`, ADMIN);
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 5);
  assert.ok(list.body.nextCursor);
  assert.equal(list.body.summary.totalCount, 5007);
});
