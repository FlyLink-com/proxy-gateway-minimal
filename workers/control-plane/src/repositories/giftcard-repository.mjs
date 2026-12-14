// Asynchronous D1 repository for the Admin giftcard domain (batch 1:
// migration 0021 + this repository; routes, capabilities, write gate
// and fulfillment executors are batch 2).
//
// Owns platform_giftcards, platform_giftcard_codes,
// platform_giftcard_redemptions, platform_giftcard_events and
// platform_giftcard_rate_limits. All access uses prepared statements
// with bound parameters. Executing methods only, same shape as the
// subscription repository: each write runs as one atomic D1 batch on
// the handle this repository was constructed with, and where a
// statement carries a guard the caller supplies the complete guard
// expression (guardSql/guardArgs, isolation marker included) — this
// repository never evaluates gates itself.
//
// Ruled semantics (Yi 2026-12-12, C1-C6 "all as recommended"):
// - C1 subscription cards queue behind existing entitlements
//   (spec.activation = 'queued'); fulfillment itself is batch 2b.
// - C2 node_id is explicit on the batch (Admin picks at creation,
//   UI preselects the autoIssuance node); required for subscription
//   batches, forbidden for coins batches.
// - C3 audience (both kinds since migration 0022) compares account
//   created_at with the batch claim_start_at: 'registered' =
//   created before the window opens, 'unregistered' = created
//   at/after it opens, 'all' = either. Admin UI labels map
//   new=unregistered, old=registered, all=all.
// - C4 plaintext codes never reach this layer: callers pass only the
//   SHA-256 digest and a short prefix; insertCodes rejects any object
//   carrying a plaintext-looking field.
// - C5 coins consumption detail is read from the existing wallet lot
//   consumed_units by later batches; nothing wallet-shaped here.
// - Batch status expired/exhausted are derived lazily at read time
//   (see deriveGiftcardStatus); stored transitions written here are
//   only draft -> active and -> revoked. Claim correctness never
//   depends on the derived status: createClaimIntent re-checks the
//   stored status, claim window, code state and audience in one CAS.

import {
  giftcardThemeSnapshotOf,
  parseGiftcardThemeSnapshot,
  resolveGiftcardThemeSelection,
} from "../giftcard-theme.mjs";

export const GIFTCARD_LIMITS = Object.freeze({
  maxCodesPerBatch: 1000,
  maxCoinsTotalPerBatch: 10000,
  maxTrafficGbTotalPerBatch: 5000,
  maxClaimsPerAccount: 1,
  coinsExpiryDays: 7,
  claimWindowMaxDays: 90,
});

export const GIFTCARD_SUBSCRIPTION_PLANS = Object.freeze({
  offerv_plan_30d_50gb_monthly_v1: Object.freeze({ monthlyTrafficGb: 50, durationDays: 30 }),
  offerv_plan_30d_100gb_monthly_v1: Object.freeze({ monthlyTrafficGb: 100, durationDays: 30 }),
  offerv_plan_365d_200gb_monthly_v1: Object.freeze({ monthlyTrafficGb: 200, durationDays: 365 }),
});

const GIFTCARD_LEGACY_PROJECTION =
  "giftcard_ref, kind, audience, title, note, node_id, spec_json, " +
  "total_codes, max_claims_per_account, claim_start_at, claim_end_at, " +
  "status, created_by_ref, created_at, published_by_ref, published_at, " +
  "revoked_by_ref, revoked_at, revoke_reason, updated_at";
const GIFTCARD_PROJECTION = GIFTCARD_LEGACY_PROJECTION + ", " +
  "theme_id, theme_version, packaging_id, packaging_version, " +
  "animation_id, animation_version, effects_id, effects_version, " +
  "sound_id, sound_version, theme_snapshot_json, theme_locked_at";

// Pre-0026 schema compatibility (0023/0024 support precedent): the
// themed query runs first; a database without the theme columns
// falls back to the legacy projection and reads as the default
// tech-future snapshot. Writes that would lose a non-default theme
// fail explicitly instead of silently dropping it.
function isMissingThemeColumn(error) {
  return /(no such column: (g\.)?|has no column named )(theme_|packaging_|animation_|effects_|sound_)/.test(
    String(error?.message ?? error),
  );
}
const CODE_PROJECTION =
  "code_ref, giftcard_ref, code_digest, code_prefix, status, " +
  "claimed_by_account_id, claimed_at, claim_channel, redemption_ref, created_at";
const REDEMPTION_PROJECTION =
  "redemption_ref, giftcard_ref, code_ref, account_id, status, actor_scope, " +
  "idempotency_key, source_type, source_ref, entitlement_ref, lot_ref, " +
  "lease_generation, lease_token, lease_until, attempt_count, " +
  "next_attempt_at, expires_at, last_error, created_at, updated_at, credited_at";
const EVENT_PROJECTION =
  "event_ref, giftcard_ref, redemption_ref, event_type, actor_type, " +
  "actor_ref, detail_json, created_at";

const ref = (prefix) => prefix + "_" + crypto.randomUUID().replaceAll("-", "");

function toGiftcard(row) {
  const snapshot = giftcardThemeSnapshotOf(row);
  return {
    giftcardRef: row.giftcard_ref,
    kind: row.kind,
    audience: row.audience,
    title: row.title,
    note: row.note,
    nodeId: row.node_id,
    spec: JSON.parse(row.spec_json),
    totalCodes: row.total_codes,
    maxClaimsPerAccount: row.max_claims_per_account,
    claimStartAt: row.claim_start_at,
    claimEndAt: row.claim_end_at,
    status: row.status,
    createdByRef: row.created_by_ref,
    createdAt: row.created_at,
    publishedByRef: row.published_by_ref,
    publishedAt: row.published_at,
    revokedByRef: row.revoked_by_ref,
    revokedAt: row.revoked_at,
    revokeReason: row.revoke_reason,
    updatedAt: row.updated_at,
    themeId: row.theme_id ?? snapshot.themeId,
    themeVersion: row.theme_version ?? snapshot.themeVersion,
    packagingId: row.packaging_id ?? snapshot.packagingId,
    packagingVersion: row.packaging_version ?? snapshot.packagingVersion,
    animationId: row.animation_id ?? snapshot.animationId,
    animationVersion: row.animation_version ?? snapshot.animationVersion,
    effectsId: row.effects_id ?? snapshot.effectsId,
    effectsVersion: row.effects_version ?? snapshot.effectsVersion,
    soundId: row.sound_id ?? snapshot.soundId,
    soundVersion: row.sound_version ?? snapshot.soundVersion,
    // Stored snapshot verbatim (0026); column/default fallback only
    // if the JSON is somehow off-catalog, so reads never fail on
    // presentation data.
    snapshot,
    themeLockedAt: row.theme_locked_at ?? null,
  };
}

function toCode(row) {
  return {
    codeRef: row.code_ref,
    giftcardRef: row.giftcard_ref,
    codeDigest: row.code_digest,
    codePrefix: row.code_prefix,
    status: row.status,
    claimedByAccountId: row.claimed_by_account_id,
    claimedAt: row.claimed_at,
    claimChannel: row.claim_channel,
    redemptionRef: row.redemption_ref,
    createdAt: row.created_at,
  };
}

