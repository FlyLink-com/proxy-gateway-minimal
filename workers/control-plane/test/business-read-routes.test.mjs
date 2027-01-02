import test from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, webcrypto } from "node:crypto";
import { resetCognitoJwksCacheForTests } from "../src/cognito-verifier.mjs";
import { handleMe, handleMyWallet, handleMyEntitlements } from "../src/business-read-routes.mjs";

globalThis.crypto ??= webcrypto;

const now = 1796700000;
const ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_PortalPool";
const SUB = "11111111-2222-3333-4444-555555555555";
const claims = {
  sub: SUB,
  iss: ISSUER,
  client_id: "portalclient123",
  token_use: "access",
  scope: "openid profile",
  iat: now - 60,
  exp: now + 3600,
};
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "portal-key", kty: "RSA", use: "sig", alg: "RS256" };
const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
function jwt(overrides = {}) {
  const h = b64({ alg: "RS256", kid: "portal-key", typ: "JWT" });
  const p = b64({ ...claims, ...overrides });
  const sign = createSign("RSA-SHA256");
  sign.update(`${h}.${p}`);
  return `${h}.${p}.${sign.sign(privateKey).toString("base64url")}`;
}
const fetcher = async () => new Response(JSON.stringify({ keys: [jwk] }), {
  headers: { "content-type": "application/json" },
});
const options = { fetcher, nowSeconds: now };

function fakeDb({ bindings = [], account = null, wallet = null, lots = [], entitlements = [], missingBusinessTables = false } = {}) {
  return {
    prepare(sql) {
      return {
        bind() {
          return {
            async first() {
              if (sql.includes("platform_identity_bindings")) return bindings[0] ?? null;
              if (sql.includes("platform_accounts")) return account;
              if (sql.includes("platform_coin_wallets")) {
                if (missingBusinessTables) throw new Error("no such table");
                return wallet;
              }
              throw new Error(`unexpected first(): ${sql}`);
            },
            async all() {
              if (sql.includes("platform_identity_bindings")) return { results: bindings };
              if (sql.includes("platform_coin_lots")) {
                if (missingBusinessTables) throw new Error("no such table");
                return { results: lots };
              }
              if (sql.includes("platform_entitlements")) {
                if (missingBusinessTables) throw new Error("no such table");
                return { results: entitlements };
              }
              throw new Error(`unexpected all(): ${sql}`);
            },
          };
        },
      };
    },
  };
}

