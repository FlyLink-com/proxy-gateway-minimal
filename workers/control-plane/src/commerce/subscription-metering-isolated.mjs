// Subscription distribution + metering isolated slice (synthetic
// only). Mirrors BWH semantics where they exist:
//
// - Distribution command -> issuance request + issued link (opaque
//   artifact ref only; no subscription URL or credential material)
//   -> agent desired-state + material digest -> pending desired-
//   state notification, in one epoch-fenced batch. Quota comes
//   from the entitlement traffic limit, never from the request.
// - Distribution lease claim: one active lease per node+channel
//   (unique partial index + guarded insert). A duplicate claim
//   under a different key conflicts instead of double-claiming.
//   Scope honesty: this guards the isolated distribution lease
//   only. The Agent manifest claim loop (S8 duplicate claim) is
//   untouched and remains NOT PASS; nothing here claims otherwise.
// - Applied receipt -> notification advances to applied only when
//   status=applied AND config test, service and listener flags are
//   all true (BWH sync rule); failed advances to failed; anything
//   else leaves the notification pending.
// - Cumulative metering mirrors BWH recordCumulativeUsageSample:
//   first observation initializes the cursor (no sample), stale
//   observations are ignored, a counter decrease is a reset
//   (cursor epoch + 1, no sample), zero delta advances the cursor,
//   otherwise the delta sample (BWH sample-digest formula), the
//   rollup increment and the cursor advance land in one batch.
//   Retention/load policy (Yi 2026-12-08 recommended path;
//   default shortened 90 -> 45 days by Yi 2026-12-28): only
//   rollups and cursors migrate; samples are kept 45 days by
//   default (configurable via USAGE_SAMPLE_RETENTION_DAYS) and
//   pruned by pruneUsageSamplesIsolated. Rollups/cursors are
//   never pruned by that path.
//
// Isolation: synthetic marker (or production gateMode with no marker
// in the bound D1) + epoch-fenced batch on every write, fail-closed
// on missing tables/bindings. The route layer resolves the domain
// switch (SUBSCRIPTION_WRITE_PRODUCTION_ENABLED for distribution/
// lease/receipt, METERING_WRITE_PRODUCTION_ENABLED for cumulative
// metering/prune); Agent production start is separate and not
// implied. Production metering scope derives from the migrated
// rollup row when no desired-state material exists yet, with
// caller-supplied ids matching it exactly.

import { createHash } from "node:crypto";
import { createEpochFencedD1Global } from "../epoch-fenced-d1.mjs";
import { WriterAuthorityGlobalRepository, WriterAuthorityGlobalError } from "../writer-authority-global.mjs";
import { assertGateMarker, markerGuardSql } from "../business-write-gate.mjs";
import {
  displayCycleUsageFromRollup, rollupCycleBaselineForWrite,
  usageCycleForBinding,
} from "../../../../shared/domain/billing/usage-billing-cycle.mjs";
import {
  SLOPE_LEDGER_INSERT_SQL, SLOPE_LEDGER_INSERT_SQL_V2,
  SLOPE_LEDGER_INSERT_SQL_V3,
  enforcedExtraBytes, planSlopeLedgerRow,
  slopeLedgerInsertArgs, slopeLedgerInsertArgsV2,
  slopeLedgerInsertArgsV3,
  slopeLedgerTableExists,
} from "../slope-billing.mjs";
import { log } from "../structured-log.mjs";

// Gap trace (0043): baseline/reset/init waive the outage window;
// record when/where/how long so the waiver is auditable instead of
// estimated after the fact. Best-effort by design: pre-0043 (table
// absent) or any write failure must never break metering itself.
// Credential ref is stored only as a digest.
//
// Waived bytes (0048): the estimate is recorded WITH its
// derivation, never into the user ledger (waived traffic stays
// waived, not back-charged). Per direction, from data the write
// path already has:
//   - counter did not decrease (baseline over an outage): the
//     counter difference is the exact waived amount;
//   - counter decreased (reset): traffic since the last cursor
//     observation is partly unknowable (the old counter's final
//     increments died with the restart). Estimate =
//     max(pre-reset rate x gap window, fresh counter value),
//     where the rate comes from this credential's own samples in
//     the hour before the cursor and the fresh counter value is
//     a hard floor (post-restart traffic the rebaseline waives).
//     Rate extrapolation is capped at a 1h gap; beyond that, or
//     with no usable sample history, only the floor is recorded
//     and labelled counter_lower_bound -- a true "at least",
//     never dressed up as a total.
//   - nothing measurable (baseline with no cursor): status
//     'unknown', bytes NULL. No fabricated numbers.
// cursor_initialized is 'not_applicable': a new credential has
// no waived window, the row is a trace only.
export const WAIVED_RATE_MAX_GAP_SECONDS = 3600;
export const WAIVED_RATE_WINDOW_SECONDS = 3600;
export const WAIVED_RATE_MIN_SAMPLED_SECONDS = 30;

export function estimateWaivedBytes({
  cursorUploadBytes, cursorDownloadBytes,
  cumulativeUploadBytes, cumulativeDownloadBytes,
  gapSeconds, rateUploadBytesPerSecond = null,
  rateDownloadBytesPerSecond = null,
}) {
  const direction = (cursorBytes, cumulativeBytes, rate) => {
    if (cumulativeBytes >= cursorBytes) {
      return { bytes: cumulativeBytes - cursorBytes, kind: "exact" };
    }
    const floor = cumulativeBytes;
    if (Number.isFinite(rate) && rate >= 0
        && Number.isFinite(gapSeconds) && gapSeconds > 0
        && gapSeconds <= WAIVED_RATE_MAX_GAP_SECONDS) {
      return {
        bytes: Math.max(floor, Math.round(rate * gapSeconds)),
        kind: "rate_x_window", floorBytes: floor,
      };
    }
    return { bytes: floor, kind: "counter_lower_bound", floorBytes: floor };
  };
  const upload = direction(
    cursorUploadBytes, cumulativeUploadBytes, rateUploadBytesPerSecond);
  const download = direction(
    cursorDownloadBytes, cumulativeDownloadBytes,
    rateDownloadBytesPerSecond);
  const kinds = [upload.kind, download.kind];
  const status = kinds.every((k) => k === "exact")
    ? "exact" : "estimated";
  const method = status === "exact"
    ? "counter_difference"
    : kinds.includes("rate_x_window")
      ? "pre_reset_rate_x_window" : "counter_lower_bound";
  return {
    uploadBytes: upload.bytes, downloadBytes: download.bytes,
    status, method,
    detail: { gapSeconds: gapSeconds ?? null, upload, download },
  };
}

