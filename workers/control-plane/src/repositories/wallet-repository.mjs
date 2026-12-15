// Asynchronous D1 repository for the coin wallet domain.
//
// Owns platform_coin_wallets, platform_coin_lots,
// platform_coin_ledger_entries, platform_coin_holds,
// platform_coin_hold_allocations, platform_coin_operation_receipts and
// platform_coin_credit_origins. All access uses prepared statements with
// bound parameters.
//
// Two method shapes (see shared/domain/dal/repository-contracts.mjs):
// executing reads, plus buildCreditStatements, a statement builder. A
// credit is always batched together with caller-specific statements
// (referral accrual, payment receipt, refund reversal), so the builder
// returns plain descriptors { sql, args }[] and the caller executes them
// in its own single atomic batch. The builder is pure: it touches no
// database and takes no handle. The caller supplies the complete guard
// expression (guardSql/guardArgs, isolation marker included); this
// repository never evaluates gates or markers itself.
//
// Contract row shapes use the D1 column names converted to camelCase
// (idempotencyKeyDigest, ...). The Server SQLite adapter maps its own
// renamed columns (idempotency_key) to the same keys.

const WALLET_PROJECTION =
  "wallet_ref, account_id, status, version, created_at, updated_at";
const LOT_PROJECTION =
  "lot_ref, wallet_ref, coin_type, credit_origin_ref, issued_units, " +
  "pending_units, available_units, held_units, consumed_units, " +
  "reversed_units, expired_units, source_type, source_ref, policy_ref, " +
  "policy_version, expires_at, created_at, updated_at";
const RECEIPT_PROJECTION =
  "operation_ref, wallet_ref, actor_scope, operation_type, " +
  "idempotency_key_digest, request_digest, status, " +
  "previous_wallet_version, resulting_wallet_version, " +
  "resulting_wallet_status, result_ref, safe_result_code, created_at, " +
  "completed_at";

const ref = (prefix) => prefix + "_" + crypto.randomUUID().replaceAll("-", "");

