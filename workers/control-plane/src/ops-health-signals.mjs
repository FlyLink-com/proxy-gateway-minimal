// Ops health signals (2026-12-31, alert-center acceptance fixes).
//
// Two signal sources the five-lights projection was missing, both
// landed by migration 0046 and both degrading to an honest
// "unknown" before it (never a fabricated green):
//
//   * subscription render heartbeat: one row, stamped by the
//     subscription render success path (real node yaml only --
//     expired/quota reject notices are HTTP 200 too and must not
//     count). Throttled in SQL to at most one row update per
//     minute, fail-open: a heartbeat fault (pre-0046 table
//     absent, D1 hiccup) never breaks rendering. No token, user,
//     tenant or artifact identifier is recorded -- the row proves
//     "a subscription rendered at T" and nothing about whose.
//   * certificate expiry: one row per domain, written by the
//     external certificate probe. This module is the write
//     interface (recordCertificateExpiry); the probe itself runs
//     outside the Worker (it must observe the public TLS
//     endpoint), so it writes through D1 directly with the same
//     upsert shape, or a future authenticated internal route
//     calls this helper. No public write endpoint is added here:
//     an unauthenticated expiry writer would let anyone silence
//     or fabricate certificate alerts.

export const SUBSCRIPTION_RENDER_SIGNAL = "subscription_render";
export const SUBSCRIPTION_HEARTBEAT_THROTTLE_MS = 60_000;
export const SUBSCRIPTION_GREEN_MS = 6 * 3600_000;
export const SUBSCRIPTION_YELLOW_MS = 24 * 3600_000;
export const CERTIFICATE_THRESHOLDS_DAYS = Object.freeze([14, 7, 3]);
const DAY_MS = 86_400_000;

// Stamp the single-row render heartbeat. The WHERE on the upsert
// is the throttle: the row only moves when the previous stamp is
// more than a minute old, so a render burst costs one row update
// per minute and concurrent renders cannot stampede it. Returns
// true when the write was issued without error (the row may
// still be unchanged inside the throttle window); never throws.
export async function recordSubscriptionRenderHeartbeat(
  db, now = new Date(),
) {
  try {
    const at = now instanceof Date ? now : new Date(now);
    const atIso = at.toISOString();
    const throttleBefore = new Date(
      at.getTime() - SUBSCRIPTION_HEARTBEAT_THROTTLE_MS).toISOString();
    await db.prepare(
      `INSERT INTO platform_subscription_render_heartbeats
         (signal_key, last_success_at, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(signal_key) DO UPDATE SET
         last_success_at = excluded.last_success_at,
         updated_at = excluded.updated_at
       WHERE platform_subscription_render_heartbeats.last_success_at < ?`,
    ).bind(SUBSCRIPTION_RENDER_SIGNAL, atIso, atIso, throttleBefore)
      .run();
    return true;
  } catch {
    // Fail-open by contract: pre-0046 or a D1 fault leaves the
    // subscription light unknown/yellow, rendering untouched.
    return false;
  }
}

export async function subscriptionRenderHeartbeatAt(db) {
  try {
    const row = await db.prepare(
      `SELECT last_success_at
         FROM platform_subscription_render_heartbeats
        WHERE signal_key = ?`,
    ).bind(SUBSCRIPTION_RENDER_SIGNAL).first();
    return row?.last_success_at ?? null;
  } catch { return null; }
}

// Pure subscription-light verdict (unit-tested): a render inside
// 6h is green, 6-24h yellow (clients refresh hourly, so a day
// without a render means the path or the user base is silent --
// visible, not red), older or absent is unknown. First-pull
// activation is an auxiliary annotation only and never greens
// the light on its own.
export function subscriptionLightState(lastRenderAt, now = new Date()) {
  const atMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const renderMs = lastRenderAt ? Date.parse(lastRenderAt) : NaN;
  if (!Number.isFinite(renderMs)) return "unknown";
  const ageMs = atMs - renderMs;
  if (ageMs < -3600_000) return "unknown"; // far-future stamp
  if (ageMs <= SUBSCRIPTION_GREEN_MS) return "green";
  if (ageMs <= SUBSCRIPTION_YELLOW_MS) return "yellow";
  return "unknown";
}

const DOMAIN_RE =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

