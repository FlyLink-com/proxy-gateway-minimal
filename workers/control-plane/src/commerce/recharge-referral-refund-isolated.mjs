// Recharge / referral / refund isolated slice.
//
// Mirrors BWH semantics where they exist: payment order created ->
// verified callback -> paid_coins lot credited -> order credited;
// first-recharge referral accrual (pending reward lot, confirmation
// release, refund reversal). Capture-after refund and entitlement
// revocation have NO BWH precedent; this slice defines them as an
// isolated refund record (consumed -> available lot reversal +
// entitlement revoked) without changing the commerce order status
// machine. Yi accepted these semantics as-is on 2026-12-08
// (recommended path): capture-after refund returns consumed units
// to available, revokes the entitlement in the same batch, leaves
// the commerce order status untouched, is idempotent by key, and
// a second refund of the same order under a new key is rejected.
// Referral reversal is monotonic in cumulative refunded paid
// units. Production entry is per-domain gated in
// business-write-routes.mjs (refund: REFUND_WRITE_PRODUCTION_ENABLED,
// default closed); synthetic rehearsal stays marker-bound.
//
// Isolation: every entry point requires the D1
// checkout_candidate_marker synthetic_only row and an epoch-fenced
// batch. Callback verification is a synthetic HMAC fixture scheme,
// not a payment provider integration.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createEpochFencedD1Global } from "../epoch-fenced-d1.mjs";
import { WriterAuthorityGlobalRepository, WriterAuthorityGlobalError } from "../writer-authority-global.mjs";
import { assertGateMarker, markerGuardSql } from "../business-write-gate.mjs";
import { CommerceRepository } from "../repositories/commerce-repository.mjs";
import { WalletRepository } from "../repositories/wallet-repository.mjs";
import { ReferralRepository } from "../repositories/referral-repository.mjs";
import { xsdEntryUrl } from "../xsd-create-client.mjs";
import { buildNotificationInsert } from "../repositories/notification-repository.mjs";
import {
  paymentCreditedNotification,
  referralRewardNotification,
} from "../notification-events.mjs";
import {
  RECHARGE_BONUS_SOURCE_TYPE, RECHARGE_BONUS_VALIDITY_DAYS,
  isValidBonusCoinUnits,
} from "../recharge-bonus-policy.mjs";

const digest = (kind, value) => createHmac("sha256", "isolated fixtures only: not a migration key")
  .update(kind + "\0" + value).digest("hex");
const ref = (prefix) => prefix + "_" + crypto.randomUUID().replaceAll("-", "");
function reject(code) { throw Object.assign(new Error(code), { code }); }

// Digest-column keys (runbook Appendix E): D1 holds only
// create_idempotency_key_digest / event_dedupe_key_digest. With a
// production receiptCodec, write the runtime digest and read
// [runtime, legacy] so pre-switch loaded rows replay-hit once.
// Without a codec (synthetic rehearsal, gate closed) fall back to
// the fixture digest; plaintext keys never enter a digest column.
async function digestKeys(codec, method, scope, raw, fallbackKind) {
  const keys = codec ? await codec[method](scope, raw)
    : { write: digest(fallbackKind, raw), read: [digest(fallbackKind, raw)] };
  if (!keys || typeof keys.write !== "string" || !Array.isArray(keys.read)
      || keys.read.length < 1 || keys.read.length > 8
      || new Set(keys.read).size !== keys.read.length
      || !keys.read.includes(keys.write)
      || keys.read.some((x) => typeof x !== "string" || !x || x.length > 120)) {
    reject("receipt_codec_invalid");
  }
  return { write: keys.write, readJson: JSON.stringify(keys.read) };
}


// Real D1 payment-table column completion (runbook blocker 6).
// Values mirror the BWH payment-store contract
// (server/services/platform/payment-store.mjs +
// payment-recharge-offer-catalog.mjs + state.mjs XSD assembly):
// quote_version 1 / currency_exponent 2 from the production CNY
// price book, quote_digest = sha256 of the canonical offer JSON,
// adapter xsd_v1, merchant binding xsd_production_primary, and a
// payment method that must come from configuration
// (PLATFORM_XSD_PAYMENT_METHOD on BWH) -- never guessed here.
// Synthetic rehearsal without injected config is labelled
// synthetic_fixture so a fixture row can never pose as production.
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const sha256 = (value) => createHash("sha256").update(value, "utf8").digest("hex");
function paymentConfig(config, gateMode) {
  if (config === null || config === undefined) {
    if (gateMode === "production") reject("payment_config_invalid");
    return { adapterKey: "synthetic_fixture", paymentMethod: "alipay",
      merchantBindingRef: "synthetic_fixture" };
  }
  const { adapterKey, paymentMethod, merchantBindingRef } = config;
  if (!SAFE_REF.test(adapterKey ?? "") || !SAFE_REF.test(merchantBindingRef ?? "")
      || !["alipay", "wechat_pay"].includes(paymentMethod)) {
    reject("payment_config_invalid");
  }
  return { adapterKey, paymentMethod, merchantBindingRef };
}
function quoteDigest(offer, gateMode) {
  return sha256(JSON.stringify({
    offerRef: offer.offer_ref, quoteVersion: 1,
    paidCoinUnits: offer.paid_coin_units,
    // The bonus snapshot is part of the quote: changing the
    // ladder must change the digest, or the snapshot has no
    // integrity anchor (0055).
    bonusCoinUnits: offer.bonus_coin_units ?? 0,
    amountMinor: offer.amount_minor,
    currency: offer.currency, currencyExponent: 2,
    environment: gateMode === "production" ? "production" : "sandbox",
  }));
}
// BWH coordinator providerRef: kind + ":" + sha256(JSON.stringify(
// orderRef)).slice(0,48).
const attemptRefFor = (orderRef) =>
  "attempt_callback:" + sha256(JSON.stringify(orderRef)).slice(0, 48);

// Failure diagnostics persist a sanitized "diag-*" shape in
// provider_order_ref (see obtainEntryAndMarkReady) because Worker
// logs are not readable with current token scopes. A diag value is
// NOT a provider identity: it must never block a later legitimate
// callback, never be projected as providerOrderRef, and settlement
// overwrites it with the real provider ref (#1171 P1).
const isDiagProviderRef = (value) =>
  typeof value === "string" && value.startsWith("diag-");

async function assertIsolated(db, epoch, gateMode = "synthetic") {
  try { await assertGateMarker(db, gateMode); }
  catch (error) { reject(error?.code ?? "checkout_isolation_required"); }
  await new WriterAuthorityGlobalRepository(db).assertWritableGlobal(epoch);
}

function identityGuard(identity, accountId) {
  if (identity === null || identity === undefined) return { sql: "1", args: [] };
  const issuer = identity.issuerRef ?? "portal";
  if (!["portal", "cognito-portal"].includes(issuer)) reject("checkout_identity_changed");
  return {
    sql: `EXISTS(SELECT 1 FROM platform_identity_bindings
      WHERE id=? AND issuer_ref=? AND subject_ref=? AND account_id=? AND status='active'
      AND ?>CAST(unixepoch('subsec')*1000 AS INTEGER))`,
    args: [identity.bindingId, issuer, identity.subjectRef, accountId, identity.expiresAtMs],
  };
}

const markerGuard = (gateMode) => markerGuardSql(gateMode);

async function walletOf(db, accountId) {
  const wallet = await new WalletRepository(db).findWalletByAccount(accountId);
  if (!wallet || wallet.status !== "active") reject("wallet_unavailable");
  // Callers below and buildCreditStatements take the raw row shape
  // (wallet_ref / version); the repository returns camelCase.
  return {
    wallet_ref: wallet.walletRef,
    account_id: wallet.accountId,
    status: wallet.status,
    version: wallet.version,
    created_at: wallet.createdAt,
    updated_at: wallet.updatedAt,
  };
}

// Plan C (Yi 2027-01-02): credit entry points ensure the wallet
// first, restoring the BWH "a credit creates the wallet on the
// spot" semantic the Worker rewrite kept only in giftcard
// fulfillment. The ensure runs as its own epoch-fenced batch ahead
// of the credit batch (never inside it); every guard in the credit
// batch still re-checks the wallet row, and a wallet that is not
// active -- or an account that is not active, which the shared
// ensure refuses to create for -- keeps failing with exactly the
// wallet_unavailable walletOf produced. Settle/reversal below keep
// walletOf: their accrual could only have landed in an existing
// wallet, so there is nothing to ensure.
async function ensureWalletOf(db, fencedDb, accountId, gateMode, at) {
  const wallet = await new WalletRepository(db).ensureWalletByAccount({
    accountId, at,
    guardSql: markerGuard(gateMode), guardArgs: [], writeDb: fencedDb,
  });
  if (wallet.status !== "active") reject("wallet_unavailable");
  return {
    wallet_ref: wallet.walletRef,
    account_id: wallet.accountId,
    status: wallet.status,
    version: wallet.version,
    created_at: wallet.createdAt,
    updated_at: wallet.updatedAt,
  };
}