const bindingRow = {
  id: "idb_synth0001",
  account_id: "acct-synth-1",
  issuer_ref: "cognito-portal",
  subject_ref: SUB,
  status: "active",
  created_at_ms: 1000,
  updated_at_ms: 1000,
  revoked_at_ms: null,
};
const accountRow = {
  id: "acct-synth-1",
  status: "active",
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-02T00:00:00.000Z",
};
function envWith(db) {
  return {
    CONTROL_DB: db,
    COGNITO_PORTAL_ISSUER: ISSUER,
    COGNITO_PORTAL_CLIENT_IDS: "portalclient123",
  };
}
function request(token) {
  return new Request("https://worker.test/v1/me", {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

test("GET /v1/me resolves Cognito sub through D1 binding to account", async () => {
  resetCognitoJwksCacheForTests();
  const env = envWith(fakeDb({ bindings: [bindingRow], account: accountRow }));
  const res = await handleMe(request(jwt()), env, options);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.account.id, "acct-synth-1");
  assert.equal(body.account.status, "active");
  assert.ok(!JSON.stringify(body).includes(SUB));
});

test("unbound, revoked, suspended and unauthenticated fail closed", async () => {
  resetCognitoJwksCacheForTests();
  const unbound = await handleMe(
    request(jwt()), envWith(fakeDb({ bindings: [], account: accountRow })), options,
  );
  assert.equal(unbound.status, 403);
  assert.equal((await unbound.json()).error.code, "identity_not_bound");

  const revoked = await handleMe(
    request(jwt()),
    envWith(fakeDb({
      bindings: [{ ...bindingRow, status: "revoked", revoked_at_ms: 2000, updated_at_ms: 2000000, updated_at_ms: 2000 }],
      account: accountRow,
    })),
    options,
  );
  assert.equal(revoked.status, 403);

  const suspended = await handleMe(
    request(jwt()),
    envWith(fakeDb({ bindings: [bindingRow], account: { ...accountRow, status: "suspended" } })),
    options,
  );
  assert.equal(suspended.status, 403);
  assert.equal((await suspended.json()).error.code, "account_not_active");

  const anon = await handleMe(request(null), envWith(fakeDb({})), options);
  assert.equal(anon.status, 401);
  const expired = await handleMe(
    request(jwt({ exp: now - 500, iat: now - 1000 })),
    envWith(fakeDb({ bindings: [bindingRow], account: accountRow })),
    options,
  );
  assert.equal(expired.status, 401);
});

test("wallet and entitlements return bound-account projections only", async () => {
  resetCognitoJwksCacheForTests();
  const env = envWith(fakeDb({
    bindings: [bindingRow],
    account: accountRow,
    wallet: {
      wallet_ref: "wallet-synth-1", status: "active", version: 3,
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-03T00:00:00.000Z",
    },
    lots: [
      { coin_type: "paid_coins", available_units: 120, held_units: 5, pending_units: 7 },
      { coin_type: "bonus_coins", available_units: 10, held_units: 0, pending_units: 0 },
    ],
    entitlements: [{
      id: "ent-synth-1", plan: "monthly", status: "active",
      valid_from: "2026-01-01T00:00:00.000Z", valid_until: "2026-02-01T00:00:00.000Z",
      max_devices: 3, traffic_limit_bytes: 107374182400,
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
    }],
  }));
  const walletRes = await handleMyWallet(request(jwt()), env, options);
  assert.equal(walletRes.status, 200);
  const walletBody = await walletRes.json();
  assert.equal(walletBody.wallet.ref, "wallet-synth-1");
  assert.deepEqual(walletBody.balances, [
    { coinType: "paid_coins", availableUnits: 120, heldUnits: 5, pendingUnits: 7 },
    { coinType: "bonus_coins", availableUnits: 10, heldUnits: 0, pendingUnits: 0 },
  ]);

  const entRes = await handleMyEntitlements(request(jwt()), env, options);
  assert.equal(entRes.status, 200);
  const entBody = await entRes.json();
  assert.equal(entBody.entitlements.length, 1);
  assert.equal(entBody.entitlements[0].plan, "monthly");
});

test("missing business tables fail closed 503, never fabricated empty", async () => {
  resetCognitoJwksCacheForTests();
  const env = envWith(fakeDb({
    bindings: [bindingRow], account: accountRow, missingBusinessTables: true,
  }));
  const walletRes = await handleMyWallet(request(jwt()), env, options);
  assert.equal(walletRes.status, 503);
  assert.equal((await walletRes.json()).error.code, "business_source_unavailable");
  const entRes = await handleMyEntitlements(request(jwt()), env, options);
  assert.equal(entRes.status, 503);
});

// --- identity-sync user read surface -------------------------------------
import {
  handleMyWalletLedger, handleCatalogOffers, handleCatalogOffer,
  handleMyCommerceOrders, handleMyCommerceOrder, handleMyRechargeOrders,
  handleMyRechargeOrder, handleMyReferralProfile,
  handleMyReferralPerformance, handleMyAdsConsent, handleMyPlanSwitches,
  handleMyDeferredTransitions, handleMyDeferredTransition, handleMyUsage,
  handleMyPlanSwitchState,
} from "../src/business-read-routes.mjs";

// Table-keyed fake: first()/all() dispatch on the SQL table name; a table
// listed in `missing` throws like D1 "no such table".
function syncDb(rows = {}, { missing = [] } = {}) {
  const pick = (sql) => {
    for (const table of Object.keys(rows)) {
      if (sql.includes(table)) {
        if (missing.includes(table)) throw new Error("no such table");
        return rows[table];
      }
    }
    for (const table of missing) {
      if (sql.includes(table)) throw new Error("no such table");
    }
    throw new Error(`unexpected sql: ${sql}`);
  };
  return {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              const v = pick(sql);
              return typeof v === "function" ? v(args, "first") : (v[0] ?? null);
            },
            async all() {
              const v = pick(sql);
              return { results: typeof v === "function" ? v(args, "all") : v };
            },
          };
        },
      };
    },
  };
}
const syncRows = {
  platform_identity_bindings: [bindingRow],
  platform_accounts: [accountRow],
  platform_coin_wallets: [{ wallet_ref: "wallet-synth-1" }],
  platform_coin_ledger_entries: [{
    entry_ref: "led-1", operation: "credit", amount_units: 50,
    order_ref: "ord-1", source_type: "recharge",
    resulting_wallet_version: 4, resulting_wallet_status: "active", coin_type: "paid_coins",
    occurred_at: "2026-01-03T00:00:00.000Z",
  }],
  platform_coin_commerce_offer_versions: [{
    offer_ref: "offer-1", offer_version_ref: "ov-1", version: 2,
    category: "plan", title_zh: "t", title_en: "t",
    summary_zh: "s", summary_en: "s",
    important_notices_zh_json: '["n"]', important_notices_en_json: '["n"]',
    base_coin_units: 100, reference_currency: "CNY",
    reference_amount_minor: 1000,
    accepted_coin_types_json: '["paid_coins"]',
    delivery_kind: "subscription_plan",
    duration_days: 30, monthly_traffic_gb: 50, traffic_gb: null,
    never_expires: 0, discount_basis_points: 0,
    published_at: "2026-01-01T00:00:00.000Z",
  }],
  platform_coin_commerce_orders: [{
    order_ref: "ord-1", amount_units: 100,
    offer_snapshot_json: JSON.stringify({
      offerRef: "offer-1", offerVersionRef: "ov-1", version: 2,
      category: "plan", title: { zh: "t", en: "t" },
      summary: { zh: "s", en: "s" },
      importantNotices: { zh: ["n"], en: ["n"] }, baseCoinUnits: 100,
      referencePrice: { currency: "CNY", amountMinor: 1000 },
      acceptedCoinTypes: ["paid_coins"],
      delivery: { kind: "subscription_plan", durationDays: 30,
        monthlyTrafficGb: 50, trafficGb: null, neverExpires: false,
        discountBasisPoints: 0 },
    }),
    allocation_snapshot_json: JSON.stringify([
      { coinType: "paid_coins", units: 100 },
    ]),
    payment_status: "captured", cancel_until: null,
    fulfillment_status: "delivered", fulfillment_safe_code: null,
    created_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z",
  }],
  platform_payment_orders: [{
    payment_order_ref: "pay-1", offer_ref: "recharge-1", quote_version: 1,
    expected_paid_coin_units: 100, amount_minor: 1000, currency: "CNY",
    currency_exponent: 2, adapter_key: "xsd_v1", payment_method: "alipay",
    status: "credited", provider_order_ref: "prov-1",
    wallet_operation_ref: "wop-1", wallet_lot_ref: "lot-1",
    expires_at: "2026-01-02T00:15:00.000Z",
    created_at: "2026-01-02T00:00:00.000Z",
    updated_at: "2026-01-02T00:00:00.000Z",
  }],
  platform_referral_profiles: [{ code: "synthcode", status: "active" }],
  platform_referral_policies: [{
    policy_json: JSON.stringify({
      policyRef: "policy1", version: 1,
      effectiveAt: "2026-01-01T00:00:00.000Z", rateBps: 2000,
      rounding: "floor", attributionDays: 60, confirmationDays: 7,
    }),
  }],
  platform_referral_bindings: [{ n: 4 }],
  platform_referral_origins: [{
    conversions: 1, credited: 100, pending: 0, available: 10,
    reversed: 0, reconciliation: 0,
  }],
  platform_ads_consent_decisions: [{
    decision: "granted", ad_user_data: 1, ad_personalization: 0,
    updated_at: "2026-01-02T00:00:00.000Z",
  }],
  platform_scheduled_plan_switches: [{
    switch_ref: "sw-1", entitlement_id: "ent-1",
    from_offer_version_ref: "ov-1", to_offer_version_ref: "ov-2",
    effective_at: "2026-02-01T00:00:00.000Z", paid_units: 20,
    status: "scheduled", created_at: "2026-01-02T00:00:00.000Z",
    resolved_at: null,
  }],
  platform_deferred_resource_transitions: [{
    transition_ref: "tr-1", order_ref: "ord-1", offer_version_ref: "ov-1",
    commercial_model: "wallet_first", flow_kind: "deferred",
    amount_units: 100, scheduled_for: "2026-02-01T00:00:00.000Z",
    expected_valid_until: null, state: "scheduled", safe_code: null,
    settled_at: null, created_at: "2026-01-02T00:00:00.000Z",
    updated_at: "2026-01-02T00:00:00.000Z",
  }],
  platform_usage_rollups: [{
    entitlement_id: "ent-1", upload_bytes: 10, download_bytes: 90,
    total_bytes: 100, last_observed_at: "2026-01-03T00:00:00.000Z",
  }],
  platform_quota_counters: [{
    entitlement_id: "ent-1", metric: "traffic", period: "2026-01",
    amount: 100, updated_at: "2026-01-03T00:00:00.000Z",
  }],
};
const syncHandlers = [
  ["ledger", (r, e) => handleMyWalletLedger(r, e, options), "entries"],
  ["catalog", (r, e) => handleCatalogOffers(r, e, options), "offers"],
  ["catalogDetail", (r, e) => handleCatalogOffer(r, e, options, "offer-1"), "offer"],
  ["orders", (r, e) => handleMyCommerceOrders(r, e, options), "orders"],
  ["orderDetail", (r, e) => handleMyCommerceOrder(r, e, options, "ord-1"), "order"],
  ["recharges", (r, e) => handleMyRechargeOrders(r, e, options), "recharges"],
  ["rechargeDetail", (r, e) => handleMyRechargeOrder(r, e, options, "pay-1"), "recharge"],
  ["referralProfile", (r, e) => handleMyReferralProfile(r, e, options), "profile"],
  ["referralPerformance", (r, e) => handleMyReferralPerformance(r, e, options), "performance"],
  ["adsConsent", (r, e) => handleMyAdsConsent(r, e, options), "consent"],
  ["planSwitches", (r, e) => handleMyPlanSwitches(r, e, options), "planSwitches"],
  ["transitions", (r, e) => handleMyDeferredTransitions(r, e, options), "transitions"],
  ["transitionDetail", (r, e) => handleMyDeferredTransition(r, e, options, "tr-1"), "transition"],
  ["usage", (r, e) => handleMyUsage(r, e, options), "usage"],
];

