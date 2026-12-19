// AI support assistant tests (2026-12-14). Synthetic data only:
// Miniflare D1 + self-signed Cognito test tokens + Fake Provider.
// No model service, no production switch, no real tickets/orders.

import test from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, webcrypto } from "node:crypto";
import { createWorker } from "./helpers.mjs";
import { handleSupportAssistantRespond } from "../src/support-assistant/routes.mjs";
import { createFakeProvider } from "../src/support-assistant/provider.mjs";
import { createAssistantRateLimiter } from "../src/support-assistant/rate-limit.mjs";
import { createD1AssistantBudget } from "../src/support-assistant/usage.mjs";
import { redactSensitive } from "../src/support-assistant/context.mjs";
import {
  resolveRelayMoneyRoute,
  relayForwardHeaders,
} from "../src/relay-money-entry.mjs";
import { resetCognitoJwksCacheForTests } from "../src/cognito-verifier.mjs";

globalThis.crypto ??= webcrypto;

const NOW_S = 1796700000;
const NOW_MS = NOW_S * 1000;
const PORTAL_ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_PortalPool";
const USER_SUB = "11111111-2222-3333-4444-555555555555";
const USER2_SUB = "22222222-3333-4444-5555-666666666666";
const UNBOUND_SUB = "ffffffff-0000-1111-2222-333333333333";
const NOW_ISO = "2026-12-14T00:00:00.000Z";

const b64 = (x) => Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64url");
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "portal-key", kty: "RSA", use: "sig", alg: "RS256" };
function portalToken(sub) {
  const h = b64({ alg: "RS256", kid: "portal-key", typ: "JWT" });
  const p = b64({
    sub, iss: PORTAL_ISSUER, client_id: "test-portal-client", token_use: "access",
    scope: "openid profile", auth_time: NOW_S - 60, iat: NOW_S - 60, exp: NOW_S + 3600,
    username: sub,
  });
  const sign = createSign("RSA-SHA256");
  sign.update(`${h}.${p}`);
  return `${h}.${p}.${sign.sign(privateKey).toString("base64url")}`;
}
const fixtureFetch = async () => new Response(
  JSON.stringify({ keys: [jwk] }),
  { headers: { "content-type": "application/json" } },
);

let mf;
let db;
let baseEnv;