// Wallet credits now come from WalletRepository.buildCreditStatements
// (same six statements; the caller supplies the complete guard,
// isolation marker included, and maps the descriptors through its
// local s() helper into the epoch-fenced batch).

function orderProjection(row, nextAction = null, bonusEnabled = false) {
  // BWH coordinator publicOrder: an unpaid order past expires_at
  // reads as expired. A replayed historical order must not come back
  // as entry_ready/pending forever and block a fresh recharge.
  const expired = ["created", "entry_ready", "pending"].includes(row.status)
    && Date.parse(row.expires_at) <= Date.now();
  return {
    orderRef: row.payment_order_ref, offerRef: row.offer_ref,
    quoteVersion: Number(row.quote_version),
    expectedPaidCoinUnits: Number(row.expected_paid_coin_units),
    // 0055: the pinned bonus snapshot rides the projection ONLY
    // while RECHARGE_BONUS_ENABLED is on (the route passes the
    // flag in). With the switch off the order must stay
    // byte-equivalent to the pre-0055 17-field contract: the
    // mobile/Android clients parse orders with an exact key set,
    // so a present-but-zero 18th key fails the create response
    // on those clients (v234 regression). The snapshot itself
    // stays pinned in the stored row either way, and crediting
    // only ever reads the row.
    ...(bonusEnabled
      ? { expectedBonusCoinUnits: Number(row.expected_bonus_coin_units ?? 0) }
      : {}),
    amountMinor: Number(row.amount_minor), currency: row.currency,
    currencyExponent: Number(row.currency_exponent),
    adapterKey: row.adapter_key, paymentMethod: row.payment_method,
    status: expired ? "expired" : row.status,
    providerOrderRef: isDiagProviderRef(row.provider_order_ref)
      ? null : row.provider_order_ref ?? null,
    nextAction: expired ? null : nextAction, walletOperationRef: row.wallet_operation_ref ?? null,
    walletLotRef: row.wallet_lot_ref ?? null, expiresAt: row.expires_at,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

// Obtain the provider entry for a 'created' production order and
// transition it to entry_ready with its create receipt. Used by the
// first create and by same-key recovery: if the first entry call
// failed, the order sits in 'created' with no receipt and no payment
// entry, so returning it as-is wedges the user on "confirm this
// order" forever. Recovery must NOT re-call with the same
// mch_order_no: XSD registered the first attempt and answers a
// same-number retry with code 400 重复订单 and no entry (wechat
// 2026-12-24/25: every order stuck 'created', provider success
// 0/44). Recovery therefore obtains the entry under a fresh
// suffixed provider ref ("<paymentOrderRef>-r<8 hex>"); the failed
// attempts never handed the user an entry, so no second payable
// entry exists. The callback/query mapping strips the suffix back
// to the internal order (xsdProviderOrderRefMapping) while the
// full suffixed ref is stored as provider_order_ref and must
// match exactly before crediting.
async function obtainEntryAndMarkReady({
  db, epoch, gateMode, createEntry, row, recovery = false, bonusEnabled = false,
}) {
  const paymentOrderRef = row.payment_order_ref;
  const providerOrderRef = recovery
    ? `${paymentOrderRef}-r${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`
    : paymentOrderRef;
  let entry;
  try {
    entry = await createEntry({
      // The create client sends this as mch_order_no.
      paymentOrderRef: providerOrderRef,
      amountMinor: Number(row.amount_minor),
      paymentMethod: row.payment_method,
    });
  } catch (error) {
    // Persist the sanitized failure shape (stage/provider code/
    // entry scheme-host-path-querykeys-length, never the entry
    // value) on the still-'created' order so the rejection
    // layer is readable from D1; Worker logs are not readable
    // with current token scopes. Best-effort: a diag write
    // failure must not mask the original rejection. FIRST diag
    // only: a recovery retry's failure (e.g. 重复订单) must never
    // overwrite the first failure's shape, which is the decisive
    // evidence for why the entry was not obtained. A later
    // successful recovery overwrites provider_order_ref with the
    // real provider ref.
    const shape = typeof error?.diagShape === "string"
      && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(error.diagShape)
      ? error.diagShape : null;
    if (shape) {
      try {
        const f = createEpochFencedD1Global(db, epoch);
        await f.batch([
          f.prepare(
            `UPDATE platform_payment_orders SET provider_order_ref=?
             WHERE payment_order_ref=? AND status='created'
               AND provider_order_ref IS NULL`,
          ).bind(shape, paymentOrderRef),
        ]);
      } catch { /* diag only */ }
    }
    throw error;
  }
  // Shared strict validation: XSD-hosted https for either
  // channel, weixin://wxpay/bizpayurl?pr=... for wechat_pay
  // only. A bare https:// prefix check rejected every WeChat
  // native entry here even after the create client accepted it.
  const entryUrl = xsdEntryUrl(entry?.url, row.payment_method);
  if (!entryUrl) {
    reject("recharge_order_not_created");
  }
  const f = createEpochFencedD1Global(db, epoch);
  const acceptedAt = new Date().toISOString();
  // next_action trio stays NULL: the entry URL is transient (never
  // stored), and the receipts CHECK requires type/url/expires to be
  // all-null or all-set. Writing type='redirect' with no URL made
  // every production create batch abort on the CHECK, leaving the
  // order 'created' even though XSD had created its order
  // (2026-12-09 recharge outage, third layer). The receipt INSERT is
  // guarded, the order UPDATE unguarded by design; the caller
  // re-reads the order below and fails closed unless entry_ready.
  await new CommerceRepository(f).markOrderEntryReady({
    paymentOrderRef,
    providerOrderRef,
    amountMinor: Number(row.amount_minor),
    currency: row.currency,
    expectedPaidCoinUnits: Number(row.expected_paid_coin_units),
    acceptedAt,
    guardSql: markerGuard(gateMode),
    guardArgs: [],
  });
  const readyRow = await db.prepare(
    "SELECT * FROM platform_payment_orders WHERE payment_order_ref=?")
    .bind(paymentOrderRef).first();
  // The stored provider ref must be the one this entry was
  // obtained under; a concurrent recovery that won the
  // 'created'->'entry_ready' transition stored its own suffixed
  // ref, and handing out this entry would give the user a QR
  // whose callback conflicts instead of crediting.
  if (readyRow?.status !== "entry_ready"
      || readyRow.provider_order_ref !== providerOrderRef) {
    reject("recharge_order_not_created");
  }
  return orderProjection(readyRow,
    { type: "redirect", url: entryUrl, expiresAt: row.expires_at },
    bonusEnabled);
}

// POST-equivalent: create a recharge payment order. Synthetic mode
// reads the fixture catalog; production mode reads only the injected
// catalog offer and immediately obtains the XSD payment entry
// (BWH coordinator semantics: created -> entry_ready with a create
// receipt; entry URL is returned transiently, D1 stores only
// next_action_type/expires). Amounts never come from the body.
// Shared same-key lookup for the create path and its replay
// probes. Returns the stored order row (or null), the digest
// keys and the request-digest matcher, so a probe can never
// drift from the semantics of the create it guards.
async function lookupRechargeOrderByKey({
  db, accountId, offerRef, idempotencyKey, receiptCodec, pay,
}) {
  const requestDigest = digest("create_recharge_order",
    accountId + "\0" + offerRef + "\0" + pay.paymentMethod);
  // Pre-wechat orders digested without the method; accept that
  // legacy digest on replay so an in-flight key survives deploy.
  const legacyRequestDigest = digest("create_recharge_order", accountId + "\0" + offerRef);
  const digestMatches = (value) => value === requestDigest
    || (pay.paymentMethod === "alipay" && value === legacyRequestDigest);
  const keys = await digestKeys(receiptCodec, "paymentOrder",
    "portal:" + accountId, idempotencyKey, "create_recharge_order_key");
  const existing = await db.prepare(
    `SELECT * FROM platform_payment_orders WHERE account_id=?
       AND create_idempotency_key_digest IN (SELECT value FROM json_each(?))`)
    .bind(accountId, keys.readJson).first();
  return { existing, digestMatches, keys, requestDigest };
}

// Read-only replay probe for channel gates (payment circuit):
// classifies what a same-key retry would do inside
// createRechargeOrderIsolated WITHOUT performing it.
//   kind "replay": an order exists and replaying it is a pure
//     read (no provider entry call, no write) -- gates must
//     let it through, so a committed order survives a lost
//     response even while its channel is circuit-open.
//   kind "needs_entry": an order exists but is still 'created'
//     and unexpired, so replay would re-request the provider
//     entry -- gates still apply.
//   kind "none": no order for this key; a create would write.
// A stored order whose request digest does not match rejects
// idempotency_key_reused, exactly as the create path does.
export async function findRechargeOrderReplay({
  db, accountId, offerRef, idempotencyKey,
  receiptCodec = null, paymentConfig: config = null, gateMode = "synthetic",
}) {
  if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey)) {
    reject("invalid_idempotency_key");
  }
  const pay = paymentConfig(config, gateMode);
  const { existing, digestMatches } = await lookupRechargeOrderByKey({
    db, accountId, offerRef, idempotencyKey, receiptCodec, pay,
  });
  if (!existing) return { kind: "none" };
  if (!digestMatches(existing.create_request_digest)) reject("idempotency_key_reused");
  const needsEntry = gateMode === "production" && existing.status === "created"
    && Date.parse(existing.expires_at) > Date.now();
  return { kind: needsEntry ? "needs_entry" : "replay", status: existing.status };
}