function toWallet(row) {
  return {
    walletRef: row.wallet_ref,
    accountId: row.account_id,
    status: row.status,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toLot(row) {
  return {
    lotRef: row.lot_ref,
    walletRef: row.wallet_ref,
    coinType: row.coin_type,
    creditOriginRef: row.credit_origin_ref,
    issuedUnits: row.issued_units,
    pendingUnits: row.pending_units,
    availableUnits: row.available_units,
    heldUnits: row.held_units,
    consumedUnits: row.consumed_units,
    reversedUnits: row.reversed_units,
    expiredUnits: row.expired_units,
    sourceType: row.source_type,
    sourceRef: row.source_ref,
    policyRef: row.policy_ref,
    policyVersion: row.policy_version,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toOperationReceipt(row) {
  return {
    operationRef: row.operation_ref,
    walletRef: row.wallet_ref,
    actorScope: row.actor_scope,
    operationType: row.operation_type,
    idempotencyKeyDigest: row.idempotency_key_digest,
    requestDigest: row.request_digest,
    status: row.status,
    previousWalletVersion: row.previous_wallet_version,
    resultingWalletVersion: row.resulting_wallet_version,
    resultingWalletStatus: row.resulting_wallet_status,
    resultRef: row.result_ref,
    safeResultCode: row.safe_result_code,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

function requireString(value, name) {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`buildCreditStatements requires a non-empty string ${name}`);
  }
}

export class WalletRepository {
  constructor(db) {
    if (!db || typeof db.prepare !== "function") {
      throw new TypeError("WalletRepository requires a D1Database binding");
    }
    this.db = db;
  }

  async findWalletByAccount(accountId) {
    const row = await this.db
      .prepare(
        `SELECT ${WALLET_PROJECTION} FROM platform_coin_wallets WHERE account_id = ?`,
      )
      .bind(accountId)
      .first();
    return row ? toWallet(row) : null;
  }

  async findLotByRef(lotRef) {
    const row = await this.db
      .prepare(`SELECT ${LOT_PROJECTION} FROM platform_coin_lots WHERE lot_ref = ?`)
      .bind(lotRef)
      .first();
    return row ? toLot(row) : null;
  }

  async findOperationReceiptByRef(operationRef) {
    const row = await this.db
      .prepare(
        `SELECT ${RECEIPT_PROJECTION} FROM platform_coin_operation_receipts WHERE operation_ref = ?`,
      )
      .bind(operationRef)
      .first();
    return row ? toOperationReceipt(row) : null;
  }

  // Credit a new lot: operation receipt + credit origin + lot + ledger
  // entry + wallet version bump + receipt completion, as descriptors for
  // the caller's single atomic batch. The receipt INSERT carries the
  // guard: when it does not hold, request_digest lands NULL and the
  // NOT NULL constraint aborts the whole batch (same shape as the
  // checkout confirm flow). Returns { operationRef, lotRef, statements }.
  //
  // params: { wallet, coinType, amountUnits, availability,
  //   sourceType, sourceRef, sourceDigest, policyRef, policyVersion,
  //   actorScope, operationType, idempotencyDigest, requestDigest,
  //   actorType, actorRef, guardSql, guardArgs, at }
  //   wallet: { wallet_ref, version }; availability: "pending" | "available".
  buildCreditStatements({
    wallet,
    coinType,
    amountUnits,
    availability,
    sourceType,
    sourceRef,
    sourceDigest,
    policyRef = null,
    policyVersion = null,
    expiresAt = null,
    actorScope,
    operationType,
    idempotencyDigest,
    requestDigest,
    actorType,
    actorRef,
    guardSql,
    guardArgs,
    at,
  }) {
    if (!wallet || typeof wallet.wallet_ref !== "string"
      || !Number.isSafeInteger(wallet.version) || wallet.version < 0) {
      throw new TypeError("buildCreditStatements requires a wallet with wallet_ref and integer version");
    }
    if (!Number.isSafeInteger(amountUnits) || amountUnits <= 0) {
      throw new TypeError("buildCreditStatements requires a positive integer amountUnits");
    }
    if (availability !== "pending" && availability !== "available") {
      throw new TypeError("buildCreditStatements requires availability 'pending' or 'available'");
    }
    for (const [value, name] of [
      [coinType, "coinType"], [sourceType, "sourceType"], [sourceRef, "sourceRef"],
      [sourceDigest, "sourceDigest"], [actorScope, "actorScope"],
      [operationType, "operationType"], [idempotencyDigest, "idempotencyDigest"],
      [requestDigest, "requestDigest"], [actorType, "actorType"],
      [actorRef, "actorRef"], [guardSql, "guardSql"], [at, "at"],
    ]) requireString(value, name);
    if (!Array.isArray(guardArgs)) {
      throw new TypeError("buildCreditStatements requires guardArgs to be an array");
    }
    if (policyRef !== null && typeof policyRef !== "string") {
      throw new TypeError("buildCreditStatements requires policyRef to be a string or null");
    }
    if (policyVersion !== null && !Number.isSafeInteger(policyVersion)) {
      throw new TypeError("buildCreditStatements requires policyVersion to be an integer or null");
    }
    // Lot expiry (giftcard batch 2): only bonus_coins lots may carry
    // one (the table CHECK enforces the same rule); default null
    // keeps every existing caller byte-identical in effect.
    if (expiresAt !== null && (typeof expiresAt !== "string" || expiresAt.length === 0)) {
      throw new TypeError("buildCreditStatements requires expiresAt to be a string or null");
    }
    if (expiresAt !== null && coinType !== "bonus_coins") {
      throw new TypeError("buildCreditStatements expiresAt is only valid for bonus_coins lots");
    }

    const operationRef = ref("walletop");
    const lotRef = ref("lot");
    const originRef = ref("origin");
    const pending = availability === "pending" ? amountUnits : 0;
    const available = availability === "pending" ? 0 : amountUnits;
    return {
      operationRef,
      lotRef,
      statements: [
        {
          sql: `INSERT INTO platform_coin_operation_receipts(operation_ref,wallet_ref,actor_scope,
              operation_type,idempotency_key_digest,request_digest,status,created_at)
            SELECT ?,?,?,?,?,CASE WHEN (${guardSql})
              AND EXISTS(SELECT 1 FROM platform_coin_wallets
                WHERE wallet_ref=? AND status='active' AND version=?)
              THEN ? ELSE NULL END,'started',?`,
          args: [
            operationRef, wallet.wallet_ref, actorScope, operationType,
            idempotencyDigest, ...guardArgs, wallet.wallet_ref,
            wallet.version, requestDigest, at,
          ],
        },
        {
          sql: `INSERT INTO platform_coin_credit_origins(credit_origin_ref,wallet_ref,coin_type,
              source_type,source_ref,source_digest,operation_ref,lot_ref,created_at)
            VALUES(?,?,?,?,?,?,?,?,?)`,
          args: [
            originRef, wallet.wallet_ref, coinType, sourceType, sourceRef,
            sourceDigest, operationRef, lotRef, at,
          ],
        },
        {
          sql: `INSERT INTO platform_coin_lots(lot_ref,wallet_ref,coin_type,credit_origin_ref,
              issued_units,pending_units,available_units,held_units,consumed_units,
              reversed_units,expired_units,source_type,source_ref,policy_ref,policy_version,
              expires_at,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,0,0,0,0,?,?,?,?,?,?,?)`,
          args: [
            lotRef, wallet.wallet_ref, coinType, originRef, amountUnits,
            pending, available, sourceType, sourceRef, policyRef,
            policyVersion, expiresAt, at, at,
          ],
        },
        {
          sql: `INSERT INTO platform_coin_ledger_entries(entry_ref,operation_ref,wallet_ref,lot_ref,
              operation,amount_units,hold_ref,order_ref,source_type,source_ref,actor_type,actor_ref,
              previous_wallet_version,resulting_wallet_version,resulting_wallet_status,occurred_at)
            VALUES(?,?,?,?, 'credit',?,NULL,NULL,?,?,?,?,?,?,'active',?)`,
          args: [
            ref("ledger"), operationRef, wallet.wallet_ref, lotRef,
            amountUnits, sourceType, sourceRef, actorType, actorRef,
            wallet.version, wallet.version + 1, at,
          ],
        },
        {
          sql: "UPDATE platform_coin_wallets SET version=?,updated_at=? WHERE wallet_ref=?",
          args: [wallet.version + 1, at, wallet.wallet_ref],
        },
        {
          sql: `UPDATE platform_coin_operation_receipts SET status='succeeded',
              previous_wallet_version=?,resulting_wallet_version=?,
              resulting_wallet_status='active',result_ref=?,safe_result_code='credited',
              completed_at=? WHERE operation_ref=?`,
          args: [wallet.version, wallet.version + 1, lotRef, at, operationRef],
        },
      ],
    };
  }
}
