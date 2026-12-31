// Ops health signals (2026-12-31, alert-center acceptance fixes;
// A batch same day: heartbeat observability + certificate
// collection + coverage/staleness).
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
//     A batch: the writer no longer swallows the failure into a
//     bare `false` nobody reads. Every attempt is classified
//     (table_missing / column_missing / binding_missing /
//     storage_error), failures stamp last_failure_at/class on
//     the row when the row is writable, every outcome lands in
//     per-minute buckets (rendered / business_reject /
//     system_failure / heartbeat_write_failure, split by
//     interface kind), and a classified structured log line is
//     emitted at most once per 5 minutes per isolate. Zero rows
//     can now be told apart: no attempts at all (render path
//     never reached / wrong Worker version), attempts with
//     table_missing (0046/0050 not applied to the bound DB),
//     business rejects only (traffic is expired/quota notices),
//     or storage errors. The minute buckets are the reserved
//     input for the 15-minute success rate; the light itself is
//     still freshness-based until that batch lands.
//   * certificate expiry: one row per domain, written by the
//     external certificate probe through the authenticated
//     internal write-back route (ops-cert-probe-routes.mjs) or
//     recordCertificateExpiry below. A batch adds attempt
//     evidence (source / last_attempt_at / consecutive_failures
//     / last_error_class, failure-only rows with not_after
//     NULL) and coverage + staleness verdicts against the
//     expected-domain list: missing or stale domains read
//     "unknown / coverage incomplete", never green, and old
//     data alone can neither green the light nor resolve a
//     firing alert. No public write endpoint: an
//     unauthenticated expiry writer would let anyone silence or
//     fabricate certificate alerts.

import { log } from "./structured-log.mjs";

export const SUBSCRIPTION_RENDER_SIGNAL = "subscription_render";
export const SUBSCRIPTION_HEARTBEAT_THROTTLE_MS = 60_000;
export const SUBSCRIPTION_GREEN_MS = 6 * 3600_000;
export const SUBSCRIPTION_YELLOW_MS = 24 * 3600_000;
export const CERTIFICATE_THRESHOLDS_DAYS = Object.freeze([14, 7, 3]);
// External probe cadence is 6h; a domain is stale after two
// missed cycles plus an hour of grace. Stale is its own verdict
// (collection problem), never folded into the 15-minute stall
// rules used by minute-level collectors.
export const CERTIFICATE_PROBE_INTERVAL_MS = 6 * 3600_000;
export const CERTIFICATE_STALE_MS = 13 * 3600_000;
export const CERTIFICATE_FAILURE_ALERT_THRESHOLD = 3;
const DAY_MS = 86_400_000;

// Expected certificate coverage. The external probe checks 7
// FlyLink domains every 6h; this default mirrors that list and
// MUST be re-confirmed against the probe config before the
// observe period ends (env OPS_CERT_EXPECTED_DOMAINS, comma
// separated, overrides; "none" disables coverage judgement).
export const CERTIFICATE_EXPECTED_DOMAINS = Object.freeze([
  "flinkvpn.com",
  "portal.flinkvpn.com",
  "admin.flinkvpn.com",
  "gccwebos.com",
  "portal.gccwebos.com",
  "admin.gccwebos.com",
  "sub.gccwebos.com",
]);

const DOMAIN_RE =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

export function expectedCertificateDomains(env = {}) {
  const raw = env?.OPS_CERT_EXPECTED_DOMAINS;
  if (raw == null) return [...CERTIFICATE_EXPECTED_DOMAINS];
  const text = String(raw).trim().toLowerCase();
  if (text === "" || text === "none") return [];
  return [...new Set(text.split(",")
    .map((part) => part.trim())
    .filter((part) => DOMAIN_RE.test(part)))];
}

// ---- subscription render heartbeat + outcome buckets -------------

// Classify a storage failure into a stable, secret-free category.
// Only the category is ever persisted or logged; raw error text
// (which can carry SQL, binding names or worse) never is.
export function classifySignalWriteError(error) {
  const text = String(error?.message ?? error ?? "").toLowerCase();
  if (/no such table/.test(text)) return "table_missing";
  if (/no such column|has no column/.test(text)) {
    return "column_missing";
  }
  if (/readonly|read-only|epoch|fenc/.test(text)) {
    return "write_fenced";
  }
  return "storage_error";
}

