// Asynchronous D1 repository for the portal referral domain.
//
// Owns platform_referral_profiles, platform_referral_bindings,
// platform_referral_touches, platform_referral_accruals,
// platform_referral_events, platform_referral_origins and
// platform_referral_policies. All access uses prepared statements with
// bound parameters.
//
// Two method shapes (see shared/domain/dal/repository-contracts.mjs):
// executing methods, plus buildAccrualStatements, a statement builder.
// The first-recharge reward writes (origin + accrual + event) always
// compose with the wallet credit descriptors into ONE atomic batch, so
// the builder returns plain descriptors { sql, args }[] and the caller
// executes them. The builder is pure: it touches no database and takes
// no handle. Where a statement carries a guard, the caller supplies
// the complete guard expression (guardSql/guardArgs, isolation marker
// included) — this repository never evaluates gates itself.
//
// Contract row shapes use the D1 column names converted to camelCase.
// The referral tables have identical columns on both backends.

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
  constructor(db) {
    if (!db || typeof db.prepare !== "function") {
      throw new TypeError("ReferralRepository requires a D1Database binding");
    }
    this.db = db;
  }

  async findProfileByAccount(accountId) {
    const row = await this.db
      .prepare(
        "SELECT code, status FROM platform_referral_profiles WHERE account_id = ?",
      )
      .bind(accountId)
      .first();
    return row ? toProfile(row) : null;
  }

  // Create the account's referral profile exactly once: the INSERT
  // only lands for an active account with no profile yet. Returns the
  // number of rows created (0 when the profile already exists).
  async createProfileIfAbsent({ accountId, code, now }) {
    requireString(accountId, "accountId");
    requireString(code, "code");
    requireString(now, "now");
    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO platform_referral_profiles(account_id, code, status, created_at)
            SELECT ?, ?, 'active', ?
            WHERE EXISTS (SELECT 1 FROM platform_accounts
                           WHERE id = ? AND status = 'active')
              AND NOT EXISTS (SELECT 1 FROM platform_referral_profiles
                               WHERE account_id = ?)`,
        )
        .bind(accountId, code, now, accountId, accountId),
    ]);
    return Number(results?.[0]?.meta?.changes ?? 0);
  }

  // Capture one referral touch (digest only) for a valid active code
  // on an active account. Returns the number of rows created (0 when
  // the code is unknown, disabled, or the account is not active).
  async recordTouch({ tokenDigest, code, observedAt, expiresAt }) {
    for (const [value, name] of [
      [tokenDigest, "tokenDigest"], [code, "code"],
      [observedAt, "observedAt"], [expiresAt, "expiresAt"],
    ]) requireString(value, name);
    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO platform_referral_touches
              (token_digest, referrer_id, observed_at, expires_at)
            SELECT ?, p.account_id, ?, ?
              FROM platform_referral_profiles p
              JOIN platform_accounts a ON a.id = p.account_id
            WHERE p.code = ? AND p.status = 'active' AND a.status = 'active'`,
        )
        .bind(tokenDigest, observedAt, expiresAt, code),
    ]);
    return Number(results?.[0]?.meta?.changes ?? 0);
  }

  async findAccrualByAccount(accountId) {
    const row = await this.db
      .prepare(
        "SELECT * FROM platform_referral_accruals WHERE account_id = ?",
      )
      .bind(accountId)
      .first();
    return row ? toAccrual(row) : null;
  }

  async findBindingByAccount(accountId) {
    const row = await this.db
      .prepare(
        `SELECT * FROM platform_referral_bindings
          WHERE account_id = ? AND referrer_id IS NOT NULL`,
      )
      .bind(accountId)
      .first();
    return row ? toBinding(row) : null;
  }

  // The account's first credited payment order (oldest first), joined
  // to the lot it credited. Returns null when nothing is credited yet.
  async findFirstCreditedOrder(accountId) {
    const row = await this.db
      .prepare(
        `SELECT o.*, l.lot_ref AS paid_lot_ref FROM platform_payment_orders o
          JOIN platform_coin_lots l ON l.lot_ref = o.wallet_lot_ref
          WHERE o.account_id=? AND o.status='credited'
          ORDER BY o.created_at ASC, o.payment_order_ref ASC LIMIT 1`,
      )
      .bind(accountId)
      .first();
    return row ? toCreditedOrder(row) : null;
  }

  // The referral policy in effect at the given time (latest
  // effective_at at or before it). Returns null when no policy exists.
  async findPolicyEffectiveAt(at) {
    requireString(at, "at");
    const row = await this.db
      .prepare(
        `SELECT * FROM platform_referral_policies WHERE effective_at<=?
          ORDER BY effective_at DESC LIMIT 1`,
      )
      .bind(at)
      .first();
    return row ? toPolicy(row) : null;
  }

  // First-recharge reward writes (origin + pending accrual + event)
  // as descriptors for the caller's single atomic batch, composed with
  // the wallet credit descriptors. The caller executes them; the
  // accrual is pending until its confirmation time.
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

  // First recharge with no policy in effect: record the origin and a
  // policy_missing accrual (zero reward) so the miss is visible and
  // the recharge is never re-accrued. One batch.
  async recordPolicyMissingAccrual({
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
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO platform_referral_origins(account_id,lot_ref,payment_order_ref,
              referrer_id,paid_units,credited_at,policy_json,created_at)
            SELECT ?,?,?,?,?,?,NULL,? WHERE (${guardSql})
              AND NOT EXISTS(SELECT 1 FROM platform_referral_accruals WHERE account_id=?)`,
        )
        .bind(
          accountId, paidLotRef, paymentOrderRef, referrerId,
          paidUnits, creditedAt, at, ...guardArgs, accountId,
        ),
      this.db
        .prepare(
          `INSERT INTO platform_referral_accruals(account_id,reward_units,reward_lot_ref,
              confirmation_at,risk_approved,refunded_paid_units,reversed_units,status,updated_at)
            VALUES(?,0,NULL,?,0,0,0,'policy_missing',?)`,
        )
        .bind(accountId, at, at),
    ]);
  }
}
