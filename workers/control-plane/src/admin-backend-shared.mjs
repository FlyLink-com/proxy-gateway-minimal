// Shared shell for the Admin backend Worker routes (/api/admin/* and
// /api/admin-auth/*), mirroring the BWH Express admin surface so the
// Admin frontend parsers keep working unchanged after cutover.
//
// Authorization: authenticateAdmin (Cognito Admin access token + active
// cognito-admin D1 binding). Unauthenticated requests are 401, exactly
// like the frontend clients expect ("session" error). Writes additionally
// pass the business write gate (synthetic_only rehearsal, or production
// with BUSINESS_WRITE_PRODUCTION_ENABLED + the per-domain
// ADMIN_WRITE_PRODUCTION_ENABLED switch, default closed) and run through
// the epoch-fenced D1 batch, so a stale writer epoch aborts atomically.
// Nothing here deploys or switches production by itself.

import { authenticateAdmin } from "./admin-auth.mjs";
import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import { createEpochFencedD1Global } from "./epoch-fenced-d1.mjs";
import { sha256Hex } from "./digests.mjs";

export const ADMIN_WRITE_PRODUCTION_FLAG = "ADMIN_WRITE_PRODUCTION_ENABLED";

export class AdminRouteError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export function fail(status, code) {
  throw new AdminRouteError(status, code);
}

export function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

// BWH admin routes report errors as { error: "<code>" } (a bare string);
// the third-party/distribution frontend clients parse exactly that shape.
export function bareError(status, code) {
  return jsonResponse(status, { error: code });
}

export function nowIso(options) {
  const now = options?.now ?? Date.now();
  const ms = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(ms)) fail(503, "source_unavailable");
  return new Date(ms).toISOString();
}

export async function requireAdmin(request, env, options) {
  const session = options?.sessionValidator
    ? await options.sessionValidator(request, env)
    : await authenticateAdmin(request, env, options);
  if (session.response) return { response: session.response };
  return { actor: session.actor };
}

// Gate first (fail closed with zero writes), then the admin session,
// mirroring admin-money-routes. Returns { gate, actor, fenced } where
// fenced is the epoch-fenced D1 adapter for the write batch.
export async function requireAdminWrite(request, env, options) {
  let gate;
  try {
    gate = await resolveMoneyWriteGate(env, {
      allowProduction: true,
      productionFlag: ADMIN_WRITE_PRODUCTION_FLAG,
    });
  } catch (error) {
    return {
      response: bareError(503, error?.code ?? "business_write_not_enabled"),
    };
  }
  const session = await requireAdmin(request, env, options);
  if (session.response) return session;
  return {
    gate,
    actor: session.actor,
    fenced: createEpochFencedD1Global(env.CONTROL_DB, gate.epoch),
  };
}

export async function readJsonBody(request, maxBytes = 16384) {
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > maxBytes) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

export function exactKeys(value, required, optional = []) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return required.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every(
      (key) => required.includes(key) || optional.includes(key),
    );
}

// Query parameters as a plain object; duplicate keys are invalid (the
// BWH services reject array values the same way).
export function queryObject(url, allowed) {
  const out = {};
  for (const [key, value] of url.searchParams) {
    if (!allowed.has(key) || Object.hasOwn(out, key)) fail(400, "invalid_query");
    out[key] = value;
  }
  return out;
}

const TZ_ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/;

function daysInMonth(year, month) {
  const lengths = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month !== 2) return lengths[month];
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return leap ? 29 : 28;
}

// Parse an offset datetime query value to canonical UTC ISO, or throw
// invalid_query. Mirrors admin-user-monitor parseTimezoneIso.
export function parseIsoQuery(value) {
  if (typeof value !== "string") fail(400, "invalid_query");
  const match = TZ_ISO.exec(value);
  if (!match) fail(400, "invalid_query");
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)
      || hour > 23 || minute > 59 || second > 59) {
    fail(400, "invalid_query");
  }
  if (match[8] !== "Z") {
    const offsetHour = Number(match[8].slice(1, 3));
    const offsetMinute = Number(match[8].slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) fail(400, "invalid_query");
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) fail(400, "invalid_query");
  return date.toISOString();
}

export function canonicalIsoOrFail(value, code = "source_unavailable") {
  if (typeof value !== "string") fail(503, code);
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== value) {
    fail(503, code);
  }
  return value;
}

export function safeCount(value) {
  const n = typeof value === "bigint" ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n < 0) fail(503, "source_unavailable");
  return n;
}

export function safeAdd(left, right) {
  const sum = left + right;
  if (!Number.isSafeInteger(sum)) fail(503, "source_unavailable");
  return sum;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonical(value[key])]),
    );
  }
  return value;
}

// Revision digest over stored state, same construction as the BWH
// distribution / third-party node-management stores (canonical JSON,
// SHA-256 hex). Encrypted blobs contribute to the digest input only;
// they are never returned.
export async function revisionOf(value) {
  return sha256Hex(JSON.stringify(canonical(value)));
}

export function encodeCursor(payload) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function decodeCursor(raw, fields) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512
      || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    fail(400, "invalid_query");
  }
  let parsed;
  try {
    const padded = raw.replaceAll("-", "+").replaceAll("_", "/")
      + "=".repeat((4 - (raw.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    if (encodeCursorBytes(bytes) !== raw) fail(400, "invalid_query");
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    if (error instanceof AdminRouteError) throw error;
    fail(400, "invalid_query");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail(400, "invalid_query");
  }
  const keys = Object.keys(parsed);
  if (keys.length !== fields.length
      || fields.some((field) => !Object.hasOwn(parsed, field))) {
    fail(400, "invalid_query");
  }
  return parsed;
}

function encodeCursorBytes(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function parseLimit(value, defaultLimit = 20, maxLimit = 100) {
  if (value === undefined) return defaultLimit;
  if (typeof value === "string" && /^[1-9]\d{0,2}$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed <= maxLimit) return parsed;
  }
  fail(400, "invalid_query");
}

export async function all(db, sql, ...binds) {
  const { results } = await db.prepare(sql).bind(...binds).all();
  return results ?? [];
}

export async function first(db, sql, ...binds) {
  return (await db.prepare(sql).bind(...binds).first()) ?? null;
}
