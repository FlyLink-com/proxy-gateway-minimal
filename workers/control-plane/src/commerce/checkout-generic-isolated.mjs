// Generic (data_pack) checkout segments, isolated synthetic slice:
// quote issuance, user cancel, due-capture claim and capture creating
// the pending fulfillment command. Companion to
// checkout-confirm-isolated.mjs (confirm) so the Worker can run
// quote -> confirm -> cancel | claim -> capture without BWH first
// generating the quote.
//
// Scope honesty: capture only creates the pending fulfillment
// command. Entitlement effect (runtime/edge issuance, desired-state
// notification, delivered receipt) is NOT implemented here and stays
// on BWH; no scheduler is installed, claim/capture are functions a
// future scheduler would call. Eligibility still reads the synthetic
// fixture access/catalog tables confirm already depends on; the
// production account-resource authority binding is not ported.
// Discount: BWH reads an injected per-account discount; the Worker
// route passes 0 (no discount reader ported), the parameter exists
// for isolated parity tests and is never taken from a request body.
//
// Isolation: every entry point requires the D1
// checkout_candidate_marker synthetic_only row and an epoch-fenced
// batch; receipt keys default to a synthetic fixture HMAC (same
// convention as confirm) unless a receiptCodec is injected.
// Production receipt-key custody is a separate gate; the synthetic
// key is not a production scheme.

import { createHmac } from "node:crypto";
import { createEpochFencedD1Global } from "../epoch-fenced-d1.mjs";
import { WriterAuthorityGlobalRepository, WriterAuthorityGlobalError } from "../writer-authority-global.mjs";
import { assertGateMarker, markerGuardSql } from "../business-write-gate.mjs";
import { readCheckoutLotPlan } from "./checkout-lot-parity.mjs";
import {
  applyCoinDiscount, canonicalCommerceRequestDigest, deriveCommerceOperationRefs,
  normalizeCancelOrderRequest, normalizeCheckoutQuoteRequest, normalizeCoinCommerceOffer,
} from "../../../../shared/domain/commerce/coin-commerce-domain.mjs";
import { canonicalWalletRequestDigest } from "../../../../shared/domain/commerce/coin-wallet-domain.mjs";

const clock = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const keyDigest = (kind, key) => createHmac("sha256", "isolated fixtures only: not a migration key")
  .update(kind + "\0" + key).digest("hex");
const ref = (prefix) => prefix + "_" + crypto.randomUUID().replaceAll("-", "");
const QUOTE_TTL_MS = 300_000; // mirrors BWH DEFAULT_QUOTE_TTL_MS
const offerFields = ["offer_ref", "offer_version_ref", "version", "status", "category", "title_zh", "title_en",
  "summary_zh", "summary_en", "important_notices_zh_json", "important_notices_en_json", "base_coin_units",
  "reference_currency", "reference_amount_minor", "accepted_coin_types_json", "delivery_kind", "duration_days",
  "monthly_traffic_gb", "traffic_gb", "never_expires", "discount_basis_points"];
function reject(code) { throw Object.assign(new Error(code), { code }); }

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

async function receiptKeys(receiptCodec, method, scope, rawKey, fallbackKind) {
  const keys = receiptCodec ? await receiptCodec[method](scope, rawKey)
    : { write: keyDigest(fallbackKind, rawKey), read: [keyDigest(fallbackKind, rawKey)] };
  if (!keys || !Array.isArray(keys.read) || keys.read.length < 1 || keys.read.length > 8
      || new Set(keys.read).size !== keys.read.length || !keys.read.includes(keys.write)
      || keys.read.some((x) => typeof x !== "string" || x.length > 120)) reject("receipt_codec_invalid");
  return { write: keys.write, readJson: JSON.stringify(keys.read) };
}

function offerFromRow(row) {
  return normalizeCoinCommerceOffer({
    offerRef: row.offer_ref, offerVersionRef: row.offer_version_ref,
    version: row.version, category: row.category,
    title: { zh: row.title_zh, en: row.title_en },
    summary: { zh: row.summary_zh, en: row.summary_en },
    importantNotices: {
      zh: JSON.parse(row.important_notices_zh_json),
      en: JSON.parse(row.important_notices_en_json),
    },
    baseCoinUnits: row.base_coin_units,
    referencePrice: { currency: row.reference_currency, amountMinor: row.reference_amount_minor },
    acceptedCoinTypes: JSON.parse(row.accepted_coin_types_json),
    delivery: {
      kind: row.delivery_kind, durationDays: row.duration_days,
      monthlyTrafficGb: row.monthly_traffic_gb, trafficGb: row.traffic_gb,
      neverExpires: row.never_expires === 1, discountBasisPoints: row.discount_basis_points,
    },
  });
}

