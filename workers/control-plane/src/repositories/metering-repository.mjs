// Asynchronous D1 repository for the usage metering domain.
//
// Owns platform_usage_rollups, platform_usage_counter_cursors,
// platform_quota_counters, platform_edge_agent_leases,
// platform_edge_apply_receipts, platform_edge_desired_state_notifications
// and platform_usage_samples. All access uses prepared statements with
// bound parameters.
//
// Executing methods only (see shared/domain/dal/repository-contracts.mjs):
// each write runs as one atomic D1 batch on the handle this repository
// was constructed with. Callers pass an epoch-fenced handle when the
// write must be gated.
//
// Only one metering write is wired in this batch (moveRollupEntitlement,
// the queued-plan promotion). The remaining metering writes live in
// subscription-metering-isolated.mjs, which the S1 batches are
// decoupling; they stay inline until that work lands, recorded in
// docs/DAL_CONTRACT_REGISTRY.md.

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
  constructor(db) {
    if (!db || typeof db.prepare !== "function") {
      throw new TypeError("MeteringRepository requires a D1Database binding");
    }
    this.db = db;
  }

  // Metering follows the running plan: move rollup ownership to the
  // queued entitlement and restart the quota cycle at the queued
  // plan's start, so the predecessor's usage does not count against
  // its quota. Returns the number of rows changed.
  async moveRollupEntitlement({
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
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE platform_usage_rollups
            SET entitlement_id=?,cycle_started_at=?,
                cycle_baseline_upload_bytes=upload_bytes,
                cycle_baseline_download_bytes=download_bytes,
                cycle_baseline_total_bytes=total_bytes,updated_at=?
            WHERE account_id=? AND entitlement_id=?`,
        )
        .bind(newEntitlementId, cycleStartedAt, now, accountId, oldEntitlementId),
    ]);
    return Number(results?.[0]?.meta?.changes ?? 0);
  }

  async findRollupByAccount(accountId) {
    requireString(accountId, "accountId");
    const { results } = await this.db
      .prepare(
        `SELECT ${ROLLUP_PROJECTION} FROM platform_usage_rollups WHERE account_id = ?`,
      )
      .bind(accountId)
      .all();
    return results.map(toRollup);
  }

  async findQuotaCounter({ accountId, entitlementId, metric, period }) {
    for (const [value, name] of [
      [accountId, "accountId"], [entitlementId, "entitlementId"],
      [metric, "metric"], [period, "period"],
    ]) requireString(value, name);
    const row = await this.db
      .prepare(
        `SELECT ${QUOTA_PROJECTION} FROM platform_quota_counters
          WHERE account_id=? AND entitlement_id=? AND metric=? AND period=?`,
      )
      .bind(accountId, entitlementId, metric, period)
      .first();
    return row ? toQuotaCounter(row) : null;
  }
}