// This credential's own pre-gap sample rate (best-effort: any
// failure reads as "no rate", the estimate falls back to the
// counter floor). Zero-delta observations insert no sample, so
// no rows in the window also means the credential was idle --
// the floor is then the honest estimate on its own.
async function preGapSampleRate(db, {
  sourceRef, channelRef, edgeCredentialRef, beforeIso,
}) {
  try {
    const sinceIso = new Date(
      Date.parse(beforeIso) - WAIVED_RATE_WINDOW_SECONDS * 1000)
      .toISOString();
    const row = await db.prepare(
      `SELECT COUNT(*) AS rows,
              COALESCE(SUM(upload_bytes), 0) AS up,
              COALESCE(SUM(download_bytes), 0) AS down,
              COALESCE(SUM(CASE
                WHEN interval_ended_at > interval_started_at
                THEN (julianday(interval_ended_at)
                      - julianday(interval_started_at)) * 86400
                ELSE 0 END), 0) AS sampled_seconds
         FROM platform_usage_samples
        WHERE source_ref = ? AND channel_ref = ?
          AND edge_credential_ref = ?
          AND interval_ended_at > ? AND interval_ended_at <= ?`,
    ).bind(sourceRef, channelRef, edgeCredentialRef, sinceIso, beforeIso)
      .first();
    const sampledSeconds = Number(row?.sampled_seconds ?? 0);
    if (!row || Number(row.rows) < 1
        || sampledSeconds < WAIVED_RATE_MIN_SAMPLED_SECONDS) {
      return null;
    }
    return {
      uploadBytesPerSecond: Number(row.up) / sampledSeconds,
      downloadBytesPerSecond: Number(row.down) / sampledSeconds,
      sampleRows: Number(row.rows), sampledSeconds,
    };
  } catch { return null; }
}

// Waived estimate for a cumulative-counter gap event with an
// existing cursor (reset, or baseline over an outage).
async function waivedForCumulativeGap(db, {
  sourceRef, channelRef, edgeCredentialRef, cursor, observedAt,
  cumulativeUploadBytes, cumulativeDownloadBytes,
}) {
  const decreased = cumulativeUploadBytes < cursor.upload_bytes
    || cumulativeDownloadBytes < cursor.download_bytes;
  const rate = decreased ? await preGapSampleRate(db, {
    sourceRef, channelRef, edgeCredentialRef,
    beforeIso: cursor.observed_at,
  }) : null;
  const estimate = estimateWaivedBytes({
    cursorUploadBytes: cursor.upload_bytes,
    cursorDownloadBytes: cursor.download_bytes,
    cumulativeUploadBytes, cumulativeDownloadBytes,
    gapSeconds: Math.round(
      (Date.parse(observedAt) - Date.parse(cursor.observed_at)) / 1000),
    rateUploadBytesPerSecond: rate?.uploadBytesPerSecond ?? null,
    rateDownloadBytesPerSecond: rate?.downloadBytesPerSecond ?? null,
  });
  if (rate) {
    estimate.detail.rateSampleRows = rate.sampleRows;
    estimate.detail.rateSampledSeconds = Math.round(rate.sampledSeconds);
  }
  return estimate;
}

async function recordMeteringGapEvent(db, {
  sourceRef, channelRef, edgeCredentialRef, eventKind,
  gapStartedAt = null, gapEndedAt,
  waived = { uploadBytes: null, downloadBytes: null,
    status: "unknown", method: null, detail: {} },
}) {
  const gapMinutes = gapStartedAt
    ? Math.max(0, Math.round(
      (Date.parse(gapEndedAt) - Date.parse(gapStartedAt)) / 60_000))
    : null;
  log("warn", "metering_gap_recorded", {
    subjectRef: channelRef, eventKind, gapMinutes,
    gapStartedAt, gapEndedAt,
    waivedUploadBytes: waived.uploadBytes,
    waivedDownloadBytes: waived.downloadBytes,
    waivedEstimateStatus: waived.status,
    waivedEstimateMethod: waived.method,
  });
  const id = "gap_" + sha256([sourceRef, channelRef, edgeCredentialRef,
    eventKind, gapEndedAt].join("\0")).slice(0, 24);
  const credentialDigest = sha256(String(edgeCredentialRef)).slice(0, 24);
  const detailJson = JSON.stringify(waived.detail ?? {});
  const createdAt = new Date().toISOString();
  try {
    await db.prepare(
      `INSERT INTO platform_metering_gap_events
         (id, source_ref, channel_ref, credential_digest, event_kind,
          gap_started_at, gap_ended_at, gap_minutes,
          waived_upload_bytes, waived_download_bytes,
          waived_estimate_status, waived_estimate_method,
          detail_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id, sourceRef, channelRef, credentialDigest, eventKind,
      gapStartedAt, gapEndedAt, gapMinutes,
      waived.uploadBytes, waived.downloadBytes,
      waived.status, waived.method, detailJson, createdAt,
    ).run();
  } catch {
    // Pre-0048 shape (status/method columns absent): waived bytes
    // and detail still land. Pre-0043 both shapes fail and the
    // log line above is the trace; metering never breaks on this.
    try {
      await db.prepare(
        `INSERT INTO platform_metering_gap_events
           (id, source_ref, channel_ref, credential_digest, event_kind,
            gap_started_at, gap_ended_at, gap_minutes,
            waived_upload_bytes, waived_download_bytes,
            detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        id, sourceRef, channelRef, credentialDigest, eventKind,
        gapStartedAt, gapEndedAt, gapMinutes,
        waived.uploadBytes, waived.downloadBytes,
        detailJson, createdAt,
      ).run();
    } catch { /* pre-0043 or write failure: log line is the trace */ }
  }
}

const REF = /^[A-Za-z0-9._:-]{1,128}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const digestRef = (prefix, value) => prefix + "_" + sha256(value).slice(0, 24);
function reject(code) { throw Object.assign(new Error(code), { code }); }
function assertRef(value, code = "invalid_ref") {
  if (typeof value !== "string" || !REF.test(value)) reject(code);
  return value;
}
function assertKey(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{16,128}$/.test(value)) {
    reject("invalid_idempotency_key");
  }
  return value;
}

// Production mode (subscription takeover batch): no synthetic marker
// may exist in the bound D1 and the SQL guard is neutral, with
// authority atomicity from the epoch fence. Synthetic keeps the
// marker guard. Caller resolves the domain switch before dispatch.
const markerGuard = (gateMode) => markerGuardSql(gateMode);

async function assertIsolated(db, epoch, gateMode = "synthetic") {
  try { await assertGateMarker(db, gateMode); }
  catch { reject("checkout_isolation_required"); }
  await new WriterAuthorityGlobalRepository(db).assertWritableGlobal(epoch);
}