// POST-equivalent: issue a generic data_pack quote for the bound
// account. Mirrors BWH createCheckoutQuote (published offer, wallet
// preview allocation, insufficient_balance quote instead of an error)
// plus an idempotency receipt BWH does not write, so a retried Worker
// request replays the same quote instead of minting a second one.
export async function issueQuoteIsolated({
  db, epoch, accountId, offerRef, idempotencyKey, actor, identity = null,
  receiptCodec = null, discountBasisPoints = 0, quoteTtlMs = QUOTE_TTL_MS, gateMode = "synthetic",
}) {
  await assertIsolated(db, epoch, gateMode);
  ({ accountId, offerRef } = normalizeCheckoutQuoteRequest({ accountId, offerRef }));
  if (actor?.accountId !== accountId || actor?.type !== "portal_user") reject("checkout_actor_denied");
  if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey)) {
    reject("invalid_idempotency_key");
  }
  if (!Number.isSafeInteger(discountBasisPoints) || discountBasisPoints < 0 || discountBasisPoints > 10_000
      || !Number.isSafeInteger(quoteTtlMs) || quoteTtlMs < 1 || quoteTtlMs > 3_600_000) {
    reject("invalid_quote_request");
  }
  const p = (sql, ...args) => db.prepare(sql).bind(...args);
  const scope = "portal:" + accountId;
  const keys = await receiptKeys(receiptCodec, "commerce", scope, idempotencyKey, "create_quote");
  const digest = canonicalCommerceRequestDigest("create_quote", { accountId, offerRef });
  const ident = identityGuard(identity, accountId);
  async function readback() {
    if (identity !== null && !await p("SELECT 1 WHERE " + ident.sql, ...ident.args).first()) {
      reject("checkout_identity_changed");
    }
    const { results } = await p(`SELECT c.account_id,c.request_digest,c.status,c.result_ref,
        q.offer_version_ref,q.amount_units,q.applied_discount_basis_points,q.purchase_availability,
        q.shortfall_units,q.allocation_json,q.before_balance_json,q.after_balance_json,q.expires_at
      FROM platform_coin_commerce_operation_receipts c
      LEFT JOIN platform_coin_commerce_quotes q ON q.quote_ref=c.result_ref AND q.account_id=c.account_id
      WHERE c.actor_scope=? AND c.operation_type='create_quote'
        AND c.idempotency_key_digest IN (SELECT value FROM json_each(?)) LIMIT 2`, scope, keys.readJson).all();
    if (results.length > 1) reject("checkout_reconciliation_required");
    const r = results[0];
    if (!r) return null;
    if (r.request_digest !== digest) reject("idempotency_key_reused");
    if (r.account_id !== accountId || r.status !== "succeeded" || !r.offer_version_ref) {
      reject("checkout_reconciliation_required");
    }
    return {
      quoteRef: r.result_ref, offerVersionRef: r.offer_version_ref, amountUnits: r.amount_units,
      appliedDiscountBasisPoints: r.applied_discount_basis_points,
      purchaseAvailability: r.purchase_availability, shortfallUnits: r.shortfall_units,
      allocation: JSON.parse(r.allocation_json),
      balances: { before: JSON.parse(r.before_balance_json), after: JSON.parse(r.after_balance_json) },
      expiresAt: r.expires_at, replayed: true,
    };
  }
  const replay = await readback();
  if (replay) return replay;

  const offerRow = await p(`SELECT * FROM platform_coin_commerce_offer_versions
    WHERE offer_ref=? AND status='published'`, offerRef).first();
  const production = gateMode === "production";
  if (!offerRow || (production
      ? !((offerRow.category === "plan" && offerRow.delivery_kind === "subscription_plan")
        || (offerRow.category === "data_pack" && offerRow.delivery_kind === "data_pack"))
      : offerRow.category !== "data_pack" || offerRow.delivery_kind !== "data_pack")) {
    reject("offer_unavailable");
  }
  const offer = offerFromRow(offerRow);
  // Production eligibility reads production tables only (no fixture
  // tables exist in the production D1): active account + active
  // wallet (checked below) and, for plans, no nonterminal plan order
  // (held/capture_pending/captured-but-undelivered) that would make
  // this a second concurrent plan delivery. Plan-switch priced
  // quotes are never minted here; switch quotes stay BWH-issued and
  // confirm refuses them (see checkout-confirm-isolated).
  let access = null;
  if (production) {
    const account = await p(
      "SELECT 1 AS ok FROM platform_accounts WHERE id=? AND status='active'", accountId).first();
    if (!account) reject("purchase_eligibility_denied");
    if (offer.category === "plan") {
      const conflict = await p(`SELECT 1 AS ok FROM platform_coin_commerce_orders o
        LEFT JOIN platform_coin_commerce_fulfillment_commands f ON f.order_ref=o.order_ref
        WHERE o.account_id=? AND json_extract(o.offer_snapshot_json,'$.category')='plan'
          AND (o.payment_status IN ('held','capture_pending','capture_failed','reconciliation_required')
            OR (o.payment_status='captured' AND (f.command_ref IS NULL OR f.status<>'delivered')))
        LIMIT 1`, accountId).first();
      if (conflict) reject("purchase_eligibility_denied");
    }
  } else {
    access = await p(`SELECT a.* FROM checkout_fixture_account_access a
      JOIN checkout_fixture_purchase_catalog c ON c.offer_version_ref=?
      WHERE a.account_id=? AND a.activated=1 AND c.eligible=1 AND a.valid_until>${clock}`,
      offer.offerVersionRef, accountId).first();
    if (!access) reject("purchase_eligibility_denied");
  }
  const wallet = await p("SELECT wallet_ref,status,version FROM platform_coin_wallets WHERE account_id=?",
    accountId).first();
  if (wallet?.status !== "active" || !Number.isSafeInteger(wallet.version) || wallet.version < 0) {
    reject("quote_stale");
  }
  const at = (await p("SELECT " + clock + " AS utc").first()).utc;
  const amountUnits = applyCoinDiscount({ baseCoinUnits: offer.baseCoinUnits, discountBasisPoints });
  if (!Number.isSafeInteger(amountUnits) || amountUnits < 1) reject("invalid_quote_request");
  const lot = await readCheckoutLotPlan(db, {
    walletRef: wallet.wallet_ref, amountUnits,
    acceptedCoinTypes: offer.acceptedCoinTypes, quotedAllocation: null, at, preview: true,
  });
  const { results: aggregates } = await p(`SELECT coin_type,
      coalesce(sum(CASE WHEN coin_type='bonus_coins' AND expires_at IS NOT NULL AND expires_at<=?
        THEN 0 ELSE available_units END),0) AS available_units,
      coalesce(sum(held_units),0) AS held_units
    FROM platform_coin_lots WHERE wallet_ref=? GROUP BY coin_type`, at, wallet.wallet_ref).all();
  const before = { bonusCoins: 0, paidCoins: 0, rewardCoins: 0, heldCoins: 0 };
  const field = { bonus_coins: "bonusCoins", paid_coins: "paidCoins", reward_coins: "rewardCoins" };
  for (const row of aggregates) {
    if (!field[row.coin_type]) reject("checkout_reconciliation_required");
    before[field[row.coin_type]] = row.available_units;
    before.heldCoins += row.held_units;
  }
  const available = lot.allocation.length > 0;
  const allocation = available ? lot.allocation : [];
  const after = { ...before };
  if (available) {
    for (const item of allocation) after[field[item.coinType]] -= item.amountUnits;
    after.heldCoins += amountUnits;
  }
  const acceptedUnits = offer.acceptedCoinTypes
    .reduce((sum, type) => sum + before[field[type]], 0);
  const shortfallUnits = available ? 0 : amountUnits - acceptedUnits;
  if (!available && (!Number.isSafeInteger(shortfallUnits) || shortfallUnits < 1)) {
    reject("checkout_reconciliation_required");
  }
  const quoteRef = ref("quote");
  const expiresAt = new Date(Date.parse(at) + quoteTtlMs).toISOString();
  const commerceOp = ref("commerceop");
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  try {
    await f.batch([
      s(`INSERT INTO platform_coin_commerce_operation_receipts(operation_ref,account_id,actor_scope,
          operation_type,idempotency_key_digest,request_digest,status,created_at)
        SELECT ?,?,?,'create_quote',?,CASE WHEN
          ${markerGuardSql(gateMode)}
          AND EXISTS(SELECT 1 FROM platform_accounts WHERE id=? AND status='active')
          AND (${ident.sql})
          AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_operation_receipts
            WHERE actor_scope=? AND operation_type='create_quote'
              AND idempotency_key_digest IN (SELECT value FROM json_each(?)))
          AND EXISTS(SELECT 1 FROM platform_coin_commerce_offer_versions o WHERE
            ${offerFields.map((k) => "o." + k + " IS ?").join(" AND ")})
          AND EXISTS(SELECT 1 FROM platform_coin_wallets
            WHERE wallet_ref=? AND account_id=? AND status='active' AND version=?)
          AND ${production ? `EXISTS(SELECT 1 FROM platform_accounts WHERE id=? AND status='active')` : `EXISTS(SELECT 1 FROM checkout_fixture_account_access a
            JOIN checkout_fixture_purchase_catalog c ON c.offer_version_ref=?
            WHERE a.account_id=? AND a.activated=1 AND c.eligible=1 AND a.valid_until>${clock}
              AND a.authority_ref IS ? AND a.authority_version IS ? AND a.resource_request_id IS ?
              AND a.entitlement_id IS ? AND a.issued_link_id IS ? AND a.valid_until IS ?)`}
          AND (${lot.guard.sql})
          THEN ? ELSE NULL END,'started',?`,
        commerceOp, accountId, scope, keys.write, accountId, ...ident.args, scope, keys.readJson,
        ...offerFields.map((k) => offerRow[k]), wallet.wallet_ref, accountId, wallet.version,
        ...(production ? [accountId]
          : [offer.offerVersionRef, accountId, access.authority_ref, access.authority_version,
            access.resource_request_id, access.entitlement_id, access.issued_link_id, access.valid_until]),
        ...lot.guard.args, digest, at),
      s(`INSERT INTO platform_coin_commerce_quotes(quote_ref,account_id,offer_version_ref,wallet_version,
          amount_units,applied_discount_basis_points,purchase_availability,shortfall_units,allocation_json,
          before_balance_json,after_balance_json,status,created_at,expires_at,consumed_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,'active',?,?,NULL)`,
        quoteRef, accountId, offer.offerVersionRef, wallet.version, amountUnits, discountBasisPoints,
        available ? "available" : "insufficient_balance", shortfallUnits, JSON.stringify(allocation),
        JSON.stringify(before), JSON.stringify(after), at, expiresAt),
      ...(production ? [] : [s(`INSERT INTO checkout_fixture_quote_grants VALUES(?,?,?,?,?,?,?,?,?)`,
        quoteRef, accountId, offer.offerVersionRef, access.authority_ref, access.authority_version,
        access.resource_request_id, access.entitlement_id, access.issued_link_id, expiresAt)]),
      s(`UPDATE platform_coin_commerce_operation_receipts SET status='succeeded',result_ref=?,completed_at=?
        WHERE operation_ref=?`, quoteRef, at, commerceOp),
    ]);
  } catch (e) {
    if (e instanceof WriterAuthorityGlobalError) throw e;
    const completed = await readback();
    if (completed) return completed;
    reject("quote_not_issued");
  }
  return {
    quoteRef, offerVersionRef: offer.offerVersionRef, amountUnits,
    appliedDiscountBasisPoints: discountBasisPoints,
    purchaseAvailability: available ? "available" : "insufficient_balance",
    shortfallUnits, allocation, balances: { before, after }, expiresAt, replayed: false,
  };
}

