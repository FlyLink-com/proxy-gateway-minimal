// Server-side (better-sqlite3) adapter for the subscription domain.
//
// Same business contract as the Worker D1 SubscriptionRepository
// (workers/control-plane/src/repositories/subscription-repository.mjs):
// same method names, same arguments, same camelCase row shapes. This
// side is synchronous (better-sqlite3 style); `await` works on both, so
// one contract suite runs against either backend.
//
// Differences from the D1 implementation, all by design:
// - Writes run in guardedTransaction: the assertWritable fence (the
//   BWH single-writer fence) is the first statement inside the same
//   BEGIN IMMEDIATE transaction as the business mutation, so a freeze
//   cannot land between the fence check and the write.
// - No column renames: the subscription tables have identical columns
//   on both backends.

import { guardedTransaction } from "../single-writer-authority.mjs";

const CLOCK = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

const ENTITLEMENT_PROJECTION =
  "id, account_id, plan, status, valid_from, valid_until, " +
  "max_artifacts, max_devices, traffic_limit_bytes, created_at, updated_at";

function toEntitlement(row) {
  return {
    id: row.id,
    accountId: row.account_id,
    plan: row.plan,
    status: row.status,
    validFrom: row.valid_from,
    validUntil: row.valid_until,
    maxArtifacts: row.max_artifacts,
    maxDevices: row.max_devices,
    trafficLimitBytes: row.traffic_limit_bytes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function requireString(value, name) {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`SubscriptionRepository requires a non-empty string ${name}`);
  }
}

export class SubscriptionRepository {
  constructor(database) {
    if (!database || typeof database.prepare !== "function") {
      throw new TypeError("SubscriptionRepository requires a better-sqlite3 database");
    }
    this.db = database;
  }

  findEntitlementById(entitlementId) {
    const row = this.db
      .prepare(
        `SELECT ${ENTITLEMENT_PROJECTION} FROM platform_entitlements WHERE id = ?`,
      )
      .get(entitlementId);
    return row ? toEntitlement(row) : null;
  }

  createEntitlementIfAbsent({
    entitlementRef,
    accountId,
    plan,
    validFrom,
    validUntil,
    trafficLimitBytes,
    at,
    guardSql,
    guardArgs,
  }) {
    for (const [value, name] of [
      [entitlementRef, "entitlementRef"], [accountId, "accountId"],
      [plan, "plan"], [validFrom, "validFrom"], [validUntil, "validUntil"],
      [at, "at"], [guardSql, "guardSql"],
    ]) requireString(value, name);
    if (!Number.isSafeInteger(trafficLimitBytes) || trafficLimitBytes < 0) {
      throw new TypeError("createEntitlementIfAbsent requires a non-negative integer trafficLimitBytes");
    }
    if (!Array.isArray(guardArgs)) {
      throw new TypeError("createEntitlementIfAbsent requires guardArgs to be an array");
    }
    return guardedTransaction(this.db, undefined, () => {
      const result = this.db
        .prepare(
          `INSERT INTO platform_entitlements(id,account_id,plan,status,valid_from,valid_until,
              max_artifacts,max_devices,traffic_limit_bytes,created_at,updated_at)
            SELECT ?,?,?,'active',?,?,1,1,?,?,?
            WHERE (${guardSql})
              AND NOT EXISTS(SELECT 1 FROM platform_entitlements WHERE id=?)`,
        )
        .run(
          entitlementRef, accountId, plan, validFrom, validUntil,
          trafficLimitBytes, at, at, ...guardArgs, entitlementRef,
        );
      return { created: Number(result.changes ?? 0) === 1 };
    });
  }

  findLatestActiveEntitlementEnd({ accountId, excludeId, now }) {
    requireString(accountId, "accountId");
    requireString(excludeId, "excludeId");
    requireString(now, "now");
    const row = this.db
      .prepare(
        `SELECT MAX(valid_until) AS until
          FROM platform_entitlements
          WHERE account_id=? AND status='active' AND id<>? AND valid_until>?
            AND valid_until<'9000' AND plan NOT LIKE 'offerv_pack_%'`,
      )
      .get(accountId, excludeId, now);
    return row?.until ?? null;
  }