// Probe write-back interface. Validates shape, then upserts one
// row per domain; a stale probe replay (older checked_at) never
// overwrites fresher data. Throws on invalid input so a broken
// probe fails loudly at its own boundary instead of poisoning
// the alert source; storage errors propagate to the caller.
export async function recordCertificateExpiry(db, {
  domain, notAfter, checkedAt = new Date(),
} = {}) {
  const name = String(domain ?? "").trim().toLowerCase();
  if (!DOMAIN_RE.test(name) || name.length > 253) {
    throw Object.assign(new Error("certificate_domain_invalid"),
      { code: "certificate_domain_invalid" });
  }
  const notAfterMs = notAfter instanceof Date
    ? notAfter.getTime() : Date.parse(notAfter);
  const checkedMs = checkedAt instanceof Date
    ? checkedAt.getTime() : Date.parse(checkedAt);
  if (!Number.isFinite(notAfterMs) || !Number.isFinite(checkedMs)) {
    throw Object.assign(new Error("certificate_expiry_invalid"),
      { code: "certificate_expiry_invalid" });
  }
  const notAfterIso = new Date(notAfterMs).toISOString();
  const checkedIso = new Date(checkedMs).toISOString();
  await db.batch([db.prepare(
    `INSERT INTO platform_certificate_expiry
       (domain, not_after, checked_at)
     VALUES (?, ?, ?)
     ON CONFLICT(domain) DO UPDATE SET
       not_after = excluded.not_after,
       checked_at = excluded.checked_at
     WHERE excluded.checked_at
       >= platform_certificate_expiry.checked_at`,
  ).bind(name, notAfterIso, checkedIso)]);
  return { domain: name, notAfter: notAfterIso, checkedAt: checkedIso };
}

// All recorded domains, soonest expiry first. Null (not empty)
// when the table is absent/unreadable, so callers can keep the
// no_certificate_expiry_source reason distinct from "probe ran
// and found nothing to record" -- both read unknown, neither
// reads green.
export async function certificateExpiryRows(db) {
  try {
    const { results } = await db.prepare(
      `SELECT domain, not_after, checked_at
         FROM platform_certificate_expiry
        ORDER BY not_after ASC, domain ASC`).all();
    return results ?? [];
  } catch { return null; }
}

// Pure per-domain verdict (unit-tested). Thresholds 14/7/3 days:
// inside 14d the alert fires P2 (daily digest), inside 3d (or
// already expired) it escalates P1. daysLeft is whole days
// remaining rounded up, negative once expired.
export function certificateVerdict(row, now = new Date()) {
  const atMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const notAfterMs = Date.parse(row?.not_after ?? "");
  if (!Number.isFinite(notAfterMs)) {
    return { firing: false, daysLeft: null, thresholdDays: null,
      severity: null, expired: false };
  }
  const msLeft = notAfterMs - atMs;
  const daysLeft = msLeft >= 0
    ? Math.ceil(msLeft / DAY_MS) : Math.floor(msLeft / DAY_MS);
  // Tightest threshold crossed (3 before 7 before 14).
  const thresholdDays = [...CERTIFICATE_THRESHOLDS_DAYS].reverse()
    .find((days) => msLeft <= days * DAY_MS) ?? null;
  return {
    firing: thresholdDays !== null,
    daysLeft,
    thresholdDays,
    severity: msLeft <= 3 * DAY_MS ? "P1" : "P2",
    expired: msLeft < 0,
  };
}

// Health-projection shape for the certificate block. No rows (or
// no table) keeps the phase-1 unknown + reason verbatim.
export function certificateHealth(rows, now = new Date()) {
  if (!rows || rows.length === 0) {
    return { state: "unknown", reason: "no_certificate_expiry_source" };
  }
  const domains = rows.map((row) => {
    const verdict = certificateVerdict(row, now);
    return {
      domain: row.domain,
      notAfter: row.not_after,
      checkedAt: row.checked_at,
      daysLeft: verdict.daysLeft,
      thresholdDays: verdict.thresholdDays,
      expired: verdict.expired,
    };
  });
  const state = domains.some((d) => d.expired || d.daysLeft <= 3)
    ? "red"
    : domains.some((d) => d.thresholdDays !== null) ? "yellow"
      : "green";
  return {
    state,
    domains,
    nearestDaysLeft: domains.reduce(
      (nearest, d) => d.daysLeft == null ? nearest
        : nearest == null ? d.daysLeft
          : Math.min(nearest, d.daysLeft), null),
  };
}