const orderRoot = `FROM platform_coin_commerce_orders o
  JOIN platform_coin_holds h ON h.hold_ref=o.hold_ref AND h.purpose='product_purchase'
    AND h.purpose_ref=o.order_ref AND h.amount_units=o.amount_units
  JOIN platform_coin_wallets w ON w.wallet_ref=h.wallet_ref AND w.account_id=o.account_id
  JOIN platform_accounts a ON a.id=o.account_id AND a.status='active'
  WHERE o.order_ref=?`;
const orderFields = `o.account_id,o.quote_ref,o.offer_version_ref,o.payment_status,o.amount_units,
  o.cancel_until,o.offer_snapshot_json,o.allocation_snapshot_json,h.hold_ref,
  h.status AS hold_status,h.expires_at,w.wallet_ref,w.version,w.status AS wallet_status`;
const orderVector = `json_array(o.account_id,o.quote_ref,o.offer_version_ref,o.payment_status,o.amount_units,
  o.cancel_until,o.offer_snapshot_json,o.allocation_snapshot_json,h.hold_ref,h.status,h.expires_at,
  w.wallet_ref,w.version,w.status)`;
const lotsSnapshot = `SELECT coalesce(json_group_array(json(item)),'[]') FROM (
  SELECT json_array(pa.allocation_ref,pa.allocation_sequence,pa.allocated_units,l.lot_ref,l.coin_type,
    l.available_units,l.held_units,l.consumed_units,l.expired_units,l.expires_at,l.source_type,l.source_ref) AS item
  FROM platform_coin_hold_allocations pa JOIN platform_coin_lots l ON l.lot_ref=pa.lot_ref AND l.wallet_ref=?
  WHERE pa.hold_ref=? ORDER BY pa.allocation_sequence)`;

