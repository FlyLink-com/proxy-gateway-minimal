// Server-side (better-sqlite3) adapter for the usage metering domain.
//
// Same business contract as the Worker D1 MeteringRepository
// (workers/control-plane/src/repositories/metering-repository.mjs): same
// method names, same arguments, same camelCase row shapes. This side is
// synchronous (better-sqlite3 style); `await` works on both, so one
// contract suite runs against either backend.
//
// Differences from the D1 implementation, all by design:
// - Writes run in guardedTransaction: the assertWritable fence (the
//   BWH single-writer fence) is the first statement inside the same
//   BEGIN IMMEDIATE transaction as the business mutation, so a freeze
//   cannot land between the fence check and the write.
// - No column renames: the metering tables have identical columns on
//   both backends.

import { guardedTransaction } from "../single-writer-authority.mjs";

const ROLLUP_PROJECTION =
  "edge_credential_ref, account_id, entitlement_id, request_id, " +
  "channel_ref, upload_bytes, download_bytes, total_bytes, " +
  "last_observed_at, cycle_started_at, cycle_baseline_upload_bytes, " +
  "cycle_baseline_download_bytes, cycle_baseline_total_bytes, updated_at";
const QUOTA_PROJECTION =
  "account_id, entitlement_id, metric, period, amount, updated_at";

function toRollup(row) {
  return {
    edgeCredentialRef: row.edge_credential_ref,
    accountId: row.account_id,
    entitlementId: row.entitlement_id,
    requestId: row.request_id,
    channelRef: row.channel_ref,
    uploadBytes: row.upload_bytes,
    downloadBytes: row.download_bytes,
    totalBytes: row.total_bytes,
    lastObservedAt: row.last_observed_at,
    cycleStartedAt: row.cycle_started_at,
    cycleBaselineUploadBytes: row.cycle_baseline_upload_bytes,
    cycleBaselineDownloadBytes: row.cycle_baseline_download_bytes,
    cycleBaselineTotalBytes: row.cycle_baseline_total_bytes,
    updatedAt: row.updated_at,
  };
}

function toQuotaCounter(row) {
  return {
    accountId: row.account_id,
    entitlementId: row.entitlement_id,
    metric: row.metric,
    period: row.period,
    amount: row.amount,
    updatedAt: row.updated_at,
  };
}

function requireString(value, name) {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`MeteringRepository requires a non-empty string ${name}`);
  }
}

export class MeteringRepository {
  constructor(database) {
    if (!database || typeof database.prepare !== "function") {
      throw new TypeError("MeteringRepository requires a better-sqlite3 database");
    }
    this.db = database;
  }

  moveRollupEntitlement({
    accountId,
    oldEntitlementId,
    newEntitlementId,
    cycleStartedAt,
    now,
  }) {
    for (const [value, name] of [
      [accountId, "accountId"], [oldEntitlementId, "oldEntitlementId"],
      [newEntitlementId, "newEntitlementId"], [cycleStartedAt, "cycleStartedAt"],
      [now, "now"],
    ]) requireString(value, name);
    return guardedTransaction(this.db, undefined, () => {
      const result = this.db
        .prepare(
          `UPDATE platform_usage_rollups
            SET entitlement_id=?,cycle_started_at=?,
                cycle_baseline_upload_bytes=upload_bytes,
                cycle_baseline_download_bytes=download_bytes,
                cycle_baseline_total_bytes=total_bytes,updated_at=?
            WHERE account_id=? AND entitlement_id=?`,
        )
        .run(newEntitlementId, cycleStartedAt, now, accountId, oldEntitlementId);
      return Number(result.changes ?? 0);
    });
  }

  findRollupByAccount(accountId) {
    requireString(accountId, "accountId");
    const rows = this.db
      .prepare(
        `SELECT ${ROLLUP_PROJECTION} FROM platform_usage_rollups WHERE account_id = ?`,
      )
      .all(accountId);
    return rows.map(toRollup);
  }

  findQuotaCounter({ accountId, entitlementId, metric, period }) {
    for (const [value, name] of [
      [accountId, "accountId"], [entitlementId, "entitlementId"],
      [metric, "metric"], [period, "period"],
    ]) requireString(value, name);
    const row = this.db
      .prepare(
        `SELECT ${QUOTA_PROJECTION} FROM platform_quota_counters
          WHERE account_id=? AND entitlement_id=? AND metric=? AND period=?`,
      )
      .get(accountId, entitlementId, metric, period);
    return row ? toQuotaCounter(row) : null;
  }
}
