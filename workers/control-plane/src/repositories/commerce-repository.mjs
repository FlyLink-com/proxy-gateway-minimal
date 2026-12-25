// Asynchronous D1 repository for the coin commerce domain.
//
// Owns platform_coin_commerce_orders, platform_coin_commerce_quotes,
// platform_coin_commerce_order_events,
// platform_coin_commerce_operation_receipts,
// platform_coin_commerce_fulfillment_commands,
// platform_coin_commerce_fulfillment_receipts, platform_payment_orders
// and platform_payment_receipts. All access uses prepared statements
// with bound parameters.
//
// Executing methods only (see shared/domain/dal/repository-contracts.mjs):
// each write runs as one atomic D1 batch on the handle this repository
// was constructed with. Callers pass an epoch-fenced handle when the
// write must be gated; the caller also supplies the complete guard
// expression (guardSql/guardArgs, isolation marker included) where a
// statement carries one — this repository never evaluates gates itself.
//
// Contract row shapes use the D1 column names converted to camelCase.
// The Server SQLite adapter maps its renamed columns
// (create_idempotency_key, event_dedupe_key, lease_token) to the same
// keys.

import { createHash } from "node:crypto";

const CLOCK = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const ref = (prefix) => prefix + "_" + crypto.randomUUID().replaceAll("-", "");
const sha256Hex = (value) => createHash("sha256").update(value, "utf8").digest("hex");
const digestRef = (prefix, value) => prefix + "_" + sha256Hex(value).slice(0, 32);

const ORDER_PROJECTION =
  "order_ref, account_id, quote_ref, offer_version_ref, hold_ref, " +
  "amount_units, offer_snapshot_json, allocation_snapshot_json, " +
  "payment_status, cancel_until, created_at, updated_at";
const PAYMENT_ORDER_PROJECTION =
  "payment_order_ref, account_id, offer_ref, " +
  "create_idempotency_key_digest, create_request_digest, quote_version, " +
  "expected_paid_coin_units, amount_minor, currency, currency_exponent, " +
  "quote_digest, adapter_key, payment_method, merchant_binding_ref, " +
  "status, latest_receipt_ref, wallet_operation_ref, wallet_lot_ref, " +
  "provider_order_ref, expires_at, created_at, updated_at";
const COMMAND_PROJECTION =
  "command_ref, order_ref, account_id, payload_json, status, " +
  "attempt_count, lease_generation, lease_token_hash, lease_until, " +
  "safe_failure_code, created_at, updated_at";

