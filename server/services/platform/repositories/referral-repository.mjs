// Server-side (better-sqlite3) adapter for the portal referral domain.
//
// Same business contract as the Worker D1 ReferralRepository
// (workers/control-plane/src/repositories/referral-repository.mjs): same
// method names, same arguments, same camelCase row shapes. This side is
// synchronous (better-sqlite3 style); `await` works on both, so one
// contract suite runs against either backend.
//
// Differences from the D1 implementation, all by design:
// - Writes run in guardedTransaction: the assertWritable fence (the
//   BWH single-writer fence) is the first statement inside the same
//   BEGIN IMMEDIATE transaction as the business mutation, so a freeze
//   cannot land between the fence check and the write.
// - No column renames: the referral tables have identical columns on
//   both backends.
// - buildAccrualStatements is a pure statement builder (see the D1
//   file): it returns descriptors { sql, args }[] and never touches
//   the database, so it is not fenced.

import { guardedTransaction } from "../single-writer-authority.mjs";

function toProfile(row) {
  return { code: row.code, status: row.status };
}

function toAccrual(row) {
  return {
    accountId: row.account_id,
    rewardUnits: row.reward_units,
    rewardLotRef: row.reward_lot_ref,
    confirmationAt: row.confirmation_at,
    riskApproved: row.risk_approved,
    refundedPaidUnits: row.refunded_paid_units,
    reversedUnits: row.reversed_units,
    status: row.status,
    updatedAt: row.updated_at,
  };
}

function toBinding(row) {
  return {
    accountId: row.account_id,
    referrerId: row.referrer_id,
    touchDigest: row.touch_digest,
    registeredAt: row.registered_at,
  };
}

function toCreditedOrder(row) {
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
    paidLotRef: row.paid_lot_ref,
  };
}

function toPolicy(row) {
  return {
    policyRef: row.policy_ref,
    version: row.version,
    effectiveAt: row.effective_at,
    policyJson: row.policy_json,
    digest: row.digest,
  };
}

function requireString(value, name) {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`ReferralRepository requires a non-empty string ${name}`);
  }
}

export class ReferralRepository {
  constructor(database) {
    if (!database || typeof database.prepare !== "function") {
      throw new TypeError("ReferralRepository requires a better-sqlite3 database");
    }
    this.db = database;
  }

  findProfileByAccount(accountId) {
    const row = this.db
      .prepare(
        "SELECT code, status FROM platform_referral_profiles WHERE account_id = ?",
      )
      .get(accountId);
    return row ? toProfile(row) : null;
  }

  createProfileIfAbsent({ accountId, code, now }) {
    requireString(accountId, "accountId");
    requireString(code, "code");
    requireString(now, "now");
    return guardedTransaction(this.db, undefined, () => {
      const result = this.db
        .prepare(
          `INSERT INTO platform_referral_profiles(account_id, code, status, created_at)
            SELECT ?, ?, 'active', ?
            WHERE EXISTS (SELECT 1 FROM platform_accounts
                           WHERE id = ? AND status = 'active')
              AND NOT EXISTS (SELECT 1 FROM platform_referral_profiles
                               WHERE account_id = ?)`,
        )
        .run(accountId, code, now, accountId, accountId);
      return Number(result.changes ?? 0);
    });
  }

  recordTouch({ tokenDigest, code, observedAt, expiresAt }) {
    for (const [value, name] of [
      [tokenDigest, "tokenDigest"], [code, "code"],
      [observedAt, "observedAt"], [expiresAt, "expiresAt"],
    ]) requireString(value, name);
    return guardedTransaction(this.db, undefined, () => {
      const result = this.db
        .prepare(
          `INSERT INTO platform_referral_touches
              (token_digest, referrer_id, observed_at, expires_at)
            SELECT ?, p.account_id, ?, ?
              FROM platform_referral_profiles p
              JOIN platform_accounts a ON a.id = p.account_id
            WHERE p.code = ? AND p.status = 'active' AND a.status = 'active'`,
        )
        .run(tokenDigest, observedAt, expiresAt, code);
      return Number(result.changes ?? 0);
    });
  }

  findAccrualByAccount(accountId) {
    const row = this.db
      .prepare(
        "SELECT * FROM platform_referral_accruals WHERE account_id = ?",
      )
      .get(accountId);
    return row ? toAccrual(row) : null;
  }

  findBindingByAccount(accountId) {
    const row = this.db
      .prepare(
        `SELECT * FROM platform_referral_bindings
          WHERE account_id = ? AND referrer_id IS NOT NULL`,
      )
      .get(accountId);
    return row ? toBinding(row) : null;
  }

