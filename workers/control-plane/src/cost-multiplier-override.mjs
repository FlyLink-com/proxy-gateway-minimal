// Cost multiplier operator override (2027-01-01, Yi approved;
// design: dashboard-gap-remediation operator-override-design.md,
// migration 0053).
//
// multiplier_status is recomputed deterministically by the
// metering-health evaluator every tick, so a hand edit of the
// reconciliation row cannot unfreeze anything (proven live
// 2027-01-01: frozen -> yellow reverted within one tick while
// the day's gap events still fed the verdict). An override is
// the durable form of that hand edit: a row the EVALUATOR
// honours while it recomputes, carrying operator, reason and
// expiry, with an append-only event trail.
//
// Semantics, deliberately narrow:
//   * target is 'yellow' only -- an override asserts "this
//     freeze is dirty data", never "the observation is fine".
//     Yellow keeps the base layer at the anchor and lets the
//     correction layer only converge (see cost-multiplier.mjs),
//     so a misused override cannot wash a truly red day green.
//   * duration is capped at 72h (API validation + DB CHECK).
//   * status is derived, never stored: revoked_at set ->
//     revoked; now >= expires_at -> expired; else active.
//   * the evaluator exempts only the external freeze input
//     (gap day / non-ok verdict); the control law's internal
//     sanity guards and insufficient_sample stay unexempted.

import { NODE_TRAFFIC_NODE_CHANNELS }
  from "./commerce/node-traffic-metering-isolated.mjs";

export const OVERRIDE_TARGET_STATUS = "yellow";
export const OVERRIDE_MAX_DURATION_HOURS = 72;
export const OVERRIDE_MIN_DURATION_HOURS = 1;
export const OVERRIDE_REASON_MAX_LENGTH = 500;
export const OVERRIDE_HISTORY_LIMIT = 5;

const newId = (prefix) => `${prefix}_${crypto.randomUUID()}`;

export function overrideStatusOf(row, atIso) {
  if (!row) return null;
  if (row.revoked_at) return "revoked";
  return atIso >= row.expires_at ? "expired" : "active";
}

// Snake-case projection, matching the admin-cost-multiplier/v1
// read contract the Admin frontend already parses; the write
// routes return the same shape so there is exactly one override
// contract on this surface.
export function overrideProjection(row, atIso) {
  if (!row) return null;
  return {
    id: row.id,
    node_ref: row.node_ref,
    target_status: row.target_status,
    reason: row.reason,
    created_by: row.created_by,
    created_at: row.created_at,
    effective_at: row.effective_at,
    expires_at: row.expires_at,
    status: overrideStatusOf(row, atIso),
    revoked_at: row.revoked_at ?? null,
    revoked_by: row.revoked_by ?? null,
    revoke_reason: row.revoke_reason ?? null,
  };
}

function parseDetail(detailJson) {
  if (typeof detailJson !== "string" || !detailJson) return null;
  try {
    const parsed = JSON.parse(detailJson);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed : null;
  } catch { return null; }
}

export function overrideEventProjection(row) {
  return {
    id: row.id,
    override_id: row.override_id,
    event_kind: row.event_kind,
    actor: row.actor,
    detail: parseDetail(row.detail_json),
    created_at: row.created_at,
  };
}

// The node's currently active override at `atIso`, or null.
// At most one can exist per node by construction (the create
// path refuses a second); ORDER BY still pins a deterministic
// winner if data ever disagrees.
export async function findActiveOverride(db, nodeRef, atIso) {
  const row = await db.prepare(
    `SELECT * FROM platform_cost_multiplier_overrides
      WHERE node_ref = ? AND revoked_at IS NULL
        AND effective_at <= ? AND expires_at > ?
      ORDER BY created_at DESC LIMIT 1`,
  ).bind(nodeRef, atIso, atIso).first();
  return row ?? null;
}

export async function findOverrideById(db, overrideId) {
  const row = await db.prepare(
    "SELECT * FROM platform_cost_multiplier_overrides WHERE id = ?",
  ).bind(overrideId).first();
  return row ?? null;
}

export async function listOverrideEvents(db, nodeRef, limit) {
  const { results } = await db.prepare(
    `SELECT * FROM platform_cost_multiplier_override_events
      WHERE node_ref = ?
      ORDER BY created_at DESC, id DESC LIMIT ?`,
  ).bind(nodeRef, limit).all();
  return (results ?? []).map(overrideEventProjection);
}

// A node is a valid override target when the metering plane
// knows it: the static channel map, or any reconciled day.
export async function isKnownMeteringNode(db, nodeRef) {
  if (Object.hasOwn(NODE_TRAFFIC_NODE_CHANNELS, nodeRef)) return true;
  try {
    const row = await db.prepare(
      `SELECT 1 AS known FROM platform_metering_daily_reconciliation
        WHERE node_ref = ? LIMIT 1`,
    ).bind(nodeRef).first();
    return row != null;
  } catch { return false; }
}

