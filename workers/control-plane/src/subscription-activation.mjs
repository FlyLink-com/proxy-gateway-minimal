// First-pull activation for Admin-generated subscription links
// (Yi 2026-12-28). Opt-in at mint time (activateOnFirstPull, default
// off; off = the historical mint-time start, unchanged). A pending
// link carries a placeholder validity window (generated_at ..
// generated_at + duration); the first successful subscription pull
// shifts entitlement valid_from/valid_until, tenant expires_at and
// the portal access request expires_at/valid_until (the issuance
// vehicle; platform_issuance_requests itself has no validity
// columns) to start at the pull moment, and re-anchors the usage
// cycle (rollup cycle_started_at + baseline snapshot) so any
// pre-activation metering never counts against the quota. Metering
// alone never activates: only the subscription render path calls
// this. Pending links not pulled within 90 days of generation are
// voided: state 'voided' and the validity window cut to the
// deadline, so rendering, material sync and Admin all read the same
// expired口径 as a naturally expired link (statuses stay 'active',
// the window decides). Existing links have no row and are never
// backfilled.
//
// duration_days NULL = long-term (长期): valid_until is the existing
// technical far-future sentinel DATA_PACK_TECHNICAL_VALID_UNTIL
// (9999-12-31T23:59:59.999Z), same as lifetime data packs.
//
// Idempotency: every shift statement is guarded by
// EXISTS(activation state='activated' AND activated_at=<this pull>),
// and the state flip itself only fires from 'pending'. Two racing
// first pulls therefore shift exactly once (the loser either sees
// the winner's activated_at and skips, or lands in the same
// millisecond and writes identical values).

export const ACTIVATION_WINDOW_DAYS = 90;
export const LONG_TERM_VALID_UNTIL = "9999-12-31T23:59:59.999Z";
const DAY_MS = 86_400_000;

export function validUntilForDuration(startIso, durationDays) {
  if (durationDays === null || durationDays === undefined) {
    return LONG_TERM_VALID_UNTIL;
  }
  return new Date(Date.parse(startIso) + durationDays * DAY_MS).toISOString();
}

export function activationDeadlineFor(generatedAtIso) {
  return new Date(
    Date.parse(generatedAtIso) + ACTIVATION_WINDOW_DAYS * DAY_MS).toISOString();
}

const SELECT_ACTIVATION = `
  SELECT link_id, tenant_id, entitlement_id, request_id, state,
         duration_days, generated_at, activation_deadline_at,
         activated_at, voided_at
    FROM platform_subscription_activations`;

// Only a missing table (code deployed before migration 0037 is
// applied) is tolerated on reads, as "no activation row" / default
// supply. Any other D1 read error propagates: silently treating it
// as no-row would render a pending link on its placeholder window
// or a restricted link with full supply. Callers on the render
// path turn it into a 503.
export function isMissingTableError(error) {
  return /no such table/i.test(String(error?.message ?? error));
}

export async function activationForTenant(db, tenantId) {
  try {
    return await db.prepare(`${SELECT_ACTIVATION} WHERE tenant_id = ?`)
      .bind(tenantId).first() ?? null;
  } catch (error) {
    if (isMissingTableError(error)) return null;
    throw error;
  }
}

export async function activationForLink(db, linkId) {
  try {
    return await db.prepare(`${SELECT_ACTIVATION} WHERE link_id = ?`)
      .bind(linkId).first() ?? null;
  } catch (error) {
    if (isMissingTableError(error)) return null;
    throw error;
  }
}