test("identity-sync reads return bound-account projections, no subject leak", async () => {
  resetCognitoJwksCacheForTests();
  const env = envWith(syncDb(syncRows));
  for (const [name, handler, key] of syncHandlers) {
    const res = await handler(request(jwt()), env);
    assert.equal(res.status, 200, name);
    const body = await res.json();
    assert.ok(key in body, `${name} missing ${key}`);
    assert.ok(!JSON.stringify(body).includes(SUB), name);
  }
  // Legacy rollup fixture (no cycle baseline): /me/usage flags the
  // cycle as unknown and reports history separately, never as
  // current-cycle usage.
  const usage = await (await handleMyUsage(request(jwt()), env, options)).json();
  assert.deepEqual(usage.usage, [{
    entitlementId: "ent-1", uploadBytes: 0, downloadBytes: 0,
    totalBytes: 0, lastObservedAt: "2026-01-03T00:00:00.000Z",
    cycleUnknown: true, legacyHistoryBytes: 100,
  }]);
  const perf = await (await handleMyReferralPerformance(request(jwt()), env, options)).json();
  assert.equal(perf.performance.registrations, 4);
  assert.equal(perf.performance.conversionRate, 0.25);
  const profile = await (await handleMyReferralProfile(request(jwt()), env, options)).json();
  // Strict client contract: policy/attributionDays always present,
  // identical to the POST /v1/me/referral/link projection.
  assert.deepEqual(profile, {
    profile: {
      eligible: true,
      linkPath: "/r/synthcode",
      policy: {
        policyRef: "policy1", version: 1,
        effectiveAt: "2026-01-01T00:00:00.000Z", rateBps: 2000,
        rounding: "floor", attributionDays: 60, confirmationDays: 7,
      },
      attributionDays: 60,
    },
  });
  // Recharge reads carry the full Portal order contract (strict client
  // parser shares the create/capture projection); detail nests order.
  // With RECHARGE_BONUS_ENABLED off (this env) the order is exactly
  // the pre-0055 17-field shape: no expectedBonusCoinUnits key at
  // all, or the exact-key-set mobile/Android parsers reject it.
  const expectedOrder = {
    orderRef: "pay-1", offerRef: "recharge-1", quoteVersion: 1,
    expectedPaidCoinUnits: 100,
    amountMinor: 1000, currency: "CNY",
    currencyExponent: 2, adapterKey: "xsd_v1", paymentMethod: "alipay",
    status: "credited", providerOrderRef: "prov-1", nextAction: null,
    walletOperationRef: "wop-1", walletLotRef: "lot-1",
    expiresAt: "2026-01-02T00:15:00.000Z",
    createdAt: "2026-01-02T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
  };
  const recharges = await (await handleMyRechargeOrders(request(jwt()), env, options)).json();
  assert.deepEqual(recharges, { recharges: [expectedOrder] });
  assert.equal(Object.keys(recharges.recharges[0]).length, 17);
  assert.equal("expectedBonusCoinUnits" in recharges.recharges[0], false);
  const detail = await (await handleMyRechargeOrder(request(jwt()), env, options, "pay-1")).json();
  assert.deepEqual(detail, { recharge: { order: expectedOrder } });
  assert.equal(Object.keys(detail.recharge.order).length, 17);
  // Historical unpaid order past expires_at reads as expired, not
  // entry_ready forever (which wedged the Portal recharge dialog).
  const staleEnv = envWith(syncDb({
    ...syncRows,
    platform_payment_orders: [{
      ...syncRows.platform_payment_orders[0], status: "entry_ready",
      wallet_operation_ref: null, wallet_lot_ref: null,
    }],
  }));
  const stale = await (await handleMyRechargeOrders(request(jwt()), staleEnv, options)).json();
  assert.equal(stale.recharges[0].status, "expired");
  assert.equal(stale.recharges[0].nextAction, null);
});