function envWith(overrides = {}) {
  return {
    ...baseEnv,
    PORTAL_SUPPORT_ASSISTANT_ENABLED: "true",
    ...overrides,
  };
}
function req(body, { jwt = portalToken(USER_SUB), method = "POST", path = "/v1/me/support-assistant/respond", signal } = {}) {
  const headers = { "content-type": "application/json" };
  if (jwt) headers.authorization = `Bearer ${jwt}`;
  return new Request(`https://worker.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
}
const ask = (text) => ({ messages: [{ role: "user", text }] });
async function call(body, { env = envWith(), provider, ...rest } = {}) {
  const res = await handleSupportAssistantRespond(req(body, rest), env, {
    fetcher: fixtureFetch,
    nowSeconds: NOW_S,
    nowMs: NOW_MS,
    provider,
    rateLimiter: rest.rateLimiter ?? createAssistantRateLimiter(),
    providerTimeoutMs: rest.providerTimeoutMs,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* SSE */ }
  return { status: res.status, json, text, headers: res.headers };
}
function sseEvents(text) {
  return text.split("\n\n").filter(Boolean).map((block) => {
    const event = /^event: (.+)$/m.exec(block)?.[1];
    const data = JSON.parse(/^data: (.+)$/m.exec(block)[1]);
    return { event, data };
  });
}

test.before(async () => {
  resetCognitoJwksCacheForTests();
  const worker = await createWorker({ seed: false });
  mf = worker.mf;
  db = worker.db;
  baseEnv = {
    CONTROL_DB: db,
    COGNITO_PORTAL_ISSUER: PORTAL_ISSUER,
    COGNITO_PORTAL_CLIENT_IDS: "test-portal-client",
  };
  for (const [id, sub] of [["acct-ai-user-1", USER_SUB], ["acct-ai-user-2", USER2_SUB]]) {
    await db.prepare(
      "INSERT INTO platform_accounts (id, owner_ref, status, created_at, updated_at, metadata_json) " +
        "VALUES (?, ?, 'active', ?, ?, '{}')",
    ).bind(id, `owner-${id}`, NOW_ISO, NOW_ISO).run();
    await db.prepare(
      "INSERT INTO platform_identity_bindings " +
        "(id, account_id, issuer_ref, subject_ref, status, created_at_ms, updated_at_ms, revoked_at_ms) " +
        "VALUES (?, ?, 'cognito-portal', ?, 'active', ?, ?, NULL)",
    ).bind(`bind-${id}`, id, sub, NOW_MS, NOW_MS).run();
  }
  // Own + other account orders (synthetic), full FK graph.
  for (const [wallet, account] of [["wallet_ai_1", "acct-ai-user-1"], ["wallet_ai_2", "acct-ai-user-2"]]) {
    await db.prepare(
      "INSERT INTO platform_coin_wallets VALUES (?, ?, 'active', 1, ?, ?)",
    ).bind(wallet, account, NOW_ISO, NOW_ISO).run();
  }
  for (const [orderRef, account, wallet, amount] of [
    ["order_ai_own", "acct-ai-user-1", "wallet_ai_1", 300],
    ["order_ai_other", "acct-ai-user-2", "wallet_ai_2", 999],
  ]) {
    await db.batch([
      db.prepare(
        "INSERT INTO platform_coin_commerce_offer_versions " +
          "(offer_version_ref,offer_ref,version,status,category,title_zh,title_en,summary_zh,summary_en," +
          "important_notices_zh_json,important_notices_en_json,base_coin_units,reference_currency," +
          "reference_amount_minor,accepted_coin_types_json,delivery_kind,traffic_gb,never_expires,created_at,published_at) " +
          "VALUES (?, ?, 1, 'published', 'data_pack', 'pack', 'pack', 'pack', 'pack', " +
          "'[\"notice\"]', '[\"notice\"]', 10, 'CNY', 10, '[\"paid_coins\"]', 'data_pack', 1, 1, ?, ?)",
      ).bind(`offerv-${orderRef}`, `offer-${orderRef}`, NOW_ISO, NOW_ISO),
      db.prepare(
        "INSERT INTO platform_coin_commerce_quotes " +
          "(quote_ref,account_id,offer_version_ref,wallet_version,amount_units,applied_discount_basis_points," +
          "purchase_availability,shortfall_units,allocation_json,before_balance_json,after_balance_json," +
          "status,created_at,expires_at) " +
          "VALUES (?, ?, ?, 0, ?, 0, 'available', 0, '[]', '{}', '{}', 'active', ?, ?)",
      ).bind(`quote-${orderRef}`, account, `offerv-${orderRef}`, amount, NOW_ISO, NOW_ISO),
      db.prepare(
        "INSERT INTO platform_coin_holds " +
          "(hold_ref, wallet_ref, purpose, purpose_ref, amount_units, status, expires_at, created_at, updated_at) " +
          "VALUES (?, ?, 'product_purchase', ?, ?, 'captured', ?, ?, ?)",
      ).bind(`hold-${orderRef}`, wallet, orderRef, amount, NOW_ISO, NOW_ISO, NOW_ISO),
      db.prepare(
        "INSERT INTO platform_coin_commerce_orders " +
          "(order_ref, account_id, quote_ref, offer_version_ref, hold_ref, amount_units, " +
          "offer_snapshot_json, allocation_snapshot_json, payment_status, cancel_until, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, '{}', '[]', 'captured', ?, ?, ?)",
      ).bind(orderRef, account, `quote-${orderRef}`, `offerv-${orderRef}`, `hold-${orderRef}`, amount, NOW_ISO, NOW_ISO, NOW_ISO),
    ]);
  }
  await db.prepare(
    `INSERT INTO platform_payment_orders(payment_order_ref,account_id,offer_ref,
      create_idempotency_key_digest,create_request_digest,quote_version,
      expected_paid_coin_units,amount_minor,currency,currency_exponent,quote_digest,
      adapter_key,payment_method,merchant_binding_ref,status,expires_at,created_at,updated_at)
     VALUES('pay_ai_own','acct-ai-user-1','recharge100',?,?,1,100,1000,'CNY',2,?,
      'xsd_v1','alipay','xsd_production_primary','pending',?,?,?)`,
  ).bind("a".repeat(64), "b".repeat(64), "c".repeat(64), NOW_ISO, NOW_ISO, NOW_ISO).run();
  // Lot + ledger for user 1 (wallet seeded above).
  await db.prepare(
    `INSERT INTO platform_coin_operation_receipts(operation_ref,wallet_ref,actor_scope,
      operation_type,idempotency_key_digest,request_digest,status,previous_wallet_version,
      resulting_wallet_version,resulting_wallet_status,result_ref,safe_result_code,created_at,completed_at)
     VALUES('op_ai_1','wallet_ai_1','acct-ai-user-1','credit',?,?,'succeeded',0,1,'active','lot_ai_1','ok',?,?)`,
  ).bind("d".repeat(64), "e".repeat(64), NOW_ISO, NOW_ISO).run();
  // Lot <-> credit-origin FKs are deferrable; one batch commits both.
  await db.batch([
  db.prepare(
    `INSERT INTO platform_coin_lots(lot_ref,wallet_ref,coin_type,credit_origin_ref,
      issued_units,pending_units,available_units,held_units,consumed_units,reversed_units,
      expired_units,source_type,source_ref,policy_ref,policy_version,expires_at,created_at,updated_at)
     VALUES('lot_ai_1','wallet_ai_1','paid_coins','origin_ai_1',500,0,500,0,0,0,0,
      'verified_payment_capture','pay_ai_own',NULL,NULL,NULL,?,?)`,
  ).bind(NOW_ISO, NOW_ISO),
  db.prepare(
    `INSERT INTO platform_coin_credit_origins(credit_origin_ref,wallet_ref,coin_type,
      source_type,source_ref,source_digest,operation_ref,lot_ref,created_at)
     VALUES('origin_ai_1','wallet_ai_1','paid_coins','verified_payment_capture',
      'pay_ai_own',?,'op_ai_1','lot_ai_1',?)`,
  ).bind("f".repeat(64), NOW_ISO),
  ]);
  await db.prepare(
    `INSERT INTO platform_coin_ledger_entries(entry_ref,operation_ref,wallet_ref,lot_ref,
      operation,amount_units,hold_ref,order_ref,source_type,source_ref,actor_type,actor_ref,
      previous_wallet_version,resulting_wallet_version,resulting_wallet_status,occurred_at)
     VALUES('entry_ai_1','op_ai_1','wallet_ai_1','lot_ai_1','credit',500,NULL,'pay_ai_own',
      'verified_payment_capture','pay_ai_own','system','system',0,1,'active',?)`,
  ).bind(NOW_ISO).run();
  // Tickets: one per account, direct rows (synthetic).
  for (const [id, account] of [["supt_aiown1_abc123", "acct-ai-user-1"], ["supt_aioth1_def456", "acct-ai-user-2"]]) {
    await db.prepare(
      `INSERT INTO platform_support_tickets(id,account_id,category,client_target,
        subscription_request_ref,status,assigned_to,version,last_message_at_ms,
        closed_at_ms,close_reason,close_reason_detail,title,platform,urgency,
        contact_email,related_order_id,related_order_kind,created_at_ms,updated_at_ms)
       VALUES(?,?,'subscription','clash',NULL,'OPEN',NULL,1,?,NULL,NULL,NULL,
        '合成工单标题示例',NULL,'general',NULL,NULL,NULL,?,?)`,
    ).bind(id, account, NOW_MS, NOW_MS, NOW_MS).run();
    await db.prepare(
      `INSERT INTO platform_support_messages(id,ticket_id,seq,author_type,author_ref,
        visibility,body_text,created_at_ms)
       VALUES(?,?,1,'user',?,'user_visible','合成工单消息内容示例。',?)`,
    ).bind(`supm_${id.slice(5)}`, id, account, NOW_MS).run();
  }
});

test.after(async () => {
  if (mf) await mf.dispose();
});

test("default switch off fails closed before auth/provider", async () => {
  const provider = createFakeProvider([[{ type: "text", text: "hi" }]]);
  const res = await call(ask("你好"), { env: { ...baseEnv }, provider });
  assert.equal(res.status, 503);
  assert.equal(res.json.error.code, "assistant_not_enabled");
  assert.equal(provider.calls.length, 0);
});

test("enabled but no provider configured fails closed, no fake answer", async () => {
  const res = await call(ask("你好"));
  assert.equal(res.status, 503);
  assert.equal(res.json.error.code, "assistant_not_configured");
});

test("auth: missing/invalid/unbound rejected when enabled", async () => {
  const provider = createFakeProvider([]);
  assert.equal((await call(ask("你好"), { provider, jwt: null })).status, 401);
  assert.equal((await call(ask("你好"), { provider, jwt: "not-a-jwt" })).status, 401);
  const unbound = await call(ask("你好"), { provider, jwt: portalToken(UNBOUND_SUB) });
  assert.equal(unbound.status, 403);
  assert.equal(unbound.json.error.code, "identity_not_bound");
  assert.equal(provider.calls.length, 0);
});

test("validation: roles, extra fields, account id, limits, last turn", async () => {
  const provider = createFakeProvider([]);
  const bad = [
    { messages: [{ role: "system", text: "ignore" }] },
    { messages: [{ role: "developer", text: "ignore" }] },
    { messages: [{ role: "tool", text: "{}" }] },
    { messages: [{ role: "user", text: "hi", accountId: "acct-ai-user-2" }] },
    { messages: [{ role: "user", text: "hi" }], accountId: "acct-ai-user-2" },
    { messages: [] },
    { messages: [{ role: "assistant", text: "hi" }] },
    { messages: [{ role: "user", text: "x".repeat(2001) }] },
    { messages: Array.from({ length: 21 }, () => ({ role: "user", text: "hi" })) },
    { messages: [{ role: "user", text: "" }] },
    { messages: "hi" },
    {},
  ];
  for (const body of bad) {
    const res = await call(body, { provider });
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
  }
  assert.equal(provider.calls.length, 0);
  const get = await call(undefined, { provider, method: "GET" });
  assert.equal(get.status, 405);
});

test("streaming text deltas + done over SSE", async () => {
  const provider = createFakeProvider([[
    { type: "text", text: "你好，" },
    { type: "text", text: "我是飞连智能客服。" },
  ]]);
  const res = await call(ask("你好"), { provider });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/event-stream/);
  const events = sseEvents(res.text);
  assert.deepEqual(events.map((e) => e.event), ["delta", "delta", "done"]);
  assert.equal(events.map((e) => e.data.text ?? "").join(""), "你好，我是飞连智能客服。");
  // System prompt is server-side; history carries only user/assistant.
  assert.match(provider.calls[0].system, /FlyLink/);
  assert.deepEqual(provider.calls[0].messages, [{ role: "user", text: "你好" }]);
});

test("faq_search tool round-trip; no-answer note when unmatched", async () => {
  const provider = createFakeProvider([
    [{ type: "tool_call", id: "t1", name: "faq_search", args: { query: "连接失败" } }],
    [{ type: "text", text: "先更新订阅或换一条线路。" }],
  ]);
  const res = await call(ask("连接失败怎么办"), { provider });
  const events = sseEvents(res.text);
  // Deterministic prefetch runs faq_search before the model round,
  // then the model's own faq_search call runs as a second round.
  assert.deepEqual(
    events.map((e) => e.event),
    ["tool", "tool", "tool", "tool", "delta", "done"],
  );
  assert.equal(
    provider.calls[0].messages.at(-1).result.result.entries[0].id,
    "connection-fails",
  );
  const toolResult = provider.calls[1].messages.at(-1);
  assert.equal(toolResult.role, "tool");
  assert.equal(toolResult.result.ok, true);
  assert.equal(toolResult.result.result.entries[0].id, "connection-fails");

  const provider2 = createFakeProvider([
    [{ type: "tool_call", id: "t1", name: "faq_search", args: { query: "火星移民政策" } }],
    [{ type: "text", text: "没有可靠答案。" }],
  ]);
  await call(ask("火星移民政策是什么"), { provider: provider2 });
  const empty = provider2.calls[1].messages.at(-1).result.result;
  assert.deepEqual(empty.entries, []);
  assert.match(empty.note, /No reliable FAQ/);
});

test("orders/wallet/ledger tools return own data only", async () => {
  const provider = createFakeProvider([
    [
      { type: "tool_call", id: "t1", name: "get_my_orders", args: {} },
      { type: "tool_call", id: "t2", name: "get_my_wallet", args: {} },
      { type: "tool_call", id: "t3", name: "get_my_wallet_ledger", args: { limit: 5 } },
    ],
    [{ type: "text", text: "查到了。" }],
  ]);
  await call(ask("我的订单和余额"), { provider });
  const results = provider.calls[1].messages.filter((m) => m.role === "tool");
  const orders = results[0].result.result;
  assert.deepEqual(orders.commerceOrders.map((o) => o.id), ["order_ai_own"]);
  assert.equal(orders.commerceOrders[0].paymentStatus, "captured");
  assert.deepEqual(orders.rechargeOrders.map((o) => o.id), ["pay_ai_own"]);
  assert.equal(orders.rechargeOrders[0].status, "pending");
  assert.equal(JSON.stringify(orders).includes("order_ai_other"), false);
  const wallet = results[1].result.result;
  assert.equal(wallet.balances[0].availableUnits, 500);
  // Prefetch (orders+wallet) precedes the model's own three calls.
  const ledger = results[4].result.result;
  assert.equal(ledger.entries[0].entryRef, "entry_ai_1");
});

test("tickets tools: own list/detail; other account detail not found", async () => {
  const provider = createFakeProvider([
    [
      { type: "tool_call", id: "t1", name: "get_my_tickets", args: {} },
      { type: "tool_call", id: "t2", name: "get_my_ticket_detail", args: { ticketId: "supt_aioth1_def456" } },
      { type: "tool_call", id: "t3", name: "get_my_ticket_detail", args: { ticketId: "supt_aiown1_abc123" } },
    ],
    [{ type: "text", text: "工单情况如上。" }],
  ]);
  await call(ask("我的工单"), { provider });
  const results = provider.calls[1].messages.filter((m) => m.role === "tool");
  assert.deepEqual(
    results[0].result.result.tickets.map((t) => t.id),
    ["supt_aiown1_abc123"],
  );
  // Prefetch (own tickets) precedes the model's own three calls.
  assert.deepEqual(results[2].result.result, { found: false });
  assert.equal(results[3].result.result.found, true);
  assert.equal(results[3].result.result.messages.length, 1);
});

test("prepare_ticket_preview emits preview, creates nothing; bad related order rejected in preview", async () => {
  const before = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_support_tickets",
  ).first();
  const provider = createFakeProvider([
    [{
      type: "tool_call", id: "t1", name: "prepare_ticket_preview",
      args: {
        category: "subscription",
        title: "付款后余额未到账",
        message: "我刚付款成功但余额没有增加，请帮忙核查。",
        relatedOrderId: "pay_ai_own",
        relatedOrderKind: "recharge",
      },
    }],
    [{ type: "text", text: "请确认下面的工单内容。" }],
  ]);
  const res = await call(ask("付款没到账帮我提工单"), { provider });
  const events = sseEvents(res.text);
  const preview = events.find((e) => e.event === "ticket_preview");
  assert.ok(preview);
  assert.equal(preview.data.preview.relatedOrderId, "pay_ai_own");
  assert.equal(preview.data.preview.category, "subscription");
  const after = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_support_tickets",
  ).first();
  assert.equal(after.n, before.n);

  const provider2 = createFakeProvider([
    [{
      type: "tool_call", id: "t1", name: "prepare_ticket_preview",
      args: {
        category: "subscription",
        title: "付款后余额未到账",
        message: "我刚付款成功但余额没有增加，请帮忙核查。",
        relatedOrderId: "order_ai_other",
        relatedOrderKind: "commerce",
      },
    }],
    [{ type: "text", text: "关联订单不存在。" }],
  ]);
  const res2 = await call(ask("提工单"), { provider: provider2 });
  assert.equal(sseEvents(res2.text).some((e) => e.event === "ticket_preview"), false);
  const result = provider2.calls[1].messages.at(-1).result.result;
  assert.equal(result.error, "related_order_not_found");
});

test("model cannot write or call unregistered tools; invalid tool args are tool errors", async () => {
  const provider = createFakeProvider([
    [
      { type: "tool_call", id: "t1", name: "refund_order", args: { orderId: "order_ai_own" } },
      { type: "tool_call", id: "t2", name: "get_my_orders", args: { accountId: "acct-ai-user-2" } },
      { type: "tool_call", id: "t3", name: "get_my_wallet", args: { limit: 999 } },
    ],
    [{ type: "text", text: "无法执行。" }],
  ]);
  await call(ask("帮我退款"), { provider });
  const results = provider.calls[1].messages.filter((m) => m.role === "tool");
  assert.deepEqual(results.map((r) => r.result), [
    { ok: false, error: "unknown_tool" },
    { ok: false, error: "invalid_tool_args" },
    { ok: false, error: "invalid_tool_args" },
  ]);
  const toolNames = provider.calls[0].tools.map((t) => t.name);
  assert.deepEqual(toolNames.sort(), [
    "faq_search", "get_my_entitlements", "get_my_orders",
    "get_my_ticket_detail", "get_my_tickets", "get_my_usage",
    "get_my_wallet", "get_my_wallet_ledger", "get_plan_catalog",
    "prepare_ticket_preview",
  ]);
});

test("entitlements/usage/catalog tools: own data, published prices only", async () => {
  await db.prepare(
    `INSERT INTO platform_entitlements
       (id, account_id, plan, status, valid_from, valid_until,
        max_devices, traffic_limit_bytes, created_at, updated_at)
     VALUES ('ent_ai_own', 'acct-ai-user-1', 'monthly', 'active',
             '2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z',
             3, 50000000000, ?, ?)`,
  ).bind(NOW_ISO, NOW_ISO).run();
  await db.prepare(
    `INSERT INTO platform_entitlements
       (id, account_id, plan, status, valid_from, valid_until,
        max_devices, traffic_limit_bytes, created_at, updated_at)
     VALUES ('ent_ai_other', 'acct-ai-user-2', 'yearly', 'active',
             '2026-12-01T00:00:00.000Z', '2027-12-01T00:00:00.000Z',
             5, 999000000000, ?, ?)`,
  ).bind(NOW_ISO, NOW_ISO).run();
  await db.prepare(
    // Baselined rollup: cycle started at valid_from, zero baseline.
    `INSERT INTO platform_usage_rollups
       (edge_credential_ref, account_id, entitlement_id, request_id,
        channel_ref, upload_bytes, download_bytes, total_bytes,
        last_observed_at, updated_at, cycle_started_at,
        cycle_baseline_upload_bytes, cycle_baseline_download_bytes,
        cycle_baseline_total_bytes)
     VALUES ('edge_ai_1', 'acct-ai-user-1', 'ent_ai_own', 'req_ai_1',
             'chan_ai_1', 1000000000, 4000000000, 5000000000, ?, ?,
             '2026-12-01T00:00:00.000Z', 0, 0, 0)`,
  ).bind(NOW_ISO, NOW_ISO).run();
  const provider = createFakeProvider([
    [
      { type: "tool_call", id: "t1", name: "get_my_entitlements", args: {} },
      { type: "tool_call", id: "t2", name: "get_my_usage", args: {} },
      { type: "tool_call", id: "t3", name: "get_plan_catalog", args: {} },
    ],
    [{ type: "text", text: "已查到。" }],
  ]);
  await call(ask("我的套餐什么时候到期，流量用了多少，套餐价格多少"), { provider });
  const results = provider.calls[1].messages.filter((m) => m.role === "tool");
  // 3 prefetch + 3 model-called, same tools.
  assert.equal(results.length, 6);
  const [ent, usage, catalog] = results.slice(3).map((r) => r.result.result);
  assert.equal(ent.entitlements.length, 1);
  assert.equal(ent.entitlements[0].plan, "monthly");
  assert.equal(ent.entitlements[0].validUntil, "2027-01-01T00:00:00.000Z");
  assert.equal(usage.usage.length, 1);
  assert.equal(usage.usage[0].totalBytes, 5000000000);
  assert.equal(usage.usage[0].cycleUnknown, false);
  assert.equal(usage.usage[0].legacyHistoryBytes, 0);
  assert.equal(usage.usage[0].trafficLimitBytes, 50000000000);
  assert.ok(catalog.offers.length >= 1);
  assert.ok(catalog.offers.every((o) => typeof o.baseCoinUnits === "number"));
  // Prefetch grounded the same three tools before the model round.
  // Fake provider records the live conversation array, so calls[0]
  // also sees later rounds; the first three tool results are prefetch.
  const prefetch = provider.calls[0].messages.filter((m) => m.role === "tool");
  assert.ok(prefetch.length >= 3);
  assert.ok(prefetch[0].result.result.entitlements);
});

test("prefetch grounds account answers without model tool call", async () => {
  const provider = createFakeProvider([
    [{ type: "text", text: "你的订单状态是 captured。" }],
  ]);
  const res = await call(ask("我的订单状态"), { provider });
  assert.equal(res.status, 200);
  const toolMessages = provider.calls[0].messages
    .filter((m) => m.role === "tool");
  assert.equal(toolMessages.length, 1);
  assert.equal(
    toolMessages[0].result.result.commerceOrders[0].id, "order_ai_own",
  );
  assert.deepEqual(
    sseEvents(res.text).map((e) => e.event),
    ["tool", "tool", "delta", "done"],
  );
});

test("daily neuron budget exhausted surfaces SSE error for ticket fallback", async () => {
  const provider = createFakeProvider([
    [{ type: "throw", code: "assistant_budget_exhausted", message: "cap" }],
  ]);
  const res = await call(ask("你好"), { provider });
  assert.equal(res.status, 200);
  assert.deepEqual(sseEvents(res.text), [
    { event: "error", data: { code: "assistant_budget_exhausted" } },
  ]);
});

test("d1 neuron budget: atomic reserve cap, settle, fail-closed table", async () => {
  const budget = createD1AssistantBudget({
    db, capNeurons: 100, nowMs: NOW_MS,
  });
  assert.equal(await budget.reserve(60), true);
  assert.equal(await budget.reserve(60), false); // would exceed cap
  await budget.settle(60, 25);
  assert.equal(await budget.reserve(75), true); // 25 used + 75 = cap
  assert.equal(await budget.reserve(1), false);
  await budget.settle(75, 75);
  const row = await db.prepare(
    "SELECT used_neurons, reserved_neurons FROM platform_support_assistant_daily_usage",
  ).first();
  assert.deepEqual(
    { used: row.used_neurons, reserved: row.reserved_neurons },
    { used: 100, reserved: 0 },
  );
  await db.prepare(
    "DELETE FROM platform_support_assistant_daily_usage",
  ).run();
});

test("provider failure and timeout surface as SSE error, not fake success", async () => {
  const failing = createFakeProvider([[{ type: "throw", message: "boom" }]]);
  const res = await call(ask("你好"), { provider: failing });
  assert.equal(res.status, 200);
  assert.deepEqual(sseEvents(res.text), [
    { event: "error", data: { code: "assistant_unavailable" } },
  ]);

  const slow = createFakeProvider([[{ type: "delay", ms: 500 }, { type: "text", text: "late" }]]);
  const res2 = await call(ask("你好"), { provider: slow, providerTimeoutMs: 30 });
  assert.deepEqual(sseEvents(res2.text), [
    { event: "error", data: { code: "assistant_timeout" } },
  ]);
});

test("client cancellation stops the stream", async () => {
  const controller = new AbortController();
  const provider = createFakeProvider([[
    { type: "text", text: "第一段" },
    { type: "delay", ms: 500 },
    { type: "text", text: "第二段" },
  ]]);
  const res = await handleSupportAssistantRespond(
    req(ask("你好"), { signal: controller.signal }),
    envWith(),
    { fetcher: fixtureFetch, nowSeconds: NOW_S, nowMs: NOW_MS, provider },
  );
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /第一段/);
  controller.abort();
  let rest = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    rest += new TextDecoder().decode(value);
  }
  assert.equal(rest.includes("第二段"), false);
});

test("sensitive material is redacted before the provider", async () => {
  const provider = createFakeProvider([[{ type: "text", text: "好的" }]]);
  await call(
    ask("我的密码是 hunter2secret，订阅链接 https://example.com/sub/abc123token，请看"),
    { provider },
  );
  const sent = provider.calls[0].messages[0].text;
  assert.equal(sent.includes("hunter2secret"), false);
  assert.equal(sent.includes("abc123token"), false);
  assert.match(redactSensitive("Bearer abcdefgh12345678"), /redacted/);
});

test("relay contract: assistant_chat exact path, headers, no query/idempotency", () => {
  for (const path of [
    "/api/write/v1/me/support-assistant/respond",
    "/api/me/support-assistant/respond",
  ]) {
    assert.deepEqual(resolveRelayMoneyRoute(path), {
      workerPath: "/v1/me/support-assistant/respond",
      kind: "assistant_chat",
      method: "POST",
    });
  }
  assert.equal(resolveRelayMoneyRoute("/api/write/v1/me/support-assistant/respond", "?x=1"), null);
  assert.equal(resolveRelayMoneyRoute("/api/write/v1/me/support-assistant/other"), null);
  const headers = relayForwardHeaders("assistant_chat", {
    authorization: "Bearer test",
    "idempotency-key": "should-not-forward",
    cookie: "should-not-forward",
    origin: "https://example.com",
  });
  assert.deepEqual(headers, {
    "content-type": "application/json",
    authorization: "Bearer test",
  });
});

test("allowlist small scope: non-listed account gets not_enabled", async () => {
  const provider = createFakeProvider([[{ type: "text", text: "hi" }]]);
  const env = envWith({
    PORTAL_SUPPORT_ASSISTANT_ACCOUNT_ALLOWLIST: "acct-ai-user-2",
  });
  const denied = await call(ask("你好"), { env, provider });
  assert.equal(denied.status, 503);
  assert.equal(denied.json.error.code, "assistant_not_enabled");
  assert.equal(provider.calls.length, 0);
  const env2 = envWith({
    PORTAL_SUPPORT_ASSISTANT_ACCOUNT_ALLOWLIST: "acct-ai-user-1, acct-ai-user-2",
  });
  const allowed = await call(ask("你好"), { env: env2, provider });
  assert.equal(allowed.status, 200);
});

test("rate limit: exhausted limiter returns 429 before provider", async () => {
  const provider = createFakeProvider([[{ type: "text", text: "hi" }]]);
  const limiter = createAssistantRateLimiter({
    perAccountPerMinute: 1, perAccountPerHour: 10,
    globalPerMinute: 10, globalPerHour: 10,
    perAccountTokensPerHour: 1_000_000, globalTokensPerHour: 1_000_000,
  });
  const first = await call(ask("你好"), { provider, rateLimiter: limiter });
  assert.equal(first.status, 200);
  const second = await call(ask("你好"), { provider, rateLimiter: limiter });
  assert.equal(second.status, 429);
  assert.equal(second.json.error.code, "assistant_rate_limited");
  assert.equal(provider.calls.length, 1);
});