const FAILURE_LOG_THROTTLE_MS = 5 * 60_000;
let lastFailureLogAt = 0;
function logSignalFailure(event, failureClass, nowMs) {
  if (nowMs - lastFailureLogAt < FAILURE_LOG_THROTTLE_MS) return;
  lastFailureLogAt = nowMs;
  log("warn", event, { failureClass });
}

export const RENDER_OUTCOMES = Object.freeze([
  "rendered", "business_reject", "system_failure",
  "heartbeat_write_failure",
]);
export const RENDER_KINDS = Object.freeze([
  "full", "profile", "provider",
]);

function minuteBucketIso(atMs) {
  return new Date(Math.floor(atMs / 60_000) * 60_000).toISOString();
}

// One outcome into the minute buckets. Fail-open and classified:
// a bucket fault (pre-0050 table absent) logs once per 5 minutes
// and never touches the render response.
export async function recordRenderOutcome(db, {
  kind = "full", outcome, now = new Date(),
} = {}) {
  const atMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!db || typeof db.prepare !== "function") {
    logSignalFailure("subscription_render_outcome_write_failed",
      "binding_missing", atMs);
    return { ok: false, failureClass: "binding_missing" };
  }
  if (!RENDER_KINDS.includes(kind)
      || !RENDER_OUTCOMES.includes(outcome)) {
    return { ok: false, failureClass: "invalid_outcome" };
  }
  try {
    await db.prepare(
      `INSERT INTO platform_subscription_render_minutes
         (minute_bucket, kind, outcome, n)
       VALUES (?, ?, ?, 1)
       ON CONFLICT(minute_bucket, kind, outcome)
       DO UPDATE SET n = n + 1`,
    ).bind(minuteBucketIso(atMs), kind, outcome).run();
    return { ok: true, failureClass: null };
  } catch (error) {
    const failureClass = classifySignalWriteError(error);
    logSignalFailure("subscription_render_outcome_write_failed",
      failureClass, atMs);
    return { ok: false, failureClass };
  }
}

// Stamp the single-row render heartbeat, with evidence. The
// WHERE on the upsert is the throttle: last_success_at only
// moves when the previous stamp is more than a minute old, so a
// render burst costs one row update per minute and concurrent
// renders cannot stampede it. last_attempt_at rides the same
// throttled update; exact attempt counts live in the minute
// buckets. On failure the class is stamped best-effort (when
// the table exists but the write failed for another reason) and
// always returned + logged (throttled) -- never swallowed.
// Never throws into rendering.
export async function recordSubscriptionRenderHeartbeatDetailed(
  db, now = new Date(),
) {
  const at = now instanceof Date ? now : new Date(now);
  const atIso = at.toISOString();
  if (!db || typeof db.prepare !== "function") {
    logSignalFailure("subscription_heartbeat_write_failed",
      "binding_missing", at.getTime());
    return { ok: false, failureClass: "binding_missing" };
  }
  const throttleBefore = new Date(
    at.getTime() - SUBSCRIPTION_HEARTBEAT_THROTTLE_MS).toISOString();
  try {
    await db.prepare(
      `INSERT INTO platform_subscription_render_heartbeats
         (signal_key, last_success_at, updated_at, last_attempt_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(signal_key) DO UPDATE SET
         last_success_at = excluded.last_success_at,
         updated_at = excluded.updated_at,
         last_attempt_at = excluded.last_attempt_at
       WHERE platform_subscription_render_heartbeats.last_success_at < ?`,
    ).bind(SUBSCRIPTION_RENDER_SIGNAL, atIso, atIso, atIso,
      throttleBefore).run();
    return { ok: true, failureClass: null };
  } catch (error) {
    let failureClass = classifySignalWriteError(error);
    if (failureClass === "column_missing") {
      // Pre-0050 shape: the 0046 stamp still works; only the
      // evidence columns are absent. Retry in the old shape so
      // deploy order (Worker before migration) keeps the light
      // fed, and report the degraded class honestly.
      try {
        await db.prepare(
          `INSERT INTO platform_subscription_render_heartbeats
             (signal_key, last_success_at, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(signal_key) DO UPDATE SET
             last_success_at = excluded.last_success_at,
             updated_at = excluded.updated_at
           WHERE platform_subscription_render_heartbeats
             .last_success_at < ?`,
        ).bind(SUBSCRIPTION_RENDER_SIGNAL, atIso, atIso,
          throttleBefore).run();
        logSignalFailure("subscription_heartbeat_write_degraded",
          failureClass, at.getTime());
        return { ok: true, failureClass, degraded: true };
      } catch (retryError) {
        failureClass = classifySignalWriteError(retryError);
      }
    }
    // Best-effort failure stamp: only lands when a row already
    // exists and the table is writable; the classified log line
    // and the heartbeat_write_failure bucket carry the evidence
    // when it cannot (e.g. table missing entirely).
    try {
      await db.prepare(
        `UPDATE platform_subscription_render_heartbeats
            SET last_attempt_at = ?, last_failure_at = ?,
                last_failure_class = ?
          WHERE signal_key = ?`,
      ).bind(atIso, atIso, failureClass,
        SUBSCRIPTION_RENDER_SIGNAL).run();
    } catch { /* evidence falls back to log + bucket */ }
    logSignalFailure("subscription_heartbeat_write_failed",
      failureClass, at.getTime());
    return { ok: false, failureClass };
  }
}