async function readOrder(db, orderRef) {
  const p = (sql, ...args) => db.prepare(sql).bind(...args);
  const r = await p(`SELECT ${orderFields}, ${orderVector} AS observed, ${clock} AS utc ${orderRoot}`,
    orderRef).first();
  if (!r) reject("order_not_found");
  let snapshot;
  try { snapshot = JSON.parse(r.offer_snapshot_json); } catch { reject("order_scope_denied"); }
  if (!((snapshot?.category === "data_pack" && snapshot?.delivery?.kind === "data_pack")
        || (snapshot?.category === "plan" && snapshot?.delivery?.kind === "subscription_plan"))
      || snapshot?.offerVersionRef !== r.offer_version_ref) reject("order_scope_denied");
  const observed = (await p(`SELECT (${lotsSnapshot}) AS value`, r.wallet_ref, r.hold_ref).first()).value;
  const rows = JSON.parse(observed);
  if (!rows.length || rows.length > 64) reject("order_allocations_invalid");
  let total = 0;
  const sums = new Map();
  rows.forEach((row, i) => {
    if (row[1] !== i + 1 || !Number.isSafeInteger(row[2]) || row[2] <= 0) reject("order_allocations_invalid");
    total += row[2];
    sums.set(row[4], (sums.get(row[4]) ?? 0) + row[2]);
  });
  if (total !== r.amount_units || JSON.stringify(["bonus_coins", "paid_coins", "reward_coins"]
    .filter((c) => sums.has(c)).map((coinType) => ({ coinType, amountUnits: sums.get(coinType) })))
    !== r.allocation_snapshot_json) reject("order_allocations_invalid");
  if (r.wallet_status !== "active" || !Number.isSafeInteger(r.version) || r.version < 0
      || r.version >= Number.MAX_SAFE_INTEGER) reject("order_scope_denied");
  return { r, snapshot, observed, rows };
}