// Shift every validity surface to start at `at`. Guarded so only
// the pull that flipped pending -> activated performs the shift.
export async function activatePendingLink(db, row, at) {
  const validUntil = validUntilForDuration(at, row.duration_days);
  const guard = `EXISTS (SELECT 1 FROM platform_subscription_activations
                   WHERE link_id = ? AND state = 'activated'
                     AND activated_at = ?)`;
  await db.batch([
    db.prepare(
      `UPDATE platform_subscription_activations
          SET state = 'activated', activated_at = ?, updated_at = ?
        WHERE link_id = ? AND state = 'pending'`,
    ).bind(at, at, row.link_id),
    db.prepare(
      `UPDATE platform_entitlements
          SET valid_from = ?, valid_until = ?, updated_at = ?
        WHERE id = ? AND ${guard}`,
    ).bind(at, validUntil, at, row.entitlement_id, row.link_id, at),
    db.prepare(
      `UPDATE subscription_tenants SET expires_at = ?, updated_at = ?
        WHERE id = ? AND ${guard}`,
    ).bind(validUntil, at, row.tenant_id, row.link_id, at),
    db.prepare(
      `UPDATE platform_portal_access_requests
          SET expires_at = ?, valid_until = ?, updated_at = ?
        WHERE id = ? AND ${guard}`,
    ).bind(validUntil, validUntil, at, row.request_id, row.link_id, at),
    // Usage cycle re-anchor: the admin-link cycle is the whole
    // validity window, so moving valid_from already moves the
    // cycle; snapshotting the baseline here makes pre-activation
    // cumulative usage explicitly excluded from the quota.
    db.prepare(
      `UPDATE platform_usage_rollups
          SET cycle_started_at = ?,
              cycle_baseline_upload_bytes = upload_bytes,
              cycle_baseline_download_bytes = download_bytes,
              cycle_baseline_total_bytes = total_bytes
        WHERE entitlement_id = ? AND ${guard}`,
    ).bind(at, row.entitlement_id, row.link_id, at),
    // Audit id is deterministic per link+action; a racing loser
    // must not fail the batch on the duplicate key.
    db.prepare(
      `INSERT OR IGNORE INTO subscription_audit_events
         (id, action, tenant_id, actor, created_at, metadata_json)
       SELECT ?, 'admin_link_activated', ?, 'subscription_runtime', ?, ?
        WHERE ${guard}`,
    ).bind(`audit_act_${row.link_id}_admin_link_activated`, row.tenant_id,
      at, JSON.stringify({
        linkId: row.link_id, durationDays: row.duration_days,
        generatedAt: row.generated_at, activatedAt: at, validUntil,
      }), row.link_id, at),
  ]);
  return { validFrom: at, validUntil };
}

// Void a pending link whose 90-day activation window has passed:
// cut every validity surface to the deadline (already in the past)
// so all readers see plain expiry. Guarded like activation.
export async function voidPendingLink(db, row, at) {
  const deadline = row.activation_deadline_at;
  const guard = `EXISTS (SELECT 1 FROM platform_subscription_activations
                   WHERE link_id = ? AND state = 'voided'
                     AND voided_at = ?)`;
  await db.batch([
    db.prepare(
      `UPDATE platform_subscription_activations
          SET state = 'voided', voided_at = ?, updated_at = ?
        WHERE link_id = ? AND state = 'pending'`,
    ).bind(at, at, row.link_id),
    db.prepare(
      `UPDATE platform_entitlements SET valid_until = ?, updated_at = ?
        WHERE id = ? AND ${guard}`,
    ).bind(deadline, at, row.entitlement_id, row.link_id, at),
    db.prepare(
      `UPDATE subscription_tenants SET expires_at = ?, updated_at = ?
        WHERE id = ? AND ${guard}`,
    ).bind(deadline, at, row.tenant_id, row.link_id, at),
    db.prepare(
      `UPDATE platform_portal_access_requests
          SET expires_at = ?, valid_until = ?, updated_at = ?
        WHERE id = ? AND ${guard}`,
    ).bind(deadline, deadline, at, row.request_id, row.link_id, at),
    db.prepare(
      `INSERT OR IGNORE INTO subscription_audit_events
         (id, action, tenant_id, actor, created_at, metadata_json)
       SELECT ?, 'admin_link_activation_voided', ?, 'subscription_runtime',
              ?, ?
        WHERE ${guard}`,
    ).bind(`audit_act_${row.link_id}_admin_link_activation_voided`,
      row.tenant_id, at, JSON.stringify({
        linkId: row.link_id, generatedAt: row.generated_at,
        activationDeadlineAt: deadline, voidedAt: at,
      }), row.link_id, at),
  ]);
}

// Scheduled sweep: void every pending link past its deadline, same
//口径 as the lazy void on pull. `db` may be the epoch-fenced
// adapter (prepare/batch) from the scheduled tick. Bounded per run.
export async function sweepVoidExpiredActivations(db, nowMs, limit = 200) {
  const at = new Date(nowMs).toISOString();
  let rows;
  try {
    const { results } = await db.prepare(
      `${SELECT_ACTIVATION}
        WHERE state = 'pending' AND activation_deadline_at <= ?
        ORDER BY activation_deadline_at ASC LIMIT ?`,
    ).bind(at, limit).all();
    rows = results || [];
  } catch (error) {
    if (isMissingTableError(error)) return { voided: 0 };
    throw error;
  }
  let voided = 0;
  for (const row of rows) {
    await voidPendingLink(db, row, at);
    voided += 1;
  }
  return { voided };
}
