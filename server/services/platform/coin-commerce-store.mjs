import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import Database from "better-sqlite3";

import {
  adsBindingEnabled,
  safeCaptureAdsClickForOrder,
  safeEnqueueAdsConversion,
  safeMaterializeAdsClickForOrder
} from "./ads-conversion-store.mjs";
import {
  DEFAULT_COIN_COMMERCE_HOLD_RECOVERY_GRACE_MS,
  applyCoinDiscount,
  canonicalCommerceRequestDigest,
  deriveCommerceOperationRefs,
  normalizeCancelOrderRequest,
  normalizeCheckoutQuoteRequest,
  normalizeCoinCommerceOffer,
  normalizeConfirmOrderRequest
} from "../../../shared/domain/commerce/coin-commerce-domain.mjs";
import {
  validateCoinCommerceSchema
} from "./coin-commerce-migrations.mjs";
import {
  PLAN_SWITCH_ERROR,
  PLAN_SWITCH_KINDS
} from "./coin-commerce-plan-switch-policy.mjs";
import {
  discountedPlanSwitchAmount,
  insertPlanSwitchQuote,
  planSwitchQuoteMatchesDecision,
  readPlanSwitchQuoteByRef
} from "./coin-commerce-plan-switch-runtime.mjs";
// Registers the exact plan-switch DDL exclusion before commerce schema
// validation. Absent plan-switch objects do not change that validation.
import "./coin-commerce-plan-switch-migrations.mjs";
import { createPlanSwitchCaptureParticipant } from "./coin-commerce-plan-switch-capture.mjs";
import {
  validateCoinWalletSchema
} from "./coin-wallet-migrations.mjs";
import { canonicalWalletRequestDigest } from "../../../shared/domain/commerce/coin-wallet-domain.mjs";
import {
  createCoinWalletTransactionParticipant,
  createSqliteCoinWalletStore
} from "./coin-wallet-store.mjs";
import {
  createAccountResourceAuthorityStore
} from "./account-resource-authority.mjs";
import {
  validateAccountResourceAuthoritySchema
} from "./account-resource-authority-migrations.mjs";
import {
  validateAccountResourceAuthorityCommerceSchema
} from "./account-resource-authority-commerce-migrations.mjs";
import { DATA_PACK_TECHNICAL_VALID_UNTIL } from "../../../shared/domain/billing/usage-billing-cycle.mjs";
import { assertWritable, isWriterAuthorityError, readWriterAuthority, WRITER_PHASES } from "./single-writer-authority.mjs";

const BUSY_TIMEOUT_MS = 2_000;
const DEFAULT_CANCEL_WINDOW_MS = 3_000;
const DEFAULT_QUOTE_TTL_MS = 300_000;
const MAX_SERVER_INTERVAL_MS = 86_400_000;
const COMMERCE_REFERENCE = /^[a-z][a-z0-9_]{2,95}$/;
const AUTHORITY_REFERENCE = /^[A-Za-z0-9._:-]{1,128}$/;
const AUTHORITY_SECRET_LIKE =
  /^(?:https?:|mailto:|bearer[ .:_-]|sk[-_]|eyj[a-z0-9_-]{10,})/i;
const CANCEL_RECONCILIATION = Symbol("cancel_reconciliation");
const FULFILLMENT_LEASE_LOST = Symbol("fulfillment_lease_lost");
const INITIAL_CONFIRMATION_PARTICIPANTS = new WeakMap();
const FACTORY_FIELDS = new Set([
  "dbPath",
  "database",
  "commerceRefFactory",
  "walletRefFactory",
  "discountReader",
  "storefrontEligibilityReader",
  "purchaseEligibilityReader",
  "authorityEnabled",
  "planSwitchEnabled",
  "planSwitchReader",
  "planSwitchApplyDue",
  "cancelWindowMs",
  "quoteTtlMs"
]);
const STORE_METHODS = [
  "walletStore",
  "bootstrapPublishedOffers",
  "publishOfferVersion",
  "retireOfferVersion",
  "listPublishedOffers",
  "getPublishedOffer",
  "createCheckoutQuote",
  "confirmOrder",
  "cancelOrder",
  "getOrder",
  "getDeliveredOrderBinding",
  "verifyCapturedFulfillmentClaim",
  "listOrders",
  "claimDueCaptures",
  "captureClaimedOrder",
  "diagnoseDanglingOrderHolds",
  "recoverNonTerminalOrders",
  "claimNextFulfillmentCommand",
  "completeFulfillmentCommand",
  "failFulfillmentCommand",
  "nextWakeAt",
  "close"
];
const KNOWN_CODES = new Set([
  "invalid_store_contract",
  "commerce_store_closed",
  "coin_wallet_schema_not_ready",
  "coin_commerce_schema_not_ready",
  "account_resource_authority_schema_not_ready",
  "account_resource_authority_commerce_schema_not_ready",
  "commerce_not_found",
  "offer_unavailable",
  "plan_switch_authority_mode_unsupported",
  "plan_switch_commerce_model_unsupported",
  "plan_switch_authority_row_present",
  "plan_switch_credit_exceeds_price",
  "plan_switch_state_changed",
  "plan_switch_application_pending",
  "plan_switch_already_scheduled",
  "plan_switch_upgrade_window_closed",
  "plan_switch_cycle_misaligned",
  "plan_switch_precheck_unavailable",
  "quote_expired",
  "quote_stale",
  "insufficient_coins",
  "wallet_not_active",
  "cancel_window_closed",
  "capture_in_progress",
  "reconciliation_required",
  "idempotency_key_required",
  "idempotency_key_reused",
  "commerce_fulfillment_lease_lost",
  "commerce_fulfillment_attempt_limit",
  "commerce_invalid_fulfillment_result",
  "commerce_busy",
  "commerce_infrastructure_error",
  "invalid_pagination"
]);

function commerceError(code) {
  const error = new Error("Coin commerce store operation rejected");
  error.code = code;
  return error;
}

// V-04 narrow diagnostics (2026-11-27): count-only log line. Never include
// an identifier; the diagnostic rows themselves carry the markers.
function logV04Diagnostic(kind, count) {
  if (count > 0) {
    console.warn(`v04 unmigrated diagnostic: kind=${kind} count=${count}`);
  }
}

function isCommerceError(error) {
  return (
    KNOWN_CODES.has(error?.code)
    && error?.message === "Coin commerce store operation rejected"
  );
}

function normalizeError(error) {
  if (isCommerceError(error)) return error;
  // D1 Stage 1B: a writer-fence rejection keeps its own code so callers
  // (and the migration coordinator) can tell a frozen / D1-active
  // database apart from an infrastructure failure. Any other
  // non-commerce error still maps to commerce_infrastructure_error.
  if (isWriterAuthorityError(error)) return error;
  if (error?.code === "wallet_not_active") {
    return commerceError("wallet_not_active");
  }
  if (
    typeof error?.code === "string"
    && (
      error.code.startsWith("SQLITE_BUSY")
      || error.code.startsWith("SQLITE_LOCKED")
      || error.code === "wallet_busy"
    )
  ) {
    return commerceError("commerce_busy");
  }
  if (error?.code === "wallet_not_active") {
    return commerceError("wallet_not_active");
  }
  return commerceError("commerce_infrastructure_error");
}

function assertPlainObject(value, code = "invalid_store_contract") {
  if (
    !value
    || typeof value !== "object"
    || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw commerceError(code);
  }
  return value;
}

function assertExactDataFields(value, fields, required = fields) {
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== "string"
      || !fields.has(key)
      || !descriptor
      || !descriptor.enumerable
      || !("value" in descriptor)
    ) {
      throw commerceError("invalid_store_contract");
    }
  }
  for (const field of required) {
    if (!Object.hasOwn(value, field)) {
      throw commerceError("invalid_store_contract");
    }
  }
}

function normalizeReference(value) {
  if (typeof value !== "string" || !COMMERCE_REFERENCE.test(value)) {
    throw commerceError("invalid_store_contract");
  }
  return value;
}

function normalizeInterval(value, { allowZero = false } = {}) {
  if (
    !Number.isSafeInteger(value)
    || value < (allowZero ? 0 : 1)
    || value > MAX_SERVER_INTERVAL_MS
  ) {
    throw commerceError("invalid_store_contract");
  }
  return value;
}

function readDatabaseUtc(database) {
  const value = database.prepare(`
    select strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  `).pluck().get();
  if (
    typeof value !== "string"
    || Number.isNaN(Date.parse(value))
    || new Date(value).toISOString() !== value
  ) {
    throw commerceError("commerce_infrastructure_error");
  }
  return value;
}

function isStrictIsoTimestamp(value) {
  return (
    typeof value === "string"
    && !Number.isNaN(Date.parse(value))
    && new Date(value).toISOString() === value
  );
}

// Consent decisions are compared against the committed order timestamp in
// milliseconds. Commerce exposes that same timestamp as canonical UTC ISO
// text. An invalid timestamp must never become implicit authorization.
function adsAuthorizedAtMilliseconds(timestamp) {
  if (!isStrictIsoTimestamp(timestamp)) return null;
  const milliseconds = Date.parse(timestamp);
  return Number.isSafeInteger(milliseconds) && milliseconds >= 0
    ? milliseconds
    : null;
}

function addMilliseconds(timestamp, milliseconds) {
  const value = Date.parse(timestamp) + milliseconds;
  if (!Number.isSafeInteger(value)) {
    throw commerceError("commerce_infrastructure_error");
  }
  return new Date(value).toISOString();
}

function parseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    throw commerceError("commerce_infrastructure_error");
  }
}

function offerFromRow(row) {
  if (!row) return null;
  try {
    return normalizeCoinCommerceOffer({
      offerRef: row.offer_ref,
      offerVersionRef: row.offer_version_ref,
      version: row.version,
      category: row.category,
      title: { zh: row.title_zh, en: row.title_en },
      summary: { zh: row.summary_zh, en: row.summary_en },
      importantNotices: {
        zh: parseJson(row.important_notices_zh_json),
        en: parseJson(row.important_notices_en_json)
      },
      baseCoinUnits: row.base_coin_units,
      referencePrice: {
        currency: row.reference_currency,
        amountMinor: row.reference_amount_minor
      },
      acceptedCoinTypes: parseJson(row.accepted_coin_types_json),
      delivery: {
        kind: row.delivery_kind,
        durationDays: row.duration_days,
        monthlyTrafficGb: row.monthly_traffic_gb,
        trafficGb: row.traffic_gb,
        neverExpires: row.never_expires === 1,
        discountBasisPoints: row.discount_basis_points
      }
    });
  } catch (error) {
    if (isCommerceError(error)) throw error;
    throw commerceError("commerce_infrastructure_error");
  }
}