test("recharge reads: expectedBonusCoinUnits rides only with RECHARGE_BONUS_ENABLED on", async () => {
  resetCognitoJwksCacheForTests();
  // Stored row carries a pinned bonus snapshot of 3 (0055 column).
  const rows = {
    ...syncRows,
    platform_payment_orders: [{
      ...syncRows.platform_payment_orders[0], expected_bonus_coin_units: 3,
    }],
  };
  // Switch on: list and detail both carry the key (18 fields),
  // value read from the pinned snapshot.
  const onEnv = { ...envWith(syncDb(rows)), RECHARGE_BONUS_ENABLED: "true" };
  const onList = await (await handleMyRechargeOrders(request(jwt()), onEnv, options)).json();
  assert.equal(Object.keys(onList.recharges[0]).length, 18);
  assert.equal(onList.recharges[0].expectedBonusCoinUnits, 3);
  const onDetail = await (await handleMyRechargeOrder(request(jwt()), onEnv, options, "pay-1")).json();
  assert.equal(Object.keys(onDetail.recharge.order).length, 18);
  assert.equal(onDetail.recharge.order.expectedBonusCoinUnits, 3);
  // Switch off (any value other than "true"): the same stored row
  // projects the exact pre-0055 17-field shape, key absent -- the
  // shape the exact-key-set mobile/Android parsers accept.
  const offEnv = { ...envWith(syncDb(rows)), RECHARGE_BONUS_ENABLED: "false" };
  const offList = await (await handleMyRechargeOrders(request(jwt()), offEnv, options)).json();
  assert.equal(Object.keys(offList.recharges[0]).length, 17);
  assert.equal("expectedBonusCoinUnits" in offList.recharges[0], false);
  const offDetail = await (await handleMyRechargeOrder(request(jwt()), offEnv, options, "pay-1")).json();
  assert.equal(Object.keys(offDetail.recharge.order).length, 17);
  assert.equal("expectedBonusCoinUnits" in offDetail.recharge.order, false);
});