// Distribution command: entitlement -> issuance + link + desired
// state + material + pending notification, atomically. Replay of
// the same key with the same payload returns the existing rows;
// the same key with a different payload conflicts.
export async function distributeSubscriptionIsolated({
  db, epoch, accountId, entitlementId, nodeRef, channelRef,
  edgeCredentialRef, materialDigest, idempotencyKey, gateMode = "synthetic",
}) {
  await assertIsolated(db, epoch, gateMode);
  assertKey(idempotencyKey);
  for (const value of [accountId, entitlementId, nodeRef, channelRef, edgeCredentialRef]) {
    assertRef(value);
  }
  if (typeof materialDigest !== "string" || !DIGEST.test(materialDigest)) {
    reject("invalid_material_digest");
  }
  const payloadDigest = sha256(["distribute", accountId, entitlementId, nodeRef,
    channelRef, edgeCredentialRef, materialDigest].join("\0"));
  const requestId = digestRef("issreq", "distribution\0" + idempotencyKey);
  const existing = await db.prepare(
    "SELECT * FROM platform_issuance_requests WHERE id=?").bind(requestId)
    .first().catch(() => null);
  if (existing) {
    const meta = JSON.parse(existing.metadata_json || "{}");
    if (meta.distributionDigest !== payloadDigest) reject("idempotency_key_reused");
    const notification = await db.prepare(
      `SELECT status FROM platform_edge_desired_state_notifications
       WHERE node_ref=? AND channel_ref=? AND desired_state_ref=?`)
      .bind(nodeRef, channelRef, meta.desiredStateRef).first();
    return {
      requestId, linkId: meta.linkId, desiredStateRef: meta.desiredStateRef,
      generation: meta.generation, quotaBytes: meta.quotaBytes,
      notificationStatus: notification?.status ?? null, replayed: true,
    };
  }
  const entitlement = await db.prepare(
    "SELECT * FROM platform_entitlements WHERE id=?").bind(entitlementId)
    .first().catch(() => null);
  const now = new Date();
  if (!entitlement || entitlement.account_id !== accountId
      || entitlement.status !== "active"
      || Date.parse(entitlement.valid_from) > now.getTime()
      || Date.parse(entitlement.valid_until) <= now.getTime()
      || !Number.isSafeInteger(entitlement.traffic_limit_bytes)
      || entitlement.traffic_limit_bytes < 0) {
    reject("entitlement_unavailable");
  }
  const node = await db.prepare(
    "SELECT * FROM platform_edge_registered_nodes WHERE node_ref=?")
    .bind(nodeRef).first().catch(() => null);
  let channels = [];
  try { channels = JSON.parse(node?.channel_refs_json || "[]"); } catch { channels = []; }
  if (!node || node.status !== "active" || !channels.includes(channelRef)) {
    reject("node_unavailable");
  }
  const at = now.toISOString();
  const quotaBytes = entitlement.traffic_limit_bytes;
  const linkId = digestRef("link", requestId);
  const fingerprint = payloadDigest.slice(0, 24);
  const desiredStateRef = `desired_state_${channelRef}_${fingerprint}`;
  const generation = `gen_${fingerprint}`;
  const notificationId = digestRef("edge_state_notify",
    [nodeRef, channelRef, desiredStateRef].join("\0"));
  const metadata = JSON.stringify({
    distributionDigest: payloadDigest, channelRef, edgeCredentialRef,
    linkId, desiredStateRef, generation, quotaBytes,
  });
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  try {
    await f.batch([
      s(`INSERT INTO platform_issuance_requests(id,account_id,entitlement_id,
        approval_ref,status,quantity,node_id,purpose,requested_by_ref,
        created_at,updated_at,metadata_json)
        SELECT ?,?,?,?,CASE WHEN ${markerGuard(gateMode)}
        AND EXISTS(SELECT 1 FROM platform_accounts WHERE id=? AND status='active')
        AND EXISTS(SELECT 1 FROM platform_entitlements
          WHERE id=? AND account_id=? AND status='active'
            AND traffic_limit_bytes=? AND valid_until=?)
        AND EXISTS(SELECT 1 FROM platform_edge_registered_nodes n,
            json_each(n.channel_refs_json) j
          WHERE n.node_ref=? AND n.status='active' AND j.value=?)
        THEN 'issued' ELSE NULL END,1,?,'subscription_distribution',
        'worker_isolated',?,?,?`,
        requestId, accountId, entitlementId, digestRef("approval", requestId),
        accountId, entitlementId, accountId, quotaBytes, entitlement.valid_until,
        nodeRef, channelRef, nodeRef, at, at, metadata),
      s(`INSERT INTO platform_issued_subscription_links(id,request_id,tenant_ref,
        artifact_ref,status,created_at,updated_at) VALUES(?,?,?,?,'active',?,?)`,
        linkId, requestId, accountId, digestRef("artifact", requestId), at, at),
      // BWH issuance parity: quota counters count artifact issuance
      // per month (metric artifact_issuance), never traffic bytes;
      // traffic quota reads rollups. Replay returns before this
      // batch, so the increment lands exactly once per issuance.
      s(`INSERT INTO platform_quota_counters(account_id,entitlement_id,
        metric,period,amount,updated_at) VALUES(?,?,'artifact_issuance',?,1,?)
        ON CONFLICT(account_id,entitlement_id,metric,period) DO UPDATE SET
          amount=platform_quota_counters.amount+1,
          updated_at=excluded.updated_at`,
        accountId, entitlementId, at.slice(0, 7), at),
      s(`INSERT INTO agent_nodes(node_ref,status,created_at,updated_at)
        VALUES(?,'active',?,?) ON CONFLICT(node_ref) DO NOTHING`, nodeRef, at, at),
      s(`INSERT INTO agent_node_channels(node_ref,channel_ref,status)
        VALUES(?,?,'active') ON CONFLICT(node_ref,channel_ref) DO NOTHING`,
        nodeRef, channelRef),
      s(`UPDATE agent_desired_states SET status='superseded'
        WHERE node_ref=? AND status='active' AND desired_state_ref<>?`,
        nodeRef, desiredStateRef),
      s(`INSERT INTO agent_desired_states(desired_state_ref,node_ref,generation,
        status,issued_at,expires_at,created_at) VALUES(?,?,?,'active',?,?,?)`,
        desiredStateRef, nodeRef, generation, at, entitlement.valid_until, at),
      s(`INSERT INTO agent_desired_state_materials(desired_state_ref,channel_ref,
        edge_credential_ref,digest) VALUES(?,?,?,?)`,
        desiredStateRef, channelRef, edgeCredentialRef, materialDigest),
      s(`INSERT INTO platform_edge_desired_state_notifications(id,node_ref,
        channel_ref,desired_state_ref,generation,reason,status,created_at,updated_at)
        VALUES(?,?,?,?,?,'subscription_distribution','pending',?,?)`,
        notificationId, nodeRef, channelRef, desiredStateRef, generation, at, at),
    ]);
  } catch (error) {
    if (error instanceof WriterAuthorityGlobalError) throw error;
    const replay = await db.prepare(
      "SELECT metadata_json FROM platform_issuance_requests WHERE id=?")
      .bind(requestId).first().catch(() => null);
    if (replay) {
      const meta = JSON.parse(replay.metadata_json || "{}");
      if (meta.distributionDigest === payloadDigest) {
        return {
          requestId, linkId, desiredStateRef, generation, quotaBytes,
          notificationStatus: "pending", replayed: true,
        };
      }
      reject("idempotency_key_reused");
    }
    reject("distribution_not_completed");
  }
  return {
    requestId, linkId, desiredStateRef, generation, quotaBytes,
    notificationStatus: "pending", replayed: false,
  };
}