// User cancel inside the cancel window: release the hold back to the
// lots (expired bonus goes to expired_units, mirroring BWH release),
// order -> cancelled, cancel + release receipts in one batch.
export async function cancelOrderIsolated({
  db, epoch, accountId, orderRef, idempotencyKey, actor, identity = null, receiptCodec = null, gateMode = "synthetic",
}) {
  await assertIsolated(db, epoch, gateMode);
  ({ accountId, orderRef } = normalizeCancelOrderRequest({ accountId, orderRef }));
  if (actor?.accountId !== accountId || actor?.type !== "portal_user") reject("checkout_actor_denied");
  if (identity === null) reject("checkout_identity_required");
  if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey)) {
    reject("invalid_idempotency_key");
  }
  const p = (sql, ...args) => db.prepare(sql).bind(...args);
  const { r, observed, rows } = await readOrder(db, orderRef);
  if (r.account_id !== accountId) reject("order_scope_denied");
  const scope = "portal:" + accountId;
  const ident = identityGuard(identity, accountId);
  const refs = deriveCommerceOperationRefs(orderRef);
  const cancelKeys = await receiptKeys(receiptCodec, "cancel", scope, idempotencyKey, "cancel_order");
  const releaseKeys = await receiptKeys(receiptCodec, "release", scope, refs.releaseOperationRef, "release_coin_hold");
  const cancelDigest = canonicalCommerceRequestDigest("cancel_order", { accountId, orderRef });
  const releaseDigest = canonicalWalletRequestDigest("release_coin_hold", { holdRef: r.hold_ref });
  async function readback() {
    if (!await p("SELECT 1 WHERE " + ident.sql, ...ident.args).first()) reject("checkout_identity_changed");
    const { results } = await p(`SELECT * FROM platform_coin_commerce_operation_receipts
      WHERE actor_scope=? AND operation_type='cancel_order'
        AND idempotency_key_digest IN (SELECT value FROM json_each(?)) LIMIT 2`, scope, cancelKeys.readJson).all();
    if (results.length > 1) reject("checkout_reconciliation_required");
    const c = results[0];
    if (!c) return null;
    if (c.request_digest !== cancelDigest) reject("idempotency_key_reused");
    const rel = await p(`SELECT * FROM platform_coin_operation_receipts
      WHERE actor_scope=? AND operation_type='release_coin_hold'
        AND idempotency_key_digest IN (SELECT value FROM json_each(?))`, scope, releaseKeys.readJson).first();
    const fresh = await p(`SELECT o.payment_status,h.status AS hold_status ${orderRoot}`, orderRef).first();
    if (c.status !== "succeeded" || c.account_id !== accountId || c.result_ref !== orderRef
        || !rel || rel.request_digest !== releaseDigest || rel.status !== "succeeded"
        || rel.result_ref !== r.hold_ref || rel.safe_result_code !== "released"
        || fresh?.payment_status !== "cancelled" || fresh.hold_status !== "released") {
      reject("checkout_reconciliation_required");
    }
    return { orderRef, status: "cancelled", replayed: true };
  }
  const replay = await readback();
  if (replay) return replay;
  const at = r.utc;
  if (r.payment_status !== "held" || r.hold_status !== "active") reject("cancel_not_allowed");
  if (at >= r.cancel_until) reject("cancel_window_closed");
  const transfers = rows.map((row) => {
    const [, , units, lot, coin, available, held, , , expires, sourceType, sourceRef] = row;
    const due = coin === "bonus_coins" && expires !== null && expires <= at;
    if (held < units) reject("order_allocations_invalid");
    return {
      lot, units, sourceType, sourceRef,
      nextAvailable: available + (due ? 0 : units),
      nextExpired: row[8] + (due ? units : 0),
      nextHeld: held - units, op: due ? "held_to_expired" : "held_to_available",
    };
  });
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  const walletOp = ref("walletop");
  const commerceOp = ref("commerceop");
  try {
    await f.batch([
      s(`INSERT INTO platform_coin_operation_receipts(operation_ref,wallet_ref,actor_scope,operation_type,
          idempotency_key_digest,request_digest,status,created_at)
        SELECT ?,?,?,'release_coin_hold',?,CASE WHEN
          EXISTS(SELECT 1 ${orderRoot} AND ${orderVector}=? AND o.payment_status='held'
            AND h.status='active' AND o.cancel_until>${clock})
          AND (${lotsSnapshot})=? AND (SELECT count(*) FROM platform_coin_hold_allocations WHERE hold_ref=?)=?
          AND ${markerGuardSql(gateMode)}
          AND (${ident.sql})
          AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_fulfillment_commands WHERE order_ref=?)
          AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_operation_receipts
            WHERE actor_scope=? AND operation_type='cancel_order'
              AND idempotency_key_digest IN (SELECT value FROM json_each(?)))
          AND NOT EXISTS(SELECT 1 FROM platform_coin_operation_receipts
            WHERE actor_scope=? AND operation_type='release_coin_hold'
              AND idempotency_key_digest IN (SELECT value FROM json_each(?)))
          THEN ? ELSE NULL END,'started',?`,
        walletOp, r.wallet_ref, scope, releaseKeys.write, orderRef, r.observed,
        r.wallet_ref, r.hold_ref, observed, r.hold_ref, rows.length, ...ident.args, orderRef,
        scope, cancelKeys.readJson, scope, releaseKeys.readJson, releaseDigest, at),
      s(`INSERT INTO platform_coin_commerce_operation_receipts(operation_ref,account_id,actor_scope,
          operation_type,idempotency_key_digest,request_digest,status,created_at)
        VALUES(?,?,?,'cancel_order',?,?,'started',?)`,
        commerceOp, accountId, scope, cancelKeys.write, cancelDigest, at),
      ...transfers.flatMap((x) => [
        s("UPDATE platform_coin_lots SET available_units=?,held_units=?,expired_units=?,updated_at=? WHERE lot_ref=?",
          x.nextAvailable, x.nextHeld, x.nextExpired, at, x.lot),
        s(`INSERT INTO platform_coin_ledger_entries(entry_ref,operation_ref,wallet_ref,lot_ref,operation,
            amount_units,hold_ref,order_ref,source_type,source_ref,actor_type,actor_ref,
            previous_wallet_version,resulting_wallet_version,resulting_wallet_status,occurred_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,'portal_user',?,?,?,'active',?)`,
          ref("ledger"), walletOp, r.wallet_ref, x.lot, x.op, x.units, r.hold_ref, orderRef,
          x.sourceType, x.sourceRef, accountId, r.version, r.version + 1, at),
      ]),
      s("UPDATE platform_coin_wallets SET version=?,updated_at=? WHERE wallet_ref=?", r.version + 1, at, r.wallet_ref),
      s("UPDATE platform_coin_holds SET status='released',updated_at=? WHERE hold_ref=?", at, r.hold_ref),
      s(`UPDATE platform_coin_operation_receipts SET status='succeeded',previous_wallet_version=?,
          resulting_wallet_version=?,resulting_wallet_status='active',result_ref=?,safe_result_code='released',
          completed_at=? WHERE operation_ref=?`, r.version, r.version + 1, r.hold_ref, at, walletOp),
      s("UPDATE platform_coin_commerce_orders SET payment_status='cancelled',updated_at=? WHERE order_ref=?", at, orderRef),
      s(`INSERT INTO platform_coin_commerce_order_events(event_ref,order_ref,event_type,actor_type,actor_ref,occurred_at)
        VALUES(?,?,'order_cancelled','portal_user',?,?)`, ref("event"), orderRef, accountId, at),
      s(`UPDATE platform_coin_commerce_operation_receipts SET status='succeeded',result_ref=?,completed_at=?
        WHERE operation_ref=?`, orderRef, at, commerceOp),
    ]);
  } catch (e) {
    if (e instanceof WriterAuthorityGlobalError) throw e;
    const completed = await readback();
    if (completed) return completed;
    reject("cancel_not_confirmed");
  }
  return { orderRef, status: "cancelled", replayed: false };
}