export async function createRechargeOrderIsolated({
  db, epoch, accountId, offerRef, idempotencyKey, identity = null, gateMode = "synthetic",
  receiptCodec = null, paymentConfig: config = null,
  catalogOffer = null, createEntry = null, bonusEnabled = false,
}) {
  await assertIsolated(db, epoch, gateMode);
  if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey)) {
    reject("invalid_idempotency_key");
  }
  let offer;
  if (gateMode === "production") {
    if (!catalogOffer || catalogOffer.offerRef !== offerRef
        || !Number.isSafeInteger(catalogOffer.coinUnits) || catalogOffer.coinUnits <= 0
        || !Number.isSafeInteger(catalogOffer.amountMinor) || catalogOffer.amountMinor <= 0
        || catalogOffer.currency !== "CNY" || catalogOffer.provider !== "xsd"
        || (catalogOffer.bonusCoinUnits !== undefined
          && !isValidBonusCoinUnits(catalogOffer.bonusCoinUnits))
        || typeof createEntry !== "function") {
      reject("payment_config_invalid");
    }
    // Snapshot the effective bonus at creation time (0055): the
    // catalog offer handed in by the route already carries the
    // resolved ladder value (Admin policy ?? env default) when
    // the master switch is on, and no bonusCoinUnits key at all
    // when it is off -- either way the pinned value below is the
    // only value crediting will ever read.
    offer = { offer_ref: catalogOffer.offerRef,
      paid_coin_units: catalogOffer.coinUnits,
      bonus_coin_units: catalogOffer.bonusCoinUnits ?? 0,
      amount_minor: catalogOffer.amountMinor, currency: "CNY" };
  } else {
    offer = await db.prepare(
      "SELECT * FROM checkout_fixture_recharge_offers WHERE offer_ref=? AND status='published'")
      .bind(offerRef).first().catch(() => null);
    if (!offer) reject("offer_unavailable");
    if (offer.currency !== "CNY") reject("offer_unavailable");
    offer = { ...offer, bonus_coin_units: 0 };
  }
  const pay = paymentConfig(config, gateMode);
  const { existing, digestMatches, keys, requestDigest } = await lookupRechargeOrderByKey({
    db, accountId, offerRef, idempotencyKey, receiptCodec, pay,
  });
  if (existing) {
    if (!digestMatches(existing.create_request_digest)) reject("idempotency_key_reused");
    // Same-key recovery of an order whose first provider entry call
    // failed: it is still 'created' and unexpired, so obtain the
    // entry now instead of returning a dead "creating" order.
    if (gateMode === "production" && existing.status === "created"
        && Date.parse(existing.expires_at) > Date.now()
        && typeof createEntry === "function") {
      const order = await obtainEntryAndMarkReady({
        db, epoch, gateMode, createEntry, row: existing, recovery: true,
        bonusEnabled,
      });
      return { paymentOrderRef: existing.payment_order_ref,
        status: order.status, order, replayed: true };
    }
    const order = orderProjection(existing, null, bonusEnabled);
    return { paymentOrderRef: existing.payment_order_ref, status: order.status,
      order, replayed: true };
  }
  const ident = identityGuard(identity, accountId);
  const at = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 900_000).toISOString();
  const paymentOrderRef = ref("payorder");
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  try {
    await f.batch([
      s(`INSERT INTO platform_payment_orders(payment_order_ref,account_id,offer_ref,
        create_idempotency_key_digest,create_request_digest,quote_version,
        expected_paid_coin_units,expected_bonus_coin_units,amount_minor,currency,currency_exponent,
        quote_digest,adapter_key,payment_method,merchant_binding_ref,status,
        latest_receipt_ref,wallet_operation_ref,wallet_lot_ref,
        bonus_wallet_operation_ref,bonus_wallet_lot_ref,provider_order_ref,
        expires_at,created_at,updated_at)
        SELECT ?,?,?,?,?,1,?,?,?,?,2,?,?,?,?,CASE WHEN ${markerGuard(gateMode)}
        AND EXISTS(SELECT 1 FROM platform_accounts WHERE id=? AND status='active')
        AND (${ident.sql})
        ${gateMode === "production" ? "" : `AND EXISTS(SELECT 1 FROM checkout_fixture_recharge_offers
          WHERE offer_ref=? AND status='published'
            AND paid_coin_units=? AND amount_minor=? AND currency=?)`}
        THEN 'created' ELSE NULL END,NULL,NULL,NULL,NULL,NULL,NULL,?,?,?`,
        paymentOrderRef, accountId, offerRef, keys.write, requestDigest,
        offer.paid_coin_units, offer.bonus_coin_units, offer.amount_minor, offer.currency,
        quoteDigest(offer, gateMode), pay.adapterKey, pay.paymentMethod,
        pay.merchantBindingRef,
        accountId, ...ident.args,
        ...(gateMode === "production" ? []
          : [offerRef, offer.paid_coin_units, offer.amount_minor, offer.currency]),
        expiresAt, at, at),
    ]);
  } catch (error) {
    if (error instanceof WriterAuthorityGlobalError) throw error;
    const replay = await db.prepare(
      `SELECT * FROM platform_payment_orders WHERE account_id=?
         AND create_idempotency_key_digest IN (SELECT value FROM json_each(?))`)
      .bind(accountId, keys.readJson).first();
    if (replay && digestMatches(replay.create_request_digest)) {
      const order = orderProjection(replay, null, bonusEnabled);
      return { paymentOrderRef: replay.payment_order_ref, status: order.status,
        order, replayed: true };
    }
    reject("recharge_order_not_created");
  }
  const createdRow = await db.prepare(
    "SELECT * FROM platform_payment_orders WHERE payment_order_ref=?")
    .bind(paymentOrderRef).first();
  if (gateMode !== "production") {
    return { paymentOrderRef, status: "created",
      order: orderProjection(createdRow, null, bonusEnabled), replayed: false };
  }
  // Production: obtain the XSD entry now (BWH create semantics).
  // Failure leaves the order 'created' with no receipt; a same-key
  // replay recovers it via obtainEntryAndMarkReady above.
  const order = await obtainEntryAndMarkReady({
    db, epoch, gateMode, createEntry, row: createdRow, bonusEnabled,
  });
  return { paymentOrderRef, status: "entry_ready", order, replayed: false };
}

export function syntheticCallbackSignature(secret, fields) {
  return createHmac("sha256", secret)
    .update([fields.paymentOrderRef, fields.providerEventRef,
      fields.amountMinor, fields.currency].join("\0"))
    .digest("hex");
}