// Claim the single active distribution lease for a node+channel.
// Same key replays; a different key while a lease is active
// conflicts (duplicate claim is refused, never double-leased).
export async function claimDistributionLeaseIsolated({
  db, epoch, agentRef, nodeRef, channelRef, desiredStateRef,
  idempotencyKey, leaseMs = 120_000, gateMode = "synthetic",
}) {
  await assertIsolated(db, epoch, gateMode);
  assertKey(idempotencyKey);
  for (const value of [agentRef, nodeRef, channelRef, desiredStateRef]) assertRef(value);
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 900_000) {
    reject("invalid_lease");
  }
  const leaseRef = digestRef("lease", "distribution\0" + idempotencyKey);
  const now = new Date();
  const existing = await db.prepare(
    "SELECT * FROM platform_edge_agent_leases WHERE lease_ref=?").bind(leaseRef)
    .first().catch(() => null);
  if (existing) {
    if (existing.agent_ref !== agentRef || existing.node_ref !== nodeRef
        || existing.channel_ref !== channelRef
        || existing.desired_state_ref !== desiredStateRef) {
      reject("idempotency_key_reused");
    }
    if (existing.status === "active" && Date.parse(existing.expires_at) > now.getTime()) {
      return { leaseRef, expiresAt: existing.expires_at, replayed: true };
    }
    reject("distribution_lease_expired");
  }
  const at = now.toISOString();
  const expiresAt = new Date(now.getTime() + leaseMs).toISOString();
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  try {
    await f.batch([
      s(`UPDATE platform_edge_agent_leases SET status='expired'
        WHERE node_ref=? AND channel_ref=? AND status='active' AND expires_at<=?`,
        nodeRef, channelRef, at),
      s(`INSERT INTO platform_edge_agent_leases(lease_ref,agent_ref,node_ref,
        channel_ref,desired_state_ref,status,acquired_at,renewed_at,expires_at)
        SELECT ?,?,?,?, ?,CASE WHEN ${markerGuard(gateMode)}
        AND EXISTS(SELECT 1 FROM agent_desired_states
          WHERE desired_state_ref=? AND node_ref=? AND status='active')
        AND EXISTS(SELECT 1 FROM platform_edge_desired_state_notifications
          WHERE node_ref=? AND channel_ref=? AND desired_state_ref=?
            AND status IN ('pending','acknowledged'))
        AND NOT EXISTS(SELECT 1 FROM platform_edge_agent_leases
          WHERE node_ref=? AND channel_ref=? AND status='active')
        THEN 'active' ELSE NULL END,?,?,?`,
        leaseRef, agentRef, nodeRef, channelRef, desiredStateRef,
        desiredStateRef, nodeRef, nodeRef, channelRef, desiredStateRef,
        nodeRef, channelRef, at, at, expiresAt),
    ]);
  } catch (error) {
    if (error instanceof WriterAuthorityGlobalError) throw error;
    const replay = await db.prepare(
      "SELECT * FROM platform_edge_agent_leases WHERE lease_ref=?").bind(leaseRef)
      .first().catch(() => null);
    if (replay && replay.agent_ref === agentRef && replay.status === "active") {
      return { leaseRef, expiresAt: replay.expires_at, replayed: true };
    }
    const active = await db.prepare(
      `SELECT lease_ref FROM platform_edge_agent_leases
       WHERE node_ref=? AND channel_ref=? AND status='active' AND expires_at>?`)
      .bind(nodeRef, channelRef, at).first().catch(() => null);
    if (active) reject("distribution_lease_conflict");
    reject("distribution_lease_not_claimed");
  }
  return { leaseRef, expiresAt, replayed: false };
}

// Record an applied/failed receipt and advance the notification
// under the BWH rule. Replay of the same key is a no-op return.
export async function recordDistributionReceiptIsolated({
  db, epoch, channelRef, desiredStateRef, status,
  configTestOk = false, serviceActive = false, listenerUdp443 = false,
  addCount = 0, revokeCount = 0, rotateCount = 0, unchangedCount = 0,
  leaseRef = null, idempotencyKey, gateMode = "synthetic",
}) {
  await assertIsolated(db, epoch, gateMode);
  assertKey(idempotencyKey);
  assertRef(channelRef); assertRef(desiredStateRef);
  if (leaseRef !== null) assertRef(leaseRef);
  if (!["pending", "applied", "failed", "rolled_back", "drift_detected"].includes(status)) {
    reject("invalid_receipt_status");
  }
  for (const count of [addCount, revokeCount, rotateCount, unchangedCount]) {
    if (!Number.isSafeInteger(count) || count < 0) reject("invalid_receipt_counts");
  }
  const flags = [configTestOk, serviceActive, listenerUdp443].map((v) => v === true ? 1 : 0);
  const receiptId = digestRef("applyreceipt", "distribution\0" + idempotencyKey);
  const notificationOf = async () => (await db.prepare(
    `SELECT status FROM platform_edge_desired_state_notifications
     WHERE channel_ref=? AND desired_state_ref=?`)
    .bind(channelRef, desiredStateRef).first().catch(() => null))?.status ?? null;
  const existing = await db.prepare(
    "SELECT * FROM platform_edge_apply_receipts WHERE id=?").bind(receiptId)
    .first().catch(() => null);
  if (existing) {
    if (existing.channel_ref !== channelRef
        || existing.desired_state_ref !== desiredStateRef
        || existing.status !== status
        || existing.config_test_ok !== flags[0]
        || existing.service_active !== flags[1]
        || existing.listener_udp443 !== flags[2]) {
      reject("idempotency_key_reused");
    }
    return { receiptId, notificationStatus: await notificationOf(), replayed: true };
  }
  if (!(await notificationOf())) reject("desired_state_not_found");
  const at = new Date().toISOString();
  const effectiveApplied = status === "applied" && flags.every((v) => v === 1);
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  try {
    await f.batch([
      s(`INSERT INTO platform_edge_apply_receipts(id,channel_ref,desired_state_ref,
        status,add_count,revoke_count,rotate_count,unchanged_count,
        config_test_ok,service_active,listener_udp443,backup_ref,rollback_ref,
        applied_at,created_at)
        SELECT ?,?,?,CASE WHEN ${markerGuard(gateMode)}
        AND EXISTS(SELECT 1 FROM platform_edge_desired_state_notifications
          WHERE channel_ref=? AND desired_state_ref=?)
        THEN ? ELSE NULL END,?,?,?,?,?,?,?,NULL,NULL,?,?`,
        receiptId, channelRef, desiredStateRef, channelRef, desiredStateRef, status,
        addCount, revokeCount, rotateCount, unchangedCount,
        flags[0], flags[1], flags[2], status === "applied" ? at : null, at),
      s(`UPDATE platform_edge_desired_state_notifications
        SET status=CASE WHEN ? THEN 'applied' WHEN ? THEN 'failed' ELSE status END,
            updated_at=CASE WHEN ? OR ? THEN ? ELSE updated_at END
        WHERE channel_ref=? AND desired_state_ref=?
          AND status IN ('pending','acknowledged')`,
        effectiveApplied ? 1 : 0, status === "failed" ? 1 : 0,
        effectiveApplied ? 1 : 0, status === "failed" ? 1 : 0, at,
        channelRef, desiredStateRef),
      ...(leaseRef && effectiveApplied ? [s(
        `UPDATE platform_edge_agent_leases SET status='released'
         WHERE lease_ref=? AND status='active'`, leaseRef)] : []),
    ]);
  } catch (error) {
    if (error instanceof WriterAuthorityGlobalError) throw error;
    const replay = await db.prepare(
      "SELECT id FROM platform_edge_apply_receipts WHERE id=?").bind(receiptId)
      .first().catch(() => null);
    if (replay) {
      return { receiptId, notificationStatus: await notificationOf(), replayed: true };
    }
    reject("distribution_receipt_not_recorded");
  }
  return { receiptId, notificationStatus: await notificationOf(), replayed: false };
}