// Scheduler-side claim: held data_pack orders past cancel_until move
// to capture_pending, one conditional batch per order. No timer or
// scheduled handler is installed; a future scheduler calls this.
export async function claimDueCapturesIsolated({ db, epoch, limit = 8, gateMode = "synthetic" }) {
  await assertIsolated(db, epoch, gateMode);
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) reject("claim_limit_invalid");
  const { results } = await db.prepare(`SELECT o.order_ref ${orderRoot.replace("WHERE o.order_ref=?",
    `WHERE json_extract(o.offer_snapshot_json,'$.category') IN (${gateMode === "production" ? "'data_pack','plan'" : "'data_pack'"})
      AND o.payment_status='held' AND h.status='active' AND w.status='active'
      AND o.cancel_until<=${clock} AND h.expires_at>${clock}`)}
    ORDER BY o.cancel_until,o.order_ref LIMIT ?`).bind(limit).all();
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  const claimed = [];
  for (const { order_ref: orderRef } of results) {
    const event = ref("event");
    try {
      await f.batch([
        s(`INSERT INTO platform_coin_commerce_order_events(event_ref,order_ref,event_type,actor_type,actor_ref,occurred_at)
          SELECT ?,o.order_ref,'capture_claimed','commerce_system','coin_commerce_capture',${clock} ${orderRoot}
            AND json_extract(o.offer_snapshot_json,'$.category') IN (${gateMode === "production" ? "'data_pack','plan'" : "'data_pack'"})
            AND o.payment_status='held' AND h.status='active' AND w.status='active'
            AND o.cancel_until<=${clock} AND h.expires_at>${clock}
            AND ${markerGuardSql(gateMode)}`,
          event, orderRef),
        s(`UPDATE platform_coin_commerce_orders SET payment_status='capture_pending',updated_at=${clock}
          WHERE order_ref=? AND payment_status='held' AND EXISTS(
            SELECT 1 FROM platform_coin_commerce_order_events WHERE event_ref=? AND order_ref=?)`,
          orderRef, event, orderRef),
      ]);
    } catch (e) {
      if (e instanceof WriterAuthorityGlobalError) throw e;
      if (!await db.prepare("SELECT 1 FROM platform_coin_commerce_order_events WHERE event_ref=? AND order_ref=?")
        .bind(event, orderRef).first()) throw e;
    }
    if (await db.prepare("SELECT 1 FROM platform_coin_commerce_order_events WHERE event_ref=? AND order_ref=?")
      .bind(event, orderRef).first()) claimed.push(orderRef);
  }
  return claimed;
}