// Synthetic payment callback: HMAC-verified, deduped by provider
// event, credits paid_coins and closes the order in one batch.
// Replaying the same event returns the credited result; the same
// event with different amount/currency conflicts.
export async function acceptRechargeCallbackIsolated({
  db, epoch, paymentOrderRef, providerEventRef, amountMinor, currency,
  signature, secret, gateMode = "synthetic", verifiedBy = null,
  receiptCodec = null, verifiedFact = null, paymentConfig: config = null,
  // User notification (2026-12-28): the caller passes the
  // notification write gate state; closed (default) assembles no
  // INSERT, so the credit batch is byte-identical to before.
  notificationWriteEnabled = false,
}) {
  await assertIsolated(db, epoch, gateMode);
  // verifiedBy="xsd": the route already verified the XSD MD5 form
  // signature with the injected merchant secret; never re-verify
  // with the synthetic scheme and never accept other verifiers.
  if (verifiedBy !== null && verifiedBy !== "xsd") reject("callback_signature_invalid");
  if (verifiedBy !== "xsd") {
    if (typeof secret !== "string" || secret.length < 16) reject("callback_secret_required");
    const expected = syntheticCallbackSignature(secret,
      { paymentOrderRef, providerEventRef, amountMinor, currency });
    const given = typeof signature === "string" ? signature : "";
    if (given.length !== expected.length
        || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
      reject("callback_signature_invalid");
    }
  }
  const order = await db.prepare(
    "SELECT * FROM platform_payment_orders WHERE payment_order_ref=?")
    .bind(paymentOrderRef).first();
  if (!order) reject("payment_order_not_found");
  // Verified-fact completion (BWH acceptVerifiedPayment contract):
  // provider order/capture refs, merchant scope + payload digests.
  // XSD fact comes from verifyXsdCallback + injected scope digest;
  // missing/invalid fact in production fails closed, zero credit.
  // Synthetic rehearsal derives labelled synthetic digests only.
  let fact = verifiedFact;
  if (verifiedBy === "xsd") {
    const hex64 = /^[a-f0-9]{64}$/;
    if (!fact || !SAFE_REF.test(fact.providerOrderRef ?? "")
        || !SAFE_REF.test(fact.providerCaptureRef ?? "")
        || !hex64.test(fact.merchantScopeDigest ?? "")
        || !hex64.test(fact.payloadDigest ?? "")
        || typeof fact.eventDedupeKey !== "string" || !fact.eventDedupeKey) {
      reject("callback_secret_required");
    }
    if (order.adapter_key && order.adapter_key !== "xsd_v1") reject("payment_event_conflict");
    if (order.merchant_binding_ref
        && order.merchant_binding_ref !== "xsd_production_primary") {
      reject("payment_event_conflict");
    }
    // Order records its own method (XSD callback does not name
    // one); either supported method is valid, config only proves
    // the adapter assembly, not this order's channel.
    if (config) paymentConfig(config, gateMode);
    if (order.payment_method
        && !["alipay", "wechat_pay"].includes(order.payment_method)) {
      reject("payment_event_conflict");
    }
  } else if (!fact) {
    fact = {
      providerOrderRef: paymentOrderRef,
      providerCaptureRef: providerEventRef,
      merchantScopeDigest: sha256("synthetic-merchant-scope"),
      payloadDigest: sha256([paymentOrderRef, providerEventRef,
        amountMinor, currency].join("\0")),
      eventDedupeKey: providerEventRef,
    };
  }
  if (order.provider_order_ref
      && !isDiagProviderRef(order.provider_order_ref)
      && order.provider_order_ref !== fact.providerOrderRef) {
    reject("payment_event_conflict");
  }
  const dedupeRaw = fact.eventDedupeKey;
  const keys = await digestKeys(receiptCodec, "paymentReceipt",
    "provider-event", dedupeRaw, "payment_event");
  const prior = await db.prepare(
    `SELECT * FROM platform_payment_receipts
       WHERE event_dedupe_key_digest IN (SELECT value FROM json_each(?))`)
    .bind(keys.readJson).first();
  if (prior) {
    if (prior.payment_order_ref !== paymentOrderRef
        || prior.amount_minor !== amountMinor || prior.currency !== currency) {
      reject("payment_event_conflict");
    }
    return { paymentOrderRef, status: order.status, replayed: true };
  }
  if (order.status === "credited") reject("payment_event_conflict");
  if (!["created", "entry_ready", "pending", "payment_verified"].includes(order.status)) {
    reject("payment_order_not_payable");
  }
  if (order.amount_minor !== amountMinor || order.currency !== currency) {
    reject("payment_amount_mismatch");
  }
  const at = new Date().toISOString();
  const f = createEpochFencedD1Global(db, epoch);
  const wallet = await ensureWalletOf(db, f, order.account_id, gateMode, at);
  const settlementRef = "payment_settlement_" + digest("settlement", dedupeRaw).slice(0, 32);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  const credit = new WalletRepository(db).buildCreditStatements({
    wallet, coinType: "paid_coins", amountUnits: order.expected_paid_coin_units,
    availability: "available", sourceType: "verified_payment_capture",
    sourceRef: settlementRef, sourceDigest: digest("credit_origin", settlementRef),
    actorScope: verifiedBy === "xsd" ? "payment:xsd" : "payment:synthetic",
    operationType: "credit_coins",
    idempotencyDigest: digest("credit_coins", settlementRef),
    requestDigest: digest("credit_request", settlementRef),
    actorType: "commerce_system", actorRef: verifiedBy === "xsd" ? "xsd_callback" : "synthetic_callback",
    guardSql: `${markerGuard(gateMode)} AND (EXISTS(SELECT 1 FROM platform_payment_orders
      WHERE payment_order_ref=? AND status IN ('created','entry_ready','pending','payment_verified')
        AND amount_minor=? AND currency=? AND expected_paid_coin_units=?)
      AND NOT EXISTS(SELECT 1 FROM platform_payment_receipts
        WHERE event_dedupe_key_digest IN (SELECT value FROM json_each(?))))`,
    guardArgs: [paymentOrderRef, amountMinor, currency,
      order.expected_paid_coin_units, keys.readJson],
    at,
  });
  // Recharge bonus segment (0055): when the order snapshot pins
  // a bonus, credit bonus_coins in the SAME epoch-fenced batch,
  // immediately after the paid credit. Version chaining is the
  // load-bearing detail: the paid credit's statements move the
  // wallet version V -> V+1, so the bonus credit MUST be built
  // against version V+1 (its receipt guard, ledger versions and
  // wallet UPDATE all key off it); building it against V would
  // fail its guard inside the batch and roll back the paid
  // credit too. bonus = 0 skips the segment entirely, keeping
  // the batch byte-equivalent to the pre-ladder shape.
  // Idempotency rides the existing layers: the receipt dedupe
  // above returns replays before any batch is assembled, the
  // shared guard re-checks it in-batch, and the credit-origin
  // UNIQUE(wallet, coin_type, source_type, source_ref) separates
  // the bonus origin (settlementRef + ":bonus") from the paid
  // one. The bonus refs land on the order row in the credited
  // UPDATE below (bonus_wallet_operation_ref / _lot_ref).
  const bonusUnits = Number(order.expected_bonus_coin_units ?? 0);
  const bonusCredit = bonusUnits > 0
    ? new WalletRepository(db).buildCreditStatements({
        wallet: { ...wallet, version: wallet.version + 1 },
        coinType: "bonus_coins", amountUnits: bonusUnits,
        availability: "available", sourceType: RECHARGE_BONUS_SOURCE_TYPE,
        sourceRef: settlementRef + ":bonus",
        sourceDigest: digest("credit_origin", settlementRef + ":bonus"),
        expiresAt: new Date(Date.parse(at)
          + RECHARGE_BONUS_VALIDITY_DAYS * 86_400_000).toISOString(),
        actorScope: verifiedBy === "xsd" ? "payment:xsd" : "payment:synthetic",
        operationType: "credit_coins",
        idempotencyDigest: digest("credit_coins", settlementRef + ":bonus"),
        requestDigest: digest("credit_request", settlementRef + ":bonus"),
        actorType: "commerce_system",
        actorRef: verifiedBy === "xsd" ? "xsd_callback" : "synthetic_callback",
        guardSql: `${markerGuard(gateMode)} AND (EXISTS(SELECT 1 FROM platform_payment_orders
          WHERE payment_order_ref=? AND status IN ('created','entry_ready','pending','payment_verified')
            AND amount_minor=? AND currency=? AND expected_paid_coin_units=?)
          AND NOT EXISTS(SELECT 1 FROM platform_payment_receipts
            WHERE event_dedupe_key_digest IN (SELECT value FROM json_each(?))))`,
        guardArgs: [paymentOrderRef, amountMinor, currency,
          order.expected_paid_coin_units, keys.readJson],
        at,
      })
    : null;
  const receiptRef = ref("payreceipt");
  try {
    await f.batch([
      ...credit.statements.map(({ sql, args }) => s(sql, ...args)),
      ...(bonusCredit
        ? bonusCredit.statements.map(({ sql, args }) => s(sql, ...args))
        : []),
      s(`INSERT INTO platform_payment_receipts(receipt_ref,payment_order_ref,
        attempt_ref,provider_request_ref,receipt_type,canonical_state,
        charge_certainty,provider_order_ref,provider_capture_ref,
        provider_event_ref,event_dedupe_key_digest,merchant_scope_digest,
        payload_digest,next_action_type,next_action_expires_at,
        verification_result,amount_minor,currency,currency_exponent,
        expected_paid_coin_units,accepted_at)
        VALUES(?,?,?,?,'callback','payment_succeeded','confirmed_charged',
          ?,?,?,?,?,?,NULL,NULL,'verified',?,?,2,?,?)`,
        receiptRef, paymentOrderRef, attemptRefFor(paymentOrderRef),
        (verifiedBy === "xsd" ? "xsd_callback_" : "synthetic_callback_")
          + fact.payloadDigest,
        fact.providerOrderRef, fact.providerCaptureRef, providerEventRef,
        keys.write, fact.merchantScopeDigest, fact.payloadDigest,
        amountMinor, currency, order.expected_paid_coin_units, at),
      // Production status-transition trigger only allows
      // created->pending->payment_verified->credited (and
      // entry_ready->payment_verified); a direct jump to credited
      // aborts the whole batch. Walk the legal steps in-batch.
      s(`UPDATE platform_payment_orders SET status='pending',updated_at=?
        WHERE payment_order_ref=? AND status='created'`, at, paymentOrderRef),
      s(`UPDATE platform_payment_orders SET status='payment_verified',updated_at=?
        WHERE payment_order_ref=? AND status IN ('entry_ready','pending')`,
        at, paymentOrderRef),
      // With a bonus segment the credited UPDATE also fills the
      // bonus refs; without one it is the pre-ladder statement
      // verbatim (bonus refs stay NULL, batch byte-equivalent).
      ...(bonusCredit
        ? [s(`UPDATE platform_payment_orders SET status='credited',latest_receipt_ref=?,
            wallet_operation_ref=?,wallet_lot_ref=?,
            bonus_wallet_operation_ref=?,bonus_wallet_lot_ref=?,
            provider_order_ref=CASE WHEN provider_order_ref IS NULL
              OR provider_order_ref LIKE 'diag-%' THEN ?
              ELSE provider_order_ref END,updated_at=?
            WHERE payment_order_ref=?`,
            receiptRef, credit.operationRef, credit.lotRef,
            bonusCredit.operationRef, bonusCredit.lotRef,
            fact.providerOrderRef, at, paymentOrderRef)]
        : [s(`UPDATE platform_payment_orders SET status='credited',latest_receipt_ref=?,
            wallet_operation_ref=?,wallet_lot_ref=?,
            provider_order_ref=CASE WHEN provider_order_ref IS NULL
              OR provider_order_ref LIKE 'diag-%' THEN ?
              ELSE provider_order_ref END,updated_at=?
            WHERE payment_order_ref=?`,
            receiptRef, credit.operationRef, credit.lotRef,
            fact.providerOrderRef, at, paymentOrderRef)]),
      // Payment-credited notification in the same epoch-fenced
      // batch, gated on the order having reached 'credited'
      // earlier in this batch; dedup by order ref makes callback
      // replays and the history backfill converge on one row.
      ...(notificationWriteEnabled
        ? [(() => {
            const insert = buildNotificationInsert(
              paymentCreditedNotification({
                accountId: order.account_id,
                paymentOrderRef,
                nowMs: Date.parse(at),
              }),
              {
                guardSql: `EXISTS(SELECT 1 FROM platform_payment_orders
                  WHERE payment_order_ref=? AND status='credited')`,
                guardArgs: [paymentOrderRef],
              });
            return s(insert.sql, ...insert.args);
          })()]
        : []),
    ]);
  } catch (error) {
    if (error instanceof WriterAuthorityGlobalError) throw error;
    const replay = await db.prepare(
      `SELECT * FROM platform_payment_receipts
         WHERE event_dedupe_key_digest IN (SELECT value FROM json_each(?))`)
      .bind(keys.readJson).first();
    console.error("recharge_credit_batch_failed",
      String(error?.message ?? "unknown").slice(0, 200));
    if (replay && replay.payment_order_ref === paymentOrderRef
        && replay.amount_minor === amountMinor && replay.currency === currency) {
      const current = await db.prepare(
        "SELECT status FROM platform_payment_orders WHERE payment_order_ref=?")
        .bind(paymentOrderRef).first();
      return { paymentOrderRef, status: current.status, replayed: true };
    }
    reject("recharge_callback_not_accepted");
  }
  return { paymentOrderRef, status: "credited", lotRef: credit.lotRef,
    ...(bonusCredit ? { bonusLotRef: bonusCredit.lotRef } : {}),
    replayed: false };
}