test("identity-sync reads fail closed: unbound/revoked/disabled/anon/write-method", async () => {
  resetCognitoJwksCacheForTests();
  const variants = [
    [{ ...syncRows, platform_identity_bindings: [] }, 403],
    [{ ...syncRows, platform_identity_bindings: [{ ...bindingRow, status: "revoked", revoked_at_ms: 2000, updated_at_ms: 2000 }] }, 403],
    [{ ...syncRows, platform_accounts: [{ ...accountRow, status: "disabled" }] }, 403],
  ];
  for (const [rows, expected] of variants) {
    const env = envWith(syncDb(rows));
    for (const [name, handler] of syncHandlers) {
      const res = await handler(request(jwt()), env);
      assert.equal(res.status, expected, name);
      const text = JSON.stringify(await res.json());
      assert.ok(!text.includes("ord-1") && !text.includes("synthcode"), name);
    }
  }
  const env = envWith(syncDb(syncRows));
  for (const [name, handler] of syncHandlers) {
    assert.equal((await handler(request(null), env)).status, 401, name);
    const post = new Request("https://worker.test/v1/me", {
      method: "POST", headers: { authorization: `Bearer ${jwt()}` },
    });
    assert.equal((await handler(post, env)).status, 405, name);
  }
});

test("identity-sync reads: missing table 503, bad query/ref 400, absent detail 404", async () => {
  resetCognitoJwksCacheForTests();
  const missingEnv = envWith(syncDb(syncRows, {
    missing: ["platform_coin_commerce_orders", "platform_ads_consent_decisions"],
  }));
  assert.equal((await handleMyCommerceOrders(request(jwt()), missingEnv, options)).status, 503);
  assert.equal((await handleMyAdsConsent(request(jwt()), missingEnv, options)).status, 503);

  const env = envWith(syncDb(syncRows));
  const badQuery = new Request("https://worker.test/v1/me/commerce/orders?limit=0", {
    headers: { authorization: `Bearer ${jwt()}` },
  });
  assert.equal((await handleMyCommerceOrders(badQuery, env, options)).status, 400);
  const unknownQuery = new Request("https://worker.test/v1/me/usage?accountId=other", {
    headers: { authorization: `Bearer ${jwt()}` },
  });
  assert.equal((await handleMyUsage(unknownQuery, env, options)).status, 400);
  assert.equal(
    (await handleMyCommerceOrder(request(jwt()), env, options, "../etc")).status, 400);

  const emptyEnv = envWith(syncDb({ ...syncRows, platform_coin_commerce_orders: [] }));
  assert.equal(
    (await handleMyCommerceOrder(request(jwt()), emptyEnv, options, "ord-x")).status, 404);
});