// Quota is per entitlement, not per channel credential: usage is
// spread across every channel rollup of the entitlement (vless /
// hy2 / tuic ...), so enforcement must aggregate all of them with
// the exact display caliber (/me/usage): per-row current-cycle
// usage via displayCycleUsageFromRollup, legacy rows without a
// cycle baseline contributing zero known bytes. Judging a single
// credential against the whole entitlement limit made the
// effective quota limit x channel count and over-quota supply was
// never suspended (2026-12-21: display 203/200 GB, nodes usable).
async function quotaView(db, accountId, entitlementId, edgeCredentialRef) {
  const entitlement = await db.prepare(
    "SELECT account_id, plan, valid_from, valid_until, traffic_limit_bytes FROM platform_entitlements WHERE id=?")
    .bind(entitlementId).first().catch(() => null);
  // (account_id, entitlement_id) composite index; entitlement alone
  // would full-scan rollups on every observation.
  const rollups = await db.prepare(
    "SELECT * FROM platform_usage_rollups WHERE account_id=? AND entitlement_id=?")
    .bind(entitlement?.account_id ?? accountId, entitlementId)
    .all().then((r) => r.results).catch(() => null) ?? [];
  const quotaBytes = entitlement?.traffic_limit_bytes ?? null;
  const binding = {
    plan: entitlement?.plan, validFrom: entitlement?.valid_from,
    validUntil: entitlement?.valid_until,
  };
  const nowIso = new Date().toISOString();
  let usedBytes = 0;
  let cycleUnknown = false;
  let legacyHistoryBytes = 0;
  let rollup = null;
  let cycleUsage = null;
  for (const row of rollups) {
    const cycle = displayCycleUsageFromRollup(row, binding, nowIso);
    usedBytes += cycle.totalBytes;
    cycleUnknown ||= cycle.cycleUnknown;
    legacyHistoryBytes += cycle.legacyHistoryBytes;
    if (row.edge_credential_ref === edgeCredentialRef) {
      rollup = row;
      cycleUsage = cycle;
    }
  }
  // Slope billing (0047): enforced extra bytes for the current
  // cycle count on top of raw usage; shadow rows never count.
  // Read fault / pre-0047 -> 0, quota stays raw (never suspend
  // on a slope fault).
  const slopeExtraBytes = await enforcedExtraBytes(db, {
    entitlementId,
    cycleStartedAt: usageCycleForBinding(binding, nowIso)?.startedAt ?? null,
  });
  const rawUsedBytes = usedBytes;
  usedBytes += slopeExtraBytes;
  const exhausted = quotaBytes > 0 ? usedBytes >= quotaBytes : null;
  return {
    quotaBytes,
    usedBytes,
    rawUsedBytes,
    slopeExtraBytes,
    remainingBytes: quotaBytes > 0 ? Math.max(0, quotaBytes - usedBytes) : null,
    exhausted,
    // Quota enforcement decision, mirroring BWH quotaDecision: the
    // collector-side lifecycle gate suspends traffic supply on
    // suspend_required; metering itself never mutates supply.
    quotaEnforcement: quotaBytes > 0
      ? (exhausted ? "suspend_required" : "within_quota")
      : "unmetered_no_limit",
    lifecycleAction: exhausted ? "traffic_supply_suspend_required" : null,
    // Aggregate scope evidence: usedBytes is the entitlement-wide
    // sum over rollupCount channel rollups, same caliber as display.
    rollupCount: rollups.length,
    cycleUnknown,
    legacyHistoryBytes,
    rollup: rollup ? {
      uploadBytes: cycleUsage.uploadBytes, downloadBytes: cycleUsage.downloadBytes,
      totalBytes: cycleUsage.totalBytes, lastObservedAt: rollup.last_observed_at,
      cycleStartedAt: rollup.cycle_started_at ?? null,
    } : null,
  };
}

async function cycleBaselineFor(db, entitlementId, edgeCredentialRef, observedAt) {
  const [entitlement, rollup] = await Promise.all([
    db.prepare("SELECT plan, valid_from, valid_until FROM platform_entitlements WHERE id=?")
      .bind(entitlementId).first().catch(() => null),
    db.prepare("SELECT * FROM platform_usage_rollups WHERE edge_credential_ref=?")
      .bind(edgeCredentialRef).first().catch(() => null),
  ]);
  return rollupCycleBaselineForWrite(rollup, {
    plan: entitlement?.plan, validFrom: entitlement?.valid_from,
    validUntil: entitlement?.valid_until,
  }, observedAt);
}

const ROLLUP_UPSERT = `INSERT INTO platform_usage_rollups(edge_credential_ref,account_id,
        entitlement_id,request_id,channel_ref,upload_bytes,download_bytes,
        total_bytes,last_observed_at,updated_at,cycle_started_at,
        cycle_baseline_upload_bytes,cycle_baseline_download_bytes,
        cycle_baseline_total_bytes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(edge_credential_ref) DO UPDATE SET
          account_id=excluded.account_id,
          entitlement_id=excluded.entitlement_id,
          request_id=excluded.request_id,
          upload_bytes=platform_usage_rollups.upload_bytes+excluded.upload_bytes,
          download_bytes=platform_usage_rollups.download_bytes+excluded.download_bytes,
          total_bytes=platform_usage_rollups.total_bytes+excluded.total_bytes,
          last_observed_at=excluded.last_observed_at,
          updated_at=excluded.updated_at,
          cycle_started_at=excluded.cycle_started_at,
          cycle_baseline_upload_bytes=excluded.cycle_baseline_upload_bytes,
          cycle_baseline_download_bytes=excluded.cycle_baseline_download_bytes,
          cycle_baseline_total_bytes=excluded.cycle_baseline_total_bytes`;

// Metering scope: the issuance binding (request/account/entitlement
// exact) plus a persistent credential binding for this channel.
// The credential binding is either an agent desired-state material
// (distribution path) or the portal edge credential row every
// issuance vehicle writes at mint time (commerce / giftcard /
// admin-generated links). Without the portal row, a freshly minted
// credential had neither material nor rollup and its first report
// was metering_scope_denied forever, so usage never started.
// Production takeover fallback: derive scope from the migrated
// rollup row, caller ids matching exactly.
async function meteringScopeAuthorized(db, {
  channelRef, edgeCredentialRef, accountId, entitlementId, requestId,
  gateMode,
}) {
  const binding = await db.prepare(
    `SELECT 1 AS ok FROM platform_issuance_requests
     WHERE id=? AND account_id=? AND entitlement_id=?`)
    .bind(requestId, accountId, entitlementId).first().catch(() => null);
  if (binding) {
    const material = await db.prepare(
      `SELECT 1 AS ok FROM agent_desired_state_materials
       WHERE channel_ref=? AND edge_credential_ref=? LIMIT 1`)
      .bind(channelRef, edgeCredentialRef).first().catch(() => null);
    if (material) return true;
    const portalCredential = await db.prepare(
      `SELECT 1 AS ok FROM platform_portal_edge_credentials
       WHERE request_id=? AND edge_channel_ref=? AND edge_credential_ref=?
       LIMIT 1`)
      .bind(requestId, channelRef, edgeCredentialRef).first().catch(() => null);
    if (portalCredential) return true;
  }
  if (gateMode !== "production") return false;
  const rollupScope = await db.prepare(
    `SELECT account_id, entitlement_id, request_id, channel_ref
     FROM platform_usage_rollups WHERE edge_credential_ref=?`)
    .bind(edgeCredentialRef).first().catch(() => null);
  return Boolean(rollupScope
    && rollupScope.account_id === accountId
    && rollupScope.entitlement_id === entitlementId
    && rollupScope.request_id === requestId
    && rollupScope.channel_ref === channelRef);
}