function toRedemption(row) {
  return {
    redemptionRef: row.redemption_ref,
    giftcardRef: row.giftcard_ref,
    codeRef: row.code_ref,
    accountId: row.account_id,
    status: row.status,
    actorScope: row.actor_scope,
    idempotencyKey: row.idempotency_key,
    sourceType: row.source_type,
    sourceRef: row.source_ref,
    entitlementRef: row.entitlement_ref,
    lotRef: row.lot_ref,
    leaseGeneration: row.lease_generation,
    leaseToken: row.lease_token,
    leaseUntil: row.lease_until,
    attemptCount: row.attempt_count,
    nextAttemptAt: row.next_attempt_at,
    expiresAt: row.expires_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    creditedAt: row.credited_at,
  };
}

function toEvent(row) {
  return {
    eventRef: row.event_ref,
    giftcardRef: row.giftcard_ref,
    redemptionRef: row.redemption_ref,
    eventType: row.event_type,
    actorType: row.actor_type,
    actorRef: row.actor_ref,
    detail: JSON.parse(row.detail_json),
    createdAt: row.created_at,
  };
}

// Lazy batch status: stored draft/revoked pass through; an active
// batch reads expired once the claim window has closed, exhausted
// once codes were issued and none remain unclaimed. Expired wins
// over exhausted when both hold.
export function deriveGiftcardStatus(giftcard, counts, now) {
  if (giftcard.status !== "active") return giftcard.status;
  if (now >= giftcard.claimEndAt) return "expired";
  if (counts && counts.issuedCodes > 0 && counts.unclaimedCodes === 0) {
    return "exhausted";
  }
  return "active";
}

function requireString(value, name) {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`GiftcardRepository requires a non-empty string ${name}`);
  }
}

function requireGuard(guardSql, guardArgs) {
  requireString(guardSql, "guardSql");
  if (!Array.isArray(guardArgs)) {
    throw new TypeError("GiftcardRepository requires guardArgs to be an array");
  }
}

// Validate and normalize a batch spec. Returns the exact object that
// is stored in spec_json; anything outside the ruled shapes throws.
export function normalizeGiftcardSpec(kind, spec, totalCodes) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    throw new TypeError("giftcard spec must be an object");
  }
  if (kind === "coins") {
    if (spec.coinType !== "bonus_coins") {
      throw new TypeError("coins giftcard spec coinType must be 'bonus_coins'");
    }
    if (!Number.isSafeInteger(spec.amountUnits) || spec.amountUnits <= 0) {
      throw new TypeError("coins giftcard spec amountUnits must be a positive integer");
    }
    if (spec.expiryDays !== GIFTCARD_LIMITS.coinsExpiryDays) {
      throw new TypeError("coins giftcard spec expiryDays is fixed at 7");
    }
    if (spec.amountUnits * totalCodes > GIFTCARD_LIMITS.maxCoinsTotalPerBatch) {
      throw new TypeError(
        `coins giftcard batch total exceeds ${GIFTCARD_LIMITS.maxCoinsTotalPerBatch} coins`,
      );
    }
    return {
      coinType: "bonus_coins",
      amountUnits: spec.amountUnits,
      expiryDays: GIFTCARD_LIMITS.coinsExpiryDays,
    };
  }
  if (kind === "subscription") {
    const plan = GIFTCARD_SUBSCRIPTION_PLANS[spec.plan];
    if (!plan) {
      throw new TypeError("subscription giftcard spec plan must be a mall plan offerVersionRef");
    }
    if (spec.monthlyTrafficGb !== plan.monthlyTrafficGb
      || spec.durationDays !== plan.durationDays) {
      throw new TypeError("subscription giftcard spec traffic/duration must match the plan");
    }
    if (spec.activation !== "queued") {
      throw new TypeError("subscription giftcard spec activation is fixed at 'queued'");
    }
    if (plan.monthlyTrafficGb * totalCodes > GIFTCARD_LIMITS.maxTrafficGbTotalPerBatch) {
      throw new TypeError(
        `subscription giftcard batch total exceeds ${GIFTCARD_LIMITS.maxTrafficGbTotalPerBatch} GB`,
      );
    }
    return {
      plan: spec.plan,
      monthlyTrafficGb: plan.monthlyTrafficGb,
      durationDays: plan.durationDays,
      activation: "queued",
    };
  }
  throw new TypeError("giftcard kind must be 'subscription' or 'coins'");
}


function validateCodeEntries(codes) {
  if (!Array.isArray(codes) || codes.length === 0
    || codes.length > GIFTCARD_LIMITS.maxCodesPerBatch) {
    throw new TypeError(
      `codes must be an array of 1..${GIFTCARD_LIMITS.maxCodesPerBatch} entries`,
    );
  }
  for (const code of codes) {
    if (!code || typeof code !== "object") {
      throw new TypeError("each code entry must be an object");
    }
    for (const forbidden of ["code", "plaintext", "plainCode", "secret"]) {
      if (forbidden in code) {
        throw new TypeError(
          "insertCodes accepts digests only; plaintext codes must never reach the repository",
        );
      }
    }
    requireString(code.codeRef, "codeRef");
    if (typeof code.codeDigest !== "string"
      || !/^[0-9a-f]{64}$/.test(code.codeDigest)) {
      throw new TypeError("codeDigest must be a lowercase SHA-256 hex digest");
    }
    if (typeof code.codePrefix !== "string"
      || code.codePrefix.length < 4 || code.codePrefix.length > 6) {
      throw new TypeError("codePrefix must be 4..6 characters");
    }
  }
}

export class GiftcardRepository {
  constructor(db) {
    if (!db || typeof db.prepare !== "function") {
      throw new TypeError("GiftcardRepository requires a D1Database binding");
    }
    this.db = db;
  }