import worker from "../src/index.mjs";
test("index mounts identity-sync reads GET-only behind auth", async () => {
  resetCognitoJwksCacheForTests();
  const env = envWith(syncDb(syncRows));
  // No fetcher injection through index: unauthenticated must still 401
  // before any JWKS fetch, and writes must 405 without touching D1.
  const anon = await worker.fetch(
    new Request("https://worker.test/v1/me/commerce/orders"), env);
  assert.equal(anon.status, 401);
  const post = await worker.fetch(new Request(
    "https://worker.test/v1/me/commerce/orders", { method: "POST" }), env);
  assert.equal(post.status, 405);
  const unknown = await worker.fetch(
    new Request("https://worker.test/v1/me/resources/current"), env);
  assert.equal(unknown.status, 404);
});

test("catalog and commerce orders carry the full Portal contract", async () => {
  resetCognitoJwksCacheForTests();
  const env = envWith(syncDb(syncRows));
  const catalog = await (await handleCatalogOffers(request(jwt()), env, options)).json();
  assert.deepEqual(Object.keys(catalog.offers[0]).sort(), [
    "acceptedCoinTypes", "baseCoinUnits", "category", "delivery",
    "importantNotices", "offerRef", "offerVersionRef", "referencePrice",
    "summary", "title",
  ]);
  assert.equal(catalog.offers[0].delivery.kind, "subscription_plan");
  const orders = await (await handleMyCommerceOrders(request(jwt()), env, options)).json();
  assert.deepEqual(Object.keys(orders), ["orders", "nextCursor"]);
  assert.equal(orders.nextCursor, null);
  assert.deepEqual(Object.keys(orders.orders[0]).sort(), [
    "allocation", "amountUnits", "cancelUntil", "createdAt", "fulfillment",
    "offer", "orderRef", "paymentStatus", "updatedAt",
  ]);
  assert.ok(!("version" in orders.orders[0].offer));
  assert.deepEqual(orders.orders[0].fulfillment, { status: "delivered", safeCode: null });
});

