// Structured runtime logging (alarm/logging phase 1, 2026-12-29).
//
// One helper, one JSON line per event:
//   {ts, level, event, req_id, account_ref, subject_ref,
//    duration_ms, error_shape, ...fields}
// Cloudflare Workers Logs can filter on event/level; Yi reporting a
// time + account is enough to locate the request via req_id.
//
// Red lines enforced here, not left to callers:
//   * field names that look like secrets / subscription links / QR
//     payloads / tokens are dropped entirely;
//   * string values that look like URLs with credentials, email
//     addresses, or bearer tokens are redacted;
//   * account_ref is masked (first 4 + last 2 chars) unless it is
//     already an opaque ref without '@'.
// Migration is gradual: payment create, alert evaluation and node
// heartbeat paths use this first; the remaining console.* sites move
// over time. Never log code_url, subscription URLs, QR contents,
// keys, tokens or full email addresses through any path.

const LEVELS = new Set(["error", "warn", "info", "debug"]);
const FORBIDDEN_KEY = /(secret|token|password|passwd|credential|code_?url|qr|subscription_?url|artifact|private|authorization|cookie|api_?key|sign|url|link|otp|session)/i;
const FORBIDDEN_CODE_KEY = /(^|_)code($|_)/i;
function isForbiddenKey(key) {
  return FORBIDDEN_KEY.test(key) || FORBIDDEN_CODE_KEY.test(key);
}
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;

let debugEnabled = false;
export function setStructuredLogDebug(enabled) {
  debugEnabled = enabled === true;
}

export function newRequestId() {
  return `req_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
}

// Accept an inbound x-request-id only in a bounded safe shape so a
// caller cannot inject log lines or unbounded values.
export function requestIdFrom(request) {
  const raw = request?.headers?.get?.("x-request-id");
  if (typeof raw === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{7,63}$/.test(raw)) {
    return raw;
  }
  return newRequestId();
}

export function maskAccountRef(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  if (value.includes("@")) {
    const [local, domain] = value.split("@");
    return `${local.slice(0, 2)}***@${domain ?? ""}`;
  }
  if (value.length <= 8) return `${value.slice(0, 2)}***`;
  return `${value.slice(0, 4)}***${value.slice(-2)}`;
}

function cleanValue(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    return value
      .replace(EMAIL_RE, "[email]")
      .replace(BEARER_RE, "Bearer [redacted]")
      .slice(0, 300);
  }
  if (Array.isArray(value)) {
    return depth >= 2 ? "[array]" : value.slice(0, 16).map((v) => cleanValue(v, depth + 1));
  }
  if (typeof value === "object") {
    if (depth >= 2) return "[object]";
    const out = {};
    for (const [key, v] of Object.entries(value).slice(0, 24)) {
      if (isForbiddenKey(key)) continue;
      out[key] = cleanValue(v, depth + 1);
    }
    return out;
  }
  return null;
}

// Sanitized failure shape: stage + provider/http code only, the XSD
// diag paradigm generalized. Accepts a diag string, an Error with a
// code/diagShape, or a plain object; never carries URLs or secrets.
export function errorShapeOf(error) {
  if (!error) return null;
  if (typeof error === "string") {
    return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(error) ? error : "error";
  }
  if (typeof error.diagShape === "string"
      && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(error.diagShape)) {
    return error.diagShape;
  }
  const code = typeof error.code === "string"
    && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(error.code)
    ? error.code : null;
  const name = typeof error.name === "string"
    && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name) ? error.name : "Error";
  return code ? `${name}:${code}` : name;
}

export function log(level, event, fields = {}) {
  const lvl = LEVELS.has(level) ? level : "info";
  if (lvl === "debug" && !debugEnabled) return null;
  const {
    reqId, accountRef, subjectRef, durationMs, errorShape, ...rest
  } = fields ?? {};
  const line = {
    ts: new Date().toISOString(),
    level: lvl,
    event: typeof event === "string" && /^[a-z][a-z0-9_.-]{0,127}$/.test(event)
      ? event : "event",
    req_id: typeof reqId === "string" ? reqId.slice(0, 64) : null,
    account_ref: maskAccountRef(accountRef),
    subject_ref: typeof subjectRef === "string"
      ? (subjectRef.includes("@")
        ? maskAccountRef(subjectRef)
        : cleanValue(subjectRef).slice(0, 128))
      : null,
    duration_ms: Number.isFinite(durationMs) ? Math.round(durationMs) : null,
    error_shape: errorShape ? errorShapeOf(errorShape) : null,
  };
  for (const [key, value] of Object.entries(rest).slice(0, 24)) {
    if (isForbiddenKey(key) || key in line) continue;
    line[key] = cleanValue(value);
  }
  const text = JSON.stringify(line);
  if (lvl === "error") console.error(text);
  else if (lvl === "warn") console.warn(text);
  else console.log(text);
  return line;
}