// First-recharge referral accrual: pending reward lot to the
// referrer, origin + accrual + event in the same batch. Replay
// returns the existing accrual state.
export async function accrueReferralIsolated({ db, epoch, accountId, gateMode = "synthetic" }) {
  await assertIsolated(db, epoch, gateMode);
  const referral = new ReferralRepository(db);
  const existing = await referral.findAccrualByAccount(accountId);
  if (existing) return { status: existing.status, rewardUnits: existing.rewardUnits, replayed: true };
  const binding = await referral.findBindingByAccount(accountId);
  if (!binding) return { status: "excluded", rewardUnits: 0, replayed: false };
  const first = await referral.findFirstCreditedOrder(accountId);
  if (!first) return { status: "awaiting_payment_close", rewardUnits: 0, replayed: false };
  const policy = await referral.findPolicyEffectiveAt(first.updatedAt);
  const at = new Date().toISOString();
  const sourceRef = "referral_origin_" + digest("referral_origin", accountId).slice(0, 32);
  if (!policy) {
    const f = createEpochFencedD1Global(db, epoch);
    await new ReferralRepository(f).recordPolicyMissingAccrual({
      accountId,
      paidLotRef: first.paidLotRef,
      paymentOrderRef: first.paymentOrderRef,
      referrerId: binding.referrerId,
      paidUnits: first.expectedPaidCoinUnits,
      creditedAt: first.updatedAt,
      at,
      guardSql: markerGuard(gateMode),
      guardArgs: [],
    });
    return { status: "policy_missing", rewardUnits: 0, replayed: false };
  }
  const parsed = JSON.parse(policy.policyJson);
  const rewardUnits = Number(
    (BigInt(first.expectedPaidCoinUnits) * BigInt(parsed.rateBps)) / 10000n);
  if (rewardUnits <= 0) return { status: "excluded", rewardUnits: 0, replayed: false };
  const f = createEpochFencedD1Global(db, epoch);
  const referrerWallet = await ensureWalletOf(db, f, binding.referrerId, gateMode, at);
  const confirmationAt = new Date(
    Date.parse(first.updatedAt) + (parsed.confirmationDays ?? 0) * 86_400_000).toISOString();
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  const credit = new WalletRepository(db).buildCreditStatements({
    wallet: referrerWallet, coinType: "reward_coins", amountUnits: rewardUnits,
    availability: "pending", sourceType: "portal_first_recharge_reward",
    sourceRef, sourceDigest: digest("credit_origin", sourceRef),
    policyRef: policy.policyRef, policyVersion: policy.version,
    actorScope: "portal_referral", operationType: "credit_coins",
    idempotencyDigest: digest("referral_credit", sourceRef),
    requestDigest: digest("referral_credit_request", sourceRef),
    actorType: "commerce_system", actorRef: "portal_referral",
    guardSql: `${markerGuard(gateMode)} AND (NOT EXISTS(SELECT 1 FROM platform_referral_accruals WHERE account_id=?)
      AND EXISTS(SELECT 1 FROM platform_referral_bindings
        WHERE account_id=? AND referrer_id=?))`,
    guardArgs: [accountId, accountId, binding.referrerId],
    at,
  });
  const accrual = new ReferralRepository(db).buildAccrualStatements({
    accountId,
    paidLotRef: first.paidLotRef,
    paymentOrderRef: first.paymentOrderRef,
    referrerId: binding.referrerId,
    paidUnits: first.expectedPaidCoinUnits,
    creditedAt: first.updatedAt,
    policyJson: policy.policyJson,
    rewardUnits,
    rewardLotRef: credit.lotRef,
    confirmationAt,
    at,
    sourceRef,
    eventDigest: digest("referral_event", sourceRef),
  });
  try {
    await f.batch([
      ...credit.statements.map(({ sql, args }) => s(sql, ...args)),
      ...accrual.statements.map(({ sql, args }) => s(sql, ...args)),
    ]);
  } catch (error) {
    if (error instanceof WriterAuthorityGlobalError) throw error;
    const replay = await db.prepare(
      "SELECT * FROM platform_referral_accruals WHERE account_id=?")
      .bind(accountId).first();
    if (replay) return { status: replay.status, rewardUnits: replay.reward_units, replayed: true };
    reject("referral_accrual_failed");
  }
  return { status: "pending", rewardUnits, replayed: false };
}