// Binding resolution for collectors that cannot resolve locally.
// Since C1 the production write authority is D1, so credentials
// minted after the cutover (admin links, giftcards, commerce,
// portal purchases) exist only in D1; the BWH collector's local
// SQLite has no row for them and its binding lookup dropped every
// observation before it reached this Worker. The collector now
// forwards unresolved observations with only source/channel/
// credential/bytes and the Worker -- already the metering
// authority -- resolves the binding here: the persistent portal
// edge credential row (exact channel + credential, unique index on
// the credential ref), then the portal access request's primary
// credential, then (production only) the migrated rollup row.
// Only active link + issued request + active entitlement rows
// resolve; anything else stays metering_scope_denied and is
// counted collector-side instead of silently dropped.
// Exported for the Admin collection self-test, which must judge
// resolvability by this exact logic instead of a copied variant.
export async function resolveMeteringBinding(db, {
  channelRef, edgeCredentialRef, gateMode,
}) {
  const joins = `
    JOIN platform_issuance_requests r ON r.id = c.request_id
    JOIN platform_entitlements e ON e.id = r.entitlement_id
    JOIN platform_issued_subscription_links l ON l.request_id = r.id
    LEFT JOIN platform_portal_access_requests p ON p.id = r.id
    WHERE c.edge_credential_ref = ? AND c.edge_channel_ref = ?
      AND l.status = 'active' AND r.status = 'issued'
      AND e.status = 'active'
    LIMIT 2`;
  const pick = (rows) => {
    const byRequest = new Map();
    for (const row of rows || []) {
      if (row?.request_id) byRequest.set(row.request_id, row);
    }
    if (byRequest.size !== 1) return null;
    const row = byRequest.values().next().value;
    return {
      accountId: row.account_id,
      entitlementId: row.entitlement_id,
      requestId: row.request_id,
      // Authoritative owner for the collector lifecycle gate; null
      // when the request has no portal carrier row (e.g. data pack).
      portalUserRef: row.portal_user_ref ?? null,
    };
  };
  const credentialRows = await db.prepare(
    `SELECT r.id AS request_id, r.account_id, r.entitlement_id, p.portal_user_ref
     FROM platform_portal_edge_credentials c ${joins}`)
    .bind(edgeCredentialRef, channelRef).all()
    .then((r) => r.results).catch(() => null);
  const fromCredential = pick(credentialRows);
  if (fromCredential) return fromCredential;
  const accessRows = await db.prepare(
    `SELECT r.id AS request_id, r.account_id, r.entitlement_id, p.portal_user_ref
     FROM platform_portal_access_requests c ${joins.replace(
       "c.request_id", "c.id")}`)
    .bind(edgeCredentialRef, channelRef).all()
    .then((r) => r.results).catch(() => null);
  const fromAccess = pick(accessRows);
  if (fromAccess) return fromAccess;
  if (gateMode !== "production") return null;
  const rollup = await db.prepare(
    `SELECT account_id, entitlement_id, request_id
     FROM platform_usage_rollups
     WHERE edge_credential_ref = ? AND channel_ref = ? LIMIT 1`)
    .bind(edgeCredentialRef, channelRef).first().catch(() => null);
  return rollup ? {
    accountId: rollup.account_id,
    entitlementId: rollup.entitlement_id,
    requestId: rollup.request_id,
    portalUserRef: rollup.account_id,
  } : null;
}

// Caller ids are all-or-nothing: with all three, the existing
// exact scope check decides; with none (or a partial set that must
// match), the Worker resolves the binding from D1. Returns the
// authoritative ids or rejects metering_scope_denied.
async function authorizeMeteringScope(db, {
  channelRef, edgeCredentialRef, accountId, entitlementId, requestId,
  gateMode,
}) {
  const supplied = { accountId, entitlementId, requestId };
  const present = Object.entries(supplied)
    .filter(([, value]) => value !== undefined && value !== null && value !== "");
  for (const [, value] of present) assertRef(value);
  if (present.length === 3) {
    if (!await meteringScopeAuthorized(db, {
      channelRef, edgeCredentialRef, accountId, entitlementId, requestId,
      gateMode,
    })) reject("metering_scope_denied");
    const portal = await db.prepare(
      "SELECT portal_user_ref FROM platform_portal_access_requests WHERE id=?")
      .bind(requestId).first().catch(() => null);
    return { ...supplied, portalUserRef: portal?.portal_user_ref ?? null };
  }
  const resolved = await resolveMeteringBinding(db, {
    channelRef, edgeCredentialRef, gateMode,
  });
  if (!resolved
      || present.some(([key, value]) => resolved[key] !== value)) {
    reject("metering_scope_denied");
  }
  return resolved;
}

// Slope ledger statement for one sample, or null when slope
// billing is off / pre-0047 / unplannable. Lands in the same
// fenced batch as sample+rollup so billed bytes can never exist
// without the raw sample (or vice versa). Shadow rows deduct
// nothing; enforce rows are counted by quotaView.
async function slopeLedgerStatement(db, slopeBilling, sample, s, at) {
  if (!slopeBilling || slopeBilling.mode === "off") return null;
  if (!await slopeLedgerTableExists(db)) return null;
  const row = await planSlopeLedgerRow(db, slopeBilling, sample);
  if (!row) return null;
  // Layer-split rows (0051 columns probed present) carry the
  // base/correction attribution; verification rows (0054
  // column probed present) additionally carry the frozen
  // shadow's verification marker; legacy rows keep the
  // pre-0051 insert so the deploy window behaves exactly as
  // before at every step.
  const statement = row.verificationSplit
    ? s(SLOPE_LEDGER_INSERT_SQL_V3, ...slopeLedgerInsertArgsV3(row, at))
    : row.layerSplit
      ? s(SLOPE_LEDGER_INSERT_SQL_V2, ...slopeLedgerInsertArgsV2(row, at))
      : s(SLOPE_LEDGER_INSERT_SQL, ...slopeLedgerInsertArgs(row, at));
  return {
    statement,
    kind: row.kind, multiplier: row.multiplier,
    extraBytes: row.extraBytes,
  };
}