  // Create a draft batch plus its 'created' audit event in one batch.
  // The title lands NULL (NOT NULL abort) when the guard does not hold.
  async createGiftcard({
    giftcardRef = ref("gft"),
    kind,
    audience,
    title,
    note = "",
    nodeId = null,
    spec,
    themeId = undefined,
    packagingId = undefined,
    themeSnapshot = undefined,
    totalCodes,
    claimStartAt,
    claimEndAt,
    createdByRef,
    at,
    guardSql,
    guardArgs,
    codes = null,
    createMeta = null,
  }) {
    for (const [value, name] of [
      [giftcardRef, "giftcardRef"], [kind, "kind"], [audience, "audience"],
      [title, "title"], [claimStartAt, "claimStartAt"],
      [claimEndAt, "claimEndAt"], [createdByRef, "createdByRef"], [at, "at"],
    ]) requireString(value, name);
    requireGuard(guardSql, guardArgs);
    if (typeof note !== "string") {
      throw new TypeError("GiftcardRepository requires note to be a string");
    }
    if (!Number.isSafeInteger(totalCodes)
      || totalCodes < 1 || totalCodes > GIFTCARD_LIMITS.maxCodesPerBatch) {
      throw new TypeError(
        `totalCodes must be an integer between 1 and ${GIFTCARD_LIMITS.maxCodesPerBatch}`,
      );
    }
    if (!["registered", "unregistered", "all"].includes(audience)) {
      throw new TypeError("giftcard audience must be registered/unregistered/all");
    }
    if (kind === "subscription") {
      requireString(nodeId, "nodeId");
    } else if (kind === "coins") {
      if (nodeId !== null) {
        throw new TypeError("coins giftcard nodeId must be null");
      }
    }
    if (!(claimEndAt > claimStartAt)) {
      throw new TypeError("claimEndAt must be after claimStartAt");
    }
    const windowMs = Date.parse(claimEndAt) - Date.parse(claimStartAt);
    if (!Number.isFinite(windowMs)
      || windowMs > GIFTCARD_LIMITS.claimWindowMaxDays * 24 * 60 * 60 * 1000) {
      throw new TypeError(
        `claim window must be within ${GIFTCARD_LIMITS.claimWindowMaxDays} days`,
      );
    }
    const normalizedSpec = normalizeGiftcardSpec(kind, spec, totalCodes);
    // Theme snapshot is backend-generated from the catalog, never
    // client-supplied: callers pass themeId/packagingId (routes
    // validate first for the 400 surface) or a snapshot this layer
    // re-validates against the catalog before storing.
    let snapshot;
    if (themeSnapshot !== undefined) {
      snapshot = parseGiftcardThemeSnapshot(themeSnapshot);
      if (!snapshot) {
        throw new TypeError("giftcard theme snapshot is not a catalog snapshot");
      }
    } else {
      const resolved = resolveGiftcardThemeSelection({ themeId, packagingId });
      if (resolved.error) {
        throw new TypeError(`giftcard theme selection invalid: ${resolved.error}`);
      }
      snapshot = resolved.snapshot;
    }
    const eventStatement = () => this.db
      .prepare(
        `INSERT INTO platform_giftcard_events(event_ref,giftcard_ref,redemption_ref,
            event_type,actor_type,actor_ref,detail_json,created_at)
          VALUES(?,?,NULL,'created','admin',?,?,?)`,
      )
      .bind(
        ref("gfev"), giftcardRef, createdByRef,
        JSON.stringify({
          kind, audience, totalCodes,
          themeId: snapshot.themeId, packagingId: snapshot.packagingId,
          ...(createMeta?.idempotencyKeyDigest
            ? { idempotencyKeyDigest: createMeta.idempotencyKeyDigest,
                requestDigest: createMeta.requestDigest }
            : {}),
        }), at,
      );
    // Atomic create (audit P1): when codes are supplied they land in
    // the SAME D1 batch as the draft + audit events, so a failure
    // can never leave an empty draft or codes without their batch,
    // and an idempotent replay (deterministic giftcardRef) aborts
    // the whole batch on the PK instead of issuing a second set.
    let codeStatements = [];
    if (codes !== null) {
      validateCodeEntries(codes);
      if (codes.length !== totalCodes) {
        throw new TypeError("codes length must equal totalCodes on atomic create");
      }
      codeStatements = this.codeInsertStatements({
        giftcardRef, codes, actorRef: createdByRef, at, guardSql, guardArgs,
      });
    }
    const runBatch = async (giftcardStatement) => {
      const results = await this.db.batch([
        giftcardStatement, eventStatement(), ...codeStatements,
      ]);
      const inserted = codeStatements.length
        ? results.slice(2, 2 + codes.length)
          .reduce((sum, r) => sum + Number(r?.meta?.changes ?? 0), 0)
        : 0;
      return { giftcardRef, inserted };
    };
    try {
    return await runBatch(
      this.db
        .prepare(
          `INSERT INTO platform_giftcards(giftcard_ref,kind,audience,title,note,node_id,
              spec_json,total_codes,max_claims_per_account,claim_start_at,claim_end_at,
              status,created_by_ref,created_at,updated_at,
              theme_id,theme_version,packaging_id,packaging_version,
              animation_id,animation_version,effects_id,effects_version,
              sound_id,sound_version,theme_snapshot_json,theme_locked_at)
            SELECT ?,?,?,CASE WHEN (${guardSql}) THEN ? ELSE NULL END,?,?,?,?,1,?,?,
              'draft',?,?,?, ?,?,?,?,?,?,?,?,?,?,?,NULL`,
        )
        .bind(
          giftcardRef, kind, audience, ...guardArgs, title, note, nodeId,
          JSON.stringify(normalizedSpec), totalCodes, claimStartAt, claimEndAt,
          createdByRef, at, at,
          snapshot.themeId, snapshot.themeVersion,
          snapshot.packagingId, snapshot.packagingVersion,
          snapshot.animationId, snapshot.animationVersion,
          snapshot.effectsId, snapshot.effectsVersion,
          snapshot.soundId, snapshot.soundVersion,
          JSON.stringify(snapshot),
        ),
    );
    } catch (error) {
      if (!isMissingThemeColumn(error)) throw error;
      if (snapshot.themeId !== "tech-future") {
        const schemaError = new Error("giftcard theme schema is not ready (0026)");
        schemaError.code = "giftcard_theme_schema_not_ready";
        throw schemaError;
      }
      return await runBatch(
        this.db
          .prepare(
            `INSERT INTO platform_giftcards(giftcard_ref,kind,audience,title,note,node_id,
                spec_json,total_codes,max_claims_per_account,claim_start_at,claim_end_at,
                status,created_by_ref,created_at,updated_at)
              SELECT ?,?,?,CASE WHEN (${guardSql}) THEN ? ELSE NULL END,?,?,?,?,1,?,?,
                'draft',?,?,?`,
          )
          .bind(
            giftcardRef, kind, audience, ...guardArgs, title, note, nodeId,
            JSON.stringify(normalizedSpec), totalCodes, claimStartAt, claimEndAt,
            createdByRef, at, at,
          ),
      );
    }
  }

  // draft -> active CAS. The audit event lands only when this call is
  // the one that published (published_at pinned to this call's `at`).
  async publishGiftcard({ giftcardRef, actorRef, at, guardSql, guardArgs }) {
    for (const [value, name] of [
      [giftcardRef, "giftcardRef"], [actorRef, "actorRef"], [at, "at"],
    ]) requireString(value, name);
    requireGuard(guardSql, guardArgs);
    const publishBatch = (withThemeLock) => this.db.batch([
      this.db
        .prepare(
          withThemeLock
            ? `UPDATE platform_giftcards
              SET status='active', published_by_ref=?, published_at=?,
                  theme_locked_at=?, updated_at=?
            WHERE giftcard_ref=? AND status='draft' AND (${guardSql})`
            : `UPDATE platform_giftcards
              SET status='active', published_by_ref=?, published_at=?, updated_at=?
            WHERE giftcard_ref=? AND status='draft' AND (${guardSql})`,
        )
        .bind(...(withThemeLock
          ? [actorRef, at, at, at, giftcardRef, ...guardArgs]
          : [actorRef, at, at, giftcardRef, ...guardArgs])),
      this.db
        .prepare(
          `INSERT INTO platform_giftcard_events(event_ref,giftcard_ref,redemption_ref,
              event_type,actor_type,actor_ref,detail_json,created_at)
            SELECT ?,?,NULL,'published','admin',?,'{}',?
            WHERE EXISTS(SELECT 1 FROM platform_giftcards
              WHERE giftcard_ref=? AND status='active' AND published_at=?)
              AND NOT EXISTS(SELECT 1 FROM platform_giftcard_events
                WHERE giftcard_ref=? AND event_type='published')`,
        )
        .bind(ref("gfev"), giftcardRef, actorRef, at, giftcardRef, at, giftcardRef),
    ]);
    let results;
    try {
      results = await publishBatch(true);
    } catch (error) {
      if (!isMissingThemeColumn(error)) throw error;
      results = await publishBatch(false);
    }
    return { published: Number(results?.[0]?.meta?.changes ?? 0) === 1 };
  }

