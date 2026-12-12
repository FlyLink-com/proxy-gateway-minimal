// Server-side (better-sqlite3) adapter for the coin commerce domain.
//
// Same business contract as the Worker D1 CommerceRepository
// (workers/control-plane/src/repositories/commerce-repository.mjs): same
// method names, same arguments, same camelCase row shapes. This side is
// synchronous (better-sqlite3 style); `await` works on both, so one
// contract suite runs against either backend.
//
// Differences from the D1 implementation, all by design:
// - Writes run in guardedTransaction: the assertWritable fence (the
//   BWH single-writer fence) is the first statement inside the same
//   BEGIN IMMEDIATE transaction as the business mutation, so a freeze
//   cannot land between the fence check and the write.
// - The digest/token columns are create_idempotency_key, event_dedupe_key
//   and lease_token here; create_idempotency_key_digest,
//   event_dedupe_key_digest and lease_token_hash on D1 (runbook
//   Appendix E). The row shapes still expose the D1 names as keys.

import { createHash } from "node:crypto";
import { guardedTransaction } from "../single-writer-authority.mjs";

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
  "create_idempotency_key, create_request_digest, quote_version, " +
  "expected_paid_coin_units, amount_minor, currency, currency_exponent, " +
  "quote_digest, adapter_key, payment_method, merchant_binding_ref, " +
  "status, latest_receipt_ref, wallet_operation_ref, wallet_lot_ref, " +
  "provider_order_ref, expires_at, created_at, updated_at";
const COMMAND_PROJECTION =
  "command_ref, order_ref, account_id, payload_json, status, " +
  "attempt_count, lease_generation, lease_token, lease_until, " +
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
    createIdempotencyKeyDigest: row.create_idempotency_key,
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
    leaseTokenHash: row.lease_token,
    leaseUntil: row.lease_until,
    safeFailureCode: row.safe_failure_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class CommerceRepository {
  constructor(database) {
    if (!database || typeof database.prepare !== "function") {
      throw new TypeError("CommerceRepository requires a better-sqlite3 database");
    }
    this.db = database;
  }

  findOrderByRef(orderRef) {
    const row = this.db
      .prepare(
        `SELECT ${ORDER_PROJECTION} FROM platform_coin_commerce_orders WHERE order_ref = ?`,
      )
      .get(orderRef);
    return row ? toOrder(row) : null;
  }

  findPaymentOrderByRef(paymentOrderRef) {
    const row = this.db
      .prepare(
        `SELECT ${PAYMENT_ORDER_PROJECTION} FROM platform_payment_orders WHERE payment_order_ref = ?`,
      )
      .get(paymentOrderRef);
    return row ? toPaymentOrder(row) : null;
  }

  findFulfillmentCommandByRef(commandRef) {
    const row = this.db
      .prepare(
        `SELECT ${COMMAND_PROJECTION} FROM platform_coin_commerce_fulfillment_commands WHERE command_ref = ?`,
      )
      .get(commandRef);
    return row ? toFulfillmentCommand(row) : null;
  }

  markOrderEntryReady({
    paymentOrderRef,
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
    const providerRequestRef = "provider_create:" + sha256Hex(JSON.stringify(paymentOrderRef)).slice(0, 48);
    guardedTransaction(this.db, undefined, () => {
      this.db
        .prepare(
          `INSERT INTO platform_payment_receipts(receipt_ref,payment_order_ref,
              attempt_ref,provider_request_ref,receipt_type,canonical_state,
              charge_certainty,provider_order_ref,provider_capture_ref,
              provider_event_ref,event_dedupe_key,merchant_scope_digest,
              payload_digest,next_action_type,next_action_expires_at,
              verification_result,amount_minor,currency,currency_exponent,
              expected_paid_coin_units,accepted_at)
            SELECT ?,?,?,?,'create','entry_ready','possibly_charged',?,
              NULL,NULL,NULL,NULL,NULL,NULL,NULL,'not_applicable',?,?,2,?,?
            WHERE (${guardSql})
              AND EXISTS(SELECT 1 FROM platform_payment_orders
                WHERE payment_order_ref=? AND status='created')`,
        )
        .run(
          receiptRef, paymentOrderRef, attemptRef, providerRequestRef,
          paymentOrderRef, amountMinor, currency,
          expectedPaidCoinUnits, acceptedAt, paymentOrderRef,
        );
      this.db
        .prepare(
          `UPDATE platform_payment_orders SET status='entry_ready',
            latest_receipt_ref=?,provider_order_ref=?,updated_at=?
          WHERE payment_order_ref=? AND status='created'`,
        )
        .run(receiptRef, paymentOrderRef, acceptedAt, paymentOrderRef);
    });
    return { receiptRef };
  }

  releaseCommandLease({ commandRef, leaseGeneration, leaseTokenHash }) {
    if (typeof commandRef !== "string" || commandRef.length === 0
      || !Number.isSafeInteger(leaseGeneration)
      || typeof leaseTokenHash !== "string" || leaseTokenHash.length === 0) {
      throw new TypeError("releaseCommandLease requires commandRef, leaseGeneration and leaseTokenHash");
    }
    guardedTransaction(this.db, undefined, () => {
      this.db
        .prepare(
          `UPDATE platform_coin_commerce_fulfillment_commands
            SET status='pending',lease_token=NULL,lease_until=NULL,
              safe_failure_code=NULL,updated_at=${CLOCK}
          WHERE command_ref=? AND status='processing' AND lease_generation=?
            AND lease_token=?`,
        )
        .run(commandRef, leaseGeneration, leaseTokenHash);
    });
  }

  failCommand({ commandRef, orderRef, leaseGeneration, leaseTokenHash, safeCode }) {
    if (typeof commandRef !== "string" || commandRef.length === 0
      || typeof orderRef !== "string" || orderRef.length === 0
      || !Number.isSafeInteger(leaseGeneration)
      || typeof leaseTokenHash !== "string" || leaseTokenHash.length === 0
      || typeof safeCode !== "string" || safeCode.length === 0) {
      throw new TypeError("failCommand requires commandRef, orderRef, leaseGeneration, leaseTokenHash and safeCode");
    }
    const eventRef = digestRef("event", commandRef + "\0failed\0" + leaseGeneration);
    guardedTransaction(this.db, undefined, () => {
      const at = this.db.prepare(`SELECT ${CLOCK} AS utc`).get().utc;
      this.db
        .prepare(
          `UPDATE platform_coin_commerce_fulfillment_commands
            SET status='failed',lease_token=NULL,lease_until=NULL,
              safe_failure_code=?,updated_at=?
          WHERE command_ref=? AND status='processing' AND lease_generation=?
            AND lease_token=?`,
        )
        .run(safeCode, at, commandRef, leaseGeneration, leaseTokenHash);
      this.db
        .prepare(
          `INSERT INTO platform_coin_commerce_order_events(event_ref,order_ref,event_type,safe_code,
              actor_type,actor_ref,occurred_at)
            SELECT ?,?,'fulfillment_failed',?,'commerce_system','coin_commerce_fulfillment',?
            WHERE EXISTS(SELECT 1 FROM platform_coin_commerce_fulfillment_commands
                WHERE command_ref=? AND status='failed' AND safe_failure_code=? AND updated_at=?)
              AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_order_events WHERE event_ref=?)`,
        )
        .run(eventRef, orderRef, safeCode, at, commandRef, safeCode, at, eventRef);
    });
  }
}