// Cumulative counter observation -> delta sample + rollup + cursor,
// mirroring BWH recordCumulativeUsageSample statuses.
export async function recordCumulativeUsageIsolated({
  db, epoch, sourceRef, channelRef, edgeCredentialRef, accountId,
  entitlementId, requestId, observedAt, cumulativeUploadBytes,
  cumulativeDownloadBytes, gateMode = "synthetic", baseline = false,
  slopeBilling = null,
}) {
  await assertIsolated(db, epoch, gateMode);
  for (const value of [sourceRef, channelRef, edgeCredentialRef]) assertRef(value);
  for (const value of [cumulativeUploadBytes, cumulativeDownloadBytes]) {
    if (!Number.isSafeInteger(value) || value < 0) reject("invalid_usage_counter");
  }
  if (typeof observedAt !== "string" || !Number.isFinite(Date.parse(observedAt))) {
    reject("invalid_observed_at");
  }
  // Future-dated observations (node clock ahead) would park the
  // cursor in the future and make honest reports stale; reject
  // beyond a 5-minute tolerance. Baseline path included.
  if (Date.parse(observedAt) > Date.now() + 5 * 60_000) {
    reject("invalid_observed_at_future");
  }
  let portalUserRef;
  ({ accountId, entitlementId, requestId, portalUserRef } = await authorizeMeteringScope(db, {
    channelRef, edgeCredentialRef, accountId, entitlementId, requestId,
    gateMode,
  }));
  const at = new Date().toISOString();
  const cursor = await db.prepare(
    `SELECT * FROM platform_usage_counter_cursors
     WHERE source_ref=? AND channel_ref=? AND edge_credential_ref=?`)
    .bind(sourceRef, channelRef, edgeCredentialRef).first().catch(() => null);
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  const cursorUpsert = (epochValue) => s(
    `INSERT INTO platform_usage_counter_cursors(source_ref,channel_ref,
      edge_credential_ref,upload_bytes,download_bytes,observed_at,epoch,updated_at)
     VALUES(?,?,?,?,?,?,?,?)
     ON CONFLICT(source_ref,channel_ref,edge_credential_ref) DO UPDATE SET
      upload_bytes=excluded.upload_bytes, download_bytes=excluded.download_bytes,
      observed_at=excluded.observed_at, epoch=excluded.epoch,
      updated_at=excluded.updated_at`,
    sourceRef, channelRef, edgeCredentialRef, cumulativeUploadBytes,
    cumulativeDownloadBytes, observedAt, epochValue, at);
  const finish = async (status, inserted, cursorEpoch, sampleId = null) => ({
    status, inserted, sampleId, cursorEpoch,
    accountId, entitlementId, requestId, portalUserRef: portalUserRef ?? null,
    ...(await quotaView(db, accountId, entitlementId, edgeCredentialRef)),
  });
  // Explicit baseline (clean restart after a collector outage):
  // move the cursor to the current cumulative value and record
  // NOTHING. Traffic from the outage window is waived, never
  // back-charged as a lump into the current cycle. One baseline
  // run, then normal collection resumes from this point.
  if (baseline === true) {
    if (cursor && Date.parse(observedAt) <= Date.parse(cursor.observed_at)) {
      return finish("stale_observation", false, cursor.epoch);
    }
    const baselineEpoch = cursor ? cursor.epoch + 1 : 0;
    await f.batch([cursorUpsert(baselineEpoch)]);
    await recordMeteringGapEvent(db, {
      sourceRef, channelRef, edgeCredentialRef,
      eventKind: "baseline_recorded",
      gapStartedAt: cursor?.observed_at ?? null, gapEndedAt: observedAt,
      // No cursor: the waived window cannot be measured at all.
      waived: cursor ? await waivedForCumulativeGap(db, {
        sourceRef, channelRef, edgeCredentialRef, cursor, observedAt,
        cumulativeUploadBytes, cumulativeDownloadBytes,
      }) : {
        uploadBytes: null, downloadBytes: null, status: "unknown",
        method: null, detail: { reason: "baseline_without_cursor" },
      },
    });
    return finish("baseline_recorded", false, baselineEpoch);
  }
  try {
    if (!cursor) {
      await f.batch([s(
        `INSERT INTO platform_usage_counter_cursors(source_ref,channel_ref,
          edge_credential_ref,upload_bytes,download_bytes,observed_at,epoch,updated_at)
         SELECT ?,?,?,CASE WHEN ${markerGuard(gateMode)}
         AND NOT EXISTS(SELECT 1 FROM platform_usage_counter_cursors
           WHERE source_ref=? AND channel_ref=? AND edge_credential_ref=?)
         THEN ? ELSE NULL END,?,?,0,?`,
        sourceRef, channelRef, edgeCredentialRef,
        sourceRef, channelRef, edgeCredentialRef,
        cumulativeUploadBytes, cumulativeDownloadBytes, observedAt, at)]);
      await recordMeteringGapEvent(db, {
        sourceRef, channelRef, edgeCredentialRef,
        eventKind: "cursor_initialized", gapEndedAt: observedAt,
        // Trace only: a new credential has no waived window and
        // must not surface as a gap alert (metering-health).
        waived: {
          uploadBytes: null, downloadBytes: null,
          status: "not_applicable", method: null,
          detail: { reason: "new_credential_initialization" },
        },
      });
      return finish("cursor_initialized", false, 0);
    }
    if (Date.parse(observedAt) <= Date.parse(cursor.observed_at)) {
      return finish("stale_observation", false, cursor.epoch);
    }
    if (cumulativeUploadBytes < cursor.upload_bytes
        || cumulativeDownloadBytes < cursor.download_bytes) {
      await f.batch([cursorUpsert(cursor.epoch + 1)]);
      await recordMeteringGapEvent(db, {
        sourceRef, channelRef, edgeCredentialRef,
        eventKind: "counter_reset_detected",
        gapStartedAt: cursor.observed_at, gapEndedAt: observedAt,
        waived: await waivedForCumulativeGap(db, {
          sourceRef, channelRef, edgeCredentialRef, cursor, observedAt,
          cumulativeUploadBytes, cumulativeDownloadBytes,
        }),
      });
      return finish("counter_reset_detected", false, cursor.epoch + 1);
    }
    const uploadBytes = cumulativeUploadBytes - cursor.upload_bytes;
    const downloadBytes = cumulativeDownloadBytes - cursor.download_bytes;
    if (uploadBytes === 0 && downloadBytes === 0) {
      await f.batch([cursorUpsert(cursor.epoch)]);
      return finish("no_delta", false, cursor.epoch);
    }
    const sampleDigest = "sha256:" + sha256([sourceRef, channelRef,
      edgeCredentialRef, requestId, cursor.epoch, cumulativeUploadBytes,
      cumulativeDownloadBytes].join("\0"));
    const sampleId = "usage_" + sampleDigest.slice(7, 31);
    const prior = await db.prepare(
      "SELECT id FROM platform_usage_samples WHERE sample_digest=?")
      .bind(sampleDigest).first().catch(() => null);
    if (prior) {
      await f.batch([cursorUpsert(cursor.epoch)]);
      return finish("already_recorded", false, cursor.epoch, prior.id);
    }
    const baseline = await cycleBaselineFor(db, entitlementId, edgeCredentialRef, observedAt);
    const slope = await slopeLedgerStatement(db, slopeBilling, {
      sampleId, accountId, entitlementId, channelRef,
      rawUploadBytes: uploadBytes, rawDownloadBytes: downloadBytes,
      cycleStartedAt: baseline?.cycleStartedAt ?? null, observedAt,
    }, s, at);
    await f.batch([
      s(`INSERT INTO platform_usage_samples(id,source_ref,channel_ref,
        edge_credential_ref,account_id,entitlement_id,request_id,observed_at,
        interval_started_at,interval_ended_at,upload_bytes,download_bytes,
        total_bytes,sample_digest,created_at)
        SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,CASE WHEN ${markerGuard(gateMode)}
        AND EXISTS(SELECT 1 FROM platform_usage_counter_cursors
          WHERE source_ref=? AND channel_ref=? AND edge_credential_ref=?
            AND upload_bytes=? AND download_bytes=? AND epoch=?)
        THEN ? ELSE NULL END,?`,
        sampleId, sourceRef, channelRef, edgeCredentialRef, accountId,
        entitlementId, requestId, observedAt, cursor.observed_at, observedAt,
        uploadBytes, downloadBytes, uploadBytes + downloadBytes,
        sourceRef, channelRef, edgeCredentialRef,
        cursor.upload_bytes, cursor.download_bytes, cursor.epoch,
        sampleDigest, at),
      s(ROLLUP_UPSERT,
        edgeCredentialRef, accountId, entitlementId, requestId, channelRef,
        uploadBytes, downloadBytes, uploadBytes + downloadBytes, observedAt, at,
        baseline?.cycleStartedAt ?? null, baseline?.baselineUploadBytes ?? 0,
        baseline?.baselineDownloadBytes ?? 0, baseline?.baselineTotalBytes ?? 0),
      cursorUpsert(cursor.epoch),
      ...(slope ? [slope.statement] : []),
    ]);
    const done = await finish("calculated", true, cursor.epoch, sampleId);
    if (slope) done.slopeBilling = {
      kind: slope.kind, multiplier: slope.multiplier,
      extraBytes: slope.extraBytes,
    };
    return done;
  } catch (error) {
    if (error instanceof WriterAuthorityGlobalError) throw error;
    if (error?.code) throw error;
    reject("metering_not_recorded");
  }
}