  // Revoke a draft/active batch and its still-unclaimed codes in one
  // batch. Already-claimed codes and credited entitlements/lots are
  // untouched. Returns { revoked }.
  async revokeGiftcard({ giftcardRef, actorRef, reason, at, guardSql, guardArgs }) {
    for (const [value, name] of [
      [giftcardRef, "giftcardRef"], [actorRef, "actorRef"],
      [reason, "reason"], [at, "at"],
    ]) requireString(value, name);
    requireGuard(guardSql, guardArgs);
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE platform_giftcards
              SET status='revoked', revoked_by_ref=?, revoked_at=?,
                  revoke_reason=?, updated_at=?
            WHERE giftcard_ref=? AND status IN ('draft','active') AND (${guardSql})`,
        )
        .bind(actorRef, at, reason, at, giftcardRef, ...guardArgs),
      this.db
        .prepare(
          `UPDATE platform_giftcard_codes SET status='revoked'
            WHERE giftcard_ref=? AND status='unclaimed'
              AND EXISTS(SELECT 1 FROM platform_giftcards
                WHERE giftcard_ref=? AND status='revoked' AND revoked_at=?)`,
        )
        .bind(giftcardRef, giftcardRef, at),
      this.db
        .prepare(
          `INSERT INTO platform_giftcard_events(event_ref,giftcard_ref,redemption_ref,
              event_type,actor_type,actor_ref,detail_json,created_at)
            SELECT ?,?,NULL,'revoked','admin',?,?,?
            WHERE EXISTS(SELECT 1 FROM platform_giftcards
              WHERE giftcard_ref=? AND status='revoked' AND revoked_at=?)
              AND NOT EXISTS(SELECT 1 FROM platform_giftcard_events
                WHERE giftcard_ref=? AND event_type='revoked')`,
        )
        .bind(
          ref("gfev"), giftcardRef, actorRef,
          JSON.stringify({ reason }), at, giftcardRef, at, giftcardRef,
        ),
    ]);
    return { revoked: Number(results?.[0]?.meta?.changes ?? 0) === 1 };
  }

  // Bulk-insert code digests for a draft/active batch. Plaintext codes
  // are returned to the Admin exactly once by the caller (batch 2/3)
  // and must never be passed here. Each row lands only while the
  // batch still has room under total_codes, so an over-issue attempt
  // inserts a prefix and reports the real count instead of overshooting.
  codeInsertStatements({ giftcardRef, codes, actorRef, at, guardSql, guardArgs }) {
    const statements = codes.map((code) =>
      this.db
        .prepare(
          `INSERT INTO platform_giftcard_codes(code_ref,giftcard_ref,code_digest,
              code_prefix,status,created_at)
            SELECT ?,?,?,?,'unclaimed',?
            WHERE (${guardSql})
              AND EXISTS(SELECT 1 FROM platform_giftcards
                WHERE giftcard_ref=? AND status IN ('draft','active'))
              AND (SELECT COUNT(*) FROM platform_giftcard_codes
                    WHERE giftcard_ref=?)
                  < (SELECT total_codes FROM platform_giftcards
                      WHERE giftcard_ref=?)`,
        )
        .bind(
          code.codeRef, giftcardRef, code.codeDigest, code.codePrefix, at,
          ...guardArgs, giftcardRef, giftcardRef, giftcardRef,
        ),
    );
    statements.push(
      this.db
        .prepare(
          `INSERT INTO platform_giftcard_events(event_ref,giftcard_ref,redemption_ref,
              event_type,actor_type,actor_ref,detail_json,created_at)
            SELECT ?,?,NULL,'codes_issued','admin',?,?,?
            WHERE (${guardSql})
              AND EXISTS(SELECT 1 FROM platform_giftcards
                WHERE giftcard_ref=? AND status IN ('draft','active'))`,
        )
        .bind(
          ref("gfev"), giftcardRef, actorRef,
          JSON.stringify({ requestedCodes: codes.length }), at, ...guardArgs,
          giftcardRef,
        ),
    );
    return statements;
  }

  async insertCodes({ giftcardRef, codes, actorRef, at, guardSql, guardArgs }) {
    for (const [value, name] of [
      [giftcardRef, "giftcardRef"], [actorRef, "actorRef"], [at, "at"],
    ]) requireString(value, name);
    requireGuard(guardSql, guardArgs);
    if (!Array.isArray(codes) || codes.length === 0
      || codes.length > GIFTCARD_LIMITS.maxCodesPerBatch) {
      throw new TypeError(
        `codes must be an array of 1..${GIFTCARD_LIMITS.maxCodesPerBatch} entries`,
      );
    }
    for (const code of codes) {
      if (!code || typeof code !== "object") {
        throw new TypeError("each code entry must be an object");
      }
      for (const forbidden of ["code", "plaintext", "plainCode", "secret"]) {
        if (forbidden in code) {
          throw new TypeError(
            "insertCodes accepts digests only; plaintext codes must never reach the repository",
          );
        }
      }
      requireString(code.codeRef, "codeRef");
      if (typeof code.codeDigest !== "string"
        || !/^[0-9a-f]{64}$/.test(code.codeDigest)) {
        throw new TypeError("codeDigest must be a lowercase SHA-256 hex digest");
      }
      if (typeof code.codePrefix !== "string"
        || code.codePrefix.length < 4 || code.codePrefix.length > 6) {
        throw new TypeError("codePrefix must be 4..6 characters");
      }
    }
    const statements = codes.map((code) =>
      this.db
        .prepare(
          `INSERT INTO platform_giftcard_codes(code_ref,giftcard_ref,code_digest,
              code_prefix,status,created_at)
            SELECT ?,?,?,?,'unclaimed',?
            WHERE (${guardSql})
              AND EXISTS(SELECT 1 FROM platform_giftcards
                WHERE giftcard_ref=? AND status IN ('draft','active'))
              AND (SELECT COUNT(*) FROM platform_giftcard_codes
                    WHERE giftcard_ref=?)
                  < (SELECT total_codes FROM platform_giftcards
                      WHERE giftcard_ref=?)`,
        )
        .bind(
          code.codeRef, giftcardRef, code.codeDigest, code.codePrefix, at,
          ...guardArgs, giftcardRef, giftcardRef, giftcardRef,
        ),
    );
    statements.push(
      this.db
        .prepare(
          `INSERT INTO platform_giftcard_events(event_ref,giftcard_ref,redemption_ref,
              event_type,actor_type,actor_ref,detail_json,created_at)
            SELECT ?,?,NULL,'codes_issued','admin',?,?,?
            WHERE (${guardSql})
              AND EXISTS(SELECT 1 FROM platform_giftcards
                WHERE giftcard_ref=? AND status IN ('draft','active'))`,
        )
        .bind(
          ref("gfev"), giftcardRef, actorRef,
          JSON.stringify({ requestedCodes: codes.length }), at, ...guardArgs,
          giftcardRef,
        ),
    );
    const results = await this.db.batch(statements);
    const inserted = results
      .slice(0, codes.length)
      .reduce((sum, result) => sum + Number(result?.meta?.changes ?? 0), 0);
    return { inserted };
  }

  async findGiftcardByRef(giftcardRef) {
    const query = (projection) => this.db
      .prepare(
        `SELECT ${projection} FROM platform_giftcards WHERE giftcard_ref = ?`,
      )
      .bind(giftcardRef)
      .first();
    let row;
    try {
      row = await query(GIFTCARD_PROJECTION);
    } catch (error) {
      if (!isMissingThemeColumn(error)) throw error;
      row = await query(GIFTCARD_LEGACY_PROJECTION);
    }
    return row ? toGiftcard(row) : null;
  }

  async getGiftcardCounts(giftcardRef) {
    const row = await this.db
      .prepare(
        `SELECT
            COUNT(*) AS issued_codes,
            SUM(CASE WHEN status='unclaimed' THEN 1 ELSE 0 END) AS unclaimed_codes,
            SUM(CASE WHEN status='claimed' THEN 1 ELSE 0 END) AS claimed_codes,
            SUM(CASE WHEN status='revoked' THEN 1 ELSE 0 END) AS revoked_codes,
            SUM(CASE WHEN status='expired' THEN 1 ELSE 0 END) AS expired_codes
          FROM platform_giftcard_codes WHERE giftcard_ref = ?`,
      )
      .bind(giftcardRef)
      .first();
    return {
      issuedCodes: Number(row?.issued_codes ?? 0),
      unclaimedCodes: Number(row?.unclaimed_codes ?? 0),
      claimedCodes: Number(row?.claimed_codes ?? 0),
      revokedCodes: Number(row?.revoked_codes ?? 0),
      expiredCodes: Number(row?.expired_codes ?? 0),
    };
  }

  // List batches newest-first with code counts and the lazily derived
  // status. `status` filters on the stored status; callers comparing
  // against derived expired/exhausted filter on derivedStatus.
  async listGiftcards({ kind = null, audience = null, status = null, limit = 50, offset = 0, now }) {
    requireString(now, "now");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new TypeError("listGiftcards limit must be an integer between 1 and 200");
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new TypeError("listGiftcards offset must be a non-negative integer");
    }
    const runList = (projection) => this.db
      .prepare(
        `SELECT ${projection.split(", ").map((c) => `g.${c}`).join(", ")},
            (SELECT COUNT(*) FROM platform_giftcard_codes c
              WHERE c.giftcard_ref = g.giftcard_ref) AS issued_codes,
            (SELECT COUNT(*) FROM platform_giftcard_codes c
              WHERE c.giftcard_ref = g.giftcard_ref AND c.status='unclaimed')
              AS unclaimed_codes,
            (SELECT COUNT(*) FROM platform_giftcard_codes c
              WHERE c.giftcard_ref = g.giftcard_ref AND c.status='claimed')
              AS claimed_codes
          FROM platform_giftcards g
          WHERE (? IS NULL OR g.kind = ?)
            AND (? IS NULL OR g.audience = ?)
            AND (
              ? IS NULL
              OR (g.status = ? AND ? IN ('draft','revoked'))
              OR (? = 'active' AND g.status='active' AND g.claim_end_at>?
                  AND (NOT EXISTS (SELECT 1 FROM platform_giftcard_codes c4
                                    WHERE c4.giftcard_ref=g.giftcard_ref)
                       OR EXISTS (SELECT 1 FROM platform_giftcard_codes c5
                                   WHERE c5.giftcard_ref=g.giftcard_ref
                                     AND c5.status='unclaimed')))
              OR (? = 'expired' AND g.status='active' AND g.claim_end_at<=?)
              OR (? = 'exhausted' AND g.status='active' AND g.claim_end_at>?
                  AND EXISTS (SELECT 1 FROM platform_giftcard_codes c2
                               WHERE c2.giftcard_ref=g.giftcard_ref)
                  AND NOT EXISTS (SELECT 1 FROM platform_giftcard_codes c3
                                   WHERE c3.giftcard_ref=g.giftcard_ref
                                     AND c3.status='unclaimed'))
            )
          ORDER BY g.created_at DESC, g.giftcard_ref DESC
          LIMIT ? OFFSET ?`,
      )
      .bind(kind, kind, audience, audience,
        status, status, status, status, now,
        status, now, status, now, limit, offset)
      .all();
    let results;
    try {
      ({ results } = await runList(GIFTCARD_PROJECTION));
    } catch (error) {
      if (!isMissingThemeColumn(error)) throw error;
      ({ results } = await runList(GIFTCARD_LEGACY_PROJECTION));
    }
    return results.map((row) => {
      const giftcard = toGiftcard(row);
      const counts = {
        issuedCodes: Number(row.issued_codes ?? 0),
        unclaimedCodes: Number(row.unclaimed_codes ?? 0),
        claimedCodes: Number(row.claimed_codes ?? 0),
      };
      return { ...giftcard, counts, derivedStatus: deriveGiftcardStatus(giftcard, counts, now) };
    });
  }

  async findCodeByDigest(codeDigest) {
    const row = await this.db
      .prepare(
        `SELECT ${CODE_PROJECTION} FROM platform_giftcard_codes WHERE code_digest = ?`,
      )
      .bind(codeDigest)
      .first();
    return row ? toCode(row) : null;
  }

  // Face-value preview lookup for the unauthenticated claim page.
  // Only a code that could be claimed right now previews (batch
  // active, claim window contains `at`, code unclaimed); every
  // other state returns null so the route answers one generic
  // error and reveals neither existence nor claimed/audience state
  // for ineligible codes. Projection is the card face only: no
  // refs, node, totals, remaining counts or claimant data.
  async findPreviewByDigest(codeDigest, at) {
    requireString(codeDigest, "codeDigest");
    requireString(at, "at");
    const query = (themeColumns) => this.db
      .prepare(
        `SELECT g.kind, g.audience, g.title, g.spec_json, g.claim_end_at${themeColumns}
           FROM platform_giftcard_codes c
           JOIN platform_giftcards g ON g.giftcard_ref = c.giftcard_ref
          WHERE c.code_digest = ?
            AND c.status = 'unclaimed'
            AND g.status = 'active'
            AND g.claim_start_at <= ? AND ? < g.claim_end_at`,
      )
      .bind(codeDigest, at, at)
      .first();
    let row;
    try {
      row = await query(`,
                g.theme_id, g.theme_version, g.packaging_id,
                g.packaging_version, g.animation_id, g.animation_version,
                g.effects_id, g.effects_version, g.sound_id,
                g.sound_version, g.theme_snapshot_json`);
    } catch (error) {
      if (!isMissingThemeColumn(error)) throw error;
      row = await query("");
    }
    if (!row) return null;
    return {
      kind: row.kind,
      audience: row.audience,
      title: row.title,
      spec: JSON.parse(row.spec_json),
      claimEndAt: row.claim_end_at,
      snapshot: giftcardThemeSnapshotOf(row),
    };
  }

  // Claim CAS: write the durable pending intent and flip the code to
  // claimed in one atomic batch. Every eligibility rule is re-checked
  // inside the INSERT ... SELECT (stored batch status active, claim
  // window contains `at`, code unclaimed, account active, C3 audience
  // compare, caller guard), so a concurrent double-claim or a stale
  // read cannot slip through. A second live intent for the same
  // account+batch violates the one-per-account partial unique index
  // and aborts the batch; an ineligible code inserts nothing and
  // returns { created: false } without revealing which check failed.
  async createClaimIntent({
    redemptionRef = ref("gfr"),
    codeDigest,
    accountId,
    claimChannel,
    at,
    expiresAt,
    guardSql,
    guardArgs,
  }) {
    for (const [value, name] of [
      [redemptionRef, "redemptionRef"], [codeDigest, "codeDigest"],
      [accountId, "accountId"], [claimChannel, "claimChannel"],
      [at, "at"], [expiresAt, "expiresAt"],
    ]) requireString(value, name);
    requireGuard(guardSql, guardArgs);
    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO platform_giftcard_redemptions(redemption_ref,giftcard_ref,code_ref,
              account_id,status,actor_scope,idempotency_key,source_type,source_ref,
              next_attempt_at,expires_at,created_at,updated_at)
            SELECT ?, g.giftcard_ref, c.code_ref, ?, 'pending',
              'giftcard_redemption', 'giftcard_' || c.code_ref,
              CASE WHEN g.kind='coins' THEN 'giftcard_coins_grant'
                   ELSE 'giftcard_subscription_grant' END,
              'giftcard_redemption_' || ?, ?, ?, ?, ?
            FROM platform_giftcard_codes c
            JOIN platform_giftcards g ON g.giftcard_ref = c.giftcard_ref
            JOIN platform_accounts a ON a.id = ?
            WHERE c.code_digest = ?
              AND c.status = 'unclaimed'
              AND g.status = 'active'
              AND g.claim_start_at <= ? AND ? < g.claim_end_at
              AND a.status = 'active'
              AND NOT EXISTS(SELECT 1 FROM platform_giftcard_purchases p
                WHERE p.giftcard_ref = g.giftcard_ref
                  AND p.buyer_account_id = ?)
              AND (
                g.audience = 'all'
                OR (g.audience = 'registered' AND a.created_at < g.claim_start_at)
                OR (g.audience = 'unregistered' AND a.created_at >= g.claim_start_at)
              )
              AND (${guardSql})`,
        )
        .bind(
          redemptionRef, accountId, redemptionRef, at, expiresAt, at, at,
          accountId, codeDigest, at, at, accountId, ...guardArgs,
        ),
      this.db
        .prepare(
          `UPDATE platform_giftcard_codes
              SET status='claimed', claimed_by_account_id=?, claimed_at=?,
                  claim_channel=?, redemption_ref=?
            WHERE code_digest=? AND status='unclaimed'
              AND EXISTS(SELECT 1 FROM platform_giftcard_redemptions
                WHERE redemption_ref=?)`,
        )
        .bind(accountId, at, claimChannel, redemptionRef, codeDigest, redemptionRef),
      this.db
        .prepare(
          `INSERT INTO platform_giftcard_events(event_ref,giftcard_ref,redemption_ref,
              event_type,actor_type,actor_ref,detail_json,created_at)
            SELECT ?, giftcard_ref, redemption_ref,
              'claim_intent_created', 'account', ?, ?, ?
            FROM platform_giftcard_redemptions WHERE redemption_ref=?`,
        )
        .bind(
          ref("gfev"), accountId,
          JSON.stringify({ claimChannel }), at, redemptionRef,
        ),
    ]);
    return {
      created: Number(results?.[0]?.meta?.changes ?? 0) === 1,
      redemptionRef,
    };
  }

  // Lease-claim the next due redemption (pending, or processing with
  // an expired lease; failed rows become due again at next_attempt_at
  // and are re-claimed the same way). Returns the claimed redemption
  // or null when nothing is due / the guard does not hold.
  async claimNextRedemption({ at, leaseToken, leaseUntil, guardSql, guardArgs }) {
    for (const [value, name] of [
      [at, "at"], [leaseToken, "leaseToken"], [leaseUntil, "leaseUntil"],
    ]) requireString(value, name);
    requireGuard(guardSql, guardArgs);
    const row = await this.db
      .prepare(
        `UPDATE platform_giftcard_redemptions
            SET status='processing', lease_token=?, lease_until=?,
                lease_generation=lease_generation+1,
                attempt_count=attempt_count+1, updated_at=?
          WHERE redemption_ref = (
              SELECT redemption_ref FROM platform_giftcard_redemptions
              WHERE next_attempt_at <= ? AND expires_at > ?
                AND (
                  status IN ('pending', 'failed')
                  OR (status='processing' AND lease_until <= ?)
                )
              ORDER BY next_attempt_at ASC, created_at ASC, redemption_ref ASC
              LIMIT 1
            )
            AND (${guardSql})
          RETURNING ${REDEMPTION_PROJECTION}`,
      )
      .bind(leaseToken, leaseUntil, at, at, at, at, ...guardArgs)
      .first();
    return row ? toRedemption(row) : null;
  }

  // Lease-claim one specific redemption (inline redeem path; the
  // tick uses claimNextRedemption). Same eligibility as the queue
  // claim: pending/failed due, or processing with a lapsed lease.
  // Returns the claimed redemption or null.
  async claimRedemptionByRef({ redemptionRef, at, leaseToken, leaseUntil, guardSql, guardArgs }) {
    for (const [value, name] of [
      [redemptionRef, "redemptionRef"], [at, "at"],
      [leaseToken, "leaseToken"], [leaseUntil, "leaseUntil"],
    ]) requireString(value, name);
    requireGuard(guardSql, guardArgs);
    const row = await this.db
      .prepare(
        `UPDATE platform_giftcard_redemptions
            SET status='processing', lease_token=?, lease_until=?,
                lease_generation=lease_generation+1,
                attempt_count=attempt_count+1, updated_at=?
          WHERE redemption_ref = ?
            AND next_attempt_at <= ? AND expires_at > ?
            AND (
              status IN ('pending', 'failed')
              OR (status='processing' AND lease_until <= ?)
            )
            AND (${guardSql})
          RETURNING ${REDEMPTION_PROJECTION}`,
      )
      .bind(leaseToken, leaseUntil, at, redemptionRef, at, at, at, ...guardArgs)
      .first();
    return row ? toRedemption(row) : null;
  }

  // Statement-builder form of completeRedemption (batch 2): the
  // fulfillment executor batches these descriptors together with the
  // wallet credit / subscription assembly statements so the grant
  // and the credited transition land atomically or not at all.
  buildCompleteRedemptionStatements({
    redemptionRef, leaseToken, entitlementRef = null, lotRef = null,
    at, guardSql, guardArgs,
  }) {
    for (const [value, name] of [
      [redemptionRef, "redemptionRef"], [leaseToken, "leaseToken"], [at, "at"],
    ]) requireString(value, name);
    requireGuard(guardSql, guardArgs);
    if ((entitlementRef === null) === (lotRef === null)) {
      throw new TypeError(
        "completeRedemption requires exactly one of entitlementRef / lotRef",
      );
    }
    return [
      {
        sql: `UPDATE platform_giftcard_redemptions
              SET status='credited', entitlement_ref=?, lot_ref=?,
                  lease_token=NULL, lease_until=NULL,
                  credited_at=?, updated_at=?
            WHERE redemption_ref=? AND status='processing'
              AND lease_token=? AND (${guardSql})`,
        args: [entitlementRef, lotRef, at, at, redemptionRef, leaseToken, ...guardArgs],
      },
      {
        sql: `INSERT INTO platform_giftcard_events(event_ref,giftcard_ref,redemption_ref,
              event_type,actor_type,actor_ref,detail_json,created_at)
            SELECT ?, giftcard_ref, redemption_ref,
              'fulfillment_credited', 'system', 'giftcard_fulfillment', ?, ?
            FROM platform_giftcard_redemptions
            WHERE redemption_ref=? AND status='credited' AND credited_at=?
              AND NOT EXISTS(SELECT 1 FROM platform_giftcard_events
                WHERE redemption_ref=? AND event_type='fulfillment_credited')`,
        args: [
          ref("gfev"),
          JSON.stringify({ entitlementRef, lotRef }), at, redemptionRef, at,
          redemptionRef,
        ],
      },
    ];
  }

  // processing -> credited CAS under the lease token. Exactly one of
  // entitlementRef (subscription) / lotRef (coins) must be set; the
  // table CHECK also pins it against source_type.
  async completeRedemption(params) {
    const statements = this.buildCompleteRedemptionStatements(params);
    const results = await this.db.batch(
      statements.map(({ sql, args }) => this.db.prepare(sql).bind(...args)),
    );
    return { credited: Number(results?.[0]?.meta?.changes ?? 0) === 1 };
  }

  // processing -> failed (retryable at nextAttemptAt) or
  // reconciliation_required (terminal, human review) CAS under the
  // lease token. lastError is a safe code, never a raw upstream body.
  async failRedemption({
    redemptionRef, leaseToken, outcome, lastError, nextAttemptAt,
    at, guardSql, guardArgs,
  }) {
    for (const [value, name] of [
      [redemptionRef, "redemptionRef"], [leaseToken, "leaseToken"],
      [lastError, "lastError"], [nextAttemptAt, "nextAttemptAt"], [at, "at"],
    ]) requireString(value, name);
    requireGuard(guardSql, guardArgs);
    if (!["failed", "reconciliation_required"].includes(outcome)) {
      throw new TypeError("failRedemption outcome must be failed/reconciliation_required");
    }
    const eventType = outcome === "failed"
      ? "fulfillment_failed" : "reconciliation_required";
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE platform_giftcard_redemptions
              SET status=?, lease_token=NULL, lease_until=NULL,
                  last_error=?, next_attempt_at=?, updated_at=?
            WHERE redemption_ref=? AND status='processing'
              AND lease_token=? AND (${guardSql})`,
        )
        .bind(outcome, lastError, nextAttemptAt, at, redemptionRef, leaseToken, ...guardArgs),
      this.db
        .prepare(
          `INSERT INTO platform_giftcard_events(event_ref,giftcard_ref,redemption_ref,
              event_type,actor_type,actor_ref,detail_json,created_at)
            SELECT ?, giftcard_ref, redemption_ref,
              ?, 'system', 'giftcard_fulfillment', ?, ?
            FROM platform_giftcard_redemptions
            WHERE redemption_ref=? AND status=? AND updated_at=?
              AND NOT EXISTS(SELECT 1 FROM platform_giftcard_events
                WHERE redemption_ref=? AND event_type=?
                  AND json_extract(detail_json, '$.leaseToken') = ?)`,
        )
        .bind(
          ref("gfev"), eventType,
          JSON.stringify({ lastError, leaseToken }), at,
          redemptionRef, outcome, at, redemptionRef, eventType, leaseToken,
        ),
    ]);
    return { updated: Number(results?.[0]?.meta?.changes ?? 0) === 1 };
  }

  // Sweep intents past expires_at. Pending (never claimed) and failed
  // (executor explicitly recorded a retryable failure) rows expire.
  // A processing row whose lease lapsed has an unknown outcome: the
  // downstream effect may already have landed, so it moves to
  // reconciliation_required instead of expiring — expiring it would
  // free the account to claim a second code in the same batch and
  // risk a double grant. A live lease is never swept.
  async expireDueRedemptions({ at, guardSql, guardArgs }) {
    requireString(at, "at");
    requireGuard(guardSql, guardArgs);
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE platform_giftcard_redemptions
              SET status='expired', lease_token=NULL, lease_until=NULL,
                  updated_at=?
            WHERE expires_at <= ?
              AND status IN ('pending', 'failed')
              AND (${guardSql})`,
        )
        .bind(at, at, ...guardArgs),
      this.db
        .prepare(
          `UPDATE platform_giftcard_redemptions
              SET status='reconciliation_required',
                  lease_token=NULL, lease_until=NULL,
                  last_error='fulfillment_outcome_unknown_expired_lease',
                  updated_at=?
            WHERE expires_at <= ?
              AND status='processing' AND lease_until <= ?
              AND (${guardSql})`,
        )
        .bind(at, at, at, ...guardArgs),
    ]);
    return {
      expired: Number(results?.[0]?.meta?.changes ?? 0),
      reconciliationRequired: Number(results?.[1]?.meta?.changes ?? 0),
    };
  }

  async findRedemptionByRef(redemptionRef) {
    const row = await this.db
      .prepare(
        `SELECT ${REDEMPTION_PROJECTION} FROM platform_giftcard_redemptions
          WHERE redemption_ref = ?`,
      )
      .bind(redemptionRef)
      .first();
    return row ? toRedemption(row) : null;
  }

  async findRedemptionByIdempotencyKey(idempotencyKey) {
    const row = await this.db
      .prepare(
        `SELECT ${REDEMPTION_PROJECTION} FROM platform_giftcard_redemptions
          WHERE actor_scope = 'giftcard_redemption' AND idempotency_key = ?`,
      )
      .bind(idempotencyKey)
      .first();
    return row ? toRedemption(row) : null;
  }

  async findRedemptionByCodeRef(codeRef) {
    const row = await this.db
      .prepare(
        `SELECT ${REDEMPTION_PROJECTION} FROM platform_giftcard_redemptions
          WHERE code_ref = ?`,
      )
      .bind(codeRef)
      .first();
    return row ? toRedemption(row) : null;
  }

  async listRedemptionsByGiftcard(giftcardRef, { limit = 100, offset = 0 } = {}) {
    requireString(giftcardRef, "giftcardRef");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new TypeError("listRedemptionsByGiftcard limit must be 1..1000");
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new TypeError("listRedemptionsByGiftcard offset must be non-negative");
    }
    const { results } = await this.db
      .prepare(
        `SELECT ${REDEMPTION_PROJECTION} FROM platform_giftcard_redemptions
          WHERE giftcard_ref = ?
          ORDER BY created_at DESC, redemption_ref DESC
          LIMIT ? OFFSET ?`,
      )
      .bind(giftcardRef, limit, offset)
      .all();
    return results.map(toRedemption);
  }

  async recordEvent({
    eventRef = ref("gfev"),
    giftcardRef = null,
    redemptionRef = null,
    eventType,
    actorType,
    actorRef,
    detail = {},
    at,
    guardSql,
    guardArgs,
  }) {
    for (const [value, name] of [
      [eventRef, "eventRef"], [eventType, "eventType"],
      [actorType, "actorType"], [actorRef, "actorRef"], [at, "at"],
    ]) requireString(value, name);
    requireGuard(guardSql, guardArgs);
    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO platform_giftcard_events(event_ref,giftcard_ref,redemption_ref,
              event_type,actor_type,actor_ref,detail_json,created_at)
            SELECT ?,?,?,?,?,?,?,? WHERE (${guardSql})`,
        )
        .bind(
          eventRef, giftcardRef, redemptionRef, eventType, actorType,
          actorRef, JSON.stringify(detail), at, ...guardArgs,
        ),
    ]);
    return { recorded: Number(results?.[0]?.meta?.changes ?? 0) === 1, eventRef };
  }

  async listEventsByGiftcard(giftcardRef, { limit = 100, offset = 0 } = {}) {
    requireString(giftcardRef, "giftcardRef");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new TypeError("listEventsByGiftcard limit must be 1..500");
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new TypeError("listEventsByGiftcard offset must be non-negative");
    }
    const { results } = await this.db
      .prepare(
        `SELECT ${EVENT_PROJECTION} FROM platform_giftcard_events
          WHERE giftcard_ref = ?
          ORDER BY created_at DESC, event_ref DESC
          LIMIT ? OFFSET ?`,
      )
      .bind(giftcardRef, limit, offset)
      .all();
    return results.map(toEvent);
  }


  async findPurchaseByIdempotency(buyerAccountId, idempotencyKeyDigest) {
    const row = await this.db.prepare(
      `SELECT p.purchase_ref,p.buyer_account_id,p.giftcard_ref,p.code_ref,
              p.offer_ref,p.offer_version_ref,p.price_units,p.request_digest,
              p.created_at,g.title,g.claim_end_at,g.theme_id,
              c.status AS code_status,c.claimed_at
         FROM platform_giftcard_purchases p
         JOIN platform_giftcards g ON g.giftcard_ref=p.giftcard_ref
         JOIN platform_giftcard_codes c ON c.code_ref=p.code_ref
        WHERE p.buyer_account_id=? AND p.idempotency_key_digest=?`,
    ).bind(buyerAccountId, idempotencyKeyDigest).first();
    return row ?? null;
  }

  async listPurchasesByBuyer(buyerAccountId, { limit = 50 } = {}) {
    const { results } = await this.db.prepare(
      `SELECT p.purchase_ref,p.offer_ref,p.price_units,p.created_at,
              g.title,g.claim_end_at,g.theme_id,g.status AS batch_status,
              c.status AS code_status,c.claimed_at
         FROM platform_giftcard_purchases p
         JOIN platform_giftcards g ON g.giftcard_ref=p.giftcard_ref
         JOIN platform_giftcard_codes c ON c.code_ref=p.code_ref
        WHERE p.buyer_account_id=?
        ORDER BY p.created_at DESC, p.purchase_ref DESC LIMIT ?`,
    ).bind(buyerAccountId, limit).all();
    return results;
  }

  // Rotate the claim code of a purchased, still-unclaimed card so a
  // lost link can be reissued; the old link dies with the digest.
  async rotatePurchasedCode({ purchaseRef, buyerAccountId, codeDigest, codePrefix, at, guardSql, guardArgs }) {
    requireGuard(guardSql, guardArgs);
    const results = await this.db.batch([
      this.db.prepare(
        `UPDATE platform_giftcard_codes
            SET code_digest=?, code_prefix=?
          WHERE code_ref=(SELECT code_ref FROM platform_giftcard_purchases
                           WHERE purchase_ref=? AND buyer_account_id=?)
            AND status='unclaimed' AND (${guardSql})
            AND EXISTS(SELECT 1 FROM platform_giftcards g
              JOIN platform_giftcard_purchases p ON p.giftcard_ref=g.giftcard_ref
              WHERE p.purchase_ref=? AND g.status='active' AND ? < g.claim_end_at)`,
      ).bind(codeDigest, codePrefix, purchaseRef, buyerAccountId, ...guardArgs, purchaseRef, at),
    ]);
    return { rotated: Number(results?.[0]?.meta?.changes ?? 0) === 1 };
  }

  // Fixed-window counter (support pattern, giftcard-owned scopes).
  // Increments and reports whether this hit is within `limit`.
  // A failing guard records nothing and reports allowed: false with
  // count: null, so callers fail closed.
  async checkRateLimit({ scope, subjectRef, windowStartMs, limit, atMs, guardSql, guardArgs }) {
    for (const [value, name] of [
      [scope, "scope"], [subjectRef, "subjectRef"],
    ]) requireString(value, name);
    requireGuard(guardSql, guardArgs);
    for (const [value, name] of [
      [windowStartMs, "windowStartMs"], [limit, "limit"], [atMs, "atMs"],
    ]) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new TypeError(`checkRateLimit requires a non-negative integer ${name}`);
      }
    }
    if (limit < 1) throw new TypeError("checkRateLimit limit must be at least 1");
    const row = await this.db
      .prepare(
        `INSERT INTO platform_giftcard_rate_limits(scope,subject_ref,window_start_ms,
            count,updated_at_ms)
          SELECT ?,?,?,1,? WHERE (${guardSql})
          ON CONFLICT(scope,subject_ref,window_start_ms) DO UPDATE
            SET count=count+1, updated_at_ms=excluded.updated_at_ms
          RETURNING count`,
      )
      .bind(scope, subjectRef, windowStartMs, atMs, ...guardArgs)
      .first();
    if (!row) return { allowed: false, count: null };
    return { allowed: row.count <= limit, count: row.count };
  }
}