// Release a due pending reward lot to available, exactly once.
export async function settleReferralIsolated({
  db, epoch, accountId, gateMode = "synthetic",
  notificationWriteEnabled = false,
}) {
  await assertIsolated(db, epoch, gateMode);
  const accrual = await db.prepare(
    "SELECT * FROM platform_referral_accruals WHERE account_id=?")
    .bind(accountId).first();
  if (!accrual) reject("referral_accrual_not_found");
  if (accrual.status !== "pending") {
    return { status: accrual.status, replayed: true };
  }
  if (Date.parse(accrual.confirmation_at) > Date.now()) {
    return { status: "pending", replayed: false };
  }
  const origin = await db.prepare(
    "SELECT * FROM platform_referral_origins WHERE account_id=?")
    .bind(accountId).first();
  const wallet = await walletOf(db, origin.referrer_id);
  const lot = await db.prepare("SELECT * FROM platform_coin_lots WHERE lot_ref=?")
    .bind(accrual.reward_lot_ref).first();
  const release = accrual.reward_units - accrual.reversed_units;
  if (!lot || lot.pending_units < release) reject("referral_settle_reconciliation_required");
  const at = new Date().toISOString();
  const operationRef = ref("walletop");
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  try {
    await f.batch([
      s(`INSERT INTO platform_coin_operation_receipts(operation_ref,wallet_ref,actor_scope,
        operation_type,idempotency_key_digest,request_digest,status,created_at)
        SELECT ?,?,'portal_referral','confirm_coin_credit',?,CASE WHEN ${markerGuard(gateMode)}
        AND EXISTS(SELECT 1 FROM platform_referral_accruals
          WHERE account_id=? AND status='pending' AND confirmation_at<=?)
        AND EXISTS(SELECT 1 FROM platform_coin_wallets
          WHERE wallet_ref=? AND status='active' AND version=?)
        THEN ? ELSE NULL END,'started',?`,
        operationRef, wallet.wallet_ref,
        digest("referral_confirm", accountId), accountId, at,
        wallet.wallet_ref, wallet.version,
        digest("referral_confirm_request", accountId), at),
      s(`UPDATE platform_coin_lots SET pending_units=pending_units-?,
        available_units=available_units+?,updated_at=? WHERE lot_ref=?`,
        release, release, at, lot.lot_ref),
      s(`INSERT INTO platform_coin_ledger_entries(entry_ref,operation_ref,wallet_ref,lot_ref,
        operation,amount_units,hold_ref,order_ref,source_type,source_ref,actor_type,actor_ref,
        previous_wallet_version,resulting_wallet_version,resulting_wallet_status,occurred_at)
        VALUES(?,?,?,?,'pending_to_available',?,NULL,NULL,
        'portal_first_recharge_reward',?,'commerce_system','portal_referral',?,?,'active',?)`,
        ref("ledger"), operationRef, wallet.wallet_ref, lot.lot_ref, release,
        lot.source_ref, wallet.version, wallet.version + 1, at),
      s("UPDATE platform_coin_wallets SET version=?,updated_at=? WHERE wallet_ref=?",
        wallet.version + 1, at, wallet.wallet_ref),
      s(`UPDATE platform_coin_operation_receipts SET status='succeeded',
        previous_wallet_version=?,resulting_wallet_version=?,
        resulting_wallet_status='active',result_ref=?,safe_result_code='confirmed',
        completed_at=? WHERE operation_ref=?`,
        wallet.version, wallet.version + 1, lot.lot_ref, at, operationRef),
      s(`UPDATE platform_referral_accruals SET status='available',updated_at=?
        WHERE account_id=?`, at, accountId),
      s(`INSERT INTO platform_referral_events(event_ref,account_id,kind,digest,occurred_at)
        VALUES(?,?,'internal_ledger_confirmed',?,?)`,
        "referral_confirm_" + digest("referral_confirm_event", accountId).slice(0, 32),
        accountId, digest("referral_event", "confirm:" + accountId), at),
      // Referral-reward-credited notification to the referrer in
      // the same batch (semantic layer: settle is the moment the
      // reward becomes spendable; accrual/pending never notifies).
      // Gated on the accrual having reached 'available' in this
      // batch; dedup by referred account.
      ...(notificationWriteEnabled
        ? [(() => {
            const insert = buildNotificationInsert(
              referralRewardNotification({
                referrerAccountId: origin.referrer_id,
                referredAccountId: accountId,
                nowMs: Date.parse(at),
              }),
              {
                guardSql: `EXISTS(SELECT 1 FROM platform_referral_accruals
                  WHERE account_id=? AND status='available')`,
                guardArgs: [accountId],
              });
            return s(insert.sql, ...insert.args);
          })()]
        : []),
    ]);
  } catch (error) {
    if (error instanceof WriterAuthorityGlobalError) throw error;
    const replay = await db.prepare(
      "SELECT status FROM platform_referral_accruals WHERE account_id=?")
      .bind(accountId).first();
    if (replay?.status === "available") return { status: "available", replayed: true };
    reject("referral_settle_failed");
  }
  return { status: "available", replayed: false };
}

// Reverse referral reward for a cumulative refunded paid amount,
// mirroring the BWH applyRefund formula. Monotonic: a smaller
// cumulative observation never un-reverses.
export async function reverseReferralForRefundIsolated({
  db, epoch, accountId, cumulativeRefundedPaidUnits, observationRef,
  gateMode = "synthetic",
}) {
  await assertIsolated(db, epoch, gateMode);
  const accrual = await db.prepare(
    "SELECT * FROM platform_referral_accruals WHERE account_id=?")
    .bind(accountId).first();
  if (!accrual || !accrual.reward_lot_ref) return { status: accrual?.status ?? "excluded", reversedUnits: 0, replayed: false };
  const origin = await db.prepare(
    "SELECT * FROM platform_referral_origins WHERE account_id=?")
    .bind(accountId).first();
  const cumulative = Math.max(accrual.refunded_paid_units,
    Math.min(cumulativeRefundedPaidUnits, origin.paid_units));
  const parsed = origin.policy_json ? JSON.parse(origin.policy_json) : { rateBps: 0 };
  const remainingReward = Number(
    (BigInt(origin.paid_units - cumulative) * BigInt(parsed.rateBps)) / 10000n);
  const targetReversed = accrual.reward_units - remainingReward;
  const difference = Math.max(0, targetReversed - accrual.reversed_units);
  if (difference === 0) {
    return { status: accrual.status, reversedUnits: accrual.reversed_units, replayed: true };
  }
  const wallet = await walletOf(db, origin.referrer_id);
  const lot = await db.prepare("SELECT * FROM platform_coin_lots WHERE lot_ref=?")
    .bind(accrual.reward_lot_ref).first();
  if (!lot || lot.pending_units + lot.available_units < difference) {
    reject("referral_reversal_reconciliation_required");
  }
  const fromPending = Math.min(lot.pending_units, difference);
  const fromAvailable = difference - fromPending;
  const at = new Date().toISOString();
  const operationRef = ref("walletop");
  const newReversed = accrual.reversed_units + difference;
  const newStatus = newReversed >= accrual.reward_units ? "reversed" : accrual.status;
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  const ledger = (operation, amount) => amount > 0 ? [s(
    `INSERT INTO platform_coin_ledger_entries(entry_ref,operation_ref,wallet_ref,lot_ref,
      operation,amount_units,hold_ref,order_ref,source_type,source_ref,actor_type,actor_ref,
      previous_wallet_version,resulting_wallet_version,resulting_wallet_status,occurred_at)
      VALUES(?,?,?,?,?, ?,NULL,NULL,'portal_referral_reversal',?,
      'commerce_system','portal_referral',?,?,'active',?)`,
    ref("ledger"), operationRef, wallet.wallet_ref, lot.lot_ref, operation, amount,
    lot.source_ref, wallet.version, wallet.version + 1, at)] : [];
  try {
    await f.batch([
      s(`INSERT INTO platform_coin_operation_receipts(operation_ref,wallet_ref,actor_scope,
        operation_type,idempotency_key_digest,request_digest,status,created_at)
        SELECT ?,?,'portal_referral','reverse_referral_reward',?,CASE WHEN ${markerGuard(gateMode)}
        AND EXISTS(SELECT 1 FROM platform_referral_accruals
          WHERE account_id=? AND reversed_units=?)
        AND EXISTS(SELECT 1 FROM platform_coin_wallets
          WHERE wallet_ref=? AND status='active' AND version=?)
        THEN ? ELSE NULL END,'started',?`,
        operationRef, wallet.wallet_ref,
        digest("referral_reverse", accountId + ":" + newReversed),
        accountId, accrual.reversed_units, wallet.wallet_ref, wallet.version,
        digest("referral_reverse_request", observationRef), at),
      s(`UPDATE platform_coin_lots SET pending_units=pending_units-?,
        available_units=available_units-?,reversed_units=reversed_units+?,updated_at=?
        WHERE lot_ref=?`, fromPending, fromAvailable, difference, at, lot.lot_ref),
      ...ledger("pending_to_reversed", fromPending),
      ...ledger("available_to_reversed", fromAvailable),
      s("UPDATE platform_coin_wallets SET version=?,updated_at=? WHERE wallet_ref=?",
        wallet.version + 1, at, wallet.wallet_ref),
      s(`UPDATE platform_coin_operation_receipts SET status='succeeded',
        previous_wallet_version=?,resulting_wallet_version=?,
        resulting_wallet_status='active',result_ref=?,safe_result_code='reversed',
        completed_at=? WHERE operation_ref=?`,
        wallet.version, wallet.version + 1, lot.lot_ref, at, operationRef),
      s(`UPDATE platform_referral_accruals SET refunded_paid_units=?,
        reversed_units=?,status=?,updated_at=? WHERE account_id=?`,
        cumulative, newReversed, newStatus, at, accountId),
      s(`INSERT INTO platform_referral_events(event_ref,account_id,kind,digest,occurred_at)
        VALUES(?,?,'refund',?,?)`,
        observationRef, accountId, digest("referral_event", observationRef), at),
    ]);
  } catch (error) {
    if (error instanceof WriterAuthorityGlobalError) throw error;
    const replay = await db.prepare(
      "SELECT * FROM platform_referral_accruals WHERE account_id=?")
      .bind(accountId).first();
    if (replay && replay.reversed_units >= newReversed) {
      return { status: replay.status, reversedUnits: replay.reversed_units, replayed: true };
    }
    reject("referral_reversal_failed");
  }
  return { status: newStatus, reversedUnits: newReversed, replayed: false };
}