// Delta (read-and-clear) observation -> sample + rollup, mirroring
// BWH recordUsageSample. Idempotent by the BWH sample-digest
// formula: replaying the same delta returns already_recorded and
// never double-counts the rollup.
export async function recordDeltaUsageIsolated({
  db, epoch, sourceRef, channelRef, edgeCredentialRef, accountId,
  entitlementId, requestId, observedAt, intervalStartedAt,
  intervalEndedAt, uploadBytes, downloadBytes, gateMode = "synthetic",
  baseline = false, slopeBilling = null,
}) {
  await assertIsolated(db, epoch, gateMode);
  for (const value of [sourceRef, channelRef, edgeCredentialRef]) assertRef(value);
  for (const value of [uploadBytes, downloadBytes]) {
    if (!Number.isSafeInteger(value) || value < 0) reject("invalid_usage_counter");
  }
  for (const value of [observedAt, intervalStartedAt, intervalEndedAt]) {
    if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
      reject("invalid_observed_at");
    }
  }
  if (Date.parse(observedAt) > Date.now() + 5 * 60_000) {
    reject("invalid_observed_at_future");
  }
  let portalUserRef;
  ({ accountId, entitlementId, requestId, portalUserRef } = await authorizeMeteringScope(db, {
    channelRef, edgeCredentialRef, accountId, entitlementId, requestId,
    gateMode,
  }));
  const sampleDigest = "sha256:" + sha256([sourceRef, channelRef,
    edgeCredentialRef, observedAt, intervalStartedAt, intervalEndedAt,
    String(uploadBytes), String(downloadBytes)].join("\0"));
  const sampleId = "usage_" + sampleDigest.slice(7, 31);
  const finish = async (status, inserted, id = null) => ({
    status, inserted, sampleId: id,
    accountId, entitlementId, requestId, portalUserRef: portalUserRef ?? null,
    ...(await quotaView(db, accountId, entitlementId, edgeCredentialRef)),
  });
  // Explicit baseline (clean restart): the collector has already
  // read-and-cleared the accumulated delta; discard it here so the
  // outage window is waived instead of landing as one lump.
  if (baseline === true) {
    await recordMeteringGapEvent(db, {
      sourceRef, channelRef, edgeCredentialRef,
      eventKind: "baseline_discarded",
      gapStartedAt: intervalStartedAt, gapEndedAt: intervalEndedAt,
      // The discarded read-and-clear delta IS the waived amount.
      waived: {
        uploadBytes, downloadBytes, status: "exact",
        method: "discarded_delta", detail: {},
      },
    });
    return finish("baseline_discarded", false);
  }
  const prior = await db.prepare(
    "SELECT id FROM platform_usage_samples WHERE sample_digest=?")
    .bind(sampleDigest).first().catch(() => null);
  if (prior) return finish("already_recorded", false, prior.id);
  if (uploadBytes === 0 && downloadBytes === 0) {
    return finish("no_delta", false);
  }
  const at = new Date().toISOString();
  const f = createEpochFencedD1Global(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  try {
    const baseline = await cycleBaselineFor(db, entitlementId, edgeCredentialRef, observedAt);
    const slope = await slopeLedgerStatement(db, slopeBilling, {
      sampleId, accountId, entitlementId, channelRef,
      rawUploadBytes: uploadBytes, rawDownloadBytes: downloadBytes,
      cycleStartedAt: baseline?.cycleStartedAt ?? null, observedAt,
    }, s, at);
    await f.batch([
      s(`INSERT INTO platform_usage_samples(id,source_ref,channel_ref,
        edge_credential_ref,account_id,entitlement_id,request_id,observed_at,
        interval_started_at,interval_ended_at,upload_bytes,download_bytes,
        total_bytes,sample_digest,created_at)
        SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,CASE WHEN ${markerGuard(gateMode)}
        THEN ? ELSE NULL END,?`,
        sampleId, sourceRef, channelRef, edgeCredentialRef, accountId,
        entitlementId, requestId, observedAt, intervalStartedAt,
        intervalEndedAt, uploadBytes, downloadBytes,
        uploadBytes + downloadBytes, sampleDigest, at),
      s(ROLLUP_UPSERT,
        edgeCredentialRef, accountId, entitlementId, requestId, channelRef,
        uploadBytes, downloadBytes, uploadBytes + downloadBytes, observedAt, at,
        baseline?.cycleStartedAt ?? null, baseline?.baselineUploadBytes ?? 0,
        baseline?.baselineDownloadBytes ?? 0, baseline?.baselineTotalBytes ?? 0),
      ...(slope ? [slope.statement] : []),
    ]);
    const done = await finish("calculated", true, sampleId);
    if (slope) done.slopeBilling = {
      kind: slope.kind, multiplier: slope.multiplier,
      extraBytes: slope.extraBytes,
    };
    return done;
  } catch (error) {
    if (error instanceof WriterAuthorityGlobalError) throw error;
    if (error?.code) throw error;
    const replay = await db.prepare(
      "SELECT id FROM platform_usage_samples WHERE sample_digest=?")
      .bind(sampleDigest).first().catch(() => null);
    if (replay) return finish("already_recorded", false, replay.id);
    reject("metering_not_recorded");
  }
}

// Usage sample retention: 45 days default (Yi 2026-12-28,
// shortened from 90), configurable. Only
// samples age out; rollups (the cumulative projection) and cursors
// (the delta baseline) are retained, matching the migration policy
// of moving rollup/cursor only.
export const DEFAULT_USAGE_SAMPLE_RETENTION_DAYS = 45;

export function parseUsageSampleRetentionDays(value) {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_USAGE_SAMPLE_RETENTION_DAYS;
  }
  const days = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(days) || days < 1 || days > 3650) {
    reject("invalid_usage_retention_days");
  }
  return days;
}

export async function pruneUsageSamplesIsolated({
  db, epoch, retentionDays, now = new Date(), gateMode = "synthetic",
} = {}) {
  await assertIsolated(db, epoch, gateMode);
  const days = parseUsageSampleRetentionDays(retentionDays);
  const at = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(at.getTime())) reject("invalid_observed_at");
  const cutoff = new Date(at.getTime() - days * 86_400_000).toISOString();
  const f = createEpochFencedD1Global(db, epoch);
  const statements = [f.prepare(
    `DELETE FROM platform_usage_samples
     WHERE observed_at < ? AND ${markerGuard(gateMode)}`).bind(cutoff)];
  // Shadow ledger rows age out with the samples they mirror;
  // enforce/reversal rows are billing facts, never pruned.
  if (await slopeLedgerTableExists(db)) {
    statements.push(f.prepare(
      `DELETE FROM platform_slope_billing_ledger
       WHERE kind='shadow' AND observed_at < ?
         AND ${markerGuard(gateMode)}`).bind(cutoff));
  }
  const results = await f.batch(statements);
  const deleted = results?.[0]?.meta?.changes ?? results?.[0]?.changes ?? 0;
  const shadowDeleted = results?.[1]?.meta?.changes
    ?? results?.[1]?.changes ?? 0;
  return { retentionDays: days, cutoff, deleted, shadowDeleted };
}