function offersEquivalent(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function balanceProjection(walletProjection) {
  const totals = walletProjection?.totals;
  if (
    !totals
    || !["bonus_coins", "paid_coins", "reward_coins"].every(
      (coinType) => Number.isSafeInteger(totals[coinType]) && totals[coinType] >= 0
    )
    || !Number.isSafeInteger(walletProjection.heldUnits)
    || walletProjection.heldUnits < 0
    || !Number.isSafeInteger(walletProjection.version)
    || walletProjection.version < 0
  ) {
    throw commerceError("commerce_infrastructure_error");
  }
  return {
    bonusCoins: totals.bonus_coins,
    paidCoins: totals.paid_coins,
    rewardCoins: totals.reward_coins,
    heldCoins: walletProjection.heldUnits
  };
}

function afterHoldBalance(before, allocation, amountUnits) {
  const after = { ...before };
  const fieldByType = {
    bonus_coins: "bonusCoins",
    paid_coins: "paidCoins",
    reward_coins: "rewardCoins"
  };
  let allocated = 0;
  for (const item of allocation) {
    const field = fieldByType[item?.coinType];
    if (
      !field
      || !Number.isSafeInteger(item.amountUnits)
      || item.amountUnits < 1
      || item.amountUnits > after[field]
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    after[field] -= item.amountUnits;
    allocated += item.amountUnits;
  }
  if (!Number.isSafeInteger(allocated) || allocated !== amountUnits) {
    throw commerceError("commerce_infrastructure_error");
  }
  after.heldCoins += amountUnits;
  if (!Number.isSafeInteger(after.heldCoins)) {
    throw commerceError("commerce_infrastructure_error");
  }
  return after;
}

function normalizeAllocation(value, expectedAmount = null) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    throw commerceError("commerce_infrastructure_error");
  }
  const allowedOrder = ["bonus_coins", "paid_coins", "reward_coins"];
  let previous = -1;
  let total = 0;
  const normalized = value.map((item) => {
    if (
      !item
      || typeof item !== "object"
      || Array.isArray(item)
      || Object.getPrototypeOf(item) !== Object.prototype
      || Reflect.ownKeys(item).length !== 2
      || !Object.hasOwn(item, "coinType")
      || !Object.hasOwn(item, "amountUnits")
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    const index = allowedOrder.indexOf(item.coinType);
    if (
      index <= previous
      || !Number.isSafeInteger(item.amountUnits)
      || item.amountUnits < 1
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    previous = index;
    total += item.amountUnits;
    if (!Number.isSafeInteger(total)) {
      throw commerceError("commerce_infrastructure_error");
    }
    return { coinType: item.coinType, amountUnits: item.amountUnits };
  });
  if (expectedAmount !== null && total !== expectedAmount) {
    throw commerceError("commerce_infrastructure_error");
  }
  return normalized;
}

function normalizeStoredOffer(value) {
  try {
    return normalizeCoinCommerceOffer(value);
  } catch {
    throw commerceError("commerce_infrastructure_error");
  }
}

export function createSqliteCoinCommerceStore(options = {}) {
  const input = assertPlainObject(options);
  assertExactDataFields(input, FACTORY_FIELDS, new Set());
  const {
    dbPath,
    database,
    commerceRefFactory,
    walletRefFactory,
    discountReader = () => 0,
    purchaseEligibilityReader = () => true,
    storefrontEligibilityReader = purchaseEligibilityReader,
    authorityEnabled = false,
    planSwitchEnabled = false,
    planSwitchReader,
    planSwitchApplyDue,
    cancelWindowMs = DEFAULT_CANCEL_WINDOW_MS,
    quoteTtlMs = DEFAULT_QUOTE_TTL_MS
  } = input;
  const hasPath = dbPath !== undefined;
  const hasDatabase = database !== undefined;
  if (
    hasPath === hasDatabase
    || (hasPath && (typeof dbPath !== "string" || !isAbsolute(dbPath)))
    || (commerceRefFactory !== undefined && typeof commerceRefFactory !== "function")
    || (walletRefFactory !== undefined && typeof walletRefFactory !== "function")
    || typeof discountReader !== "function"
    || typeof storefrontEligibilityReader !== "function"
    || typeof purchaseEligibilityReader !== "function"
    || typeof authorityEnabled !== "boolean"
    || typeof planSwitchEnabled !== "boolean"
    || (planSwitchEnabled && typeof planSwitchReader !== "function")
    || (!planSwitchEnabled && planSwitchReader !== undefined)
    || (!planSwitchEnabled && planSwitchApplyDue !== undefined)
    || (planSwitchApplyDue !== undefined && typeof planSwitchApplyDue !== "function")
  ) {
    throw commerceError("invalid_store_contract");
  }
  normalizeInterval(cancelWindowMs, { allowZero: true });
  normalizeInterval(quoteTtlMs);

  const makeCommerceRef = commerceRefFactory
    ?? ((kind) => `${kind}_${randomUUID().replaceAll("-", "")}`);
  const makeWalletRef = walletRefFactory
    ?? ((kind) => `${kind}_${randomUUID()}`);
  let ownedDatabase;
  let db;
  let walletStore;
  let walletParticipant;
  let authorityStore;
  let authorityBindingTableAvailable = false;
  let authorityBindingSchemaVersion = null;
  try {
    if (hasPath) {
      ownedDatabase = new Database(dbPath, { fileMustExist: true });
      db = ownedDatabase;
      db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
      db.pragma("foreign_keys = ON");
    } else {
      db = database;
      if (
        !db
        || db.open !== true
        || db.inTransaction === true
        || db.pragma("foreign_keys", { simple: true }) !== 1
      ) {
        throw commerceError("invalid_store_contract");
      }
    }
    if (!validateCoinWalletSchema({ database: db }).ok) {
      throw commerceError("coin_wallet_schema_not_ready");
    }
    if (!validateCoinCommerceSchema({ database: db }).ok) {
      throw commerceError("coin_commerce_schema_not_ready");
    }
    if (authorityEnabled) {
      if (!validateAccountResourceAuthoritySchema({ database: db }).ok) {
        throw commerceError("account_resource_authority_schema_not_ready");
      }
      if (!validateAccountResourceAuthorityCommerceSchema({ database: db }).ok) {
        throw commerceError(
          "account_resource_authority_commerce_schema_not_ready"
        );
      }
      authorityStore = createAccountResourceAuthorityStore({
        database: db,
        nowFn: () => new Date(readDatabaseUtc(db))
      });
      authorityBindingTableAvailable = true;
    } else {
      authorityBindingTableAvailable = Boolean(db.prepare(`
        select 1
          from main.sqlite_master
         where type = 'table'
           and name = 'platform_commerce_authority_quote_bindings'
      `).pluck().get());
    }
    authorityBindingSchemaVersion = db.pragma("schema_version", {
      simple: true
    });
    if (
      !Number.isSafeInteger(authorityBindingSchemaVersion)
      || authorityBindingSchemaVersion < 0
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    walletStore = createSqliteCoinWalletStore({
      database: db,
      refFactory: makeWalletRef
    });
    walletParticipant = createCoinWalletTransactionParticipant({
      database: db,
      refFactory: makeWalletRef
    });
  } catch (error) {
    try {
      walletStore?.close();
      ownedDatabase?.close();
    } catch {
      // Construction still exposes one closed error.
    }
    if (isCommerceError(error)) throw error;
    if (error?.code === "coin_wallet_schema_not_ready") {
      throw commerceError("coin_wallet_schema_not_ready");
    }
    throw normalizeError(error);
  }

  let closed = false;
  let recoveryAuditCursor = null;
  let recoveryAuditDue = false;

  // Ads measurement post-commit work queued by the initial-confirmation
  // participant. That participant runs inside a caller's transaction, so
  // it must not write measurement rows itself; it only queues the order
  // reference here (memory only). flushAdsRecoveryEnqueues() runs outside
  // any transaction, re-reads the committed fulfillment state, and records
  // the outbox row only for orders that really are delivered — a caller
  // rollback therefore produces no outbox row. The initial-confirmation
  // executor flushes its own batch explicitly once its transaction has
  // committed (and discards the batch when the transaction fails), so a
  // completed recovery never has to wait for an unrelated store
  // operation; execute() also flushes whatever is queued as a backstop.
  // Entries are dropped once examined; if the process exits first, the
  // enqueue is lost (measurement only, never purchase impact).
  const pendingAdsRecoveryEnqueues = new Set();

  function queueAdsRecoveryEnqueue(orderRef) {
    if (typeof orderRef === "string" && orderRef.length > 0) {
      pendingAdsRecoveryEnqueues.add(orderRef);
    }
  }

  // Resolves which queued references a flush/discard call is responsible
  // for: an explicit batch (one recovery operation's orders) or, when the
  // argument is omitted, the whole queue.
  function adsRecoveryBatch(orderRefs) {
    if (orderRefs === undefined) return [...pendingAdsRecoveryEnqueues];
    const refs = [];
    for (const orderRef of orderRefs ?? []) {
      if (pendingAdsRecoveryEnqueues.has(orderRef)) refs.push(orderRef);
    }
    return refs;
  }

  // Drops queued recovery enqueues without writing anything. Used when
  // the transaction that queued them has failed: those orders must never
  // be flushed later against state the transaction did not commit.
  // Returns the number of enqueues dropped (U-F11 J2: the freeze drain
  // records the discarded count in its receipt).
  function discardAdsRecoveryEnqueues(orderRefs) {
    let discarded = 0;
    for (const orderRef of adsRecoveryBatch(orderRefs)) {
      if (pendingAdsRecoveryEnqueues.delete(orderRef)) discarded += 1;
    }
    return discarded;
  }

  // U-F11 J2: the freeze drain reads the queue length before discarding
  // it, so the drain receipt can prove discarded == queued-before.
  function pendingAdsRecoveryEnqueueCount() {
    return pendingAdsRecoveryEnqueues.size;
  }

  function flushAdsRecoveryEnqueues(orderRefs) {
    const refs = adsRecoveryBatch(orderRefs);
    if (refs.length === 0) return;
    // U-F11 J1: phase gate. Measurement flush writes real rows into
    // the frozen database (platform_ads_conversion_outbox), so it must
    // stop while the writer is not BWH_ACTIVE: FROZEN, D1_ACTIVE and
    // RECOVERY all discard the batch without writing. A missing or
    // unreadable authority record fails closed the same way
    // (measurement only: never throws a business error). Only
    // BWH_ACTIVE proceeds. The check is read-only and never installs
    // authority. It runs before the ads-binding check and before the
    // in-transaction self-guard, so a frozen flush discards even when
    // the binding is on.
    let current = null;
    try {
      current = readWriterAuthority(db);
    } catch {
      current = null;
    }
    if (current?.phase !== WRITER_PHASES.BWH_ACTIVE) {
      discardAdsRecoveryEnqueues(refs);
      return;
    }
    if (!adsBindingEnabled()) {
      discardAdsRecoveryEnqueues(refs);
      return;
    }
    if (db.inTransaction) return;
    for (const orderRef of refs) {
      pendingAdsRecoveryEnqueues.delete(orderRef);
      try {
        const delivered = db.prepare(`
          select o.amount_units as amount_units,
                 c.updated_at as delivered_at
            from platform_coin_commerce_orders o
            join platform_coin_commerce_fulfillment_commands c
              on c.order_ref = o.order_ref
           where o.order_ref = ? and c.status = 'delivered'
        `).get(orderRef);
        if (delivered) {
          safeEnqueueAdsConversion(db, {
            orderRef,
            model: "legacy",
            valueUnits: delivered.amount_units,
            terminalAt: Date.parse(delivered.delivered_at)
          });
        }
      } catch {
        // Measurement only: a flush failure drops the queued entry and
        // never affects the store operation that triggered the flush.
      }
    }
  }

  function assertOpen() {
    if (closed) throw commerceError("commerce_store_closed");
  }

  function execute(action) {
    assertOpen();
    flushAdsRecoveryEnqueues();
    try {
      return action();
    } catch (error) {
      throw normalizeError(error);
    }
  }

  function nextCommerceRef(kind) {
    if (![
      "quote",
      "order",
      "commerce_operation",
      "order_event",
      "fulfillment_receipt"
    ].includes(kind)) {
      throw commerceError("commerce_infrastructure_error");
    }
    let value;
    try {
      value = makeCommerceRef(kind);
    } catch {
      throw commerceError("commerce_infrastructure_error");
    }
    if (typeof value !== "string" || !COMMERCE_REFERENCE.test(value)) {
      throw commerceError("commerce_infrastructure_error");
    }
    return value;
  }

  function requireAccount(accountId) {
    const normalized = normalizeReference(accountId);
    const row = db.prepare(`
      select id, status from platform_accounts where id = ?
    `).get(normalized);
    if (!row || row.status !== "active") {
      throw commerceError("commerce_not_found");
    }
    return normalized;
  }

  function findOfferVersion(offerVersionRef) {
    return db.prepare(`
      select * from platform_coin_commerce_offer_versions
       where offer_version_ref = ?
    `).get(offerVersionRef) ?? null;
  }

  function findPublishedOffer(offerRef) {
    return db.prepare(`
      select * from platform_coin_commerce_offer_versions
       where offer_ref = ? and status = 'published'
    `).get(offerRef) ?? null;
  }

  function hasConflictingNonterminalPlan(accountId, offerVersionRef) {
    const requested = findOfferVersion(offerVersionRef);
    if (!requested || requested.category !== "plan") return false;
    return Boolean(db.prepare(`
      select 1
        from platform_coin_commerce_orders o
        join platform_coin_commerce_offer_versions v
          on v.offer_version_ref = o.offer_version_ref
        left join platform_coin_commerce_fulfillment_commands c
          on c.order_ref = o.order_ref
       where o.account_id = ?
         and v.category = 'plan'
         and (
           o.payment_status in ('capture_failed', 'reconciliation_required')
           or (
             o.payment_status = 'captured'
             and (c.command_ref is null or c.status = 'failed')
           )
           or (
             o.offer_version_ref <> ?
             and (
               o.payment_status in ('held', 'capture_pending')
               or (
                 o.payment_status = 'captured'
                 and c.status <> 'delivered'
               )
             )
           )
         )
       limit 1
    `).get(accountId, offerVersionRef));
  }

  function insertPublishedOffer(normalizedOffer, occurredAt) {
    const safeOffer = normalizeStoredOffer(normalizedOffer);
    const inserted = db.prepare(`
      insert into platform_coin_commerce_offer_versions (
        offer_version_ref, offer_ref, version, status, category,
        title_zh, title_en, summary_zh, summary_en,
        important_notices_zh_json, important_notices_en_json,
        base_coin_units, reference_currency, reference_amount_minor,
        accepted_coin_types_json, delivery_kind, duration_days,
        monthly_traffic_gb, traffic_gb, never_expires,
        discount_basis_points, created_at, published_at, retired_at
      ) values (
        ?, ?, ?, 'published', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, null
      )
    `).run(
      safeOffer.offerVersionRef,
      safeOffer.offerRef,
      safeOffer.version,
      safeOffer.category,
      safeOffer.title.zh,
      safeOffer.title.en,
      safeOffer.summary.zh,
      safeOffer.summary.en,
      JSON.stringify(safeOffer.importantNotices.zh),
      JSON.stringify(safeOffer.importantNotices.en),
      safeOffer.baseCoinUnits,
      safeOffer.referencePrice.currency,
      safeOffer.referencePrice.amountMinor,
      JSON.stringify(safeOffer.acceptedCoinTypes),
      safeOffer.delivery.kind,
      safeOffer.delivery.durationDays,
      safeOffer.delivery.monthlyTrafficGb,
      safeOffer.delivery.trafficGb,
      safeOffer.delivery.neverExpires ? 1 : 0,
      safeOffer.delivery.discountBasisPoints,
      occurredAt,
      occurredAt
    );
    if (inserted.changes !== 1) {
      throw commerceError("commerce_infrastructure_error");
    }
  }

  function readEligibility(reader, accountId, offerVersionRef) {
    let eligible;
    try {
      eligible = reader({
        accountId,
        offerVersionRef
      });
    } catch {
      return false;
    }
    return eligible === true;
  }

  function isStorefrontEligible(accountId, offerVersionRef) {
    return readEligibility(
      storefrontEligibilityReader,
      accountId,
      offerVersionRef
    );
  }

  function isPurchaseEligible(accountId, offerVersionRef) {
    return (
      readEligibility(purchaseEligibilityReader, accountId, offerVersionRef)
      && !hasConflictingNonterminalPlan(accountId, offerVersionRef)
    );
  }

  function requirePurchaseEligibility(accountId, offerVersionRef) {
    if (!isPurchaseEligible(accountId, offerVersionRef)) {
      throw commerceError("offer_unavailable");
    }
  }

  function rejectPlanSwitch(decision) {
    const code = decision?.code;
    if (code === PLAN_SWITCH_ERROR.OFFER_UNAVAILABLE) {
      throw commerceError("offer_unavailable");
    }
    if (typeof code === "string" && KNOWN_CODES.has(code)) {
      throw commerceError(code);
    }
    throw commerceError("commerce_infrastructure_error");
  }

  function decidePlanSwitch(accountId, offerVersionRef, nowIso) {
    let decision;
    try {
      decision = planSwitchReader({ accountId, offerVersionRef, nowIso });
    } catch {
      throw commerceError(PLAN_SWITCH_ERROR.PRECHECK_UNAVAILABLE);
    }
    if (!decision || decision.ok !== true) rejectPlanSwitch(decision);
    // Ordinary same-plan renewals may accumulate. Anything consuming a
    // snapshot/credit must serialize with all nonterminal plan deliveries.
    const additive = decision.ordinary || (decision.kind === "renewal" && !decision.cancelsSwitchRef);
    const conflict = db.prepare(`
      select 1 from platform_coin_commerce_orders o
      left join platform_coin_commerce_plan_switch_quotes q on q.quote_ref = o.quote_ref
      left join platform_coin_commerce_fulfillment_commands f on f.order_ref = o.order_ref
      where o.account_id = ? and (
        o.payment_status in ('held', 'capture_pending', 'capture_failed', 'reconciliation_required')
        or (o.payment_status = 'captured' and (f.command_ref is null or f.status <> 'delivered')))
      and (? = 0 or (q.kind <> 'renewal' or q.cancels_switch_ref is not null)) limit 1
    `).get(accountId, additive ? 1 : 0);
    if (conflict) throw commerceError("offer_unavailable");
    return decision;
  }

  function normalizedAuthorityRef(value) {
    if (
      typeof value !== "string"
      || !AUTHORITY_REFERENCE.test(value)
      || AUTHORITY_SECRET_LIKE.test(value)
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    return value;
  }

  function normalizeAuthoritySnapshot(value) {
    if (
      !value
      || typeof value !== "object"
      || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype
      || Reflect.ownKeys(value).length !== 5
      || ![
        "authorityRef",
        "authorityVersion",
        "resourceRequestId",
        "entitlementId",
        "issuedLinkId"
      ].every((field) => Object.hasOwn(value, field))
      || !Number.isSafeInteger(value.authorityVersion)
      || value.authorityVersion < 1
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    return {
      authorityRef: normalizedAuthorityRef(value.authorityRef),
      authorityVersion: value.authorityVersion,
      resourceRequestId: normalizedAuthorityRef(value.resourceRequestId),
      entitlementId: normalizedAuthorityRef(value.entitlementId),
      issuedLinkId: normalizedAuthorityRef(value.issuedLinkId)
    };
  }

  function authoritySnapshotFromResolution(resolved) {
    return normalizeAuthoritySnapshot({
      authorityRef: resolved.authorityRef,
      authorityVersion: resolved.authorityVersion,
      resourceRequestId: resolved.resourceRequestId,
      entitlementId: resolved.entitlementId,
      issuedLinkId: resolved.issuedLinkId
    });
  }

  function resolveCurrentAuthority(accountId, expected = null) {
    if (!authorityEnabled || !authorityStore || db.inTransaction !== true) {
      return null;
    }
    try {
      const resolved = authorityStore.resolveCommerceAuthority({
        accountId,
        ...(expected
          ? { expectedAuthorityVersion: expected.authorityVersion }
          : {})
      });
      if (resolved?.ok !== true || resolved.accountId !== accountId) return null;
      const snapshot = authoritySnapshotFromResolution(resolved);
      if (
        expected
        && JSON.stringify(snapshot) !== JSON.stringify(expected)
      ) {
        return null;
      }
      return snapshot;
    } catch {
      return null;
    }
  }

  function refreshAuthorityBindingTableAvailability() {
    const schemaVersion = db.pragma("schema_version", { simple: true });
    if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 0) {
      throw commerceError("commerce_infrastructure_error");
    }
    if (
      !authorityBindingTableAvailable
      && schemaVersion !== authorityBindingSchemaVersion
    ) {
      authorityBindingTableAvailable = db.pragma("table_list").some(
        (row) => row.schema === "main"
          && row.name === "platform_commerce_authority_quote_bindings"
          && row.type === "table"
      );
    }
    authorityBindingSchemaVersion = schemaVersion;
    return authorityBindingTableAvailable;
  }

  function authoritySnapshotFromBindingRow(row) {
    if (!row) return null;
    try {
      return normalizeAuthoritySnapshot({
        authorityRef: row.authority_ref,
        authorityVersion: row.authority_version,
        resourceRequestId: row.resource_request_id,
        entitlementId: row.entitlement_id,
        issuedLinkId: row.issued_link_id
      });
    } catch {
      return null;
    }
  }

  function readQuoteAuthoritySnapshot(quoteRef, accountId) {
    if (!refreshAuthorityBindingTableAvailability()) return null;
    const row = db.prepare(`
      select authority_ref, authority_version, resource_request_id,
             entitlement_id, issued_link_id
        from main.platform_commerce_authority_quote_bindings
       where quote_ref = ? and account_id = ?
    `).get(quoteRef, accountId);
    return authoritySnapshotFromBindingRow(row);
  }

  function isOrderAuthorityActionable(order, payload = null) {
    const expected = readQuoteAuthoritySnapshot(
      order.quote_ref,
      order.account_id
    );
    const payloadUsesAuthority = payload !== null
      && Object.hasOwn(payload, "authority");
    if (!authorityEnabled) {
      return expected === null && !payloadUsesAuthority;
    }
    return Boolean(
      expected
      && (payload === null || payloadUsesAuthority)
      && resolveCurrentAuthority(order.account_id, expected)
    );
  }

  // D1 Stage 1B: phase-only writer fence for the commerce connection.
  // Every named write transaction below calls this as its first
  // statement, inside the same BEGIN IMMEDIATE transaction as the
  // business writes. The fence installs authority for an uninstalled legacy
  // database on first use and enforces the existing state thereafter. A frozen
  // / D1-active database rejects the write before any ledger, order, or
  // receipt effect. Internal writers hold no coordinator receipt, so no
  // epoch is matched here; epoch matching stays with the
  // coordinator-guarded path.
  function assertCommerceWritable() {
    assertWritable(db);
  }

  const publishTransaction = db.transaction((normalizedOffer) => {
    assertCommerceWritable();
    const existing = findOfferVersion(normalizedOffer.offerVersionRef);
    if (existing) {
      const projected = offerFromRow(existing);
      if (
        existing.status === "published"
        && offersEquivalent(projected, normalizedOffer)
      ) {
        return projected;
      }
      throw commerceError("offer_unavailable");
    }
    const sameOfferPublished = findPublishedOffer(normalizedOffer.offerRef);
    if (sameOfferPublished) throw commerceError("offer_unavailable");
    const highestVersion = db.prepare(`
      select max(version) from platform_coin_commerce_offer_versions
       where offer_ref = ?
    `).pluck().get(normalizedOffer.offerRef);
    if (
      highestVersion !== null
      && (
        !Number.isSafeInteger(highestVersion)
        || normalizedOffer.version <= highestVersion
      )
    ) {
      throw commerceError("offer_unavailable");
    }
    const occurredAt = readDatabaseUtc(db);
    insertPublishedOffer(normalizedOffer, occurredAt);
    return offerFromRow(findOfferVersion(normalizedOffer.offerVersionRef));
  });

  function publishOfferVersion(offerInput) {
    return execute(() => {
      let normalized;
      try {
        normalized = normalizeCoinCommerceOffer(offerInput);
      } catch {
        throw commerceError("invalid_store_contract");
      }
      return publishTransaction.immediate(normalized);
    });
  }

  // FROZEN cold-start read: a bootstrap whose catalog is already published
  // verbatim performs no write, so it must not take the writer fence.
  // The fence guards writes; a satisfied bootstrap writes nothing and
  // returns the already-published rows. Anything else (missing, drifted,
  // or extra published offers) returns false and falls through to the
  // original path, which fences first exactly as before. This is a pure
  // read-only check: it never throws offer_unavailable and never writes.
  function bootstrapAlreadySatisfied(normalizedOffers) {
    const expectedPublished = new Map(normalizedOffers.map(
      (normalizedOffer) => [
        normalizedOffer.offerVersionRef,
        normalizedOffer.offerRef
      ]
    ));
    for (const normalizedOffer of normalizedOffers) {
      const existing = findOfferVersion(normalizedOffer.offerVersionRef);
      if (!existing) return false;
      if (
        existing.status !== "published"
        || !offersEquivalent(offerFromRow(existing), normalizedOffer)
      ) {
        return false;
      }
      const published = findPublishedOffer(normalizedOffer.offerRef);
      if (published?.offer_version_ref !== normalizedOffer.offerVersionRef) {
        return false;
      }
    }
    const publishedRows = db.prepare(`
      select offer_version_ref, offer_ref
        from platform_coin_commerce_offer_versions
       where status = 'published'
    `).all();
    return publishedRows.length === expectedPublished.size
      && publishedRows.every((row) => (
        expectedPublished.get(row.offer_version_ref) === row.offer_ref
      ));
  }

  // FROZEN cold-start probe (S1B-WIRE-8 literal fence-first): the
  // satisfied check runs in a deferred read transaction, outside the
  // write transaction, so the fence stays the write transaction's first
  // statement. One consistent snapshot; no write lock, no fence. The
  // probe result never enters the write transaction as an input:
  // bootstrapTransaction re-derives everything after the fence.
  const bootstrapProbeTransaction = db.transaction((normalizedOffers) => {
    if (!bootstrapAlreadySatisfied(normalizedOffers)) return null;
    return normalizedOffers.map((normalizedOffer) => (
      offerFromRow(findOfferVersion(normalizedOffer.offerVersionRef))
    ));
  });

  const bootstrapTransaction = db.transaction((normalizedOffers) => {
    assertCommerceWritable();
    const pending = [];
    for (const normalizedOffer of normalizedOffers) {
      const existing = findOfferVersion(normalizedOffer.offerVersionRef);
      if (existing) {
        const projected = offerFromRow(existing);
        if (
          existing.status === "published"
          && offersEquivalent(projected, normalizedOffer)
        ) {
          continue;
        }
        throw commerceError("offer_unavailable");
      }
      if (findPublishedOffer(normalizedOffer.offerRef)) {
        throw commerceError("offer_unavailable");
      }
      const highestVersion = db.prepare(`
        select max(version) from platform_coin_commerce_offer_versions
         where offer_ref = ?
      `).pluck().get(normalizedOffer.offerRef);
      if (
        highestVersion !== null
        && (
          !Number.isSafeInteger(highestVersion)
          || normalizedOffer.version <= highestVersion
        )
      ) {
        throw commerceError("offer_unavailable");
      }
      pending.push(normalizedOffer);
    }

    if (pending.length > 0) {
      const occurredAt = readDatabaseUtc(db);
      for (const normalizedOffer of pending) {
        insertPublishedOffer(normalizedOffer, occurredAt);
      }
    }
    const expectedPublished = new Map(normalizedOffers.map(
      (normalizedOffer) => [
        normalizedOffer.offerVersionRef,
        normalizedOffer.offerRef
      ]
    ));
    const publishedRows = db.prepare(`
      select offer_version_ref, offer_ref
        from platform_coin_commerce_offer_versions
       where status = 'published'
    `).all();
    if (
      publishedRows.length !== expectedPublished.size
      || publishedRows.some((row) => (
        expectedPublished.get(row.offer_version_ref) !== row.offer_ref
      ))
    ) {
      throw commerceError("offer_unavailable");
    }
    return normalizedOffers.map((normalizedOffer) => (
      offerFromRow(findOfferVersion(normalizedOffer.offerVersionRef))
    ));
  });

  function bootstrapPublishedOffers(offersInput) {
    return execute(() => {
      let offerInputs;
      try {
        if (
          !Array.isArray(offersInput)
          || Object.getPrototypeOf(offersInput) !== Array.prototype
        ) {
          throw commerceError("invalid_store_contract");
        }
        const length = Object.getOwnPropertyDescriptor(offersInput, "length")?.value;
        if (
          !Number.isSafeInteger(length)
          || length < 1
          || Reflect.ownKeys(offersInput).length !== length + 1
        ) {
          throw commerceError("invalid_store_contract");
        }
        offerInputs = new Array(length);
        for (let index = 0; index < length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(
            offersInput,
            String(index)
          );
          if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
            throw commerceError("invalid_store_contract");
          }
          offerInputs[index] = descriptor.value;
        }
      } catch (error) {
        if (isCommerceError(error)) throw error;
        throw commerceError("invalid_store_contract");
      }

      const normalizedOffers = [];
      const offerRefs = new Set();
      const offerVersionRefs = new Set();
      try {
        for (const offerInput of offerInputs) {
          const normalizedOffer = normalizeCoinCommerceOffer(offerInput);
          if (
            offerRefs.has(normalizedOffer.offerRef)
            || offerVersionRefs.has(normalizedOffer.offerVersionRef)
          ) {
            throw commerceError("invalid_store_contract");
          }
          offerRefs.add(normalizedOffer.offerRef);
          offerVersionRefs.add(normalizedOffer.offerVersionRef);
          normalizedOffers.push(normalizedOffer);
        }
      } catch (error) {
        if (isCommerceError(error)) throw error;
        throw commerceError("invalid_store_contract");
      }
      const probed = bootstrapProbeTransaction(normalizedOffers);
      if (probed !== null) return probed;
      return bootstrapTransaction.immediate(normalizedOffers);
    });
  }

  const retireTransaction = db.transaction(({ offerRef, offerVersionRef }) => {
    assertCommerceWritable();
    const row = db.prepare(`
      select * from platform_coin_commerce_offer_versions
       where offer_ref = ? and offer_version_ref = ?
    `).get(offerRef, offerVersionRef);
    if (!row) throw commerceError("offer_unavailable");
    const projected = offerFromRow(row);
    if (row.status === "retired") return projected;
    if (row.status !== "published") throw commerceError("offer_unavailable");
    const occurredAt = readDatabaseUtc(db);
    const updated = db.prepare(`
      update platform_coin_commerce_offer_versions
         set status = 'retired', retired_at = ?
       where offer_ref = ? and offer_version_ref = ? and status = 'published'
    `).run(occurredAt, offerRef, offerVersionRef);
    if (updated.changes !== 1) {
      throw commerceError("commerce_infrastructure_error");
    }
    return projected;
  });

  function retireOfferVersion(retireInput) {
    return execute(() => {
      const value = assertPlainObject(retireInput);
      const fields = new Set(["offerRef", "offerVersionRef"]);
      assertExactDataFields(value, fields);
      return retireTransaction.immediate({
        offerRef: normalizeReference(value.offerRef),
        offerVersionRef: normalizeReference(value.offerVersionRef)
      });
    });
  }

  function listPublishedOffers(listInput) {
    return execute(() => {
      const value = assertPlainObject(listInput);
      const fields = new Set(["accountId"]);
      assertExactDataFields(value, fields);
      requireAccount(value.accountId);
      const offers = db.prepare(`
        select * from platform_coin_commerce_offer_versions
         where status = 'published'
         order by category, base_coin_units, published_at desc, offer_ref
      `).all()
        .map(offerFromRow)
        .filter((offer) => isStorefrontEligible(
          value.accountId,
          offer.offerVersionRef
        ));
      if (offers.length === 0) {
        throw commerceError("offer_unavailable");
      }
      return offers;
    });
  }

  function getPublishedOffer(getInput) {
    return execute(() => {
      const value = assertPlainObject(getInput);
      const fields = new Set(["accountId", "offerRef"]);
      assertExactDataFields(value, fields);
      requireAccount(value.accountId);
      const row = findPublishedOffer(normalizeReference(value.offerRef));
      if (!row) throw commerceError("offer_unavailable");
      const offer = offerFromRow(row);
      if (!isStorefrontEligible(value.accountId, offer.offerVersionRef)) {
        throw commerceError("offer_unavailable");
      }
      return offer;
    });
  }

  const createQuoteTransaction = db.transaction((request) => {
    assertCommerceWritable();
    requireAccount(request.accountId);
    const authority = authorityEnabled
      ? resolveCurrentAuthority(request.accountId)
      : null;
    if (authorityEnabled && !authority) {
      throw commerceError("offer_unavailable");
    }
    const lockedOfferRow = findOfferVersion(request.offer.offerVersionRef);
    if (
      !lockedOfferRow
      || lockedOfferRow.status !== "published"
      || !offersEquivalent(offerFromRow(lockedOfferRow), request.offer)
    ) {
      throw commerceError("offer_unavailable");
    }
    let occurredAt;
    let amountUnits = request.amountUnits;
    let planSwitchDecision = null;
    if (request.planSwitchPricing) {
      occurredAt = readDatabaseUtc(db);
      planSwitchDecision = decidePlanSwitch(
        request.accountId,
        request.offer.offerVersionRef,
        occurredAt
      );
      if (planSwitchDecision.ordinary) {
        requirePurchaseEligibility(
          request.accountId,
          request.offer.offerVersionRef
        );
        try {
          amountUnits = applyCoinDiscount({
            baseCoinUnits: request.offer.baseCoinUnits,
            discountBasisPoints: request.discountBasisPoints
          });
        } catch {
          throw commerceError("commerce_infrastructure_error");
        }
        if (!Number.isSafeInteger(amountUnits) || amountUnits < 1) {
          throw commerceError("commerce_infrastructure_error");
        }
      } else {
        // The injected reader returns true for a valid switch and still
        // enforces activation. Conflict checks stay inside that helper.
        requirePurchaseEligibility(
          request.accountId,
          request.offer.offerVersionRef
        );
        try {
          amountUnits = discountedPlanSwitchAmount(
            planSwitchDecision,
            request.discountBasisPoints
          );
        } catch {
          throw commerceError("commerce_infrastructure_error");
        }
        if (!Number.isSafeInteger(amountUnits) || amountUnits < 1) {
          throw commerceError("commerce_infrastructure_error");
        }
      }
    } else {
      requirePurchaseEligibility(
        request.accountId,
        request.offer.offerVersionRef
      );
      occurredAt = readDatabaseUtc(db);
    }
    const preview = walletParticipant.previewCoinHoldInTransaction({
      accountId: request.accountId,
      amountUnits,
      acceptedCoinTypes: request.offer.acceptedCoinTypes
    });
    const before = balanceProjection(preview.walletProjection);
    let purchaseAvailability;
    let shortfallUnits;
    let allocation;
    let after;
    if (preview.sufficient) {
      allocation = preview.allocation;
      after = afterHoldBalance(before, allocation, amountUnits);
      purchaseAvailability = "available";
      shortfallUnits = 0;
    } else {
      allocation = [];
      after = { ...before };
      purchaseAvailability = "insufficient_balance";
      let acceptedUnits = 0;
      for (const coinType of request.offer.acceptedCoinTypes) {
        acceptedUnits += preview.walletProjection.totals[coinType];
      }
      shortfallUnits = amountUnits - acceptedUnits;
      if (!Number.isSafeInteger(shortfallUnits) || shortfallUnits < 1) {
        throw commerceError("commerce_infrastructure_error");
      }
    }
    const quoteRef = nextCommerceRef("quote");
    const expiresAt = addMilliseconds(occurredAt, quoteTtlMs);
    db.prepare(`
      insert into platform_coin_commerce_quotes (
        quote_ref, account_id, offer_version_ref, wallet_version,
        amount_units, applied_discount_basis_points,
        purchase_availability, shortfall_units, allocation_json,
        before_balance_json, after_balance_json, status,
        created_at, expires_at, consumed_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, null)
    `).run(
      quoteRef,
      request.accountId,
      request.offer.offerVersionRef,
      preview.walletProjection.version,
      amountUnits,
      request.discountBasisPoints,
      purchaseAvailability,
      shortfallUnits,
      JSON.stringify(allocation),
      JSON.stringify(before),
      JSON.stringify(after),
      occurredAt,
      expiresAt
    );
    if (authorityEnabled) {
      const inserted = db.prepare(`
        insert into main.platform_commerce_authority_quote_bindings (
          quote_ref, authority_ref, account_id, authority_version,
          resource_request_id, entitlement_id, issued_link_id, created_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        quoteRef,
        authority.authorityRef,
        request.accountId,
        authority.authorityVersion,
        authority.resourceRequestId,
        authority.entitlementId,
        authority.issuedLinkId,
        occurredAt
      );
      if (inserted.changes !== 1) {
        throw commerceError("commerce_infrastructure_error");
      }
    }
    if (planSwitchDecision && !planSwitchDecision.ordinary) {
      const inserted = insertPlanSwitchQuote(db, {
        quoteRef,
        accountId: request.accountId,
        entitlementId: planSwitchDecision.entitlementId,
        kind: planSwitchDecision.kind,
        fromOfferVersionRef: planSwitchDecision.fromOfferVersionRef,
        toOfferVersionRef: planSwitchDecision.toOfferVersionRef,
        snapshotValidFrom: planSwitchDecision.snapshotValidFrom,
        snapshotValidUntil: planSwitchDecision.snapshotValidUntil,
        listPriceUnits: planSwitchDecision.listPriceUnits,
        creditUnits: planSwitchDecision.creditUnits,
        pendingCreditUnits: planSwitchDecision.pendingCreditUnits,
        chargeUnits: planSwitchDecision.chargeUnits,
        cancelsSwitchRef: planSwitchDecision.cancelsSwitchRef,
        effectiveAt: planSwitchDecision.effectiveAt,
        createdAt: occurredAt
      });
      if (inserted.changes !== 1) {
        throw commerceError("commerce_infrastructure_error");
      }
    }
    const planSwitch = planSwitchDecision && !planSwitchDecision.ordinary
      ? {
        kind: planSwitchDecision.kind,
        creditUnits: planSwitchDecision.creditUnits,
        chargeUnits: planSwitchDecision.chargeUnits,
        effectiveAt: planSwitchDecision.effectiveAt,
        cancelsPendingDowngrade: planSwitchDecision.cancelsSwitchRef !== null
      }
      : null;
    return {
      quoteRef,
      offer: request.offer,
      amountUnits,
      appliedDiscountBasisPoints: request.discountBasisPoints,
      purchaseAvailability,
      shortfallUnits,
      allocation,
      balances: { before, after },
      expiresAt,
      ...(planSwitch ? { planSwitch } : {})
    };
  });

  function createCheckoutQuote(quoteInput) {
    return execute(() => {
      let normalized;
      try {
        normalized = normalizeCheckoutQuoteRequest(quoteInput);
      } catch {
        throw commerceError("invalid_store_contract");
      }
      requireAccount(normalized.accountId);
      const offerRow = findPublishedOffer(normalized.offerRef);
      if (!offerRow) throw commerceError("offer_unavailable");
      const offer = offerFromRow(offerRow);
      const occurredAt = readDatabaseUtc(db);
      let discountBasisPoints;
      try {
        discountBasisPoints = discountReader({
          accountId: normalized.accountId,
          offer,
          occurredAt
        });
      } catch {
        throw commerceError("commerce_infrastructure_error");
      }
      if (
        !Number.isSafeInteger(discountBasisPoints)
        || discountBasisPoints < 0
        || discountBasisPoints > 10_000
      ) {
        throw commerceError("commerce_infrastructure_error");
      }
      if (planSwitchEnabled) {
        return createQuoteTransaction.immediate({
          accountId: normalized.accountId,
          offer,
          amountUnits: null,
          discountBasisPoints,
          planSwitchPricing: true
        });
      }
      let amountUnits;
      try {
        amountUnits = applyCoinDiscount({
          baseCoinUnits: offer.baseCoinUnits,
          discountBasisPoints
        });
      } catch {
        throw commerceError("commerce_infrastructure_error");
      }
      if (!Number.isSafeInteger(amountUnits) || amountUnits < 1) {
        throw commerceError("commerce_infrastructure_error");
      }
      return createQuoteTransaction.immediate({
        accountId: normalized.accountId,
        offer,
        amountUnits,
        discountBasisPoints
      });
    });
  }

  function normalizeOperation(operation, accountId) {
    const value = assertPlainObject(operation);
    const fields = new Set([
      "actorScope",
      "idempotencyKey",
      "actorType",
      "actorRef"
    ]);
    assertExactDataFields(
      value,
      fields,
      new Set()
    );
    if (!Object.hasOwn(value, "idempotencyKey")) {
      throw commerceError("idempotency_key_required");
    }
    if (
      !["actorScope", "actorType", "actorRef"].every(
        (field) => Object.hasOwn(value, field)
      )
    ) {
      throw commerceError("invalid_store_contract");
    }
    if (
      value.actorScope !== `portal:${accountId}`
      || value.actorType !== "portal_user"
      || value.actorRef !== accountId
      || typeof value.idempotencyKey !== "string"
      || !/^[A-Za-z0-9._:-]{1,128}$/.test(value.idempotencyKey)
    ) {
      throw commerceError("invalid_store_contract");
    }
    return {
      actorScope: value.actorScope,
      idempotencyKey: value.idempotencyKey,
      actorType: value.actorType,
      actorRef: value.actorRef
    };
  }

  function findCommerceReceipt(operationType, operation) {
    return db.prepare(`
      select * from platform_coin_commerce_operation_receipts
       where actor_scope = ?
         and operation_type = ?
         and idempotency_key = ?
    `).get(
      operation.actorScope,
      operationType,
      operation.idempotencyKey
    ) ?? null;
  }

  function resolveReceiptReplay({
    operationType,
    operation,
    requestDigest,
    accountId,
    quoteRef = null,
    orderRef = null
  }) {
    const receipt = findCommerceReceipt(operationType, operation);
    if (!receipt) return null;
    if (receipt.request_digest !== requestDigest) {
      throw commerceError("idempotency_key_reused");
    }
    if (
      !COMMERCE_REFERENCE.test(receipt.operation_ref)
      || receipt.account_id !== accountId
      || receipt.actor_scope !== operation.actorScope
      || receipt.operation_type !== operationType
      || receipt.idempotency_key !== operation.idempotencyKey
      || receipt.status !== "succeeded"
      || !COMMERCE_REFERENCE.test(receipt.result_ref)
      || receipt.safe_result_code !== null
      || !isStrictIsoTimestamp(receipt.created_at)
      || !isStrictIsoTimestamp(receipt.completed_at)
      || receipt.completed_at < receipt.created_at
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    const order = findOrder(receipt.result_ref, accountId);
    if (
      !order
      || (quoteRef !== null && order.quote_ref !== quoteRef)
      || (orderRef !== null && order.order_ref !== orderRef)
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    if (operationType === "cancel_order") {
      validateSucceededCancelReplay({ order, receipt, operation });
    }
    return projectOrderRow(order);
  }

  function insertStartedCommerceReceipt({
    accountId,
    operationType,
    operation,
    requestDigest,
    occurredAt
  }) {
    const operationRef = nextCommerceRef("commerce_operation");
    db.prepare(`
      insert into platform_coin_commerce_operation_receipts (
        operation_ref, account_id, actor_scope, operation_type,
        idempotency_key, request_digest, status, result_ref,
        safe_result_code, created_at, completed_at
      ) values (?, ?, ?, ?, ?, ?, 'started', null, null, ?, null)
    `).run(
      operationRef,
      accountId,
      operation.actorScope,
      operationType,
      operation.idempotencyKey,
      requestDigest,
      occurredAt
    );
    return operationRef;
  }

  function completeCommerceReceipt(operationRef, resultRef, occurredAt) {
    const completed = db.prepare(`
      update platform_coin_commerce_operation_receipts
         set status = 'succeeded',
             result_ref = ?,
             safe_result_code = null,
             completed_at = ?
       where operation_ref = ? and status = 'started'
    `).run(resultRef, occurredAt, operationRef);
    if (completed.changes !== 1) {
      throw commerceError("commerce_infrastructure_error");
    }
  }

  function appendOrderEvent({
    orderRef,
    eventType,
    safeCode = null,
    actorType,
    actorRef,
    occurredAt,
    eventRef = null
  }) {
    db.prepare(`
      insert into platform_coin_commerce_order_events (
        event_ref, order_ref, event_type, safe_code,
        actor_type, actor_ref, occurred_at
      ) values (?, ?, ?, ?, ?, ?, ?)
    `).run(
      eventRef ?? nextCommerceRef("order_event"),
      orderRef,
      eventType,
      safeCode,
      actorType,
      actorRef,
      occurredAt
    );
  }

  function recoveryEventRef(orderRef, eventType) {
    const suffix = createHash("sha256")
      .update(
        `GCCWEBOS:COIN_COMMERCE_RECOVERY_EVENT:v1\0${orderRef}\0${eventType}`,
        "utf8"
      )
      .digest("hex")
      .slice(0, 32);
    return `coinevt_recovery_${suffix}`;
  }

  function findOrder(orderRef, accountId = null) {
    const parameters = [orderRef];
    let ownership = "";
    if (accountId !== null) {
      ownership = "and o.account_id = ?";
      parameters.push(accountId);
    }
    return db.prepare(`
      select o.*,
             c.status as fulfillment_status,
             c.safe_failure_code as fulfillment_safe_code
        from platform_coin_commerce_orders o
        left join platform_coin_commerce_fulfillment_commands c
          on c.order_ref = o.order_ref
       where o.order_ref = ? ${ownership}
    `).get(...parameters) ?? null;
  }

  function planSwitchAttachment(quoteRef) {
    if (!planSwitchEnabled) return null;
    let row;
    try {
      row = readPlanSwitchQuoteByRef(db, quoteRef);
    } catch {
      throw commerceError("commerce_infrastructure_error");
    }
    if (!row) return null;
    if (
      !PLAN_SWITCH_KINDS.includes(row.kind)
      || !Number.isSafeInteger(row.credit_units)
      || row.credit_units < 0
      || !Number.isSafeInteger(row.charge_units)
      || row.charge_units < 1
      || (
        row.effective_at !== null
        && typeof row.effective_at !== "string"
      )
      || (
        row.cancels_switch_ref !== null
        && typeof row.cancels_switch_ref !== "string"
      )
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    return {
      kind: row.kind,
      creditUnits: row.credit_units,
      chargeUnits: row.charge_units,
      effectiveAt: row.effective_at,
      cancelsPendingDowngrade: row.cancels_switch_ref !== null
    };
  }

  function projectOrderValues(row, fulfillment) {
    if (
      !row
      || !COMMERCE_REFERENCE.test(row.order_ref)
      || !Number.isSafeInteger(row.amount_units)
      || row.amount_units < 1
      || ![
        "held",
        "capture_pending",
        "captured",
        "cancelled",
        "capture_failed",
        "reconciliation_required"
      ].includes(row.payment_status)
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    const offerSnapshot = normalizeStoredOffer(parseJson(row.offer_snapshot_json));
    const allocation = normalizeAllocation(
      parseJson(row.allocation_snapshot_json),
      row.amount_units
    );
    for (const timestamp of [
      row.cancel_until,
      row.created_at,
      row.updated_at
    ]) {
      if (
        typeof timestamp !== "string"
        || Number.isNaN(Date.parse(timestamp))
        || new Date(timestamp).toISOString() !== timestamp
      ) {
        throw commerceError("commerce_infrastructure_error");
      }
    }
    const planSwitch = planSwitchAttachment(row.quote_ref);
    return {
      orderRef: row.order_ref,
      offer: offerSnapshot,
      amountUnits: row.amount_units,
      allocation,
      paymentStatus: row.payment_status,
      cancelUntil: row.cancel_until,
      fulfillment,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(planSwitch ? { planSwitch } : {})
    };
  }

  function projectOrderRow(row) {
    const command = db.prepare(`
      select * from platform_coin_commerce_fulfillment_commands
       where order_ref = ?
    `).get(row.order_ref);
    let fulfillment = { status: "not_requested", safeCode: null };
    if (command) {
      validateCommandAndReceipt(command, row);
      fulfillment = {
        status: command.status,
        safeCode: command.safe_failure_code
      };
    } else if (row.payment_status === "captured") {
      throw commerceError("commerce_infrastructure_error");
    }
    return projectOrderValues(row, fulfillment);
  }

  function projectListedOrderRow(row) {
    const authorityFields = [
      "authority_binding_ref",
      "authority_binding_version",
      "authority_binding_request_id",
      "authority_binding_entitlement_id",
      "authority_binding_link_id"
    ];
    const authorityFieldPresence = authorityFields.map(
      (field) => row[field] !== null
    );
    if (
      authorityFieldPresence.some(Boolean)
      && !authorityFieldPresence.every(Boolean)
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    const authoritySnapshot = authorityFieldPresence.every(Boolean)
      ? authoritySnapshotFromBindingRow({
          authority_ref: row.authority_binding_ref,
          authority_version: row.authority_binding_version,
          resource_request_id: row.authority_binding_request_id,
          entitlement_id: row.authority_binding_entitlement_id,
          issued_link_id: row.authority_binding_link_id
        })
      : null;
    if (authorityFieldPresence.every(Boolean) && authoritySnapshot === null) {
      throw commerceError("commerce_infrastructure_error");
    }
    const commandFields = [
      "fulfillment_command_ref",
      "fulfillment_order_ref",
      "fulfillment_account_id",
      "fulfillment_payload_json",
      "fulfillment_status",
      "fulfillment_attempt_count",
      "fulfillment_lease_generation",
      "fulfillment_lease_token",
      "fulfillment_lease_until",
      "fulfillment_safe_code",
      "fulfillment_created_at",
      "fulfillment_updated_at"
    ];
    if (row.fulfillment_command_ref === null) {
      if (
        commandFields.some((field) => row[field] !== null)
        || row.fulfillment_receipt_count !== 0
        || row.fulfillment_receipt_ref !== null
        || row.fulfillment_effect_ref !== null
        || row.fulfillment_receipt_status !== null
        || row.fulfillment_receipt_safe_code !== null
        || row.fulfillment_recorded_at !== null
        || row.payment_status === "captured"
      ) {
        throw commerceError("commerce_infrastructure_error");
      }
      return projectOrderValues(
        row,
        { status: "not_requested", safeCode: null }
      );
    }
    const command = {
      command_ref: row.fulfillment_command_ref,
      order_ref: row.fulfillment_order_ref,
      account_id: row.fulfillment_account_id,
      payload_json: row.fulfillment_payload_json,
      status: row.fulfillment_status,
      attempt_count: row.fulfillment_attempt_count,
      lease_generation: row.fulfillment_lease_generation,
      lease_token: row.fulfillment_lease_token,
      lease_until: row.fulfillment_lease_until,
      safe_failure_code: row.fulfillment_safe_code,
      created_at: row.fulfillment_created_at,
      updated_at: row.fulfillment_updated_at
    };
    let receipts;
    if (row.fulfillment_receipt_count === 0) {
      if (
        row.fulfillment_receipt_ref !== null
        || row.fulfillment_effect_ref !== null
        || row.fulfillment_receipt_status !== null
        || row.fulfillment_receipt_safe_code !== null
        || row.fulfillment_recorded_at !== null
      ) {
        throw commerceError("commerce_infrastructure_error");
      }
      receipts = [];
    } else if (row.fulfillment_receipt_count === 1) {
      receipts = [{
        receipt_ref: row.fulfillment_receipt_ref,
        command_ref: command.command_ref,
        effect_ref: row.fulfillment_effect_ref,
        status: row.fulfillment_receipt_status,
        safe_code: row.fulfillment_receipt_safe_code,
        recorded_at: row.fulfillment_recorded_at
      }];
    } else {
      throw commerceError("commerce_infrastructure_error");
    }
    validateCommandAndReceiptSnapshot(
      command,
      row,
      receipts,
      authoritySnapshot
    );
    return projectOrderValues(
      row,
      {
        status: command.status,
        safeCode: command.safe_failure_code
      }
    );
  }

  function projectOwnedOrder(accountId, orderRef) {
    const row = findOrder(orderRef, accountId);
    if (!row) throw commerceError("commerce_not_found");
    return projectOrderRow(row);
  }

  function aggregateHoldAllocation(holdRef) {
    const rows = db.prepare(`
      select l.coin_type, sum(a.allocated_units) as amount_units
        from platform_coin_hold_allocations a
        join platform_coin_lots l on l.lot_ref = a.lot_ref
       where a.hold_ref = ?
       group by l.coin_type
    `).all(holdRef);
    const byType = new Map(rows.map((row) => [
      row.coin_type,
      row.amount_units
    ]));
    return ["bonus_coins", "paid_coins", "reward_coins"]
      .filter((coinType) => byType.has(coinType))
      .map((coinType) => ({
        coinType,
        amountUnits: byType.get(coinType)
      }));
  }

  function isSafeWalletReference(value) {
    return (
      typeof value === "string"
      && value.length > 0
      && value.trim() === value
    );
  }

  function readOrderHoldInvariant(order) {
    if (
      !order
      || !COMMERCE_REFERENCE.test(order.order_ref)
      || !COMMERCE_REFERENCE.test(order.account_id)
      || !isSafeWalletReference(order.hold_ref)
      || !Number.isSafeInteger(order.amount_units)
      || order.amount_units < 1
    ) {
      return { valid: false, hold: null };
    }
    let expectedAllocation;
    try {
      expectedAllocation = normalizeAllocation(
        parseJson(order.allocation_snapshot_json),
        order.amount_units
      );
    } catch {
      return { valid: false, hold: null };
    }
    const hold = db.prepare(`
      select h.*,
             w.wallet_ref as joined_wallet_ref,
             w.account_id as wallet_account_id,
             w.status as wallet_status,
             w.version as wallet_version,
             w.created_at as wallet_created_at,
             w.updated_at as wallet_updated_at
        from platform_coin_holds h
        left join platform_coin_wallets w on w.wallet_ref = h.wallet_ref
       where h.hold_ref = ?
    `).get(order.hold_ref);
    // A missing hold and a present hold whose wallet is missing are
    // distinct diagnostic states. Both remain invalid.
    if (!hold) {
      return { valid: false, hold: null, holdMissing: true };
    }
    if (hold.joined_wallet_ref === null) {
      return { valid: false, hold: null, walletMissing: true };
    }
    if (
      !isSafeWalletReference(hold.hold_ref)
      || !isSafeWalletReference(hold.wallet_ref)
      || hold.wallet_account_id !== order.account_id
      || !["active", "frozen", "closed"].includes(hold.wallet_status)
      || !Number.isSafeInteger(hold.wallet_version)
      || hold.wallet_version < 0
      || hold.purpose !== "product_purchase"
      || hold.purpose_ref !== order.order_ref
      || hold.amount_units !== order.amount_units
      || !["active", "captured", "released", "expired", "invalidated"].includes(
        hold.status
      )
      || ![
        hold.expires_at,
        hold.created_at,
        hold.updated_at,
        hold.wallet_created_at,
        hold.wallet_updated_at
      ].every(isStrictIsoTimestamp)
    ) {
      return { valid: false, hold };
    }
    const rows = db.prepare(`
      select a.allocation_ref,
             a.lot_ref,
             a.allocation_sequence,
             a.allocated_units,
             a.created_at as allocation_created_at,
             l.wallet_ref as lot_wallet_ref,
             l.coin_type,
             l.issued_units,
             l.pending_units,
             l.available_units,
             l.held_units,
             l.consumed_units,
             l.reversed_units,
             l.expired_units,
             l.policy_ref,
             l.policy_version,
             l.expires_at as lot_expires_at,
             l.created_at as lot_created_at,
             l.updated_at as lot_updated_at
        from platform_coin_hold_allocations a
        join platform_coin_lots l on l.lot_ref = a.lot_ref
       where a.hold_ref = ?
       order by a.allocation_sequence
    `).all(order.hold_ref);
    const byType = new Map();
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      const units = [
        row.issued_units,
        row.pending_units,
        row.available_units,
        row.held_units,
        row.consumed_units,
        row.reversed_units,
        row.expired_units
      ];
      if (
        !isSafeWalletReference(row.allocation_ref)
        || !isSafeWalletReference(row.lot_ref)
        || row.lot_wallet_ref !== hold.wallet_ref
        || !["bonus_coins", "paid_coins", "reward_coins"].includes(
          row.coin_type
        )
        || row.allocation_sequence !== index + 1
        || !Number.isSafeInteger(row.allocated_units)
        || row.allocated_units < 1
        || !units.every((value) => Number.isSafeInteger(value) && value >= 0)
        || units.slice(1).reduce((sum, value) => sum + value, 0)
          !== row.issued_units
        || !isStrictIsoTimestamp(row.allocation_created_at)
        || !isStrictIsoTimestamp(row.lot_created_at)
        || !isStrictIsoTimestamp(row.lot_updated_at)
        || (
          row.lot_expires_at !== null
          && !isStrictIsoTimestamp(row.lot_expires_at)
        )
        || (
          row.coin_type === "bonus_coins"
            ? row.policy_ref !== null || row.policy_version !== null
            : row.coin_type === "paid_coins"
              ? row.policy_ref !== null
                || row.policy_version !== null
                || row.lot_expires_at !== null
              : typeof row.policy_ref !== "string"
                || !Number.isSafeInteger(row.policy_version)
                || row.policy_version < 1
                || row.lot_expires_at !== null
        )
      ) {
        return { valid: false, hold };
      }
      const sum = (byType.get(row.coin_type) ?? 0) + row.allocated_units;
      if (!Number.isSafeInteger(sum)) {
        return { valid: false, hold };
      }
      byType.set(row.coin_type, sum);
    }
    const allocation = ["bonus_coins", "paid_coins", "reward_coins"]
      .filter((coinType) => byType.has(coinType))
      .map((coinType) => ({
        coinType,
        amountUnits: byType.get(coinType)
      }));
    if (JSON.stringify(allocation) !== JSON.stringify(expectedAllocation)) {
      return { valid: false, hold };
    }
    return { valid: true, hold, allocation };
  }

  function validateSucceededCancelReplay({ order, receipt, operation }) {
    if (
      !["cancelled", "reconciliation_required"].includes(
        order.payment_status
      )
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    const binding = readOrderHoldInvariant(order);
    if (!binding.valid || binding.hold.status !== "released") {
      throw commerceError("commerce_infrastructure_error");
    }
    const events = db.prepare(`
      select * from platform_coin_commerce_order_events
       where order_ref = ?
       order by occurred_at, event_ref
    `).all(order.order_ref);
    const heldEvents = events.filter(
      (event) => event.event_type === "order_held"
    );
    const cancelledEvents = events.filter(
      (event) => event.event_type === "order_cancelled"
    );
    const reconciliationEvents = events.filter(
      (event) => event.event_type === "reconciliation_required"
    );
    const forbiddenEvents = events.filter((event) => [
      "capture_claimed",
      "payment_captured",
      "fulfillment_delivered",
      "fulfillment_failed"
    ].includes(event.event_type));
    if (
      heldEvents.length !== 1
      || cancelledEvents.length !== 1
      || forbiddenEvents.length !== 0
      || heldEvents[0].actor_type !== "portal_user"
      || heldEvents[0].actor_ref !== order.account_id
      || heldEvents[0].safe_code !== null
      || heldEvents[0].occurred_at !== order.created_at
      || cancelledEvents[0].actor_type !== operation.actorType
      || cancelledEvents[0].actor_ref !== operation.actorRef
      || cancelledEvents[0].safe_code !== null
      || cancelledEvents[0].occurred_at !== receipt.completed_at
      || !events.every((event) => (
        COMMERCE_REFERENCE.test(event.event_ref)
        && isStrictIsoTimestamp(event.occurred_at)
      ))
      || (
        order.payment_status === "cancelled"
          ? reconciliationEvents.length !== 0
          : reconciliationEvents.length !== 1
            || reconciliationEvents[0].event_ref
              !== recoveryEventRef(order.order_ref, "reconciliation_required")
            || reconciliationEvents[0].safe_code
              !== "reconciliation_required"
            || reconciliationEvents[0].occurred_at < receipt.completed_at
      )
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    const refs = deriveCommerceOperationRefs(order.order_ref);
    const releaseReceipt = db.prepare(`
      select * from platform_coin_operation_receipts
       where actor_scope = ?
         and operation_type = 'release_coin_hold'
         and idempotency_key = ?
    `).get(operation.actorScope, refs.releaseOperationRef);
    if (
      !releaseReceipt
      || !isSafeWalletReference(releaseReceipt.operation_ref)
      || releaseReceipt.wallet_ref !== binding.hold.wallet_ref
      || releaseReceipt.status !== "succeeded"
      || releaseReceipt.result_ref !== order.hold_ref
      || releaseReceipt.safe_result_code !== "released"
      || !/^[0-9a-f]{64}$/.test(releaseReceipt.request_digest)
      || !Number.isSafeInteger(releaseReceipt.previous_wallet_version)
      || !Number.isSafeInteger(releaseReceipt.resulting_wallet_version)
      || releaseReceipt.resulting_wallet_version
        !== releaseReceipt.previous_wallet_version + 1
      || releaseReceipt.resulting_wallet_status !== binding.hold.wallet_status
      || !isStrictIsoTimestamp(releaseReceipt.created_at)
      || !isStrictIsoTimestamp(releaseReceipt.completed_at)
      || releaseReceipt.created_at < receipt.created_at
      || releaseReceipt.completed_at < releaseReceipt.created_at
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    const allocations = db.prepare(`
      select lot_ref, allocated_units
        from platform_coin_hold_allocations
       where hold_ref = ?
       order by allocation_sequence
    `).all(order.hold_ref);
    const ledger = db.prepare(`
      select * from platform_coin_ledger_entries
       where operation_ref = ?
       order by lot_ref, entry_ref
    `).all(releaseReceipt.operation_ref);
    const releasedLotRefs = new Set(ledger.map((entry) => entry.lot_ref));
    if (
      allocations.length === 0
      || ledger.length !== allocations.length
      || releasedLotRefs.size !== allocations.length
      || ledger.some((entry) => {
        const allocation = allocations.find(
          (candidate) => candidate.lot_ref === entry.lot_ref
        );
        return (
          !allocation
          || !["held_to_available", "held_to_expired"].includes(
            entry.operation
          )
          || entry.amount_units !== allocation.allocated_units
          || entry.wallet_ref !== binding.hold.wallet_ref
          || entry.hold_ref !== order.hold_ref
          || entry.order_ref !== order.order_ref
          || entry.actor_type !== operation.actorType
          || entry.actor_ref !== operation.actorRef
          || entry.previous_wallet_version
            !== releaseReceipt.previous_wallet_version
          || entry.resulting_wallet_version
            !== releaseReceipt.resulting_wallet_version
          || entry.resulting_wallet_status
            !== releaseReceipt.resulting_wallet_status
          || entry.occurred_at !== releaseReceipt.completed_at
        );
      })
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    const forbiddenWalletFacts = db.prepare(`
      select count(*)
        from platform_coin_operation_receipts
       where actor_scope = ?
         and (
           (operation_type = 'capture_coin_hold' and idempotency_key = ?)
           or idempotency_key = ?
         )
    `).pluck().get(
      `commerce:${order.account_id}`,
      refs.captureOperationRef,
      refs.recoveryOperationRef
    );
    const commandFacts = db.prepare(`
      select count(*)
        from platform_coin_commerce_fulfillment_commands
       where order_ref = ?
    `).pluck().get(order.order_ref);
    if (forbiddenWalletFacts !== 0 || commandFacts !== 0) {
      throw commerceError("commerce_infrastructure_error");
    }
  }

  function parseQuoteRow(row) {
    if (
      !row
      || !Number.isSafeInteger(row.wallet_version)
      || row.wallet_version < 0
      || !Number.isSafeInteger(row.amount_units)
      || row.amount_units < 1
      || !Number.isSafeInteger(row.applied_discount_basis_points)
      || row.applied_discount_basis_points < 0
      || row.applied_discount_basis_points > 10_000
      || !["available", "insufficient_balance"].includes(
        row.purchase_availability
      )
      || !["active", "consumed", "expired"].includes(row.status)
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    const offer = offerFromRow(findOfferVersion(row.offer_version_ref));
    let baseCoinUnits = offer.baseCoinUnits;
    if (planSwitchEnabled) {
      let switchQuote;
      try {
        switchQuote = readPlanSwitchQuoteByRef(db, row.quote_ref);
      } catch {
        throw commerceError("commerce_infrastructure_error");
      }
      if (switchQuote) {
        if (
          !Number.isSafeInteger(switchQuote.charge_units)
          || switchQuote.charge_units < 1
        ) {
          throw commerceError("commerce_infrastructure_error");
        }
        baseCoinUnits = switchQuote.charge_units;
      }
    }
    let expectedAmountUnits;
    try {
      expectedAmountUnits = applyCoinDiscount({
        baseCoinUnits,
        discountBasisPoints: row.applied_discount_basis_points
      });
    } catch {
      throw commerceError("commerce_infrastructure_error");
    }
    if (row.amount_units !== expectedAmountUnits) {
      throw commerceError("commerce_infrastructure_error");
    }
    return {
      ...row,
      offer,
      allocation: normalizeAllocation(
        parseJson(row.allocation_json),
        row.purchase_availability === "available" ? row.amount_units : 0
      )
    };
  }

  const confirmTransaction = db.transaction((request) => {
    assertCommerceWritable();
    const occurredAt = readDatabaseUtc(db);
    const replay = resolveReceiptReplay({
      operationType: "confirm_order",
      operation: request.operation,
      requestDigest: request.requestDigest,
      accountId: request.accountId,
      quoteRef: request.quoteRef
    });
    if (replay) {
      // Internal signal for confirmOrder's post-commit Ads step: a replay
      // may only materialize the first request's stored click claim.
      request.adsOutcome = { replay: true, orderRef: replay.orderRef };
      return replay;
    }

    const quoteRow = db.prepare(`
      select * from platform_coin_commerce_quotes
       where quote_ref = ? and account_id = ?
    `).get(request.quoteRef, request.accountId);
    if (!quoteRow) throw commerceError("commerce_not_found");
    const quote = parseQuoteRow(quoteRow);
    const expectedAuthority = readQuoteAuthoritySnapshot(
      quote.quote_ref,
      request.accountId
    );
    if (authorityEnabled) {
      if (
        !expectedAuthority
        || !resolveCurrentAuthority(request.accountId, expectedAuthority)
      ) {
        throw commerceError("quote_stale");
      }
    } else if (expectedAuthority) {
      throw commerceError("quote_stale");
    }
    if (!planSwitchEnabled) {
      requirePurchaseEligibility(
        request.accountId,
        quote.offer.offerVersionRef
      );
    } else {
      let switchQuote;
      try {
        switchQuote = readPlanSwitchQuoteByRef(db, quote.quote_ref);
      } catch {
        throw commerceError("commerce_infrastructure_error");
      }
      if (!switchQuote) {
        requirePurchaseEligibility(
          request.accountId,
          quote.offer.offerVersionRef
        );
      } else {
        const decision = decidePlanSwitch(
          request.accountId,
          quote.offer.offerVersionRef,
          occurredAt
        );
        if (
          decision.ordinary
          || !planSwitchQuoteMatchesDecision(switchQuote, decision)
        ) {
          throw commerceError(PLAN_SWITCH_ERROR.STATE_CHANGED);
        }
        requirePurchaseEligibility(
          request.accountId,
          quote.offer.offerVersionRef
        );
      }
    }
    if (
      authorityEnabled
      && !resolveCurrentAuthority(request.accountId, expectedAuthority)
    ) {
      throw commerceError("quote_stale");
    }
    if (quote.status !== "active") throw commerceError("quote_stale");
    if (quote.expires_at <= occurredAt) throw commerceError("quote_expired");
    if (quote.purchase_availability !== "available") {
      throw commerceError("insufficient_coins");
    }
    const wallet = walletParticipant.getWalletByAccountIdInTransaction(
      request.accountId
    );
    if (!wallet || wallet.status !== "active") {
      throw commerceError(wallet ? "wallet_not_active" : "quote_stale");
    }
    if (wallet.version !== quote.wallet_version) {
      throw commerceError("quote_stale");
    }

    const orderRef = nextCommerceRef("order");
    const refs = deriveCommerceOperationRefs(orderRef);
    const cancelUntil = addMilliseconds(occurredAt, cancelWindowMs);
    const holdExpiresAt = addMilliseconds(
      cancelUntil,
      DEFAULT_COIN_COMMERCE_HOLD_RECOVERY_GRACE_MS
    );
    const receiptRef = insertStartedCommerceReceipt({
      accountId: request.accountId,
      operationType: "confirm_order",
      operation: request.operation,
      requestDigest: request.requestDigest,
      occurredAt
    });
    const hold = walletParticipant.createCoinHoldInTransaction({
      walletRef: wallet.walletRef,
      purpose: "product_purchase",
      purposeRef: orderRef,
      amountUnits: quote.amount_units,
      acceptedCoinTypes: quote.offer.acceptedCoinTypes,
      expiresAt: holdExpiresAt,
      operation: {
        actorScope: request.operation.actorScope,
        idempotencyKey: refs.holdOperationRef,
        actorType: request.operation.actorType,
        actorRef: request.operation.actorRef
      }
    });
    if (
      hold?.ok !== true
      || hold.safeResultCode !== "held"
      || typeof hold.resultRef !== "string"
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    if (
      JSON.stringify(aggregateHoldAllocation(hold.resultRef))
      !== JSON.stringify(quote.allocation)
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    db.prepare(`
      insert into platform_coin_commerce_orders (
        order_ref, account_id, quote_ref, offer_version_ref, hold_ref,
        amount_units, offer_snapshot_json, allocation_snapshot_json,
        payment_status, cancel_until, created_at, updated_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, 'held', ?, ?, ?)
    `).run(
      orderRef,
      request.accountId,
      quote.quote_ref,
      quote.offer_version_ref,
      hold.resultRef,
      quote.amount_units,
      JSON.stringify(quote.offer),
      JSON.stringify(quote.allocation),
      cancelUntil,
      occurredAt,
      occurredAt
    );
    const consumed = db.prepare(`
      update platform_coin_commerce_quotes
         set status = 'consumed', consumed_at = ?
       where quote_ref = ?
         and account_id = ?
         and status = 'active'
         and expires_at > ?
    `).run(
      occurredAt,
      quote.quote_ref,
      request.accountId,
      occurredAt
    );
    if (consumed.changes !== 1) {
      throw commerceError("commerce_infrastructure_error");
    }
    appendOrderEvent({
      orderRef,
      eventType: "order_held",
      actorType: request.operation.actorType,
      actorRef: request.operation.actorRef,
      occurredAt
    });
    completeCommerceReceipt(receiptRef, orderRef, occurredAt);
    const projected = projectOwnedOrder(request.accountId, orderRef);
    if (
      authorityEnabled
      && !resolveCurrentAuthority(request.accountId, expectedAuthority)
    ) {
      throw commerceError("quote_stale");
    }
    // Internal signal for confirmOrder's post-commit Ads step (see the
    // replay branch above): this was the first request for the order.
    request.adsOutcome = { replay: false, orderRef, authorizedAt: occurredAt };
    return projected;
  });

  function confirmOrder(confirmInput) {
    return execute(() => {
      const value = assertPlainObject(confirmInput);
      const fields = new Set(["accountId", "quoteRef", "operation", "adsClick"]);
      assertExactDataFields(
        value,
        fields,
        new Set(["accountId", "quoteRef", "operation"])
      );
      let business;
      try {
        business = normalizeConfirmOrderRequest({
          accountId: value.accountId,
          quoteRef: value.quoteRef
        });
      } catch {
        throw commerceError("invalid_store_contract");
      }
      const operation = normalizeOperation(value.operation, business.accountId);
      const requestDigest = canonicalCommerceRequestDigest(
        "confirm_order",
        business
      );
      const transactionRequest = {
        ...business,
        operation,
        requestDigest,
        adsClick: value.adsClick,
        adsOutcome: null
      };
      const result = confirmTransaction.immediate(transactionRequest);
      // Post-commit Ads measurement step (never affects the purchase
      // result; the safe wrappers swallow every failure). The descriptor
      // is measurement metadata only and stays out of the request digest.
      // A first request records its click claim; a replay may only
      // materialize the claim the first request stored.
      if (transactionRequest.adsOutcome?.replay === false) {
        safeCaptureAdsClickForOrder(db, {
          orderRef: transactionRequest.adsOutcome.orderRef,
          accountRef: business.accountId,
          model: "legacy",
          adsClick: value.adsClick,
          authorizedAt: adsAuthorizedAtMilliseconds(transactionRequest.adsOutcome.authorizedAt)
        });
      } else if (transactionRequest.adsOutcome?.replay === true) {
        safeMaterializeAdsClickForOrder(db, {
          orderRef: transactionRequest.adsOutcome.orderRef
        });
      }
      return result;
    });
  }

  const cancelTransaction = db.transaction((request) => {
    assertCommerceWritable();
    const occurredAt = readDatabaseUtc(db);
    const replay = resolveReceiptReplay({
      operationType: "cancel_order",
      operation: request.operation,
      requestDigest: request.requestDigest,
      accountId: request.accountId,
      orderRef: request.orderRef
    });
    if (replay) return replay;
    const order = findOrder(request.orderRef, request.accountId);
    if (!order) throw commerceError("commerce_not_found");
    if (order.payment_status === "reconciliation_required") {
      return CANCEL_RECONCILIATION;
    }
    if (["capture_pending", "captured"].includes(order.payment_status)) {
      throw commerceError("capture_in_progress");
    }
    if (
      order.payment_status !== "held"
      || occurredAt >= order.cancel_until
    ) {
      throw commerceError("cancel_window_closed");
    }
    const binding = readOrderHoldInvariant(order);
    if (!binding.valid || binding.hold.status !== "active") {
      markReconciliation(order, occurredAt);
      return CANCEL_RECONCILIATION;
    }
    const receiptRef = insertStartedCommerceReceipt({
      accountId: request.accountId,
      operationType: "cancel_order",
      operation: request.operation,
      requestDigest: request.requestDigest,
      occurredAt
    });
    const refs = deriveCommerceOperationRefs(request.orderRef);
    const release = walletParticipant.releaseCoinHoldInTransaction({
      holdRef: order.hold_ref,
      operation: {
        actorScope: request.operation.actorScope,
        idempotencyKey: refs.releaseOperationRef,
        actorType: request.operation.actorType,
        actorRef: request.operation.actorRef
      }
    });
    if (
      release?.ok !== true
      || release.safeResultCode !== "released"
      || release.resultRef !== order.hold_ref
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    const updated = db.prepare(`
      update platform_coin_commerce_orders
         set payment_status = 'cancelled', updated_at = ?
       where order_ref = ?
         and account_id = ?
         and payment_status = 'held'
         and cancel_until > ?
    `).run(
      occurredAt,
      request.orderRef,
      request.accountId,
      occurredAt
    );
    if (updated.changes !== 1) {
      throw commerceError("commerce_infrastructure_error");
    }
    appendOrderEvent({
      orderRef: request.orderRef,
      eventType: "order_cancelled",
      actorType: request.operation.actorType,
      actorRef: request.operation.actorRef,
      occurredAt
    });
    completeCommerceReceipt(receiptRef, request.orderRef, occurredAt);
    return projectOwnedOrder(request.accountId, request.orderRef);
  });

  function cancelOrder(cancelInput) {
    return execute(() => {
      const value = assertPlainObject(cancelInput);
      const fields = new Set(["accountId", "orderRef", "operation"]);
      assertExactDataFields(value, fields);
      let business;
      try {
        business = normalizeCancelOrderRequest({
          accountId: value.accountId,
          orderRef: value.orderRef
        });
      } catch {
        throw commerceError("invalid_store_contract");
      }
      const operation = normalizeOperation(value.operation, business.accountId);
      const result = cancelTransaction.immediate({
        ...business,
        operation,
        requestDigest: canonicalCommerceRequestDigest(
          "cancel_order",
          business
        )
      });
      if (result === CANCEL_RECONCILIATION) {
        throw commerceError("reconciliation_required");
      }
      return result;
    });
  }

  function getOrder(getInput) {
    return execute(() => {
      const value = assertPlainObject(getInput);
      const fields = new Set(["accountId", "orderRef"]);
      assertExactDataFields(value, fields);
      const accountId = normalizeReference(value.accountId);
      const orderRef = normalizeReference(value.orderRef);
      return projectOwnedOrder(accountId, orderRef);
    });
  }

  // Internal pre-mutation check for a worker holding the exact live Commerce
  // lease. It never captures funds or extends a lease, and its return value
  // contains neither wallet allocations nor the lease token.
  function verifyCapturedFulfillmentClaim(claimInput) {
    return execute(() => {
      const value = assertPlainObject(claimInput);
      assertExactDataFields(value, new Set([
        "commandRef", "orderRef", "accountId", "leaseGeneration", "leaseToken"
      ]));
      const commandRef = normalizeReference(value.commandRef);
      const orderRef = normalizeReference(value.orderRef);
      const accountId = normalizeReference(value.accountId);
      if (!Number.isSafeInteger(value.leaseGeneration) || value.leaseGeneration < 1
        || typeof value.leaseToken !== "string"
        || !/^[0-9a-f]{64}$/.test(value.leaseToken)) {
        throw commerceError("commerce_fulfillment_lease_lost");
      }
      const command = db.prepare(`
        select * from platform_coin_commerce_fulfillment_commands
        where command_ref = ?
      `).get(commandRef);
      if (!command) throw commerceError("commerce_fulfillment_lease_lost");
      const { order, payload } = validateCommandAndReceipt(command);
      const observedAt = readDatabaseUtc(db);
      if (order.order_ref !== orderRef || order.account_id !== accountId
        || order.payment_status !== "captured"
        || command.status !== "processing"
        || command.lease_generation !== value.leaseGeneration
        || command.lease_token !== value.leaseToken
        || command.lease_until <= observedAt) {
        throw commerceError("commerce_fulfillment_lease_lost");
      }
      const hold = readOrderHoldInvariant(order);
      if (!hold.valid || hold.hold.status !== "captured") {
        throw commerceError("reconciliation_required");
      }
      return Object.freeze({
        commandRef, orderRef, accountId,
        offerVersionRef: payload.offerVersionRef,
        delivery: payload.delivery
      });
    });
  }

  function getDeliveredOrderBinding(getInput) {
    return execute(() => {
      const value = assertPlainObject(getInput);
      assertExactDataFields(value, new Set(["accountId", "orderRef"]));
      const accountId = normalizeReference(value.accountId);
      const orderRef = normalizeReference(value.orderRef);
      const order = findOrder(orderRef, accountId);
      if (!order) throw commerceError("commerce_not_found");
      const projection = projectOrderRow(order);
      if (
        projection.paymentStatus !== "captured"
        || projection.fulfillment.status !== "delivered"
      ) return null;
      const command = db.prepare(`
        select * from platform_coin_commerce_fulfillment_commands
        where order_ref = ? and account_id = ?
      `).get(orderRef, accountId);
      const { receipt, payload } = validateCommandAndReceipt(command, order);
      const effect = receipt && db.prepare(`
        select * from platform_audit_events where id = ?
      `).get(receipt.effect_ref);
      const metadata = effect ? parseJson(effect.metadata_json) : null;
      if (payload.delivery.kind === "data_pack") {
        const expectedFields = new Set([
          "version", "kind", "commandRef", "orderRef", "accountId",
          "requestRef", "entitlementRef", "issuedLinkRef", "offerVersionRef",
          "quotaBytes", "commercialNeverExpires", "technicalValidUntil"
        ]);
        if (
          !effect
          || effect.entity_type !== "coin_commerce_data_pack_fulfillment"
          || effect.action !== "data_pack_fulfillment_applied"
          || effect.actor_ref !== "coin_commerce_fulfillment"
          || !isStrictIsoTimestamp(effect.created_at)
          || effect.created_at > receipt.recorded_at
          || !metadata || typeof metadata !== "object" || Array.isArray(metadata)
          || Reflect.ownKeys(metadata).length !== expectedFields.size
          || !Reflect.ownKeys(metadata).every((field) => expectedFields.has(field))
          || metadata.version !== 1 || metadata.kind !== "data_pack"
          || metadata.commandRef !== command.command_ref
          || metadata.orderRef !== orderRef || metadata.accountId !== accountId
          || metadata.offerVersionRef !== payload.offerVersionRef
          || !COMMERCE_REFERENCE.test(metadata.requestRef)
          || !COMMERCE_REFERENCE.test(metadata.entitlementRef)
          || !COMMERCE_REFERENCE.test(metadata.issuedLinkRef)
          || effect.entity_ref !== metadata.entitlementRef
          || metadata.quotaBytes !== payload.delivery.trafficGb * (1024 ** 3)
          || metadata.commercialNeverExpires !== true
          || metadata.technicalValidUntil !== DATA_PACK_TECHNICAL_VALID_UNTIL
        ) throw commerceError("reconciliation_required");
        return Object.freeze({
          kind: "data_pack", orderRef,
          offerVersionRef: payload.offerVersionRef,
          requestRef: metadata.requestRef,
          entitlementRef: metadata.entitlementRef
        });
      }
      if (
        !effect
        || effect.entity_type !== "coin_commerce_subscription_fulfillment"
        || effect.action !== "subscription_fulfillment_applied"
        || effect.actor_ref !== "coin_commerce_fulfillment"
        || !metadata
        || metadata.version !== 1
        || metadata.commandRef !== command.command_ref
        || metadata.orderRef !== orderRef
        || metadata.accountId !== accountId
        || metadata.offerVersionRef !== payload.offerVersionRef
        || typeof metadata.requestRef !== "string"
        || !COMMERCE_REFERENCE.test(metadata.requestRef)
        || typeof metadata.entitlementRef !== "string"
        || !COMMERCE_REFERENCE.test(metadata.entitlementRef)
        || typeof metadata.issuedLinkRef !== "string"
        || !COMMERCE_REFERENCE.test(metadata.issuedLinkRef)
        || effect.entity_ref !== metadata.entitlementRef
      ) throw commerceError("reconciliation_required");
      return Object.freeze({
        orderRef,
        offerVersionRef: payload.offerVersionRef,
        requestRef: metadata.requestRef,
        entitlementRef: metadata.entitlementRef
      });
    });
  }

  function normalizeLimit(value) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
      throw commerceError("invalid_pagination");
    }
    return value;
  }

  function listOrders(listInput) {
    return execute(() => {
      const value = assertPlainObject(listInput);
      const fields = new Set([
        "accountId",
        "limit",
        "afterCreatedAt",
        "afterOrderRef"
      ]);
      assertExactDataFields(
        value,
        fields,
        new Set(["accountId", "limit"])
      );
      const accountId = requireAccount(value.accountId);
      const limit = normalizeLimit(value.limit);
      const hasCreatedAt = Object.hasOwn(value, "afterCreatedAt");
      const hasOrderRef = Object.hasOwn(value, "afterOrderRef");
      if (
        hasCreatedAt !== hasOrderRef
        || (
          hasCreatedAt
          && (
            !isStrictIsoTimestamp(value.afterCreatedAt)
            || typeof value.afterOrderRef !== "string"
            || !COMMERCE_REFERENCE.test(value.afterOrderRef)
          )
        )
      ) {
        throw commerceError("invalid_pagination");
      }
      const afterCreatedAt = hasCreatedAt ? value.afterCreatedAt : null;
      const afterOrderRef = hasOrderRef ? value.afterOrderRef : null;
      const includeAuthorityBindings =
        refreshAuthorityBindingTableAvailability();
      const authorityProjection = includeAuthorityBindings
        ? `
               b.authority_ref as authority_binding_ref,
               b.authority_version as authority_binding_version,
               b.resource_request_id as authority_binding_request_id,
               b.entitlement_id as authority_binding_entitlement_id,
               b.issued_link_id as authority_binding_link_id`
        : `
               null as authority_binding_ref,
               null as authority_binding_version,
               null as authority_binding_request_id,
               null as authority_binding_entitlement_id,
               null as authority_binding_link_id`;
      const authorityJoin = includeAuthorityBindings
        ? `
          left join main.platform_commerce_authority_quote_bindings b
            on b.quote_ref = o.quote_ref and b.account_id = o.account_id`
        : "";
      const rows = db.prepare(`
        with selected_orders as materialized (
          select *
            from platform_coin_commerce_orders
           where account_id = ?
             and (
               ? is null
               or created_at < ?
               or (created_at = ? and order_ref < ?)
             )
           order by created_at desc, order_ref desc
           limit ?
        ),
        selected_commands as materialized (
          select c.*
            from platform_coin_commerce_fulfillment_commands c
            join selected_orders o on o.order_ref = c.order_ref
        ),
        receipt_summary as materialized (
          select r.command_ref,
                 count(*) as receipt_count,
                 min(r.receipt_ref) as receipt_ref,
                 min(r.effect_ref) as effect_ref,
                 min(r.status) as status,
                 min(r.safe_code) as safe_code,
                 min(r.recorded_at) as recorded_at
            from selected_commands c
            cross join platform_coin_commerce_fulfillment_receipts r
              on r.command_ref = c.command_ref
           group by r.command_ref
        )
        select o.*,
               c.command_ref as fulfillment_command_ref,
               c.order_ref as fulfillment_order_ref,
               c.account_id as fulfillment_account_id,
               c.payload_json as fulfillment_payload_json,
               c.status as fulfillment_status,
               c.attempt_count as fulfillment_attempt_count,
               c.lease_generation as fulfillment_lease_generation,
               c.lease_token as fulfillment_lease_token,
               c.lease_until as fulfillment_lease_until,
               c.safe_failure_code as fulfillment_safe_code,
               c.created_at as fulfillment_created_at,
               c.updated_at as fulfillment_updated_at,
               coalesce(r.receipt_count, 0) as fulfillment_receipt_count,
               r.receipt_ref as fulfillment_receipt_ref,
               r.effect_ref as fulfillment_effect_ref,
               r.status as fulfillment_receipt_status,
               r.safe_code as fulfillment_receipt_safe_code,
               r.recorded_at as fulfillment_recorded_at,
               ${authorityProjection}
          from selected_orders o
          left join selected_commands c
            on c.order_ref = o.order_ref
          left join receipt_summary r on r.command_ref = c.command_ref
          ${authorityJoin}
         order by o.created_at desc, o.order_ref desc
      `).all(
        accountId,
        afterCreatedAt,
        afterCreatedAt,
        afterCreatedAt,
        afterOrderRef,
        limit + 1
      );
      const hasMore = rows.length > limit;
      const orders = rows.slice(0, limit).map(projectListedOrderRow);
      return {
        orders,
        nextCursor: hasMore
          ? {
              afterCreatedAt: orders.at(-1).createdAt,
              afterOrderRef: orders.at(-1).orderRef
            }
          : null
      };
    });
  }

  const planSwitchCapture = planSwitchEnabled ? createPlanSwitchCaptureParticipant(db) : null;
  function selectDueCaptureRows(occurredAt, limit) {
    return db.prepare(`
      select order_ref
        from platform_coin_commerce_orders
       where payment_status = 'held' and cancel_until <= ?
       order by cancel_until, order_ref
       limit ?
    `).all(occurredAt, limit);
  }

  // FROZEN cold-start probe (S1B-WIRE-8 literal fence-first): the due
  // scan runs in a deferred read transaction, outside the write
  // transaction, so the fence stays the write transaction's first
  // statement. Only emptiness is used by the caller; the write
  // transaction re-selects after the fence.
  const dueCapturesProbeTransaction = db.transaction((limit) => {
    const occurredAt = readDatabaseUtc(db);
    return selectDueCaptureRows(occurredAt, limit);
  });

  const claimCapturesTransaction = db.transaction((limit) => {
    assertCommerceWritable();
    const occurredAt = readDatabaseUtc(db);
    const rows = selectDueCaptureRows(occurredAt, limit);
    const claimed = [];
    for (const row of rows) {
      const annual = planSwitchCapture?.inspect(row.order_ref, occurredAt);
      if (annual && !annual.ok) {
        const order = findOrder(row.order_ref);
        if (!releaseForRecovery(order, occurredAt)) throw commerceError("commerce_infrastructure_error");
        const cancelled = db.prepare(`update platform_coin_commerce_orders set payment_status = 'cancelled', updated_at = ?
          where order_ref = ? and payment_status = 'held'`).run(occurredAt, row.order_ref);
        if (cancelled.changes !== 1) throw commerceError("commerce_infrastructure_error");
        appendOrderEvent({ orderRef: row.order_ref, eventType: "order_cancelled",
          actorType: "commerce_system", actorRef: annual.reason, occurredAt });
        continue;
      }
      const updated = db.prepare(`
        update platform_coin_commerce_orders
           set payment_status = 'capture_pending', updated_at = ?
         where order_ref = ?
           and payment_status = 'held'
           and cancel_until <= ?
      `).run(occurredAt, row.order_ref, occurredAt);
      if (updated.changes !== 1) continue;
      appendOrderEvent({
        orderRef: row.order_ref,
        eventType: "capture_claimed",
        actorType: "commerce_system",
        actorRef: "coin_commerce_capture",
        occurredAt
      });
      // Annual control effect, Coins capture and outbox commit together with
      // the same clock instant. No runtime I/O is permitted in this transaction.
      if (annual) captureOrderBody(row.order_ref, { occurredAtOverride: occurredAt });
      claimed.push({ orderRef: row.order_ref });
    }
    return claimed;
  });

  function claimDueCaptures(claimInput) {
    return execute(() => {
      const value = assertPlainObject(claimInput);
      const fields = new Set(["limit"]);
      assertExactDataFields(value, fields);
      const limit = normalizeLimit(value.limit);
      if (dueCapturesProbeTransaction(limit).length === 0) return [];
      return claimCapturesTransaction.immediate(limit);
    });
  }

  function commandPayloadForOrder(order) {
    const offerSnapshot = normalizeStoredOffer(
      parseJson(order.offer_snapshot_json)
    );
    const payload = {
      offerVersionRef: offerSnapshot.offerVersionRef,
      delivery: offerSnapshot.delivery
    };
    if (!authorityEnabled) return payload;
    const authority = readQuoteAuthoritySnapshot(
      order.quote_ref,
      order.account_id
    );
    if (!authority) {
      throw commerceError("commerce_infrastructure_error");
    }
    return { ...payload, authority };
  }

  function validateDelivery(value) {
    if (
      !value
      || typeof value !== "object"
      || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    const keys = [
      "kind",
      "durationDays",
      "monthlyTrafficGb",
      "trafficGb",
      "neverExpires",
      "discountBasisPoints"
    ];
    if (
      Reflect.ownKeys(value).length !== keys.length
      || !keys.every((key) => Object.hasOwn(value, key))
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    const testOffer = {
      offerRef: "offer_payload_validation",
      offerVersionRef: "offerv_payload_validation",
      version: 1,
      category: value.kind === "subscription_plan" ? "plan" : "data_pack",
      title: { zh: "验证", en: "Validation" },
      summary: { zh: "验证", en: "Validation" },
      importantNotices: { zh: ["验证"], en: ["Validation"] },
      baseCoinUnits: 1,
      referencePrice: { currency: "CNY", amountMinor: 1 },
      acceptedCoinTypes: ["paid_coins"],
      delivery: value
    };
    return normalizeStoredOffer(testOffer).delivery;
  }

  function parseCommandPayload(payloadJson) {
    const payload = parseJson(payloadJson);
    const hasAuthority = Boolean(
      payload
      && typeof payload === "object"
      && Object.hasOwn(payload, "authority")
    );
    const expectedFields = hasAuthority
      ? ["offerVersionRef", "delivery", "authority"]
      : ["offerVersionRef", "delivery"];
    if (
      !payload
      || typeof payload !== "object"
      || Array.isArray(payload)
      || Object.getPrototypeOf(payload) !== Object.prototype
      || Reflect.ownKeys(payload).length !== expectedFields.length
      || !expectedFields.every((field) => Object.hasOwn(payload, field))
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    return {
      offerVersionRef: normalizeReference(payload.offerVersionRef),
      delivery: validateDelivery(payload.delivery),
      ...(hasAuthority
        ? { authority: normalizeAuthoritySnapshot(payload.authority) }
        : {})
    };
  }

  function expectedStoredCommandPayload(
    order,
    payload,
    authoritySnapshot = undefined
  ) {
    const offerSnapshot = normalizeStoredOffer(
      parseJson(order.offer_snapshot_json)
    );
    const expected = {
      offerVersionRef: offerSnapshot.offerVersionRef,
      delivery: offerSnapshot.delivery
    };
    const authority = authoritySnapshot === undefined
      ? readQuoteAuthoritySnapshot(order.quote_ref, order.account_id)
      : authoritySnapshot;
    const payloadUsesAuthority = Object.hasOwn(payload, "authority");
    if (authority === null) {
      if (payloadUsesAuthority) {
        throw commerceError("commerce_infrastructure_error");
      }
      return expected;
    }
    if (!payloadUsesAuthority) {
      throw commerceError("commerce_infrastructure_error");
    }
    return { ...expected, authority };
  }

  function validateCommandAndReceiptSnapshot(
    command,
    order,
    receipts,
    authoritySnapshot = undefined
  ) {
    if (!command) {
      throw commerceError("commerce_infrastructure_error");
    }
    const refs = order
      && COMMERCE_REFERENCE.test(order.order_ref)
      ? deriveCommerceOperationRefs(order.order_ref)
      : null;
    const payload = parseCommandPayload(command.payload_json);
    const expectedPayload = order
      ? expectedStoredCommandPayload(order, payload, authoritySnapshot)
      : null;
    const commandMatchesOrderState = (
      order?.payment_status === "captured"
      || (
        order?.payment_status === "reconciliation_required"
        && ["failed", "delivered"].includes(command.status)
      )
    );
    if (
      !order
      || command.command_ref !== refs?.commandRef
      || command.order_ref !== order.order_ref
      || command.account_id !== order.account_id
      || !COMMERCE_REFERENCE.test(command.account_id)
      || !commandMatchesOrderState
      || JSON.stringify(payload) !== JSON.stringify(expectedPayload)
      || !["pending", "processing", "delivered", "failed"].includes(
        command.status
      )
      || !Number.isSafeInteger(command.attempt_count)
      || command.attempt_count < 0
      || command.attempt_count > 2_147_483_647
      || !Number.isSafeInteger(command.lease_generation)
      || command.lease_generation < 0
      || command.lease_generation > 2_147_483_647
      || (
        command.attempt_count !== command.lease_generation
        && command.attempt_count < 2_147_483_647
        && command.lease_generation < 2_147_483_647
      )
      || !isStrictIsoTimestamp(command.created_at)
      || !isStrictIsoTimestamp(command.updated_at)
      || command.updated_at < command.created_at
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    if (command.status === "pending") {
      if (
        command.lease_token !== null
        || command.lease_until !== null
        || command.safe_failure_code !== null
      ) {
        throw commerceError("commerce_infrastructure_error");
      }
    } else if (command.status === "processing") {
      if (
        command.attempt_count < 1
        || !/^[0-9a-f]{64}$/.test(command.lease_token)
        || !isStrictIsoTimestamp(command.lease_until)
        || command.lease_until <= command.updated_at
        || command.safe_failure_code !== null
      ) {
        throw commerceError("commerce_infrastructure_error");
      }
    } else if (command.status === "delivered") {
      if (
        command.attempt_count < 1
        || command.lease_token !== null
        || command.lease_until !== null
        || command.safe_failure_code !== null
      ) {
        throw commerceError("commerce_infrastructure_error");
      }
    } else if (
      command.lease_token !== null
      || command.lease_until !== null
      || !FULFILLMENT_FAILURE_CODES.has(command.safe_failure_code)
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    if (
      (command.status === "delivered" && receipts.length !== 1)
      || (command.status !== "delivered" && receipts.length !== 0)
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    for (const receipt of receipts) {
      if (
        !COMMERCE_REFERENCE.test(receipt.receipt_ref)
        || receipt.command_ref !== command.command_ref
        || !COMMERCE_REFERENCE.test(receipt.effect_ref)
        || receipt.status !== "delivered"
        || receipt.safe_code !== null
        || !isStrictIsoTimestamp(receipt.recorded_at)
        || receipt.recorded_at !== command.updated_at
      ) {
        throw commerceError("commerce_infrastructure_error");
      }
    }
    return { order, payload, receipt: receipts[0] ?? null };
  }

  function validateCommandAndReceipt(command, expectedOrder = null) {
    const order = expectedOrder ?? db.prepare(`
      select * from platform_coin_commerce_orders where order_ref = ?
    `).get(command?.order_ref);
    const receipts = command
      ? db.prepare(`
          select * from platform_coin_commerce_fulfillment_receipts
           where command_ref = ?
           order by receipt_ref
        `).all(command.command_ref)
      : [];
    return validateCommandAndReceiptSnapshot(command, order, receipts);
  }

  // Internal, caller-owned transaction participant. It confirms existing facts;
  // it never calls the wallet capture, fulfillment handler, issuer or renewal.
  function initialConfirmationAction(action) {
    assertOpen();
    if (db.inTransaction !== true) throw commerceError("reconciliation_required");
    try {
      return action();
    } catch (error) {
      if (["reconciliation_required", "invalid_store_contract"].includes(error?.code)
        && error?.message === "Coin commerce store operation rejected") {
        throw commerceError("reconciliation_required");
      }
      throw normalizeError(error);
    }
  }

  function initialConfirmationRow(where, value) {
    const exists = db.prepare(`select 1 from sqlite_master
      where type = 'table' and name = 'platform_coin_commerce_initial_confirmations'`).get();
    if (!exists) return null;
    // Only these two fixed lookup forms are used, never caller-provided SQL.
    return (where === "order"
      ? db.prepare(`select * from platform_coin_commerce_initial_confirmations where order_ref = ?`)
      : db.prepare(`select * from platform_coin_commerce_initial_confirmations where confirmation_ref = ?`)
    ).get(value) ?? null;
  }

  function initialCaptureProof(order, hold) {
    const refs = deriveCommerceOperationRefs(order.order_ref);
    const operation = db.prepare(`select * from platform_coin_operation_receipts
      where actor_scope = ? and operation_type = 'capture_coin_hold' and idempotency_key = ?`
    ).get(`commerce:${order.account_id}`, refs.captureOperationRef);
    if (
      !operation || !isSafeWalletReference(operation.operation_ref)
      || operation.wallet_ref !== hold.wallet_ref || operation.status !== "succeeded"
      || operation.result_ref !== hold.hold_ref || operation.safe_result_code !== "captured"
      || operation.request_digest !== canonicalWalletRequestDigest("capture_coin_hold", { holdRef: hold.hold_ref })
      || !Number.isSafeInteger(operation.previous_wallet_version) || operation.previous_wallet_version < 0
      || !Number.isSafeInteger(operation.resulting_wallet_version)
      || operation.resulting_wallet_version !== operation.previous_wallet_version + 1
      || operation.resulting_wallet_version > hold.wallet_version
      || operation.resulting_wallet_status !== "active"
      || !isStrictIsoTimestamp(operation.created_at) || !isStrictIsoTimestamp(operation.completed_at)
      || operation.created_at < order.created_at || operation.completed_at < operation.created_at
      || operation.completed_at > order.updated_at
    ) throw commerceError("reconciliation_required");
    const allocations = db.prepare(`select a.*, l.source_type, l.source_ref
      from platform_coin_hold_allocations a join platform_coin_lots l on l.lot_ref = a.lot_ref
      where a.hold_ref = ? order by a.allocation_sequence limit 101`).all(hold.hold_ref);
    const entries = db.prepare(`select * from platform_coin_ledger_entries
      where operation_ref = ? or (hold_ref = ? and operation = 'held_to_consumed')
      order by lot_ref, entry_ref limit 101`).all(operation.operation_ref, hold.hold_ref);
    if (!allocations.length || allocations.length > 100 || entries.length !== allocations.length
      || new Set(entries.map((entry) => entry.lot_ref)).size !== allocations.length
      || entries.some((entry) => {
        const allocation = allocations.find((row) => row.lot_ref === entry.lot_ref);
        return !allocation || !isSafeWalletReference(entry.entry_ref)
          || entry.operation_ref !== operation.operation_ref || entry.operation !== "held_to_consumed"
          || entry.wallet_ref !== hold.wallet_ref || entry.hold_ref !== hold.hold_ref
          || entry.order_ref !== order.order_ref || entry.amount_units !== allocation.allocated_units
          || entry.source_type !== allocation.source_type || entry.source_ref !== allocation.source_ref
          || entry.actor_type !== "commerce_system" || entry.actor_ref !== "coin_commerce_capture"
          || entry.previous_wallet_version !== operation.previous_wallet_version
          || entry.resulting_wallet_version !== operation.resulting_wallet_version
          || entry.resulting_wallet_status !== operation.resulting_wallet_status
          || entry.occurred_at !== operation.completed_at;
      })) throw commerceError("reconciliation_required");
    return { operation, entries };
  }

  function validateInitialConfirmation(row, { order, command, payload, receipt }) {
    if (!row || !COMMERCE_REFERENCE.test(row.confirmation_ref)
      || row.command_ref !== command.command_ref || row.order_ref !== order.order_ref
      || row.account_id !== order.account_id || !COMMERCE_REFERENCE.test(row.receipt_ref)
      || !/^[0-9a-f]{64}$/.test(row.approval_sha256) || !/^[0-9a-f]{64}$/.test(row.inventory_sha256)
      || !isStrictIsoTimestamp(row.failed_updated_at) || !isStrictIsoTimestamp(row.confirmed_at)
      || row.failed_updated_at < command.created_at || row.confirmed_at < row.failed_updated_at
      || row.attempt_count !== command.attempt_count || row.attempt_count < 1
      || row.lease_generation !== command.lease_generation
      || typeof row.operator_ref !== "string" || !AUTHORITY_REFERENCE.test(row.operator_ref)
      || AUTHORITY_SECRET_LIKE.test(row.operator_ref)
    ) throw commerceError("reconciliation_required");
    const digest = createHash("sha256").update(command.command_ref).digest("hex");
    const effectRef = `effect_coin_commerce_${createHash("sha256")
      .update(`GCCWEBOS:COIN_COMMERCE_SUBSCRIPTION_FULFILLMENT:v1\0${command.command_ref}`).digest("hex")}`;
    if (row.effect_ref !== effectRef || row.resource_request_ref !== `pareq_commerce_${digest}`
      || row.entitlement_ref !== `ent_commerce_${digest}`
      || row.issued_link_ref !== `${row.resource_request_ref}_link_1`
    ) throw commerceError("reconciliation_required");
    const effect = db.prepare(`select * from platform_audit_events where id = ?`).get(effectRef);
    // Audit rows contain scalar SQL values; preserve metadata_json's exact bytes
    // while canonicalizing the raw row's key order, as the approval inventory does.
    const effectDigest = effect && createHash("sha256").update(JSON.stringify(
      Object.fromEntries(Object.keys(effect).sort().map((key) => [key, effect[key]]))
    )).digest("hex");
    if (!effect || !/^[0-9a-f]{64}$/.test(row.effect_sha256) || effectDigest !== row.effect_sha256) {
      throw commerceError("reconciliation_required");
    }
    const metadata = effect ? parseJson(effect.metadata_json) : null;
    const fields = ["version", "commandRef", "orderRef", "accountId", "requestRef", "entitlementRef",
      "issuedLinkRef", "tenantRef", "artifactRef", "offerVersionRef", "portalPlan", "durationDays",
      "monthlyTrafficGb", "trafficLimitBytes", "validFrom", "previousValidUntil", "targetValidUntil"];
    if (!effect || effect.entity_type !== "coin_commerce_subscription_fulfillment"
      || effect.entity_ref !== row.entitlement_ref || effect.action !== "subscription_fulfillment_applied"
      || effect.actor_ref !== "coin_commerce_fulfillment" || !isStrictIsoTimestamp(effect.created_at)
      || effect.created_at > row.confirmed_at || !metadata
    ) throw commerceError("reconciliation_required");
    assertExactDataFields(assertPlainObject(metadata), new Set(fields));
    if (metadata.version !== 1 || metadata.commandRef !== row.command_ref
      || metadata.orderRef !== row.order_ref || metadata.accountId !== row.account_id
      || metadata.requestRef !== row.resource_request_ref || metadata.entitlementRef !== row.entitlement_ref
      || metadata.issuedLinkRef !== row.issued_link_ref || metadata.offerVersionRef !== payload.offerVersionRef
      || !/^tenantref_[0-9a-f]{16}$/.test(metadata.tenantRef)
      || !/^artifactref_[0-9a-f]{16}$/.test(metadata.artifactRef)
      || metadata.portalPlan !== (payload.delivery.durationDays >= 365 ? "yearly" : "monthly")
      || metadata.durationDays !== payload.delivery.durationDays
      || metadata.monthlyTrafficGb !== payload.delivery.monthlyTrafficGb
      || metadata.trafficLimitBytes !== metadata.monthlyTrafficGb * (1024 ** 3)
      || !isStrictIsoTimestamp(metadata.validFrom) || !isStrictIsoTimestamp(metadata.targetValidUntil)
      || metadata.previousValidUntil !== metadata.validFrom || effect.created_at < metadata.validFrom
      || Date.parse(metadata.targetValidUntil) - Date.parse(metadata.validFrom) !== metadata.durationDays * 86_400_000
    ) throw commerceError("reconciliation_required");
    if (command.status === "failed") {
      if (row.failed_updated_at !== command.updated_at || receipt !== null) throw commerceError("reconciliation_required");
    } else if (!receipt || receipt.receipt_ref !== row.receipt_ref || receipt.effect_ref !== row.effect_ref
      || receipt.recorded_at !== row.confirmed_at || command.updated_at !== row.confirmed_at
      || order.updated_at !== row.confirmed_at) throw commerceError("reconciliation_required");
  }

  function inspectInitialConfirmation({ accountId, orderRef }) {
    const order = db.prepare(`select * from platform_coin_commerce_orders where order_ref = ? and account_id = ?`).get(orderRef, accountId);
    const command = db.prepare(`select * from platform_coin_commerce_fulfillment_commands where order_ref = ? and account_id = ?`).get(orderRef, accountId);
    if (!order || !command) throw commerceError("reconciliation_required");
    let validated;
    try {
      validated = validateCommandAndReceipt(command, order);
    } catch (error) {
      if (error?.code === "commerce_infrastructure_error"
        && error?.message === "Coin commerce store operation rejected") {
        throw commerceError("reconciliation_required");
      }
      throw error;
    }
    const { payload, receipt } = validated;
    if (!order || authorityEnabled || Object.hasOwn(payload, "authority") || payload.delivery.kind !== "subscription_plan"
      || db.prepare(`select 1 from platform_coin_commerce_orders o
        left join platform_coin_commerce_fulfillment_commands c on c.order_ref = o.order_ref
        where o.account_id = ? and o.order_ref <> ?
          and (o.payment_status in ('held','capture_pending','capture_failed','reconciliation_required') or c.status in ('pending','processing'))
        limit 1`).get(accountId, orderRef)
    ) throw commerceError("reconciliation_required");
    const confirmation = initialConfirmationRow("order", orderRef);
    const failed = order.payment_status === "reconciliation_required" && command.status === "failed"
      && command.safe_failure_code === "fulfillment_handler_unavailable" && command.attempt_count > 0;
    const replay = order.payment_status === "captured" && command.status === "delivered" && confirmation !== null;
    if ((!failed && !replay) || (failed && order.updated_at !== command.updated_at)) throw commerceError("reconciliation_required");
    const allocationCount = db.prepare(`select count(*) from platform_coin_hold_allocations where hold_ref = ?`).pluck().get(order.hold_ref);
    if (allocationCount < 1 || allocationCount > 100) throw commerceError("reconciliation_required");
    const binding = readOrderHoldInvariant(order);
    if (!binding.valid || binding.hold.status !== "captured") throw commerceError("reconciliation_required");
    const ledger = initialCaptureProof(order, binding.hold);
    const events = db.prepare(`select * from platform_coin_commerce_order_events where order_ref = ? order by occurred_at, event_ref limit 101`).all(orderRef);
    if (events.length > 100 || !events.some((event) => event.event_type === "fulfillment_failed"
      && event.safe_code === "fulfillment_handler_unavailable"
      && event.occurred_at === (failed ? command.updated_at : confirmation.failed_updated_at))) {
      throw commerceError("reconciliation_required");
    }
    const result = { order, command, payload, hold: binding.hold, allocation: binding.allocation, ledger, events, confirmation, receipt };
    if (confirmation) validateInitialConfirmation(confirmation, result);
    return result;
  }

  const initialConfirmationParticipant = Object.freeze({
    inspect(input) {
      return initialConfirmationAction(() => {
        const value = assertPlainObject(input);
        assertExactDataFields(value, new Set(["accountId", "orderRef"]));
        return inspectInitialConfirmation({ accountId: normalizeReference(value.accountId), orderRef: normalizeReference(value.orderRef) });
      });
    },
    complete(input) {
      return initialConfirmationAction(() => {
        // U-F8/U-F13 (W-063): phase fence, first statement. This
        // participant runs inside a caller's transaction; the fence is
        // the first statement of this callback, before any of the
        // receipt/command/order writes below.
        assertCommerceWritable();
        const value = assertPlainObject(input);
        assertExactDataFields(value, new Set(["confirmationRef"]));
        const row = initialConfirmationRow("confirmation", normalizeReference(value.confirmationRef));
        if (!row) throw commerceError("reconciliation_required");
        const before = inspectInitialConfirmation({ accountId: row.account_id, orderRef: row.order_ref });
        if (before.confirmation?.confirmation_ref !== row.confirmation_ref) throw commerceError("reconciliation_required");
        const eventRef = `coinevt_initial_${createHash("sha256").update(row.confirmation_ref).digest("hex")}`;
        if (before.command.status === "delivered") {
          const events = before.events.filter((event) => event.event_type === "fulfillment_delivered");
          if (events.length !== 1 || events[0].event_ref !== eventRef || events[0].safe_code !== null
            || events[0].actor_type !== "commerce_system" || events[0].actor_ref !== "coin_commerce_initial_confirmation"
            || events[0].occurred_at !== row.confirmed_at) throw commerceError("reconciliation_required");
          // Already delivered: make sure the Ads outbox enqueue is queued
          // for the post-commit flush (memory only; this participant runs
          // inside a caller's transaction and must not write here).
          queueAdsRecoveryEnqueue(row.order_ref);
          return { status: "delivered" };
        }
        db.prepare(`insert into platform_coin_commerce_fulfillment_receipts
          (receipt_ref, command_ref, effect_ref, status, safe_code, recorded_at) values (?, ?, ?, 'delivered', null, ?)`
        ).run(row.receipt_ref, row.command_ref, row.effect_ref, row.confirmed_at);
        const command = db.prepare(`update platform_coin_commerce_fulfillment_commands
          set status = 'delivered', lease_token = null, lease_until = null, safe_failure_code = null, updated_at = ?
          where command_ref = ? and order_ref = ? and account_id = ? and status = 'failed'
            and safe_failure_code = 'fulfillment_handler_unavailable' and lease_token is null and lease_until is null
            and updated_at = ? and attempt_count = ? and lease_generation = ?`
        ).run(row.confirmed_at, row.command_ref, row.order_ref, row.account_id, row.failed_updated_at, row.attempt_count, row.lease_generation);
        const order = db.prepare(`update platform_coin_commerce_orders set payment_status = 'captured', updated_at = ?
          where order_ref = ? and account_id = ? and payment_status = 'reconciliation_required' and updated_at = ?`
        ).run(row.confirmed_at, row.order_ref, row.account_id, before.order.updated_at);
        if (command.changes !== 1 || order.changes !== 1) throw commerceError("reconciliation_required");
        appendOrderEvent({ orderRef: row.order_ref, eventRef, eventType: "fulfillment_delivered", actorType: "commerce_system", actorRef: "coin_commerce_initial_confirmation", occurredAt: row.confirmed_at });
        // Same terminal state as completeFulfillmentCommand, but this
        // recovery path runs inside a caller's transaction: queue the Ads
        // outbox enqueue for the post-commit flush instead of writing it
        // here, so a measurement failure can never roll back the recovery.
        queueAdsRecoveryEnqueue(row.order_ref);
        const after = inspectInitialConfirmation({ accountId: row.account_id, orderRef: row.order_ref });
        if (after.command.status !== "delivered" || after.events.length !== before.events.length + 1
          || JSON.stringify(after.ledger) !== JSON.stringify(before.ledger)
          || before.events.some((event) => !after.events.some((retained) => JSON.stringify(retained) === JSON.stringify(event)))) {
          throw commerceError("reconciliation_required");
        }
        return { status: "delivered" };
      });
    }
  });

  function ensureOutbox(order, occurredAt) {
    const refs = deriveCommerceOperationRefs(order.order_ref);
    const payload = commandPayloadForOrder(order);
    const existing = db.prepare(`
      select * from platform_coin_commerce_fulfillment_commands
       where command_ref = ? or order_ref = ?
    `).get(refs.commandRef, order.order_ref);
    if (existing) {
      validateCommandAndReceipt(existing, order);
      return false;
    }
    db.prepare(`
      insert into platform_coin_commerce_fulfillment_commands (
        command_ref, order_ref, account_id, payload_json, status,
        attempt_count, lease_generation, lease_token, lease_until,
        safe_failure_code, created_at, updated_at
      ) values (?, ?, ?, ?, 'pending', 0, 0, null, null, null, ?, ?)
    `).run(
      refs.commandRef,
      order.order_ref,
      order.account_id,
      JSON.stringify(payload),
      occurredAt,
      occurredAt
    );
    return true;
  }

  function markReconciliation(order, occurredAt) {
    let currentStatus = order.payment_status;
    if (currentStatus === "held") {
      const claimed = db.prepare(`
        update platform_coin_commerce_orders
           set payment_status = 'capture_pending', updated_at = ?
         where order_ref = ? and payment_status = 'held'
      `).run(occurredAt, order.order_ref);
      if (claimed.changes !== 1) {
        throw commerceError("commerce_infrastructure_error");
      }
      currentStatus = "capture_pending";
    } else if (currentStatus === "capture_failed") {
      const reset = db.prepare(`
        update platform_coin_commerce_orders
           set payment_status = 'capture_pending', updated_at = ?
         where order_ref = ? and payment_status = 'capture_failed'
      `).run(occurredAt, order.order_ref);
      if (reset.changes !== 1) {
        throw commerceError("commerce_infrastructure_error");
      }
      currentStatus = "capture_pending";
    }
    const updated = db.prepare(`
      update platform_coin_commerce_orders
         set payment_status = 'reconciliation_required', updated_at = ?
       where order_ref = ? and payment_status = ?
    `).run(occurredAt, order.order_ref, currentStatus);
    if (updated.changes !== 1) {
      throw commerceError("commerce_infrastructure_error");
    }
    appendOrderEvent({
      orderRef: order.order_ref,
      eventType: "reconciliation_required",
      safeCode: "reconciliation_required",
      actorType: "commerce_system",
      actorRef: "coin_commerce_recovery",
      occurredAt,
      eventRef: recoveryEventRef(order.order_ref, "reconciliation_required")
    });
  }

  function isolateCapturedOrder(order, occurredAt) {
    if (order.payment_status !== "captured") {
      throw commerceError("commerce_infrastructure_error");
    }
    const command = db.prepare(`
      select * from platform_coin_commerce_fulfillment_commands
       where order_ref = ?
    `).get(order.order_ref);
    if (command) {
      validateCommandAndReceipt(command, order);
      if (["pending", "processing"].includes(command.status)) {
        const failed = db.prepare(`
          update platform_coin_commerce_fulfillment_commands
             set status = 'failed',
                 lease_token = null,
                 lease_until = null,
                 safe_failure_code = 'fulfillment_result_invalid',
                 updated_at = ?
           where command_ref = ?
             and status = ?
             and lease_generation = ?
             and lease_token is ?
             and lease_until is ?
        `).run(
          occurredAt,
          command.command_ref,
          command.status,
          command.lease_generation,
          command.lease_token,
          command.lease_until
        );
        if (failed.changes !== 1) {
          throw commerceError("commerce_infrastructure_error");
        }
        appendOrderEvent({
          orderRef: order.order_ref,
          eventType: "fulfillment_failed",
          safeCode: "fulfillment_result_invalid",
          actorType: "commerce_system",
          actorRef: "coin_commerce_recovery",
          occurredAt,
          eventRef: recoveryEventRef(order.order_ref, "fulfillment_failed")
        });
      }
    }
    markReconciliation(order, occurredAt);
    return projectOrderRow(findOrder(order.order_ref));
  }

  function releaseForRecovery(order, occurredAt, invariant = null) {
    const binding = invariant ?? readOrderHoldInvariant(order);
    if (!binding.valid) return false;
    const hold = binding.hold;
    if (hold.status !== "active") return false;
    const refs = deriveCommerceOperationRefs(order.order_ref);
    const result = walletParticipant.releaseCoinHoldInTransaction({
      holdRef: order.hold_ref,
      operation: {
        actorScope: `commerce:${order.account_id}`,
        idempotencyKey: refs.recoveryOperationRef,
        actorType: "commerce_system",
        actorRef: "coin_commerce_recovery"
      }
    });
    if (
      result?.ok !== true
      || result.safeResultCode !== "released"
      || result.resultRef !== order.hold_ref
    ) {
      throw commerceError("commerce_infrastructure_error");
    }
    return true;
  }

  function isolateCapture(order, occurredAt, invariant = null) {
    releaseForRecovery(order, occurredAt, invariant);
    markReconciliation(order, occurredAt);
    return projectOrderRow(findOrder(order.order_ref));
  }

  function projectSuccessfulCapture(order) {
    const projected = projectOrderRow(findOrder(order.order_ref));
    if (!isOrderAuthorityActionable(order)) {
      throw commerceError("capture_in_progress");
    }
    return projected;
  }

  function captureOrderBody(orderRef, { recovery = false, occurredAtOverride } = {}) {
    assertCommerceWritable();
    const occurredAt = occurredAtOverride ?? readDatabaseUtc(db);
    const order = findOrder(orderRef);
    if (!order) throw commerceError("commerce_not_found");
    if (order.payment_status === "reconciliation_required") {
      return projectOrderRow(order);
    }
    if (!isOrderAuthorityActionable(order)) {
      if (order.payment_status === "captured") {
        const binding = readOrderHoldInvariant(order);
        if (!binding.valid || binding.hold.status !== "captured") {
          return isolateCapturedOrder(order, occurredAt);
        }
        const command = db.prepare(`
          select * from platform_coin_commerce_fulfillment_commands
           where order_ref = ?
        `).get(order.order_ref);
        if (command) {
          validateCommandAndReceipt(command, order);
          if (["delivered", "failed"].includes(command.status)) {
            return projectOrderRow(order);
          }
        }
        return isolateCapturedOrder(order, occurredAt);
      }
      if (["held", "capture_pending", "capture_failed"].includes(
        order.payment_status
      )) {
        return isolateCapture(order, occurredAt);
      }
      throw commerceError("capture_in_progress");
    }
    if (order.payment_status === "captured") {
      const binding = readOrderHoldInvariant(order);
      if (!binding.valid || binding.hold.status !== "captured") {
        return isolateCapturedOrder(order, occurredAt);
      }
      ensureOutbox(order, occurredAt);
      return projectSuccessfulCapture(order);
    }
    if (order.payment_status !== "capture_pending") {
      throw commerceError("capture_in_progress");
    }
    const binding = readOrderHoldInvariant(order);
    if (!binding.valid) {
      markReconciliation(order, occurredAt);
      return projectOrderRow(findOrder(orderRef));
    }
    const hold = binding.hold;
    if (hold.status === "captured") {
      const repaired = db.prepare(`
        update platform_coin_commerce_orders
           set payment_status = 'captured', updated_at = ?
         where order_ref = ? and payment_status = 'capture_pending'
      `).run(occurredAt, order.order_ref);
      if (repaired.changes !== 1) {
        throw commerceError("commerce_infrastructure_error");
      }
      const repairedOrder = findOrder(order.order_ref);
      ensureOutbox(repairedOrder, occurredAt);
      appendOrderEvent({
        orderRef: order.order_ref,
        eventType: "payment_captured",
        actorType: "commerce_system",
        actorRef: "coin_commerce_recovery",
        occurredAt,
        eventRef: recovery
          ? recoveryEventRef(order.order_ref, "payment_captured")
          : null
      });
      return projectSuccessfulCapture(order);
    }
    if (hold.status !== "active") {
      return isolateCapture(order, occurredAt, binding);
    }
    const refs = deriveCommerceOperationRefs(order.order_ref);
    let captured;
    try {
      captured = walletParticipant.captureCoinHoldInTransaction({
        holdRef: order.hold_ref,
        operation: {
          actorScope: `commerce:${order.account_id}`,
          idempotencyKey: refs.captureOperationRef,
          actorType: "commerce_system",
          actorRef: "coin_commerce_capture"
        }
      });
    } catch (error) {
      if (
        error?.code === "coin_hold_not_active"
        || error?.code === "wallet_not_active"
      ) {
        return isolateCapture(order, occurredAt, binding);
      }
      throw error;
    }
    if (
      captured?.ok !== true
      || captured.safeResultCode !== "captured"
      || captured.resultRef !== order.hold_ref
    ) {
      if (captured?.safeResultCode === "hold_expired") {
        return isolateCapture(order, occurredAt, binding);
      }
      throw commerceError("commerce_infrastructure_error");
    }
    const updated = db.prepare(`
      update platform_coin_commerce_orders
         set payment_status = 'captured', updated_at = ?
       where order_ref = ? and payment_status = 'capture_pending'
    `).run(occurredAt, order.order_ref);
    if (updated.changes !== 1) {
      throw commerceError("commerce_infrastructure_error");
    }
    const capturedOrder = findOrder(order.order_ref);
    ensureOutbox(capturedOrder, occurredAt);
    if (planSwitchCapture?.inspect(order.order_ref, occurredAt)) {
      planSwitchCapture.apply(order.order_ref, occurredAt);
    }
    appendOrderEvent({
      orderRef: order.order_ref,
      eventType: "payment_captured",
      actorType: "commerce_system",
      actorRef: recovery
        ? "coin_commerce_recovery"
        : "coin_commerce_capture",
      occurredAt,
      eventRef: recovery
        ? recoveryEventRef(order.order_ref, "payment_captured")
        : null
    });
    return projectSuccessfulCapture(order);
  }

  const captureTransaction = db.transaction(captureOrderBody);

  function captureClaimedOrder(captureInput) {
    return execute(() => {
      const value = assertPlainObject(captureInput);
      const fields = new Set(["orderRef"]);
      assertExactDataFields(value, fields);
      return captureTransaction.immediate(normalizeReference(value.orderRef));
    });
  }

  function selectActionableRecoveryRows(occurredAt, limit) {
    if (limit === 0) return [];
    return db.prepare(`
      select o.*
        from platform_coin_commerce_orders o
        left join platform_coin_holds h on h.hold_ref = o.hold_ref
        left join platform_coin_wallets w on w.wallet_ref = h.wallet_ref
        left join platform_coin_commerce_fulfillment_commands c
          on c.order_ref = o.order_ref
       where o.payment_status in ('capture_pending', 'capture_failed')
          or (
            o.payment_status = 'held'
            and (
              o.cancel_until <= ?
              or h.hold_ref is null
              or w.wallet_ref is null
              or w.account_id <> o.account_id
              or h.purpose <> 'product_purchase'
              or h.purpose_ref <> o.order_ref
              or h.amount_units <> o.amount_units
              or h.status <> 'active'
              or h.expires_at <= ?
            )
          )
          or (
            o.payment_status = 'captured'
            and (
              h.hold_ref is null
              or w.wallet_ref is null
              or w.account_id <> o.account_id
              or h.purpose <> 'product_purchase'
              or h.purpose_ref <> o.order_ref
              or h.amount_units <> o.amount_units
              or h.status <> 'captured'
              or c.command_ref is null
              or (c.status = 'processing' and c.lease_until <= ?)
            )
          )
       order by o.updated_at, o.order_ref
       limit ?
    `).all(occurredAt, occurredAt, occurredAt, limit);
  }

  function selectAuditRecoveryRows(occurredAt, limit, cursor) {
    if (limit === 0) return { rows: [], wrapped: false };
    const eligible = `
      (
        o.payment_status = 'held'
        and o.cancel_until > ?
        and h.hold_ref is not null
        and w.wallet_ref is not null
        and w.account_id = o.account_id
        and h.purpose = 'product_purchase'
        and h.purpose_ref = o.order_ref
        and h.amount_units = o.amount_units
        and h.status = 'active'
        and h.expires_at > ?
      )
      or (
        o.payment_status = 'captured'
        and h.hold_ref is not null
        and w.wallet_ref is not null
        and w.account_id = o.account_id
        and h.purpose = 'product_purchase'
        and h.purpose_ref = o.order_ref
        and h.amount_units = o.amount_units
        and h.status = 'captured'
        and c.command_ref is not null
        and not (c.status = 'processing' and c.lease_until <= ?)
      )
    `;
    const select = (afterCursor) => {
      const keyset = afterCursor
        ? `
          and (
            o.updated_at > ?
            or (o.updated_at = ? and o.order_ref > ?)
          )
        `
        : "";
      const parameters = [occurredAt, occurredAt, occurredAt];
      if (afterCursor) {
        parameters.push(
          afterCursor.updatedAt,
          afterCursor.updatedAt,
          afterCursor.orderRef
        );
      }
      parameters.push(limit);
      return db.prepare(`
        select o.*
          from platform_coin_commerce_orders o
          join platform_coin_holds h on h.hold_ref = o.hold_ref
          join platform_coin_wallets w on w.wallet_ref = h.wallet_ref
          left join platform_coin_commerce_fulfillment_commands c
            on c.order_ref = o.order_ref
         where (${eligible})
           ${keyset}
         order by o.updated_at, o.order_ref
         limit ?
      `).all(...parameters);
    };
    const rows = select(cursor);
    if (rows.length > 0 || cursor === null) {
      return { rows, wrapped: false };
    }
    return { rows: select(null), wrapped: true };
  }

  function selectRecoveryRows(request, occurredAt) {
    let auditRows = [];
    let actionRows = [];
    let wrapped = false;
    if (request.auditDue) {
      const audit = selectAuditRecoveryRows(
        occurredAt,
        1,
        request.auditCursor
      );
      auditRows = audit.rows;
      wrapped = audit.wrapped;
      actionRows = selectActionableRecoveryRows(
        occurredAt,
        request.limit - auditRows.length
      );
    } else {
      actionRows = selectActionableRecoveryRows(
        occurredAt,
        request.limit
      );
      if (actionRows.length < request.limit) {
        const audit = selectAuditRecoveryRows(
          occurredAt,
          request.limit - actionRows.length,
          request.auditCursor
        );
        auditRows = audit.rows;
        wrapped = audit.wrapped;
      }
    }
    return { rows: [...actionRows, ...auditRows], auditRows, actionRows, wrapped };
  }

  function emptyRecoveryResult() {
    return {
      scanned: 0,
      readyForCapture: 0,
      captureRecovered: 0,
      outboxRecovered: 0,
      expiredHoldReleased: 0,
      expiredLeaseObserved: 0,
      reconciliationRequired: 0,
      unchanged: 0
    };
  }

  // FROZEN cold-start probe (S1B-WIRE-8 literal fence-first): the
  // recovery scan runs in a deferred read transaction, outside the write
  // transaction, so the fence stays the write transaction's first
  // statement. Only emptiness is used by the caller; the write
  // transaction re-selects after the fence.
  const recoveryProbeTransaction = db.transaction((request) => {
    const occurredAt = readDatabaseUtc(db);
    return selectRecoveryRows(request, occurredAt);
  });

  const recoverTransaction = db.transaction((request) => {
    assertCommerceWritable();
    const occurredAt = readDatabaseUtc(db);
    const { rows, auditRows, actionRows, wrapped } = selectRecoveryRows(request, occurredAt);
    // An empty scan writes nothing; the empty return matches the
    // original formulas for the empty set (cursor unchanged, audit not
    // due: limit is always >= 1).
    if (rows.length === 0) {
      return {
        result: emptyRecoveryResult(),
        nextCursor: request.auditCursor,
        nextAuditDue: false,
        wrapped
      };
    }
    const result = {
      scanned: rows.length,
      readyForCapture: 0,
      captureRecovered: 0,
      outboxRecovered: 0,
      expiredHoldReleased: 0,
      expiredLeaseObserved: 0,
      reconciliationRequired: 0,
      unchanged: 0
    };
    for (const order of rows) {
      if (order.payment_status === "held") {
        const binding = readOrderHoldInvariant(order);
        const hold = binding.hold;
        if (!binding.valid) {
          markReconciliation(order, occurredAt);
          result.reconciliationRequired += 1;
          continue;
        }
        if (
          order.cancel_until <= occurredAt
          && hold.status === "active"
          && hold.expires_at > occurredAt
        ) {
          result.readyForCapture += 1;
        } else if (
          hold.status === "active"
          && hold.expires_at <= occurredAt
        ) {
          releaseForRecovery(order, occurredAt, binding);
          markReconciliation(order, occurredAt);
          result.expiredHoldReleased += 1;
        } else if (
          hold.status !== "active"
        ) {
          markReconciliation(order, occurredAt);
          result.reconciliationRequired += 1;
        } else {
          result.unchanged += 1;
        }
        continue;
      }
      if (
        order.payment_status === "capture_pending"
        || order.payment_status === "capture_failed"
      ) {
        const binding = readOrderHoldInvariant(order);
        if (!binding.valid) {
          markReconciliation(order, occurredAt);
          result.reconciliationRequired += 1;
          continue;
        }
        if (order.payment_status === "capture_failed") {
          const reset = db.prepare(`
            update platform_coin_commerce_orders
               set payment_status = 'capture_pending', updated_at = ?
             where order_ref = ? and payment_status = 'capture_failed'
          `).run(occurredAt, order.order_ref);
          if (reset.changes !== 1) {
            throw commerceError("commerce_infrastructure_error");
          }
        }
        const before = binding.hold;
        captureOrderBody(order.order_ref, { recovery: true });
        const after = findOrder(order.order_ref);
        if (after.payment_status === "captured") {
          result.captureRecovered += 1;
        } else if (
          after.payment_status === "reconciliation_required"
          && before?.status === "active"
          && before.expires_at <= occurredAt
        ) {
          result.expiredHoldReleased += 1;
        } else {
          result.reconciliationRequired += 1;
        }
        continue;
      }
      const binding = readOrderHoldInvariant(order);
      if (!binding.valid || binding.hold.status !== "captured") {
        isolateCapturedOrder(order, occurredAt);
        result.reconciliationRequired += 1;
        continue;
      }
      const command = db.prepare(`
        select * from platform_coin_commerce_fulfillment_commands
         where order_ref = ?
      `).get(order.order_ref);
      const validated = command
        ? validateCommandAndReceipt(command, order)
        : null;
      const terminalHistory = command
        && ["delivered", "failed"].includes(command.status);
      if (
        !terminalHistory
        && !isOrderAuthorityActionable(order, validated?.payload ?? null)
      ) {
        isolateCapturedOrder(order, occurredAt);
        result.reconciliationRequired += 1;
        continue;
      }
      if (!command) {
        ensureOutbox(order, occurredAt);
        result.outboxRecovered += 1;
      } else {
        if (
          command.status === "processing"
          && command.lease_until <= occurredAt
        ) {
          result.expiredLeaseObserved += 1;
        } else {
          result.unchanged += 1;
        }
      }
    }
    const lastAudit = auditRows.at(-1);
    const nextCursor = lastAudit
      ? {
          updatedAt: lastAudit.updated_at,
          orderRef: lastAudit.order_ref
        }
      : request.auditCursor;
    const nextAuditDue = (
      auditRows.length === 0
      && actionRows.length === request.limit
    );
    return {
      result,
      nextCursor,
      nextAuditDue,
      wrapped
    };
  });

  // V-04 narrow diagnostic (2026-11-27): read/audit visibility only.
  // Reports a missing hold separately from a present hold missing its wallet.
  // Keep this query separate from selectAuditRecoveryRows, which feeds
  // recoverTransaction. Both missing edges stay fail-closed.
  function diagnoseDanglingOrderHolds(diagnoseInput = {}) {
    return execute(() => {
      const value = assertPlainObject(diagnoseInput);
      assertExactDataFields(value, new Set(["limit"]), new Set());
      const limit = value.limit === undefined ? 100 : normalizeLimit(value.limit);
      const rows = db.prepare(`
        select o.order_ref, o.account_id, o.amount_units, o.payment_status,
               o.hold_ref, o.updated_at,
               h.hold_ref as joined_hold_ref
          from platform_coin_commerce_orders o
          left join platform_coin_holds h on h.hold_ref = o.hold_ref
          left join platform_coin_wallets w on w.wallet_ref = h.wallet_ref
         where o.payment_status in ('held', 'capture_pending', 'captured', 'capture_failed')
           and (h.hold_ref is null or w.wallet_ref is null)
         order by o.updated_at, o.order_ref
         limit ?
      `).all(limit);
      const unmigratedRows = rows.map((row) => ({
        orderRef: row.order_ref,
        accountId: row.account_id,
        amountUnits: row.amount_units,
        paymentStatus: row.payment_status,
        holdRef: row.hold_ref,
        ...(row.joined_hold_ref === null ? { holdMissing: true } : { walletMissing: true })
      }));
      logV04Diagnostic("order-holds", unmigratedRows.length);
      return {
        unmigratedCount: unmigratedRows.length,
        unmigratedRows
      };
    });
  }

  function recoverNonTerminalOrders(recoverInput) {
    return execute(() => {
      const value = assertPlainObject(recoverInput);
      const fields = new Set(["limit"]);
      assertExactDataFields(value, fields);
      if (planSwitchEnabled && planSwitchApplyDue) {
        try {
          planSwitchApplyDue(readDatabaseUtc(db));
        } catch (error) {
          if (
            typeof error?.code === "string"
            && (
              error.code.startsWith("SQLITE_BUSY")
              || error.code.startsWith("SQLITE_LOCKED")
            )
          ) {
            throw error;
          }
        }
      }
      const request = {
        limit: normalizeLimit(value.limit),
        auditCursor: recoveryAuditCursor,
        auditDue: recoveryAuditDue
      };
      const probed = recoveryProbeTransaction(request);
      if (probed.rows.length === 0) {
        recoveryAuditDue = false;
        return emptyRecoveryResult();
      }
      const recovered = recoverTransaction.immediate(request);
      recoveryAuditCursor = recovered.nextCursor;
      recoveryAuditDue = recovered.nextAuditDue;
      return recovered.result;
    });
  }

  function freshLeaseToken() {
    let token;
    try {
      token = randomBytes(32).toString("hex");
    } catch {
      throw commerceError("commerce_infrastructure_error");
    }
    if (!/^[0-9a-f]{64}$/.test(token)) {
      throw commerceError("commerce_infrastructure_error");
    }
    return token;
  }

  function selectClaimableCommand(occurredAt) {
    return db.prepare(`
      select c.*
        from platform_coin_commerce_fulfillment_commands c
        join platform_coin_commerce_orders o on o.order_ref = c.order_ref
       where o.payment_status = 'captured'
          and (
            c.status = 'pending'
            or (c.status = 'processing' and c.lease_until <= ?)
          )
          and not exists (
            select 1
              from platform_coin_commerce_fulfillment_commands predecessor
             where predecessor.account_id = c.account_id
               and predecessor.status in ('pending', 'processing')
               and (
                 predecessor.created_at < c.created_at
                 or (
                   predecessor.created_at = c.created_at
                   and predecessor.command_ref < c.command_ref
                 )
               )
          )
       order by
          case c.status when 'pending' then 0 else 1 end,
          coalesce(c.lease_until, c.updated_at),
         c.command_ref
       limit 1
    `).get(occurredAt);
  }

  // FROZEN cold-start probe (S1B-WIRE-8 literal fence-first): the
  // claimable-command scan runs in a deferred read transaction, outside
  // the write transaction, so the fence stays the write transaction's
  // first statement. Only emptiness is used by the caller; the write
  // transaction re-selects after the fence.
  const claimableCommandProbeTransaction = db.transaction(() => {
    const occurredAt = readDatabaseUtc(db);
    return selectClaimableCommand(occurredAt) ?? null;
  });

  const claimCommandTransaction = db.transaction((leaseMs) => {
    assertCommerceWritable();
    const occurredAt = readDatabaseUtc(db);
    const command = selectClaimableCommand(occurredAt);
    if (!command) return null;
    const { order, payload: commandPayload } = validateCommandAndReceipt(command);
    if (!isOrderAuthorityActionable(order, commandPayload)) {
      isolateCapturedOrder(order, occurredAt);
      return null;
    }
    const binding = readOrderHoldInvariant(order);
    if (!binding.valid || binding.hold.status !== "captured") {
      isolateCapturedOrder(order, occurredAt);
      return null;
    }
    if (
      command.attempt_count >= 2_147_483_647
      || command.lease_generation >= 2_147_483_647
    ) {
      const failed = db.prepare(`
        update platform_coin_commerce_fulfillment_commands
           set status = 'failed',
               lease_token = null,
               lease_until = null,
               safe_failure_code = 'fulfillment_attempt_limit',
               updated_at = ?
         where command_ref = ?
           and status = ?
           and lease_generation = ?
           and lease_token is ?
           and lease_until is ?
      `).run(
        occurredAt,
        command.command_ref,
        command.status,
        command.lease_generation,
        command.lease_token,
        command.lease_until
      );
      if (failed.changes !== 1) {
        throw commerceError("commerce_infrastructure_error");
      }
      appendOrderEvent({
        orderRef: command.order_ref,
        eventType: "fulfillment_failed",
        safeCode: "fulfillment_attempt_limit",
        actorType: "commerce_system",
        actorRef: "coin_commerce_fulfillment",
        occurredAt
      });
      return null;
    }
    const leaseToken = freshLeaseToken();
    const leaseUntil = addMilliseconds(occurredAt, leaseMs);
    const leaseGeneration = command.lease_generation + 1;
    const updated = db.prepare(`
      update platform_coin_commerce_fulfillment_commands
         set status = 'processing',
             attempt_count = ?,
             lease_generation = ?,
             lease_token = ?,
             lease_until = ?,
             safe_failure_code = null,
             updated_at = ?
       where command_ref = ?
         and status = ?
         and lease_generation = ?
         and lease_token is ?
         and lease_until is ?
    `).run(
      command.attempt_count + 1,
      leaseGeneration,
      leaseToken,
      leaseUntil,
      occurredAt,
      command.command_ref,
      command.status,
      command.lease_generation,
      command.lease_token,
      command.lease_until
    );
    if (updated.changes !== 1) {
      throw commerceError("commerce_busy");
    }
    const leased = db.prepare(`
      select * from platform_coin_commerce_fulfillment_commands
       where command_ref = ?
    `).get(command.command_ref);
    const { payload } = validateCommandAndReceipt(leased);
    return {
      commandRef: leased.command_ref,
      orderRef: leased.order_ref,
      accountId: leased.account_id,
      offerVersionRef: payload.offerVersionRef,
      delivery: payload.delivery,
      ...(authorityEnabled ? { authority: payload.authority } : {}),
      leaseGeneration,
      leaseToken
    };
  });

  function claimNextFulfillmentCommand(claimInput) {
    return execute(() => {
      const value = assertPlainObject(claimInput);
      const fields = new Set(["leaseMs"]);
      assertExactDataFields(value, fields);
      const leaseMs = normalizeInterval(value.leaseMs);
      if (claimableCommandProbeTransaction() === null) return null;
      return claimCommandTransaction.immediate(leaseMs);
    });
  }

  const completeCommandTransaction = db.transaction((request) => {
    assertCommerceWritable();
    const occurredAt = readDatabaseUtc(db);
    const command = db.prepare(`
      select * from platform_coin_commerce_fulfillment_commands
       where command_ref = ?
    `).get(request.commandRef);
    if (!command) {
      throw commerceError("commerce_fulfillment_lease_lost");
    }
    const validated = validateCommandAndReceipt(command);
    if (validated.order.payment_status === "captured") {
      const binding = readOrderHoldInvariant(validated.order);
      if (!binding.valid || binding.hold.status !== "captured") {
        isolateCapturedOrder(validated.order, occurredAt);
        return FULFILLMENT_LEASE_LOST;
      }
    }
    if (command.status === "delivered") {
      const receipt = validated.receipt;
      if (
        command.lease_generation === request.leaseGeneration
        && receipt?.effect_ref === request.effectRef
        && receipt.status === request.status
        && receipt.safe_code === null
      ) {
        return { status: "delivered" };
      }
      throw commerceError("commerce_fulfillment_lease_lost");
    }
    const updated = db.prepare(`
      update platform_coin_commerce_fulfillment_commands
         set status = 'delivered',
             lease_token = null,
             lease_until = null,
             safe_failure_code = null,
             updated_at = ?
       where command_ref = ?
         and status = 'processing'
         and lease_generation = ?
         and lease_token = ?
         and lease_until > ?
    `).run(
      occurredAt,
      request.commandRef,
      request.leaseGeneration,
      request.leaseToken,
      occurredAt
    );
    if (updated.changes !== 1) {
      throw commerceError("commerce_fulfillment_lease_lost");
    }
    db.prepare(`
      insert into platform_coin_commerce_fulfillment_receipts (
        receipt_ref, command_ref, effect_ref, status, safe_code, recorded_at
      ) values (?, ?, ?, 'delivered', null, ?)
    `).run(
      nextCommerceRef("fulfillment_receipt"),
      request.commandRef,
      request.effectRef,
      occurredAt
    );
    appendOrderEvent({
      orderRef: command.order_ref,
      eventType: "fulfillment_delivered",
      actorType: "commerce_system",
      actorRef: "coin_commerce_fulfillment",
      occurredAt
    });
    validateCommandAndReceipt(db.prepare(`
      select * from platform_coin_commerce_fulfillment_commands
       where command_ref = ?
    `).get(request.commandRef));
    return { status: "delivered" };
  });

  // Post-commit Ads outbox step for a delivered fulfillment command.
  // Runs only after completeCommandTransaction has committed; re-reads the
  // committed delivered state and records the outbox row through the safe
  // wrapper. Any failure here is measurement-only and must never change
  // the fulfillment result, so the whole step is failure-swallowing.
  function enqueueAdsForDeliveredCommand(commandRef) {
    try {
      const delivered = db.prepare(`
        select o.order_ref as order_ref,
               o.amount_units as amount_units,
               c.updated_at as delivered_at
          from platform_coin_commerce_fulfillment_commands c
          join platform_coin_commerce_orders o
            on o.order_ref = c.order_ref
         where c.command_ref = ? and c.status = 'delivered'
      `).get(commandRef);
      if (delivered) {
        safeEnqueueAdsConversion(db, {
          orderRef: delivered.order_ref,
          model: "legacy",
          valueUnits: delivered.amount_units,
          terminalAt: Date.parse(delivered.delivered_at)
        });
      }
    } catch {
      // Measurement only.
    }
  }

  function completeFulfillmentCommand(completeInput) {
    return execute(() => {
      const value = assertPlainObject(completeInput);
      const fields = new Set([
        "commandRef",
        "leaseGeneration",
        "leaseToken",
        "effectRef",
        "status"
      ]);
      assertExactDataFields(value, fields);
      if (
        value.status !== "delivered"
        || !Number.isSafeInteger(value.leaseGeneration)
        || value.leaseGeneration < 1
        || !/^[0-9a-f]{64}$/.test(value.leaseToken)
      ) {
        throw commerceError("commerce_invalid_fulfillment_result");
      }
      const result = completeCommandTransaction.immediate({
        commandRef: normalizeReference(value.commandRef),
        leaseGeneration: value.leaseGeneration,
        leaseToken: value.leaseToken,
        effectRef: normalizeReference(value.effectRef),
        status: "delivered"
      });
      if (result === FULFILLMENT_LEASE_LOST) {
        throw commerceError("commerce_fulfillment_lease_lost");
      }
      // The transaction has committed and the command is delivered (the
      // legacy terminal state; captured alone never enqueues). Record the
      // Ads outbox row now, outside the financial transaction.
      enqueueAdsForDeliveredCommand(normalizeReference(value.commandRef));
      return result;
    });
  }

  const FULFILLMENT_FAILURE_CODES = new Set([
    "fulfillment_handler_failed",
    "fulfillment_result_invalid",
    "fulfillment_handler_unavailable",
    "fulfillment_attempt_limit"
  ]);

  const failCommandTransaction = db.transaction((request) => {
    assertCommerceWritable();
    const occurredAt = readDatabaseUtc(db);
    const command = db.prepare(`
      select * from platform_coin_commerce_fulfillment_commands
       where command_ref = ?
    `).get(request.commandRef);
    if (!command) {
      throw commerceError("commerce_fulfillment_lease_lost");
    }
    const validated = validateCommandAndReceipt(command);
    if (validated.order.payment_status === "captured") {
      const binding = readOrderHoldInvariant(validated.order);
      if (!binding.valid || binding.hold.status !== "captured") {
        isolateCapturedOrder(validated.order, occurredAt);
        return FULFILLMENT_LEASE_LOST;
      }
    }
    const updated = db.prepare(`
      update platform_coin_commerce_fulfillment_commands
         set status = 'failed',
             lease_token = null,
             lease_until = null,
             safe_failure_code = ?,
             updated_at = ?
       where command_ref = ?
         and status = 'processing'
         and lease_generation = ?
         and lease_token = ?
         and lease_until > ?
    `).run(
      request.safeCode,
      occurredAt,
      request.commandRef,
      request.leaseGeneration,
      request.leaseToken,
      occurredAt
    );
    if (updated.changes !== 1) {
      throw commerceError("commerce_fulfillment_lease_lost");
    }
    appendOrderEvent({
      orderRef: command.order_ref,
      eventType: "fulfillment_failed",
      safeCode: request.safeCode,
      actorType: "commerce_system",
      actorRef: "coin_commerce_fulfillment",
      occurredAt
    });
    if (request.safeCode === "fulfillment_handler_unavailable") {
      markReconciliation(validated.order, occurredAt);
    }
    validateCommandAndReceipt(db.prepare(`
      select * from platform_coin_commerce_fulfillment_commands
       where command_ref = ?
    `).get(request.commandRef));
    return { status: "failed", safeCode: request.safeCode };
  });

  function failFulfillmentCommand(failInput) {
    return execute(() => {
      const value = assertPlainObject(failInput);
      const fields = new Set([
        "commandRef",
        "leaseGeneration",
        "leaseToken",
        "safeCode"
      ]);
      assertExactDataFields(value, fields);
      if (
        !Number.isSafeInteger(value.leaseGeneration)
        || value.leaseGeneration < 1
        || !/^[0-9a-f]{64}$/.test(value.leaseToken)
        || !FULFILLMENT_FAILURE_CODES.has(value.safeCode)
      ) {
        throw commerceError("commerce_invalid_fulfillment_result");
      }
      const result = failCommandTransaction.immediate({
        commandRef: normalizeReference(value.commandRef),
        leaseGeneration: value.leaseGeneration,
        leaseToken: value.leaseToken,
        safeCode: value.safeCode
      });
      if (result === FULFILLMENT_LEASE_LOST) {
        throw commerceError("commerce_fulfillment_lease_lost");
      }
      return result;
    });
  }

  // Read-only wake-time computation, shared by the fenced transaction and
  // the FROZEN probe below: every statement is a SELECT
  // (validateCommandAndReceipt / readOrderHoldInvariant are pure reads).
  function computeNextWakeAt() {
    const occurredAt = readDatabaseUtc(db);
    const candidates = [];
    for (const command of db.prepare(`
      select * from platform_coin_commerce_fulfillment_commands
    `).all()) {
      const { order } = validateCommandAndReceipt(command);
      if (
        command.status === "processing"
        && order.payment_status === "captured"
      ) {
        const binding = readOrderHoldInvariant(order);
        if (!binding.valid || binding.hold.status !== "captured") {
          candidates.push(occurredAt);
        }
      }
    }
    const held = db.prepare(`
      select min(cancel_until) from platform_coin_commerce_orders
       where payment_status = 'held'
    `).pluck().get();
    if (held !== null) candidates.push(held);
    const immediateOrder = db.prepare(`
      select 1 from platform_coin_commerce_orders o
       where o.payment_status in ('capture_pending', 'capture_failed')
          or (
            o.payment_status = 'captured'
            and not exists (
              select 1 from platform_coin_commerce_fulfillment_commands c
               where c.order_ref = o.order_ref
            )
          )
       limit 1
    `).get();
    if (immediateOrder) candidates.push(occurredAt);
    const pending = db.prepare(`
      select 1
        from platform_coin_commerce_fulfillment_commands c
        join platform_coin_commerce_orders o on o.order_ref = c.order_ref
       where o.payment_status = 'captured'
          and c.status = 'pending'
          and not exists (
            select 1
              from platform_coin_commerce_fulfillment_commands predecessor
             where predecessor.account_id = c.account_id
               and predecessor.status in ('pending', 'processing')
               and (
                 predecessor.created_at < c.created_at
                 or (
                   predecessor.created_at = c.created_at
                   and predecessor.command_ref < c.command_ref
                 )
               )
          )
       limit 1
    `).get();
    if (pending) candidates.push(occurredAt);
    const lease = db.prepare(`
      select min(c.lease_until)
        from platform_coin_commerce_fulfillment_commands c
        join platform_coin_commerce_orders o on o.order_ref = c.order_ref
       where o.payment_status = 'captured'
          and c.status = 'processing'
          and not exists (
            select 1
              from platform_coin_commerce_fulfillment_commands predecessor
             where predecessor.account_id = c.account_id
               and predecessor.status in ('pending', 'processing')
               and (
                 predecessor.created_at < c.created_at
                 or (
                   predecessor.created_at = c.created_at
                   and predecessor.command_ref < c.command_ref
                 )
               )
          )
    `).pluck().get();
    if (lease !== null) candidates.push(lease);
    if (candidates.length === 0) return null;
    for (const candidate of candidates) {
      if (
        typeof candidate !== "string"
        || Number.isNaN(Date.parse(candidate))
        || new Date(candidate).toISOString() !== candidate
      ) {
        throw commerceError("commerce_infrastructure_error");
      }
    }
    candidates.sort();
    return candidates[0];
  }

  const nextWakeTransaction = db.transaction(() => {
    assertCommerceWritable();
    return computeNextWakeAt();
  });

  // FROZEN cold-start probe (S1B-WIRE-8 literal fence-first): the same
  // read-only computation in a deferred read transaction, outside the
  // fenced transaction. nextWakeAt picks this probe when the writer
  // phase forbids writes; otherwise the fenced transaction runs exactly
  // as before. The phase read is the same read-only pattern as the
  // U-F11 J1 ads-flush gate; a missing authority record (legacy
  // database) takes the fenced path, which installs authority on first
  // use, and a malformed record throws here exactly as the fence would.
  const nextWakeReadTransaction = db.transaction(() => computeNextWakeAt());

  function nextWakeAt() {
    return execute(() => {
      const current = readWriterAuthority(db);
      if (current && current.phase !== WRITER_PHASES.BWH_ACTIVE) {
        return nextWakeReadTransaction();
      }
      return nextWakeTransaction.immediate();
    });
  }

  function validateStoredCommerceState() {
    for (const command of db.prepare(`
      select * from platform_coin_commerce_fulfillment_commands
    `).all()) {
      validateCommandAndReceipt(command);
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    let closeError;
    try {
      walletStore.close();
    } catch (error) {
      closeError = error;
    }
    try {
      ownedDatabase?.close();
    } catch (error) {
      closeError ??= error;
    }
    if (closeError) throw normalizeError(closeError);
  }

  try {
    validateStoredCommerceState();
  } catch (error) {
    try {
      walletStore.close();
      ownedDatabase?.close();
    } catch {
      // Keep the original closed validation result.
    }
    throw normalizeError(error);
  }

  const store = {
    walletStore,
    bootstrapPublishedOffers,
    publishOfferVersion,
    retireOfferVersion,
    listPublishedOffers,
    getPublishedOffer,
    createCheckoutQuote,
    confirmOrder,
    cancelOrder,
    getOrder,
    getDeliveredOrderBinding,
    verifyCapturedFulfillmentClaim,
    listOrders,
    claimDueCaptures,
    captureClaimedOrder,
    diagnoseDanglingOrderHolds,
    recoverNonTerminalOrders,
    claimNextFulfillmentCommand,
    completeFulfillmentCommand,
    failFulfillmentCommand,
    nextWakeAt,
    close
  };
  if (JSON.stringify(Reflect.ownKeys(store)) !== JSON.stringify(STORE_METHODS)) {
    throw commerceError("commerce_infrastructure_error");
  }
  INITIAL_CONFIRMATION_PARTICIPANTS.set(store, {
    database: db,
    participant: initialConfirmationParticipant,
    flushAdsRecoveryEnqueues,
    discardAdsRecoveryEnqueues,
    pendingAdsRecoveryEnqueueCount
  });
  return store;
}

export function createCoinCommerceInitialConfirmationParticipant(input) {
  const value = assertPlainObject(input);
  assertExactDataFields(value, new Set(["store", "database"]));
  const binding = INITIAL_CONFIRMATION_PARTICIPANTS.get(value.store);
  if (!binding || binding.database !== value.database) throw commerceError("invalid_store_contract");
  return binding.participant;
}

// Post-commit controls for the Ads recovery enqueues queued by the
// initial-confirmation participant. Exposed as a module-level factory
// (like the participant itself) rather than as store methods, so the
// store's pinned public shape does not change: the executor that drives
// the participant calls flush once its own transaction has committed,
// and discard when that transaction fails, passing the batch of order
// references that the transaction queued.
export function createCoinCommerceAdsRecoveryControls(input) {
  const value = assertPlainObject(input);
  assertExactDataFields(value, new Set(["store", "database"]));
  const binding = INITIAL_CONFIRMATION_PARTICIPANTS.get(value.store);
  if (!binding || binding.database !== value.database) throw commerceError("invalid_store_contract");
  return Object.freeze({
    flushAdsRecoveryEnqueues: binding.flushAdsRecoveryEnqueues,
    discardAdsRecoveryEnqueues: binding.discardAdsRecoveryEnqueues,
    pendingAdsRecoveryEnqueueCount: binding.pendingAdsRecoveryEnqueueCount
  });
}