function eventStatement(db, {
  overrideId, nodeRef, eventKind, actor, detail, atIso,
}) {
  return db.prepare(
    `INSERT INTO platform_cost_multiplier_override_events
       (id, override_id, node_ref, event_kind, actor, detail_json,
        created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(newId("cmove"), overrideId, nodeRef, eventKind, actor,
    detail ? JSON.stringify(detail) : null, atIso);
}

// Create an override + its created event in one batch. The
// caller (write route) has already validated shape and gates;
// this re-checks the one-active-per-node invariant against the
// same (fenced) db handle the batch runs on.
export async function createOverride(db, {
  nodeRef, reason, durationHours, actor, now,
}) {
  if (await findActiveOverride(db, nodeRef, now)) {
    return { error: "already_active" };
  }
  const expiresAt = new Date(
    Date.parse(now) + durationHours * 3600_000).toISOString();
  const row = {
    id: newId("cmov"),
    node_ref: nodeRef,
    target_status: OVERRIDE_TARGET_STATUS,
    reason,
    created_by: actor,
    created_at: now,
    effective_at: now,
    expires_at: expiresAt,
    revoked_at: null,
    revoked_by: null,
    revoke_reason: null,
  };
  await db.batch([
    db.prepare(
      `INSERT INTO platform_cost_multiplier_overrides
         (id, node_ref, target_status, reason, created_by,
          created_at, effective_at, expires_at, revoked_at,
          revoked_by, revoke_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
    ).bind(row.id, row.node_ref, row.target_status, row.reason,
      row.created_by, row.created_at, row.effective_at,
      row.expires_at),
    eventStatement(db, {
      overrideId: row.id, nodeRef, eventKind: "created", actor,
      detail: {
        reason, durationHours,
        targetStatus: OVERRIDE_TARGET_STATUS,
        effectiveAt: now, expiresAt,
      },
      atIso: now,
    }),
  ]);
  return { row };
}

// Revoke an active override + its revoked event in one batch.
// Expired overrides are already inactive by derivation, so
// revoking one is a conflict, not a no-op success.
export async function revokeOverride(db, {
  overrideId, actor, reason, now,
}) {
  const row = await findOverrideById(db, overrideId);
  if (!row) return { error: "not_found" };
  if (overrideStatusOf(row, now) !== "active") {
    return { error: "not_active", row };
  }
  await db.batch([
    db.prepare(
      `UPDATE platform_cost_multiplier_overrides
          SET revoked_at = ?, revoked_by = ?, revoke_reason = ?
        WHERE id = ? AND revoked_at IS NULL`,
    ).bind(now, actor, reason ?? null, overrideId),
    eventStatement(db, {
      overrideId, nodeRef: row.node_ref, eventKind: "revoked",
      actor, detail: { reason: reason ?? null }, atIso: now,
    }),
  ]);
  return { row: await findOverrideById(db, overrideId) };
}

// Evaluator-side expiry backfill: an override whose expiry has
// passed gets exactly one 'expired' event, written by the first
// tick that notices. The NOT EXISTS guard inside the INSERT
// makes concurrent/repeated ticks safe (a second insert selects
// zero rows). Returns how many events were written.
export async function backfillExpiredOverrideEvents(db, nodeRef, atIso) {
  const { results } = await db.prepare(
    `SELECT o.id, o.target_status, o.expires_at
       FROM platform_cost_multiplier_overrides o
      WHERE o.node_ref = ? AND o.revoked_at IS NULL
        AND o.expires_at <= ?
        AND NOT EXISTS (
          SELECT 1 FROM platform_cost_multiplier_override_events e
           WHERE e.override_id = o.id AND e.event_kind = 'expired')`,
  ).bind(nodeRef, atIso).all();
  let written = 0;
  for (const row of results ?? []) {
    const result = await db.prepare(
      `INSERT INTO platform_cost_multiplier_override_events
         (id, override_id, node_ref, event_kind, actor, detail_json,
          created_at)
       SELECT ?, ?, ?, 'expired', 'evaluator', ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM platform_cost_multiplier_override_events
           WHERE override_id = ? AND event_kind = 'expired')`,
    ).bind(newId("cmove"), row.id, nodeRef,
      JSON.stringify({
        status: "expired", targetStatus: row.target_status,
        expiresAt: row.expires_at,
      }),
      atIso, row.id).run();
    written += Number(result?.meta?.changes ?? 0) > 0 ? 1 : 0;
  }
  return written;
}