  findFirstCreditedOrder(accountId) {
    const row = this.db
      .prepare(
        `SELECT o.*, l.lot_ref AS paid_lot_ref FROM platform_payment_orders o
          JOIN platform_coin_lots l ON l.lot_ref = o.wallet_lot_ref
          WHERE o.account_id=? AND o.status='credited'
          ORDER BY o.created_at ASC, o.payment_order_ref ASC LIMIT 1`,
      )
      .get(accountId);
    return row ? toCreditedOrder(row) : null;
  }

  findPolicyEffectiveAt(at) {
    requireString(at, "at");
    const row = this.db
      .prepare(
        `SELECT * FROM platform_referral_policies WHERE effective_at<=?
          ORDER BY effective_at DESC LIMIT 1`,
      )
      .get(at);
    return row ? toPolicy(row) : null;
  }

  // Same builder contract as the D1 implementation; the referral tables
  // have identical columns on both backends, so the SQL is identical.
  buildAccrualStatements({
    accountId,
    paidLotRef,
    paymentOrderRef,
    referrerId,
    paidUnits,
    creditedAt,
    policyJson,
    rewardUnits,
    rewardLotRef,
    confirmationAt,
    at,
    sourceRef,
    eventDigest,
  }) {
    for (const [value, name] of [
      [accountId, "accountId"], [paidLotRef, "paidLotRef"],
      [paymentOrderRef, "paymentOrderRef"], [referrerId, "referrerId"],
      [creditedAt, "creditedAt"], [policyJson, "policyJson"],
      [rewardLotRef, "rewardLotRef"], [confirmationAt, "confirmationAt"],
      [at, "at"], [sourceRef, "sourceRef"], [eventDigest, "eventDigest"],
    ]) requireString(value, name);
    if (!Number.isSafeInteger(paidUnits) || paidUnits <= 0) {
      throw new TypeError("buildAccrualStatements requires a positive integer paidUnits");
    }
    if (!Number.isSafeInteger(rewardUnits) || rewardUnits <= 0) {
      throw new TypeError("buildAccrualStatements requires a positive integer rewardUnits");
    }
    return {
      statements: [
        {
          sql: `INSERT INTO platform_referral_origins(account_id,lot_ref,payment_order_ref,
              referrer_id,paid_units,credited_at,policy_json,created_at)
            VALUES(?,?,?,?,?,?,?,?)`,
          args: [
            accountId, paidLotRef, paymentOrderRef, referrerId,
            paidUnits, creditedAt, policyJson, at,
          ],
        },
        {
          sql: `INSERT INTO platform_referral_accruals(account_id,reward_units,reward_lot_ref,
              confirmation_at,risk_approved,refunded_paid_units,reversed_units,status,updated_at)
            VALUES(?,?,?,?,0,0,0,'pending',?)`,
          args: [accountId, rewardUnits, rewardLotRef, confirmationAt, at],
        },
        {
          sql: `INSERT INTO platform_referral_events(event_ref,account_id,kind,digest,occurred_at)
            VALUES(?,?,'first_recharge',?,?)`,
          args: [sourceRef, accountId, eventDigest, at],
        },
      ],
    };
  }

  recordPolicyMissingAccrual({
    accountId,
    paidLotRef,
    paymentOrderRef,
    referrerId,
    paidUnits,
    creditedAt,
    at,
    guardSql,
    guardArgs,
  }) {
    for (const [value, name] of [
      [accountId, "accountId"], [paidLotRef, "paidLotRef"],
      [paymentOrderRef, "paymentOrderRef"], [referrerId, "referrerId"],
      [creditedAt, "creditedAt"], [at, "at"], [guardSql, "guardSql"],
    ]) requireString(value, name);
    if (!Number.isSafeInteger(paidUnits) || paidUnits <= 0) {
      throw new TypeError("recordPolicyMissingAccrual requires a positive integer paidUnits");
    }
    if (!Array.isArray(guardArgs)) {
      throw new TypeError("recordPolicyMissingAccrual requires guardArgs to be an array");
    }
    guardedTransaction(this.db, undefined, () => {
      this.db
        .prepare(
          `INSERT INTO platform_referral_origins(account_id,lot_ref,payment_order_ref,
              referrer_id,paid_units,credited_at,policy_json,created_at)
            SELECT ?,?,?,?,?,?,NULL,? WHERE (${guardSql})
              AND NOT EXISTS(SELECT 1 FROM platform_referral_accruals WHERE account_id=?)`,
        )
        .run(
          accountId, paidLotRef, paymentOrderRef, referrerId,
          paidUnits, creditedAt, at, ...guardArgs, accountId,
        );
      this.db
        .prepare(
          `INSERT INTO platform_referral_accruals(account_id,reward_units,reward_lot_ref,
              confirmation_at,risk_approved,refunded_paid_units,reversed_units,status,updated_at)
            VALUES(?,0,NULL,?,0,0,0,'policy_missing',?)`,
        )
        .run(accountId, at, at);
    });
  }
}