test("catalog responses keep the exact top-level shape the Portal parser requires", async () => {
  // Portal offerListWrapper is exactObject(input, ["offers"]) and the
  // detail wrapper is exactObject(input, ["offer"]): any additive
  // top-level field fails the whole catalog closed in the client
  // (commerce_request_failed) and both shops — marketplace and
  // gift-card mall, which share listOffers — render nothing. #1236's
  // slopeBilling disclosure rode the list response and did exactly
  // that (2026-12-31 hotfix). Pin both top-level key sets.
  resetCognitoJwksCacheForTests();
  const env = envWith(syncDb(syncRows));
  const catalog = await (await handleCatalogOffers(request(jwt()), env, options)).json();
  assert.deepEqual(Object.keys(catalog), ["offers"]);
  const detail = await (await handleCatalogOffer(request(jwt()), env, options, "offer-1")).json();
  assert.deepEqual(Object.keys(detail), ["offer"]);
});

test("captured order without a delivery command reads pending, never not_requested", async () => {
  resetCognitoJwksCacheForTests();
  const base = syncRows.platform_coin_commerce_orders[0];
  const rowsFor = (paymentStatus) => ({
    ...syncRows,
    platform_coin_commerce_orders: [{
      ...base, payment_status: paymentStatus,
      fulfillment_status: null, fulfillment_safe_code: null,
    }],
  });
  // The strict client rejects captured + not_requested; the read
  // projection must mirror the write projection (#1067).
  const captured = await (await handleMyCommerceOrder(
    request(jwt()), envWith(syncDb(rowsFor("captured"))), options, "ord-1")).json();
  assert.deepEqual(captured.order.fulfillment, { status: "pending", safeCode: null });
  const held = await (await handleMyCommerceOrder(
    request(jwt()), envWith(syncDb(rowsFor("held"))), options, "ord-1")).json();
  assert.deepEqual(held.order.fulfillment, { status: "not_requested", safeCode: null });
});

test("commerce orders list skips unparseable legacy rows, response keys stay exactly orders+nextCursor", async () => {
  resetCognitoJwksCacheForTests();
  const good = syncRows.platform_coin_commerce_orders[0];
  const rows = {
    ...syncRows,
    platform_coin_commerce_orders: [
      { ...good, order_ref: "ord-bad-json", offer_snapshot_json: "{not json" },
      good,
      { ...good, order_ref: "ord-bad-shape",
        allocation_snapshot_json: JSON.stringify({ not: "an array" }) },
      { ...good, order_ref: "ord-bad-snapshot",
        offer_snapshot_json: JSON.stringify(["array", "snapshot"]) },
    ],
  };
  const res = await handleMyCommerceOrders(
    request(jwt()), envWith(syncDb(rows)), options);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.orders.length, 1);
  assert.equal(body.orders[0].orderRef, "ord-1");
  // The skipped-row count is log-only. The mobile client's
  // orderPageProjection accepts exactly {orders, nextCursor}; #1221's
  // additive top-level `skipped` field failed the whole page closed
  // for every signed-in mobile user. Pin the exact key set, with and
  // without bad rows on the page.
  assert.deepEqual(Object.keys(body), ["orders", "nextCursor"]);
  assert.ok(!("skipped" in body));
  const clean = await (await handleMyCommerceOrders(
    request(jwt()), envWith(syncDb(syncRows)), options)).json();
  assert.deepEqual(Object.keys(clean), ["orders", "nextCursor"]);
  assert.equal(clean.orders.length, 1);
});