function toOrder(row) {
  return {
    orderRef: row.order_ref,
    accountId: row.account_id,
    quoteRef: row.quote_ref,
    offerVersionRef: row.offer_version_ref,
    holdRef: row.hold_ref,
    amountUnits: row.amount_units,
    offerSnapshotJson: row.offer_snapshot_json,
    allocationSnapshotJson: row.allocation_snapshot_json,
    paymentStatus: row.payment_status,
    cancelUntil: row.cancel_until,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toPaymentOrder(row) {
  return {
    paymentOrderRef: row.payment_order_ref,
    accountId: row.account_id,
    offerRef: row.offer_ref,
    createIdempotencyKeyDigest: row.create_idempotency_key_digest,
    createRequestDigest: row.create_request_digest,
    quoteVersion: Number(row.quote_version),
    expectedPaidCoinUnits: Number(row.expected_paid_coin_units),
    amountMinor: Number(row.amount_minor),
    currency: row.currency,
    currencyExponent: Number(row.currency_exponent),
    quoteDigest: row.quote_digest,
    adapterKey: row.adapter_key,
    paymentMethod: row.payment_method,
    merchantBindingRef: row.merchant_binding_ref,
    status: row.status,
    latestReceiptRef: row.latest_receipt_ref,
    walletOperationRef: row.wallet_operation_ref,
    walletLotRef: row.wallet_lot_ref,
    providerOrderRef: row.provider_order_ref,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toFulfillmentCommand(row) {
  return {
    commandRef: row.command_ref,
    orderRef: row.order_ref,
    accountId: row.account_id,
    payloadJson: row.payload_json,
    status: row.status,
    attemptCount: row.attempt_count,
    leaseGeneration: row.lease_generation,
    leaseTokenHash: row.lease_token_hash,
    leaseUntil: row.lease_until,
    safeFailureCode: row.safe_failure_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class CommerceRepository {
  constructor(db) {
    if (!db || typeof db.prepare !== "function") {
      throw new TypeError("CommerceRepository requires a D1Database binding");
    }
    this.db = db;
  }

  async findOrderByRef(orderRef) {
    const row = await this.db
      .prepare(
        `SELECT ${ORDER_PROJECTION} FROM platform_coin_commerce_orders WHERE order_ref = ?`,
      )
      .bind(orderRef)
      .first();
    return row ? toOrder(row) : null;
  }

  async findPaymentOrderByRef(paymentOrderRef) {
    const row = await this.db
      .prepare(
        `SELECT ${PAYMENT_ORDER_PROJECTION} FROM platform_payment_orders WHERE payment_order_ref = ?`,
      )
      .bind(paymentOrderRef)
      .first();
    return row ? toPaymentOrder(row) : null;
  }

  async findFulfillmentCommandByRef(commandRef) {
    const row = await this.db
      .prepare(
        `SELECT ${COMMAND_PROJECTION} FROM platform_coin_commerce_fulfillment_commands WHERE command_ref = ?`,
      )
      .bind(commandRef)
      .first();
    return row ? toFulfillmentCommand(row) : null;
  }

  // Record the provider entry for a 'created' payment order and move it
  // to entry_ready with its create receipt, one batch. The receipt's
  // next_action trio stays NULL (the entry URL is transient and never
  // stored; the receipts CHECK requires type/url/expires all-null or
  // all-set). Returns { receiptRef }; the caller re-reads the order and
  // fails closed unless it is entry_ready.
  async markOrderEntryReady({
    paymentOrderRef,
    providerOrderRef = paymentOrderRef,
    amountMinor,
    currency,
    expectedPaidCoinUnits,
    acceptedAt,
    guardSql,
    guardArgs,
  }) {
    if (typeof paymentOrderRef !== "string" || paymentOrderRef.length === 0) {
      throw new TypeError("markOrderEntryReady requires a paymentOrderRef");
    }
    // The provider ref is the mch_order_no the entry was obtained
    // under: the internal ref on first create, a suffixed recovery
    // ref after a failed first attempt. It is stored verbatim so
    // the callback/query identity check matches exactly.
    if (typeof providerOrderRef !== "string"
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(providerOrderRef)) {
      throw new TypeError("markOrderEntryReady requires a providerOrderRef");
    }
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0
      || !Number.isSafeInteger(expectedPaidCoinUnits) || expectedPaidCoinUnits <= 0) {
      throw new TypeError("markOrderEntryReady requires positive integer amounts");
    }
    if (typeof currency !== "string" || currency.length !== 3) {
      throw new TypeError("markOrderEntryReady requires a 3-letter currency");
    }
    if (typeof acceptedAt !== "string" || typeof guardSql !== "string"
      || !Array.isArray(guardArgs)) {
      throw new TypeError("markOrderEntryReady requires acceptedAt, guardSql and guardArgs");
    }
    const receiptRef = ref("payreceipt");
    const attemptRef = "attempt_create:" + sha256Hex(JSON.stringify(paymentOrderRef)).slice(0, 48);
    const providerRequestRef = "provider_create:" + sha256Hex(JSON.stringify(providerOrderRef)).slice(0, 48);
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO platform_payment_receipts(receipt_ref,payment_order_ref,
              attempt_ref,provider_request_ref,receipt_type,canonical_state,
              charge_certainty,provider_order_ref,provider_capture_ref,
              provider_event_ref,event_dedupe_key_digest,merchant_scope_digest,
              payload_digest,next_action_type,next_action_expires_at,
              verification_result,amount_minor,currency,currency_exponent,
              expected_paid_coin_units,accepted_at)
            SELECT ?,?,?,?,'create','entry_ready','possibly_charged',?,
              NULL,NULL,NULL,NULL,NULL,NULL,NULL,'not_applicable',?,?,2,?,?
            WHERE (${guardSql})
              AND EXISTS(SELECT 1 FROM platform_payment_orders
                WHERE payment_order_ref=? AND status='created')`,
        )
        .bind(
          receiptRef, paymentOrderRef, attemptRef, providerRequestRef,
          providerOrderRef, amountMinor, currency,
          expectedPaidCoinUnits, acceptedAt, paymentOrderRef,
        ),
      this.db
        .prepare(
          `UPDATE platform_payment_orders SET status='entry_ready',
            latest_receipt_ref=?,provider_order_ref=?,updated_at=?
          WHERE payment_order_ref=? AND status='created'`,
        )
        .bind(receiptRef, providerOrderRef, acceptedAt, paymentOrderRef),
    ]);
    return { receiptRef };
  }

  // Release a claimed fulfillment command back to pending (lease lost
  // or notifier pending). One UPDATE under the lease compare-and-swap.
  async releaseCommandLease({ commandRef, leaseGeneration, leaseTokenHash }) {
    if (typeof commandRef !== "string" || commandRef.length === 0
      || !Number.isSafeInteger(leaseGeneration)
      || typeof leaseTokenHash !== "string" || leaseTokenHash.length === 0) {
      throw new TypeError("releaseCommandLease requires commandRef, leaseGeneration and leaseTokenHash");
    }
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE platform_coin_commerce_fulfillment_commands
            SET status='pending',lease_token_hash=NULL,lease_until=NULL,
              safe_failure_code=NULL,updated_at=${CLOCK}
          WHERE command_ref=? AND status='processing' AND lease_generation=?
            AND lease_token_hash=?`,
        )
        .bind(commandRef, leaseGeneration, leaseTokenHash),
    ]);
  }

  // Mark a claimed fulfillment command failed and record the failure
  // order event, one batch. The event ref is deterministic in
  // (commandRef, leaseGeneration) so a retried failure cannot duplicate
  // the event.
  async failCommand({ commandRef, orderRef, leaseGeneration, leaseTokenHash, safeCode }) {
    if (typeof commandRef !== "string" || commandRef.length === 0
      || typeof orderRef !== "string" || orderRef.length === 0
      || !Number.isSafeInteger(leaseGeneration)
      || typeof leaseTokenHash !== "string" || leaseTokenHash.length === 0
      || typeof safeCode !== "string" || safeCode.length === 0) {
      throw new TypeError("failCommand requires commandRef, orderRef, leaseGeneration, leaseTokenHash and safeCode");
    }
    const at = (await this.db.prepare(`SELECT ${CLOCK} AS utc`).first()).utc;
    const eventRef = digestRef("event", commandRef + "\0failed\0" + leaseGeneration);
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE platform_coin_commerce_fulfillment_commands
            SET status='failed',lease_token_hash=NULL,lease_until=NULL,
              safe_failure_code=?,updated_at=?
          WHERE command_ref=? AND status='processing' AND lease_generation=?
            AND lease_token_hash=?`,
        )
        .bind(safeCode, at, commandRef, leaseGeneration, leaseTokenHash),
      this.db
        .prepare(
          `INSERT INTO platform_coin_commerce_order_events(event_ref,order_ref,event_type,safe_code,
              actor_type,actor_ref,occurred_at)
            SELECT ?,?,'fulfillment_failed',?,'commerce_system','coin_commerce_fulfillment',?
            WHERE EXISTS(SELECT 1 FROM platform_coin_commerce_fulfillment_commands
                WHERE command_ref=? AND status='failed' AND safe_failure_code=? AND updated_at=?)
              AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_order_events WHERE event_ref=?)`,
        )
        .bind(eventRef, orderRef, safeCode, at, commandRef, safeCode, at, eventRef),
    ]);
  }
}