// Admin money write: publish the next referral policy version with a
// new settlement rate (BWH admin-user-commerce updateRate +
// portal-referral publishPolicy semantics: same policyRef, version
// max+1, effective day must not be retroactive, other policy fields
// carried from the current policy). Epoch-fenced batch.
export async function publishReferralPolicyIsolated({
  db, epoch, rateBps, effectiveDay, gateMode = "synthetic",
}) {
  await assertIsolated(db, epoch, gateMode);
  if (!Number.isSafeInteger(rateBps) || rateBps < 1 || rateBps > 10000
      || typeof effectiveDay !== "string"
      || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveDay)) {
    reject("referral_policy_invalid");
  }
  const at = new Date().toISOString();
  const effectiveAt = `${effectiveDay}T00:00:00.000Z`;
  if (Number.isNaN(Date.parse(effectiveAt)) || effectiveAt < at) {
    reject("referral_policy_retroactive");
  }
  const current = await db.prepare(
    `SELECT * FROM platform_referral_policies WHERE effective_at<=?
     ORDER BY effective_at DESC LIMIT 1`).bind(at).first();
  if (!current) reject("referral_policy_unavailable");
  const maxRow = await db.prepare(
    "SELECT max(version) AS version FROM platform_referral_policies WHERE policy_ref=?")
    .bind(current.policy_ref).first();
  if (!Number.isSafeInteger(maxRow?.version) || maxRow.version < 1) {
    reject("referral_policy_unavailable");
  }
  const carried = JSON.parse(current.policy_json);
  const next = {
    ...carried,
    policyRef: current.policy_ref,
    version: maxRow.version + 1,
    effectiveAt,
    rateBps,
  };
  const json = JSON.stringify(next);
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  try {
    await f.batch([
      s(`INSERT INTO platform_referral_policies
           (policy_ref,version,effective_at,policy_json,digest)
         SELECT ?,?,?,?,? WHERE ${markerGuard(gateMode)}
           AND NOT EXISTS(SELECT 1 FROM platform_referral_policies
             WHERE policy_ref=? AND version=?)`,
        next.policyRef, next.version, effectiveAt, json, sha256(json),
        next.policyRef, next.version),
    ]);
  } catch (error) {
    if (error instanceof WriterAuthorityGlobalError) throw error;
    reject("referral_policy_conflict");
  }
  return { policyRef: next.policyRef, version: next.version, effectiveAt, rateBps };
}

// Admin money write: claw back available first-recharge reward coins
// from the referrer wallet (BWH admin-user-commerce clawback
// semantics: available reward lots only, oldest first, accrual
// reversed_units booked per lot, idempotent by key via the
// admin_reward_clawback event row). One epoch-fenced batch.
export async function clawbackReferralRewardIsolated({
  db, epoch, accountId, coins, reason, idempotencyKey,
  gateMode = "synthetic",
}) {
  await assertIsolated(db, epoch, gateMode);
  if (typeof accountId !== "string" || !accountId
      || !Number.isSafeInteger(coins) || coins < 1
      || typeof reason !== "string" || !reason
      || typeof idempotencyKey !== "string" || !idempotencyKey) {
    reject("referral_clawback_invalid");
  }
  const clawbackRef = `clawback_${digest("admin_clawback_key", idempotencyKey).slice(0, 48)}`;
  const eventDigest = digest("admin_clawback_event",
    JSON.stringify({ accountId, kind: "admin_reward_clawback", coins, reason, idempotencyKey }));
  const existing = await db.prepare(
    `SELECT digest FROM platform_referral_events
      WHERE event_ref=? AND kind='admin_reward_clawback'`)
    .bind(clawbackRef).first();
  if (existing) {
    if (existing.digest !== eventDigest) reject("referral_clawback_conflict");
    return { clawbackRef, coins, replayed: true };
  }
  const account = await db.prepare(
    "SELECT status FROM platform_accounts WHERE id=?").bind(accountId).first();
  if (!account || account.status !== "active") reject("referral_clawback_conflict");
  const lots = (await db.prepare(
    `SELECT l.lot_ref, l.available_units, l.source_ref, a.account_id AS accrual_account
       FROM platform_coin_lots l
       JOIN platform_coin_wallets w ON w.wallet_ref = l.wallet_ref
       JOIN platform_referral_accruals a ON a.reward_lot_ref = l.lot_ref
      WHERE w.account_id=? AND w.status='active'
        AND l.coin_type='reward_coins'
        AND l.source_type='portal_first_recharge_reward'
        AND l.pending_units=0 AND l.held_units=0 AND l.available_units>0
      ORDER BY l.created_at, l.lot_ref`).bind(accountId).all()).results ?? [];
  let remaining = coins;
  const takes = [];
  for (const lot of lots) {
    if (!remaining) break;
    const amount = Math.min(remaining, lot.available_units);
    takes.push({ ...lot, amount });
    remaining -= amount;
  }
  if (remaining !== 0) reject("referral_clawback_conflict");
  const wallet = await walletOf(db, accountId);
  const at = new Date().toISOString();
  const operationRef = ref("walletop");
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  try {
    await f.batch([
      s(`INSERT INTO platform_coin_operation_receipts(operation_ref,wallet_ref,actor_scope,
          operation_type,idempotency_key_digest,request_digest,status,created_at)
        SELECT ?,?,'portal_referral','admin_reward_clawback',?,CASE WHEN ${markerGuard(gateMode)}
          AND NOT EXISTS(SELECT 1 FROM platform_referral_events WHERE event_ref=?)
          AND EXISTS(SELECT 1 FROM platform_coin_wallets
            WHERE wallet_ref=? AND status='active' AND version=?)
          THEN ? ELSE NULL END,'started',?`,
        operationRef, wallet.wallet_ref,
        digest("admin_clawback_receipt", clawbackRef), clawbackRef,
        wallet.wallet_ref, wallet.version,
        digest("admin_clawback_request", clawbackRef), at),
      ...takes.flatMap((lot) => [
        s(`UPDATE platform_coin_lots SET available_units=available_units-?,
            reversed_units=reversed_units+?,updated_at=? WHERE lot_ref=?`,
          lot.amount, lot.amount, at, lot.lot_ref),
        s(`INSERT INTO platform_coin_ledger_entries(entry_ref,operation_ref,wallet_ref,lot_ref,
            operation,amount_units,hold_ref,order_ref,source_type,source_ref,actor_type,actor_ref,
            previous_wallet_version,resulting_wallet_version,resulting_wallet_status,occurred_at)
          VALUES(?,?,?,?,'available_to_reversed',?,NULL,NULL,
            'portal_referral_reversal',?,'admin','admin_reward_clawback',?,?,'active',?)`,
          ref("ledger"), operationRef, wallet.wallet_ref, lot.lot_ref, lot.amount,
          lot.source_ref, wallet.version, wallet.version + 1, at),
        s(`UPDATE platform_referral_accruals
            SET reversed_units=reversed_units+?,updated_at=?
            WHERE reward_lot_ref=?`, lot.amount, at, lot.lot_ref),
      ]),
      s("UPDATE platform_coin_wallets SET version=?,updated_at=? WHERE wallet_ref=?",
        wallet.version + 1, at, wallet.wallet_ref),
      s(`UPDATE platform_coin_operation_receipts SET status='succeeded',
          previous_wallet_version=?,resulting_wallet_version=?,
          resulting_wallet_status='active',result_ref=?,safe_result_code='clawed_back',
          completed_at=? WHERE operation_ref=?`,
        wallet.version, wallet.version + 1, clawbackRef, at, operationRef),
      s(`INSERT INTO platform_referral_events(event_ref,account_id,kind,digest,occurred_at)
        VALUES(?,?,'admin_reward_clawback',?,?)`,
        clawbackRef, accountId, eventDigest, at),
    ]);
  } catch (error) {
    if (error instanceof WriterAuthorityGlobalError) throw error;
    const replay = await db.prepare(
      `SELECT digest FROM platform_referral_events
        WHERE event_ref=? AND kind='admin_reward_clawback'`)
      .bind(clawbackRef).first();
    if (replay?.digest === eventDigest) return { clawbackRef, coins, replayed: true };
    reject("referral_clawback_conflict");
  }
  return { clawbackRef, coins, replayed: false };
}

