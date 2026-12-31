// Certificate probe write-back route (A batch, 2026-12-31).
//
// The external certificate probe observes the public TLS
// endpoints from outside the Worker (scripts/ops-cert-probe.mjs,
// 6h cadence, same 7 domains the external watchdog already
// checks) and writes results back here. This is the ONLY write
// path for platform_certificate_expiry: restricted (shared
// secret, domain allowlist = expected coverage list), auditable
// (source + attempt evidence per domain), and replay-resistant
// (checkedAt must be within 15 minutes of server time, stale
// replays never overwrite fresher rows). No public endpoint: an
// unauthenticated expiry writer could silence or fabricate
// certificate alerts.
//
// Writes go through the same epoch-fenced D1 adapter as the
// ops tick (productionFlag OPS_ALERTS_WRITE_PRODUCTION_ENABLED),
// so a fenced/stale writer cannot stamp certificate evidence.
// Unconfigured secret fails closed: the surface does not exist
// until OPS_CERT_PROBE_SECRET (>= 32 chars) is set, which is a
// separate deploy step -- this batch changes no production
// config.

import {
  expectedCertificateDomains, recordCertificateExpiry,
  recordCertificateProbeFailure,
} from "./ops-health-signals.mjs";
import { log } from "./structured-log.mjs";

export const CERT_PROBE_SECRET_HEADER = "x-flylink-cert-probe-secret";
export const CERT_PROBE_PATH = "/v1/internal/ops/certificate-expiry";
const MAX_BODY_BYTES = 16_384;
const MAX_RESULTS = 16;
const CHECKED_AT_WINDOW_MS = 15 * 60_000;
const DAY_MS = 86_400_000;

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
function jsonError(status, code, message) {
  return jsonResponse(status, { error: { code, message } });
}

async function secretMatches(presented, configured) {
  if (typeof presented !== "string" || !presented) return false;
  const digest = async (value) => new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256", new TextEncoder().encode(value)));
  const [a, b] = await Promise.all([
    digest(presented), digest(configured)]);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

// Pure body validation (unit-tested): allowlisted domains only,
// no duplicates, fresh checkedAt, sane notAfter. Returns
// {results} normalized or {error} with a stable code. Error
// classes from the probe are sanitized to a category token --
// raw TLS error text never reaches the database.
export function validateCertificateProbeBody(body, {
  now = new Date(), expectedDomains,
} = {}) {
  const atMs = now instanceof Date ? now.getTime() : Date.parse(now);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "invalid_body" };
  }
  const source = String(body.source ?? "external_probe")
    .replace(/[^a-z0-9_:-]/gi, "_").slice(0, 64) || "external_probe";
  if (!Array.isArray(body.results)
      || body.results.length === 0
      || body.results.length > MAX_RESULTS) {
    return { error: "invalid_results" };
  }
  const allowed = new Set(expectedDomains);
  const seen = new Set();
  const results = [];
  for (const entry of body.results) {
    if (!entry || typeof entry !== "object") {
      return { error: "invalid_result" };
    }
    const domain = String(entry.domain ?? "").trim().toLowerCase();
    if (!allowed.has(domain)) return { error: "domain_not_allowlisted" };
    if (seen.has(domain)) return { error: "duplicate_domain" };
    seen.add(domain);
    const checkedMs = Date.parse(entry.checkedAt ?? "");
    if (!Number.isFinite(checkedMs)
        || Math.abs(atMs - checkedMs) > CHECKED_AT_WINDOW_MS) {
      return { error: "checked_at_out_of_window" };
    }
    const checkedAt = new Date(checkedMs).toISOString();
    if (entry.ok === true) {
      const notAfterMs = Date.parse(entry.notAfter ?? "");
      if (!Number.isFinite(notAfterMs)
          || notAfterMs < atMs - 365 * DAY_MS
          || notAfterMs > atMs + 2 * 365 * DAY_MS) {
        return { error: "not_after_out_of_range" };
      }
      results.push({
        domain, ok: true, checkedAt,
        notAfter: new Date(notAfterMs).toISOString(),
      });
    } else if (entry.ok === false) {
      const errorClass = String(entry.errorClass ?? "probe_failed")
        .replace(/[^a-z0-9_:-]/gi, "_").slice(0, 64)
        || "probe_failed";
      // A failed probe may still have observed the certificate
      // (expired/self-signed): keep its expiry for the verdict,
      // range-checked exactly like a success.
      let notAfter = null;
      if (entry.notAfter != null) {
        const notAfterMs = Date.parse(entry.notAfter);
        if (!Number.isFinite(notAfterMs)
            || notAfterMs < atMs - 365 * DAY_MS
            || notAfterMs > atMs + 2 * 365 * DAY_MS) {
          return { error: "not_after_out_of_range" };
        }
        notAfter = new Date(notAfterMs).toISOString();
      }
      results.push({ domain, ok: false, checkedAt, errorClass,
        ...(notAfter ? { notAfter } : {}) });
    } else {
      return { error: "invalid_result" };
    }
  }
  return { source, results };
}

export async function handleCertificateProbeWriteBack(
  request, env, { db: injectedDb = null, now = new Date() } = {},
) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const configured = env?.OPS_CERT_PROBE_SECRET;
  if (typeof configured !== "string" || configured.length < 32) {
    return jsonError(503, "cert_probe_not_configured",
      "certificate probe secret is not configured");
  }
  const presented = request.headers.get(CERT_PROBE_SECRET_HEADER);
  if (!(await secretMatches(presented, configured))) {
    return jsonError(401, "unauthorized",
      "a valid certificate probe secret is required");
  }
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    return jsonError(413, "body_too_large", "body is too large");
  }
  let body;
  try { body = JSON.parse(text); } catch {
    return jsonError(400, "invalid_body", "body must be JSON");
  }
  const validated = validateCertificateProbeBody(body, {
    now, expectedDomains: expectedCertificateDomains(env),
  });
  if (validated.error) {
    return jsonError(400, validated.error,
      "certificate probe body is invalid");
  }
  let db = injectedDb;
  if (!db) {
    try {
      const { resolveMoneyWriteGate } = await import(
        "./business-write-gate.mjs");
      const gate = await resolveMoneyWriteGate(env, {
        allowProduction: true,
        productionFlag: "OPS_ALERTS_WRITE_PRODUCTION_ENABLED",
      });
      const { createEpochFencedD1Global } = await import(
        "./epoch-fenced-d1.mjs");
      db = createEpochFencedD1Global(env.CONTROL_DB, gate.epoch);
    } catch {
      return jsonError(503, "cert_probe_write_unavailable",
        "certificate probe write path is unavailable");
    }
  }
  const written = [];
  for (const result of validated.results) {
    if (result.ok) {
      await recordCertificateExpiry(db, {
        domain: result.domain, notAfter: result.notAfter,
        checkedAt: result.checkedAt, source: validated.source,
      });
    } else {
      await recordCertificateProbeFailure(db, {
        domain: result.domain, errorClass: result.errorClass,
        checkedAt: result.checkedAt, source: validated.source,
        notAfter: result.notAfter ?? null,
      });
    }
    written.push({ domain: result.domain, ok: result.ok });
  }
  log("info", "certificate_probe_writeback", {
    source: validated.source,
    domains: written.map((entry) => entry.domain),
    failures: written.filter((entry) => !entry.ok).length,
  });
  return jsonResponse(200, { written });
}