test("plan-switch state: current renew at catalog price, others ordinary", async () => {
  resetCognitoJwksCacheForTests();
  const rows = {
    ...syncRows,
    platform_entitlements: [{
      plan: "offerv_plan_365d_200gb_monthly_v1",
      valid_until: "2027-09-05T00:00:00.000Z",
    }],
    platform_scheduled_plan_switches: [{
      to_offer_version_ref: "offerv_plan_30d_50gb_monthly_v1",
      effective_at: "2027-09-05T00:00:00.000Z", status: "scheduled",
    }],
    platform_coin_commerce_offer_versions: [
      { offer_ref: "offer_plan_30d_50gb_monthly", base_coin_units: 20 },
      { offer_ref: "offer_plan_30d_100gb_monthly", base_coin_units: 30 },
      { offer_ref: "offer_plan_365d_200gb_monthly", base_coin_units: 200 },
    ],
  };
  const env = envWith(syncDb(rows));
  const res = await handleMyPlanSwitchState(request(jwt()), env, options);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    current: { offerRef: "offer_plan_365d_200gb_monthly", validUntil: "2027-09-05T00:00:00.000Z" },
    pendingSwitch: { toOfferRef: "offer_plan_30d_50gb_monthly", effectiveAt: "2027-09-05T00:00:00.000Z" },
    offers: [
      { offerRef: "offer_plan_30d_50gb_monthly", action: "unavailable", chargeUnits: null, creditUnits: null, effectiveAt: null, reasonCode: null },
      { offerRef: "offer_plan_30d_100gb_monthly", action: "unavailable", chargeUnits: null, creditUnits: null, effectiveAt: null, reasonCode: null },
      { offerRef: "offer_plan_365d_200gb_monthly", action: "current_renew", chargeUnits: 200, creditUnits: 0, effectiveAt: null, reasonCode: null },
    ],
  });
  // No entitlement: current/pending null, all ordinary, never an error.
  const empty = envWith(syncDb({
    ...rows, platform_entitlements: [], platform_scheduled_plan_switches: [],
  }));
  const res2 = await handleMyPlanSwitchState(request(jwt()), empty, options);
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.current, null);
  assert.equal(body2.pendingSwitch, null);
  assert.ok(body2.offers.every((o) => o.action === "unavailable" && o.reasonCode === null));
  assert.equal((await handleMyPlanSwitchState(request(null), env, options)).status, 401);
});

test("referral profile: no/invalid current policy projects null/null, fields never omitted", async () => {
  resetCognitoJwksCacheForTests();
  for (const policies of [
    [],
    [{ policy_json: "not-json" }],
    [{ policy_json: JSON.stringify({ policyRef: "policy1", attributionDays: 9999 }) }],
  ]) {
    const env = envWith(syncDb({ ...syncRows, platform_referral_policies: policies }));
    const res = await handleMyReferralProfile(request(jwt()), env, options);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      profile: {
        eligible: true, linkPath: "/r/synthcode",
        policy: null, attributionDays: null,
      },
    });
  }
  // No profile yet: eligible, no link, policy still projected.
  const fresh = envWith(syncDb({ ...syncRows, platform_referral_profiles: [] }));
  const freshBody = await (await handleMyReferralProfile(
    request(jwt()), fresh, options)).json();
  assert.equal(freshBody.profile.eligible, true);
  assert.equal(freshBody.profile.linkPath, null);
  assert.equal(freshBody.profile.attributionDays, 60);
  assert.equal(freshBody.profile.policy.policyRef, "policy1");
});

test("plan-switch order carries planSwitch so amount above base parses", async () => {
  resetCognitoJwksCacheForTests();
  const base = syncRows.platform_coin_commerce_orders[0];
  const rows = {
    ...syncRows,
    platform_coin_commerce_orders: [{
      ...base, amount_units: 35,
      plan_switch_kind: "upgrade_inplace",
      plan_switch_credit_units: 0,
      plan_switch_charge_units: 35,
      plan_switch_effective_at: null,
      plan_switch_cancels_switch_ref: null,
    }],
  };
  const body = await (await handleMyCommerceOrders(
    request(jwt()), envWith(syncDb(rows)), options)).json();
  assert.deepEqual(Object.keys(body), ["orders", "nextCursor"]);
  assert.deepEqual(body.orders[0].planSwitch, {
    kind: "upgrade_inplace", creditUnits: 0, chargeUnits: 35,
    effectiveAt: null, cancelsPendingDowngrade: false,
  });
});