  findPromotableBindings({ limit }) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64) {
      throw new TypeError("findPromotableBindings requires an integer limit between 1 and 64");
    }
    const rows = this.db
      .prepare(
        `SELECT p.id AS request_id,p.portal_user_ref AS account_id,
            p.entitlement_ref AS old_ref,e.id AS new_ref,
            e.valid_from AS new_from,e.valid_until AS new_until
          FROM platform_portal_access_requests p
          JOIN platform_entitlements old ON old.id=p.entitlement_ref
          JOIN platform_entitlements e ON e.account_id=p.portal_user_ref
            AND e.id<>p.entitlement_ref AND e.status='active'
            AND e.valid_from<=${CLOCK} AND e.valid_until>${CLOCK}
            AND e.valid_until<'9000' AND e.plan NOT LIKE 'offerv_pack_%'
          WHERE p.status IN ('delivered','issued')
            AND old.plan<>'admin_generated_link'
            AND e.plan<>'admin_generated_link'
            AND (old.status<>'active' OR old.valid_until<=${CLOCK})
          ORDER BY e.valid_until DESC,p.id LIMIT ?`,
      )
      .all(limit);
    return rows.map((row) => ({
      requestId: row.request_id,
      accountId: row.account_id,
      oldRef: row.old_ref,
      newRef: row.new_ref,
      newFrom: row.new_from,
      newUntil: row.new_until,
    }));
  }

  rebindAccessRequestEntitlement({
    requestId,
    oldRef,
    newRef,
    validUntil,
    now,
    guardSql,
    guardArgs,
  }) {
    for (const [value, name] of [
      [requestId, "requestId"], [oldRef, "oldRef"], [newRef, "newRef"],
      [validUntil, "validUntil"], [now, "now"], [guardSql, "guardSql"],
    ]) requireString(value, name);
    if (!Array.isArray(guardArgs)) {
      throw new TypeError("rebindAccessRequestEntitlement requires guardArgs to be an array");
    }
    return guardedTransaction(this.db, undefined, () => {
      const result = this.db
        .prepare(
          `UPDATE platform_portal_access_requests
            SET entitlement_ref=?,
                valid_until=CASE WHEN valid_until<? THEN ? ELSE valid_until END,
                expires_at=CASE WHEN expires_at<? THEN ? ELSE expires_at END,
                updated_at=?
            WHERE id=? AND entitlement_ref=? AND (${guardSql})`,
        )
        .run(
          newRef, validUntil, validUntil, validUntil, validUntil,
          now, requestId, oldRef, ...guardArgs,
        );
      return Number(result.changes ?? 0);
    });
  }

  rebindIssuanceEntitlement({ accountId, oldRef, newRef, now }) {
    for (const [value, name] of [
      [accountId, "accountId"], [oldRef, "oldRef"], [newRef, "newRef"], [now, "now"],
    ]) requireString(value, name);
    return guardedTransaction(this.db, undefined, () => {
      const result = this.db
        .prepare(
          `UPDATE platform_issuance_requests SET entitlement_id=?,updated_at=?
            WHERE account_id=? AND entitlement_id=? AND status='issued'`,
        )
        .run(newRef, now, accountId, oldRef);
      return Number(result.changes ?? 0);
    });
  }

  extendTenantAndAccessRequestExpiry({ accountId, validUntil, now }) {
    for (const [value, name] of [
      [accountId, "accountId"], [validUntil, "validUntil"], [now, "now"],
    ]) requireString(value, name);
    guardedTransaction(this.db, undefined, () => {
      this.db
        .prepare(
          `UPDATE subscription_tenants SET expires_at=?,updated_at=?
            WHERE expires_at<? AND id IN (SELECT tenant_id
              FROM platform_portal_access_requests
              WHERE portal_user_ref=? AND status IN ('delivered','issued')
                AND tenant_id IS NOT NULL)`,
        )
        .run(validUntil, now, validUntil, accountId);
      this.db
        .prepare(
          `UPDATE platform_portal_access_requests
            SET valid_until=CASE WHEN valid_until<? THEN ? ELSE valid_until END,
                expires_at=CASE WHEN expires_at<? THEN ? ELSE expires_at END,
                updated_at=?
            WHERE portal_user_ref=? AND status IN ('delivered','issued')`,
        )
        .run(validUntil, validUntil, validUntil, validUntil, now, accountId);
    });
  }
}