// Back-compatible boolean wrapper (existing callers/tests).
export async function recordSubscriptionRenderHeartbeat(
  db, now = new Date(),
) {
  return (await recordSubscriptionRenderHeartbeatDetailed(db, now)).ok;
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

// Full heartbeat evidence row (0050 columns when present).
// Null when no row / no table; the caller distinguishes via the
// outcome buckets + failure class, not by guessing.
export async function subscriptionHeartbeatEvidence(db) {
  try {
    const row = await db.prepare(
      `SELECT last_success_at, last_attempt_at, last_failure_at,
              last_failure_class
         FROM platform_subscription_render_heartbeats
        WHERE signal_key = ?`,
    ).bind(SUBSCRIPTION_RENDER_SIGNAL).first();
    if (!row) return null;
    return {
      lastSuccessAt: row.last_success_at ?? null,
      lastAttemptAt: row.last_attempt_at ?? null,
      lastFailureAt: row.last_failure_at ?? null,
      lastFailureClass: row.last_failure_class ?? null,
    };
  } catch {
    // Pre-0050: success stamp only.
    const lastSuccessAt = await subscriptionRenderHeartbeatAt(db);
    return lastSuccessAt
      ? { lastSuccessAt, lastAttemptAt: null,
          lastFailureAt: null, lastFailureClass: null }
      : null;
  }
}

// Outcome counts over a trailing window, summed across kinds
// with the per-kind split kept. Null when the bucket table is
// absent/unreadable (pre-0050) -- distinct from a real zero,
// which means "collection healthy, no traffic".
export async function subscriptionRenderWindow(db, {
  now = new Date(), windowMs = 15 * 60_000,
} = {}) {
  const atMs = now instanceof Date ? now.getTime() : Date.parse(now);
  try {
    const { results } = await db.prepare(
      `SELECT kind, outcome, SUM(n) AS n
         FROM platform_subscription_render_minutes
        WHERE minute_bucket >= ?
        GROUP BY kind, outcome`,
    ).bind(minuteBucketIso(atMs - windowMs)).all();
    const totals = Object.fromEntries(
      RENDER_OUTCOMES.map((outcome) => [outcome, 0]));
    const byKind = {};
    for (const row of results ?? []) {
      if (!(row.outcome in totals)) continue;
      totals[row.outcome] += row.n ?? 0;
      byKind[row.kind] ??= Object.fromEntries(
        RENDER_OUTCOMES.map((outcome) => [outcome, 0]));
      byKind[row.kind][row.outcome] += row.n ?? 0;
    }
    // Reserved 15-minute success-rate input (next batch drives
    // the light/alert from it): business rejects are excluded
    // from the denominator by definition.
    const denominator = totals.rendered + totals.system_failure;
    return {
      windowMinutes: Math.round(windowMs / 60_000),
      ...totals,
      byKind,
      successRate: denominator > 0
        ? totals.rendered / denominator : null,
      successRateDenominator: denominator,
    };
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

// ---- certificate expiry: write-back + coverage -------------------

function checkedDomain(domain) {
  const name = String(domain ?? "").trim().toLowerCase();
  if (!DOMAIN_RE.test(name) || name.length > 253) {
    throw Object.assign(new Error("certificate_domain_invalid"),
      { code: "certificate_domain_invalid" });
  }
  return name;
}

function checkedIso(value, code) {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw Object.assign(new Error(code), { code });
  }
  return new Date(ms).toISOString();
}

// Probe write-back interface. Validates shape, then upserts one
// row per domain; a stale probe replay (older checked_at) never
// overwrites fresher data. A success resets the consecutive
// failure count and stamps source/attempt evidence (0050
// columns; pre-0050 falls back to the 0046 shape). Throws on
// invalid input so a broken probe fails loudly at its own
// boundary instead of poisoning the alert source; storage
// errors propagate to the caller.
export async function recordCertificateExpiry(db, {
  domain, notAfter, checkedAt = new Date(), source = "external_probe",
} = {}) {
  const name = checkedDomain(domain);
  const notAfterIso = checkedIso(notAfter, "certificate_expiry_invalid");
  const checkedIsoValue = checkedIso(
    checkedAt, "certificate_expiry_invalid");
  const sourceText = String(source ?? "external_probe").slice(0, 64);
  try {
    await db.batch([db.prepare(
      `INSERT INTO platform_certificate_expiry
         (domain, not_after, checked_at, source, last_attempt_at,
          consecutive_failures, last_error_class)
       VALUES (?, ?, ?, ?, ?, 0, NULL)
       ON CONFLICT(domain) DO UPDATE SET
         not_after = excluded.not_after,
         checked_at = excluded.checked_at,
         source = excluded.source,
         last_attempt_at = excluded.last_attempt_at,
         consecutive_failures = 0,
         last_error_class = NULL
       WHERE platform_certificate_expiry.checked_at IS NULL
          OR excluded.checked_at
             >= platform_certificate_expiry.checked_at`,
    ).bind(name, notAfterIso, checkedIsoValue, sourceText,
      checkedIsoValue)]);
  } catch (error) {
    if (classifySignalWriteError(error) !== "column_missing") {
      throw error;
    }
    await db.batch([db.prepare(
      `INSERT INTO platform_certificate_expiry
         (domain, not_after, checked_at)
       VALUES (?, ?, ?)
       ON CONFLICT(domain) DO UPDATE SET
         not_after = excluded.not_after,
         checked_at = excluded.checked_at
       WHERE excluded.checked_at
         >= platform_certificate_expiry.checked_at`,
    ).bind(name, notAfterIso, checkedIsoValue)]);
  }
  return { domain: name, notAfter: notAfterIso,
    checkedAt: checkedIsoValue };
}

// A failed probe attempt: keeps the last known not_after (never
// fabricates or erases expiry evidence), increments the
// consecutive failure count, stamps attempt + error class. A
// domain that has only ever failed gets a row with not_after
// NULL so coverage shows it as attempted-and-failing instead of
// silently absent. Stale replays (older attempt) do not count.
export async function recordCertificateProbeFailure(db, {
  domain, errorClass = "probe_failed", checkedAt = new Date(),
  source = "external_probe", notAfter = null,
} = {}) {
  const name = checkedDomain(domain);
  const checkedIsoValue = checkedIso(
    checkedAt, "certificate_expiry_invalid");
  const classText = String(errorClass ?? "probe_failed")
    .replace(/[^a-z0-9_:-]/gi, "_").slice(0, 64) || "probe_failed";
  const sourceText = String(source ?? "external_probe").slice(0, 64);
  // Observed-but-unauthorized expiry (expired/self-signed) is
  // recorded for the verdict; checked_at stays success-only so
  // coverage still reads incomplete until a probe succeeds.
  const notAfterIso = notAfter == null ? null
    : checkedIso(notAfter, "certificate_expiry_invalid");
  await db.batch([db.prepare(
    `INSERT INTO platform_certificate_expiry
       (domain, not_after, checked_at, source, last_attempt_at,
        consecutive_failures, last_error_class)
     VALUES (?, ?, NULL, ?, ?, 1, ?)
     ON CONFLICT(domain) DO UPDATE SET
       not_after = COALESCE(excluded.not_after,
         platform_certificate_expiry.not_after),
       source = excluded.source,
       last_attempt_at = excluded.last_attempt_at,
       consecutive_failures =
         platform_certificate_expiry.consecutive_failures + 1,
       last_error_class = excluded.last_error_class
     WHERE platform_certificate_expiry.last_attempt_at IS NULL
        OR excluded.last_attempt_at
           >= platform_certificate_expiry.last_attempt_at`,
  ).bind(name, notAfterIso, sourceText, checkedIsoValue,
    classText)]);
  return { domain: name, checkedAt: checkedIsoValue,
    errorClass: classText };
}

// All recorded domains, soonest expiry first (failure-only rows
// last). Null (not empty) when the table is absent/unreadable,
// so callers can keep the no_certificate_expiry_source reason
// distinct from "probe ran and found nothing to record" -- both
// read unknown, neither reads green.
export async function certificateExpiryRows(db) {
  try {
    const { results } = await db.prepare(
      `SELECT domain, not_after, checked_at, source,
              last_attempt_at, consecutive_failures,
              last_error_class
         FROM platform_certificate_expiry
        ORDER BY not_after IS NULL, not_after ASC, domain ASC`).all();
    return results ?? [];
  } catch {
    try {
      const { results } = await db.prepare(
        `SELECT domain, not_after, checked_at
           FROM platform_certificate_expiry
          ORDER BY not_after ASC, domain ASC`).all();
      return results ?? [];
    } catch { return null; }
  }
}

// Pure per-domain verdict (unit-tested). Thresholds 14/7/3 days:
// inside 14d the alert fires P2 (daily digest), inside 3d (or
// already expired) it escalates P1. daysLeft is whole days
// remaining rounded up, negative once expired. Boundary is by
// exact time difference, never by rounded days.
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

// Coverage + freshness verdict over the expected domains.
// complete: every expected domain has a row with a known
// not_after checked within CERTIFICATE_STALE_MS. Anything less
// is coverage-incomplete and must not read green, however fresh
// the single domain that did report is.
export function certificateCoverage(rows, {
  now = new Date(), expectedDomains = CERTIFICATE_EXPECTED_DOMAINS,
} = {}) {
  const atMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const byDomain = new Map((rows ?? []).map((row) => [row.domain, row]));
  const missing = [];
  const stale = [];
  const failing = [];
  for (const domain of expectedDomains) {
    const row = byDomain.get(domain);
    if (!row || !row.not_after || !row.checked_at) {
      missing.push(domain);
    } else if (atMs - Date.parse(row.checked_at)
        > CERTIFICATE_STALE_MS) {
      stale.push(domain);
    }
    if ((row?.consecutive_failures ?? 0)
        >= CERTIFICATE_FAILURE_ALERT_THRESHOLD) {
      failing.push(domain);
    }
  }
  return {
    expected: [...expectedDomains],
    present: expectedDomains.filter((d) => byDomain.has(d)),
    missing,
    stale,
    failing,
    complete: missing.length === 0 && stale.length === 0,
    staleThresholdHours: CERTIFICATE_STALE_MS / 3600_000,
  };
}

// Health-projection shape for the certificate block. No rows (or
// no table) keeps the phase-1 unknown + reason verbatim. With
// rows: expired known expiry is red even if stale (the date
// itself has passed); threshold-crossed is yellow; green
// requires complete fresh coverage -- a single fresh domain, or
// 8-day-old data, reads unknown/coverage_incomplete, never
// green.
export function certificateHealth(rows, now = new Date(), {
  expectedDomains = CERTIFICATE_EXPECTED_DOMAINS,
} = {}) {
  if (!rows || rows.length === 0) {
    return { state: "unknown", reason: "no_certificate_expiry_source" };
  }
  const atMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const domains = rows.map((row) => {
    const verdict = certificateVerdict(row, now);
    const checkedMs = Date.parse(row.checked_at ?? "");
    return {
      domain: row.domain,
      notAfter: row.not_after ?? null,
      checkedAt: row.checked_at ?? null,
      daysLeft: verdict.daysLeft,
      thresholdDays: verdict.thresholdDays,
      expired: verdict.expired,
      source: row.source ?? null,
      lastAttemptAt: row.last_attempt_at ?? null,
      consecutiveFailures: row.consecutive_failures ?? 0,
      lastErrorClass: row.last_error_class ?? null,
      stale: !Number.isFinite(checkedMs)
        || atMs - checkedMs > CERTIFICATE_STALE_MS,
    };
  });
  const coverage = certificateCoverage(rows, { now, expectedDomains });
  const state = domains.some((d) => d.expired
      || (d.daysLeft != null && d.daysLeft <= 3))
    ? "red"
    : domains.some((d) => d.thresholdDays !== null) ? "yellow"
      : coverage.complete ? "green" : "unknown";
  return {
    state,
    ...(state === "unknown"
      ? { reason: "certificate_coverage_incomplete" } : {}),
    domains,
    coverage,
    nearestDaysLeft: domains.reduce(
      (nearest, d) => d.daysLeft == null ? nearest
        : nearest == null ? d.daysLeft
          : Math.min(nearest, d.daysLeft), null),
  };
}