// Capture a claimed order: held lots -> consumed, order -> captured,
// pending fulfillment command created in the same batch. The command
// is the handoff point; delivering it (entitlement effect) is not
// implemented in the Worker slice.
export async function captureClaimedIsolated({ db, epoch, orderRef, receiptCodec = null, gateMode = "synthetic" }) {
  await assertIsolated(db, epoch, gateMode);
  if (typeof orderRef !== "string" || !/^[a-z][a-z0-9_]{2,95}$/.test(orderRef)) reject("capture_contract_invalid");
  const p = (sql, ...args) => db.prepare(sql).bind(...args);
  const { r, snapshot, observed, rows } = await readOrder(db, orderRef);
  const refs = deriveCommerceOperationRefs(orderRef);
  const actorScope = "commerce:" + r.account_id;
  const keys = await receiptKeys(receiptCodec, "capture", actorScope, refs.captureOperationRef, "capture_coin_hold");
  const digest = canonicalWalletRequestDigest("capture_coin_hold", { holdRef: r.hold_ref });
  const payload = JSON.stringify({ offerVersionRef: r.offer_version_ref, delivery: snapshot.delivery });
  async function readback() {
    const { results } = await p(`SELECT p.request_digest,p.status,p.result_ref,p.safe_result_code,
        o.payment_status,h.status AS hold_status,c.command_ref,c.payload_json
      FROM platform_coin_operation_receipts p
      JOIN platform_coin_holds h ON h.hold_ref=p.result_ref AND h.wallet_ref=p.wallet_ref
      JOIN platform_coin_commerce_orders o ON o.hold_ref=h.hold_ref
      LEFT JOIN platform_coin_commerce_fulfillment_commands c ON c.order_ref=o.order_ref AND c.account_id=o.account_id
      WHERE p.actor_scope=? AND p.operation_type='capture_coin_hold' AND o.order_ref=?
        AND p.idempotency_key_digest IN (SELECT value FROM json_each(?)) LIMIT 2`,
      actorScope, orderRef, keys.readJson).all();
    if (!results.length) return null;
    const x = results[0];
    if (results.length !== 1 || x.request_digest !== digest || x.status !== "succeeded"
        || x.result_ref !== r.hold_ref || x.safe_result_code !== "captured"
        || x.payment_status !== "captured" || x.hold_status !== "captured"
        || x.command_ref !== refs.commandRef || x.payload_json !== payload) {
      reject("capture_reconciliation_required");
    }
    return { orderRef, commandRef: refs.commandRef, replayed: true };
  }
  const replay = await readback();
  if (replay) return replay;
  const at = r.utc;
  if (r.payment_status !== "capture_pending" || r.hold_status !== "active"
      || r.cancel_until > at || r.expires_at <= at) reject("capture_not_claimed_or_expired");
  // Capture does not re-check grant expiry: the quote was consumed at
  // confirm; only the grant's account/offer binding must still match.
  const grantExists = gateMode === "production"
    ? `EXISTS(SELECT 1 FROM platform_coin_commerce_quotes
        WHERE quote_ref=? AND account_id=? AND offer_version_ref=? AND status='consumed')`
    : `EXISTS(SELECT 1 FROM checkout_fixture_quote_grants
        WHERE quote_ref=? AND account_id=? AND offer_version_ref=?)`;
  if (!await p("SELECT 1 WHERE " + grantExists, r.quote_ref, r.account_id, r.offer_version_ref).first()) {
    reject("purchase_eligibility_denied");
  }
  const transfers = rows.map((row) => {
    const [, , units, lot, , , held, consumed, , , sourceType, sourceRef] = row;
    if (held < units || !Number.isSafeInteger(consumed + units)) reject("order_allocations_invalid");
    return { lot, units, sourceType, sourceRef, nextHeld: held - units, nextConsumed: consumed + units };
  });
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  const walletOp = ref("walletop");
  try {
    await f.batch([
      s(`INSERT INTO platform_coin_operation_receipts(operation_ref,wallet_ref,actor_scope,operation_type,
          idempotency_key_digest,request_digest,status,created_at)
        SELECT ?,?,?,'capture_coin_hold',?,CASE WHEN
          EXISTS(SELECT 1 ${orderRoot} AND ${orderVector}=? AND o.payment_status='capture_pending'
            AND h.status='active' AND o.cancel_until<=${clock} AND h.expires_at>${clock})
          AND (${lotsSnapshot})=? AND (SELECT count(*) FROM platform_coin_hold_allocations WHERE hold_ref=?)=?
          AND ${grantExists}
          AND ${markerGuardSql(gateMode)}
          AND NOT EXISTS(SELECT 1 FROM platform_coin_operation_receipts
            WHERE actor_scope=? AND operation_type='capture_coin_hold'
              AND idempotency_key_digest IN (SELECT value FROM json_each(?)))
          THEN ? ELSE NULL END,'started',?`,
        walletOp, r.wallet_ref, actorScope, keys.write, orderRef, r.observed,
        r.wallet_ref, r.hold_ref, observed, r.hold_ref, rows.length,
        r.quote_ref, r.account_id, r.offer_version_ref, actorScope, keys.readJson, digest, at),
      ...transfers.flatMap((x) => [
        s("UPDATE platform_coin_lots SET held_units=?,consumed_units=?,updated_at=? WHERE lot_ref=?",
          x.nextHeld, x.nextConsumed, at, x.lot),
        s(`INSERT INTO platform_coin_ledger_entries(entry_ref,operation_ref,wallet_ref,lot_ref,operation,
            amount_units,hold_ref,order_ref,source_type,source_ref,actor_type,actor_ref,
            previous_wallet_version,resulting_wallet_version,resulting_wallet_status,occurred_at)
          VALUES(?,?,?,?,'held_to_consumed',?,?,?,?,?,'commerce_system','coin_commerce_capture',?,?,'active',?)`,
          ref("ledger"), walletOp, r.wallet_ref, x.lot, x.units, r.hold_ref, orderRef,
          x.sourceType, x.sourceRef, r.version, r.version + 1, at),
      ]),
      s("UPDATE platform_coin_holds SET status='captured',updated_at=? WHERE hold_ref=?", at, r.hold_ref),
      s("UPDATE platform_coin_wallets SET version=?,updated_at=? WHERE wallet_ref=?", r.version + 1, at, r.wallet_ref),
      s(`UPDATE platform_coin_operation_receipts SET status='succeeded',previous_wallet_version=?,
          resulting_wallet_version=?,resulting_wallet_status='active',result_ref=?,safe_result_code='captured',
          completed_at=? WHERE operation_ref=?`, r.version, r.version + 1, r.hold_ref, at, walletOp),
      s("UPDATE platform_coin_commerce_orders SET payment_status='captured',updated_at=? WHERE order_ref=?", at, orderRef),
      s(`INSERT INTO platform_coin_commerce_fulfillment_commands(command_ref,order_ref,account_id,payload_json,
          status,attempt_count,lease_generation,created_at,updated_at) VALUES(?,?,?,?,'pending',0,0,?,?)`,
        refs.commandRef, orderRef, r.account_id, payload, at, at),
      s(`INSERT INTO platform_coin_commerce_order_events(event_ref,order_ref,event_type,actor_type,actor_ref,occurred_at)
        VALUES(?,?,'payment_captured','commerce_system','coin_commerce_capture',?)`, ref("event"), orderRef, at),
    ]);
  } catch (e) {
    if (e instanceof WriterAuthorityGlobalError) throw e;
    const completed = await readback();
    if (completed) return completed;
    reject("capture_not_confirmed");
  }
  return { orderRef, commandRef: refs.commandRef, replayed: false };
}