// Referral scheduler tick (BWH portal-referral 30s reconcile+settle
// analogue): accrue credited first recharges that have a binding but
// no accrual yet (callback wiring may have missed), then settle due
// pending accruals. Each step is idempotent; one account failing
// does not stop the tick, failures are counted for observability.
export async function runReferralTickIsolated({
  db, epoch, gateMode = "synthetic", limit = 50,
  notificationWriteEnabled = false,
}) {
  await assertIsolated(db, epoch, gateMode);
  const bounded = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50;
  const at = new Date().toISOString();
  const accrueRows = (await db.prepare(
    `SELECT DISTINCT o.account_id FROM platform_payment_orders o
       JOIN platform_referral_bindings b
         ON b.account_id=o.account_id AND b.referrer_id IS NOT NULL
      WHERE o.status='credited'
        AND NOT EXISTS(SELECT 1 FROM platform_referral_accruals a
          WHERE a.account_id=o.account_id)
      LIMIT ?`).bind(bounded).all()).results ?? [];
  const settleRows = (await db.prepare(
    `SELECT account_id FROM platform_referral_accruals
      WHERE status='pending' AND confirmation_at<=? LIMIT ?`)
    .bind(at, bounded).all()).results ?? [];
  let accrued = 0, settled = 0, failed = 0;
  for (const row of accrueRows) {
    try {
      const r = await accrueReferralIsolated(
        { db, epoch, accountId: row.account_id, gateMode });
      if (!r.replayed) accrued += 1;
    } catch { failed += 1; }
  }
  for (const row of settleRows) {
    try {
      const r = await settleReferralIsolated(
        { db, epoch, accountId: row.account_id, gateMode, notificationWriteEnabled });
      if (r.status === "available" && !r.replayed) settled += 1;
    } catch { failed += 1; }
  }
  return { accrued, settled, failed };
}

// Capture-after refund (new isolated semantics, no BWH precedent):
// consumed lot units return to available, the entitlement generated
// for the order is revoked, and a refund record is written, all in
// one batch. Idempotent by key; a second refund of the same order
// conflicts.
export async function refundCapturedOrderIsolated({
  db, epoch, accountId, orderRef, idempotencyKey, identity = null,
  gateMode = "synthetic", receiptCodec = null,
}) {
  await assertIsolated(db, epoch, gateMode);
  // Production never writes the fixture digest: without the money
  // receipt codec the refund fails closed before any write.
  if (gateMode === "production" && !receiptCodec) {
    reject("receipt_codec_invalid");
  }
  if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey)) {
    reject("invalid_idempotency_key");
  }
  const requestDigest = digest("refund_order", accountId + "\0" + orderRef);
  const keys = await digestKeys(receiptCodec, "refund",
    "portal:" + accountId, idempotencyKey, "refund_key");
  const keyDigestValue = keys.write;
  const prior = await db.prepare(
    `SELECT * FROM platform_coin_commerce_refunds
      WHERE idempotency_key_digest IN (SELECT value FROM json_each(?))`)
    .bind(keys.readJson).first().catch(() => null);
  if (prior) {
    if (prior.request_digest !== requestDigest) reject("idempotency_key_reused");
    return { refundRef: prior.refund_ref, status: prior.status, replayed: true };
  }
  const order = await db.prepare(
    "SELECT * FROM platform_coin_commerce_orders WHERE order_ref=?")
    .bind(orderRef).first();
  if (!order) reject("order_not_found");
  if (order.account_id !== accountId) reject("order_scope_denied");
  if (order.payment_status !== "captured") reject("refund_not_allowed");
  const already = await db.prepare(
    "SELECT refund_ref FROM platform_coin_commerce_refunds WHERE order_ref=? AND status='succeeded'")
    .bind(orderRef).first();
  if (already) reject("order_already_refunded");
  const allocations = (await db.prepare(
    `SELECT a.*, l.consumed_units, l.wallet_ref FROM platform_coin_hold_allocations a
     JOIN platform_coin_lots l ON l.lot_ref = a.lot_ref WHERE a.hold_ref=?`)
    .bind(order.hold_ref).all()).results;
  if (!allocations.length
      || allocations.some((a) => a.consumed_units < a.allocated_units)) {
    reject("refund_reconciliation_required");
  }
  const wallet = await walletOf(db, accountId);
  const entitlement = await db.prepare(
    `SELECT e.id FROM platform_entitlements e
     JOIN platform_coin_commerce_fulfillment_commands c ON c.account_id = e.account_id
     WHERE c.order_ref=? AND e.status='active' ORDER BY e.created_at DESC LIMIT 1`)
    .bind(orderRef).first().catch(() => null);
  const ident = identityGuard(identity, accountId);
  const at = new Date().toISOString();
  const refundRef = ref("refund");
  const operationRef = ref("walletop");
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  try {
    await f.batch([
      s(`INSERT INTO platform_coin_operation_receipts(operation_ref,wallet_ref,actor_scope,
        operation_type,idempotency_key_digest,request_digest,status,created_at)
        SELECT ?,?,?,'refund_captured_order',?,CASE WHEN ${markerGuard(gateMode)}
        AND (${ident.sql})
        AND EXISTS(SELECT 1 FROM platform_coin_commerce_orders
          WHERE order_ref=? AND account_id=? AND payment_status='captured')
        AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_refunds
          WHERE order_ref=? AND status='succeeded')
        AND EXISTS(SELECT 1 FROM platform_coin_wallets
          WHERE wallet_ref=? AND status='active' AND version=?)
        THEN ? ELSE NULL END,'started',?`,
        operationRef, wallet.wallet_ref, "portal:" + accountId, keyDigestValue,
        ...ident.args, orderRef, accountId, orderRef, wallet.wallet_ref,
        wallet.version, requestDigest, at),
      ...allocations.flatMap((a) => [
        s(`UPDATE platform_coin_lots SET consumed_units=consumed_units-?,
          available_units=available_units+?,updated_at=? WHERE lot_ref=?`,
          a.allocated_units, a.allocated_units, at, a.lot_ref),
        s(`INSERT INTO platform_coin_ledger_entries(entry_ref,operation_ref,wallet_ref,lot_ref,
          operation,amount_units,hold_ref,order_ref,source_type,source_ref,actor_type,actor_ref,
          previous_wallet_version,resulting_wallet_version,resulting_wallet_status,occurred_at)
          VALUES(?,?,?,?,'consumed_to_available',?,?,?,?,?,'portal_user',?,?,?,'active',?)`,
          ref("ledger"), operationRef, wallet.wallet_ref, a.lot_ref, a.allocated_units,
          order.hold_ref, orderRef, "commerce_refund", refundRef, accountId,
          wallet.version, wallet.version + 1, at),
      ]),
      s("UPDATE platform_coin_wallets SET version=?,updated_at=? WHERE wallet_ref=?",
        wallet.version + 1, at, wallet.wallet_ref),
      s(`UPDATE platform_coin_operation_receipts SET status='succeeded',
        previous_wallet_version=?,resulting_wallet_version=?,
        resulting_wallet_status='active',result_ref=?,safe_result_code='refunded',
        completed_at=? WHERE operation_ref=?`,
        wallet.version, wallet.version + 1, refundRef, at, operationRef),
      s(`INSERT INTO platform_coin_commerce_refunds(refund_ref,order_ref,account_id,
        amount_units,idempotency_key_digest,request_digest,status,entitlement_ref,
        created_at,updated_at) VALUES(?,?,?,?,?,?,'succeeded',?,?,?)`,
        refundRef, orderRef, accountId, order.amount_units, keyDigestValue,
        requestDigest, entitlement?.id ?? null, at, at),
      ...(entitlement ? [s(
        `UPDATE platform_entitlements SET status='revoked',updated_at=?
         WHERE id=? AND status='active'`, at, entitlement.id)] : []),
    ]);
  } catch (error) {
    if (error instanceof WriterAuthorityGlobalError) throw error;
    const replay = await db.prepare(
      `SELECT * FROM platform_coin_commerce_refunds
        WHERE idempotency_key_digest IN (SELECT value FROM json_each(?))`)
      .bind(keys.readJson).first().catch(() => null);
    if (replay && replay.request_digest === requestDigest) {
      return { refundRef: replay.refund_ref, status: replay.status, replayed: true };
    }
    reject("refund_not_completed");
  }
  return { refundRef, status: "succeeded", entitlementRevoked: Boolean(entitlement), replayed: false };
}
