// Desktop web-login callback endpoints (2026-12-22 contract).
//
// Flow: the desktop client opens the web portal with
// state + PKCE challenge + loopback port in the URL hash; the
// signed-in portal shows a consent page and, only on the user's
// explicit confirm click, calls POST /v1/desktop-login/confirm
// with its Cognito access token. The Worker mints a one-time
// code (5 min, hash-only in D1, bound to challenge/state/port/
// account/binding/subject/email); the portal redirects the
// browser to the desktop's 127.0.0.1 loopback with code+state;
// the desktop redeems code+verifier+state at
// POST /v1/desktop-login/redeem for the Worker's own revocable
// session (fldt_ access 15 min / fldtr_ refresh absolute 30 d,
// rotated, prev-token grace then reuse revokes —
// desktop-login-session.mjs). Refresh
// and revoke are POST /v1/desktop-login/{refresh,revoke}.
// No Cognito refresh token is shared or stored.
//
// HARD GATE: every endpoint fails closed with
// 503 desktop_login_unavailable unless
// env.DESKTOP_WEB_LOGIN_ENABLED === "true" (the BWH write proxy
// carries the same-named flag). Mounting these routes therefore
// changes nothing for production until Yi separately approves
// merge, deploy, migration 0034 and flag-on.
//
// Error surface: invalid code / verifier / state / refresh is
// 401 {error:{code:"desktop_login_invalid"}}; refresh failures
// additionally carry error.reason (revoked / expired / reuse /
// invalid) so the client can log why a session died. The reason
// is only revealed to whoever presented the token itself.
// Confirm requires a
// real Cognito portal session — an fldt_ desktop session or an
// isolated test login can never mint a new code. Codes, states,
// verifiers and tokens never enter logs or error bodies.

import { authenticatePortalAccount } from "./business-read-routes.mjs";
import {
  DESKTOP_ACCESS_TTL_MS, DESKTOP_CODE_MAX_ATTEMPTS, DESKTOP_CODE_TTL_MS,
  DESKTOP_REFRESH_PREV_GRACE_MS, DESKTOP_REFRESH_TTL_MS,
  desktopTokenHash, desktopWebLoginEnabled,
  isDesktopRefreshToken, mintDesktopAccessToken, mintDesktopLoginCode,
  mintDesktopRefreshToken,
} from "./desktop-login-session.mjs";
import { AccountRepository } from "./repositories/account-repository.mjs";
import { IdentityBindingRepository } from "./repositories/identity-binding-repository.mjs";

const MAX_BODY_BYTES = 4096;
const B64URL_43_RE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{16,128}$/;

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
const jsonError = (status, code, message) =>
  jsonResponse(status, { error: { code, message } });
const unavailable = () => jsonError(503, "desktop_login_unavailable",
  "desktop web login is unavailable");
const invalid = (status = 401, reason) => jsonResponse(status, {
  error: {
    code: "desktop_login_invalid",
    message: "desktop login is invalid",
    ...(reason ? { reason } : {}),
  },
});

const exactKeys = (obj, keys) =>
  Object.keys(obj).length === keys.length
  && keys.every((k) => Object.hasOwn(obj, k));

async function readBody(request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed : null;
  } catch { return null; }
}

const enc = new TextEncoder();
async function sha256B64Url(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  let s = "";
  for (const b of new Uint8Array(digest)) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
function constantTimeEqual(a, b) {
  const ba = enc.encode(String(a));
  const bb = enc.encode(String(b));
  let diff = ba.length ^ bb.length;
  const len = Math.max(ba.length, bb.length);
  for (let i = 0; i < len; i++) diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

// Linear-time plausible-email shape (one @, dotted domain, no
// whitespace). The address is the portal session's own account
// email, bound to the code and returned to the desktop for
// display; account identity itself comes from the binding, never
// from this field.
function plausibleEmail(value) {
  if (typeof value !== "string" || /\s/.test(value)) return false;
  const at = value.indexOf("@");
  if (at < 1 || at !== value.lastIndexOf("@")) return false;
  const domain = value.slice(at + 1);
  const dot = domain.indexOf(".");
  return dot > 0 && dot < domain.length - 1 && !domain.startsWith("-");
}

const nowOf = (options) =>
  Number.isSafeInteger(options?.nowMs) ? options.nowMs : Date.now();

// Binding + account must still be exactly what the code/session
// was minted for; anything else fails closed.
async function bindingStillValid(db, { accountId, bindingId, subjectRef }) {
  const resolved = await new IdentityBindingRepository(db).resolve({
    issuerRef: "cognito-portal",
    subjectRef,
  });
  if (resolved.outcome !== "resolved"
      || resolved.bindingId !== bindingId
      || resolved.accountRef !== accountId) return false;
  const account = await new AccountRepository(db).findById(accountId);
  return Boolean(account) && account.status === "active";
}

function sessionResponse({ accessToken, refreshToken, accessExpiresAtMs,
  nowMs, accountId, email }) {
  return jsonResponse(200, {
    accessToken,
    refreshToken,
    expiresInSeconds: Math.max(0,
      Math.floor((accessExpiresAtMs - nowMs) / 1000)),
    accountId,
    email,
  });
}

// --- POST /v1/desktop-login/confirm (Cognito portal session) ---
export async function handleDesktopLoginConfirm(request, env, options) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  if (!desktopWebLoginEnabled(env) || !env.CONTROL_DB) return unavailable();
  const auth = options?.authenticator
    ? await options.authenticator(request, env)
    : await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth.response;
  // Only a real Cognito portal session may confirm: an fldt_
  // desktop session or an isolated test login minting codes
  // would turn one desktop session into unlimited new ones.
  if (auth.actor?.desktopWeb || auth.actor?.iso
      || typeof auth.actor?.subject !== "string"
      || typeof auth.bindingId !== "string") {
    return invalid();
  }
  const idempotencyKey = request.headers.get("idempotency-key") ?? "";
  const body = await readBody(request);
  if (!IDEMPOTENCY_KEY_RE.test(idempotencyKey) || !body
      || !exactKeys(body, ["state", "codeChallenge", "redirectPort", "email"])
      || !B64URL_43_RE.test(body.state ?? "")
      || !B64URL_43_RE.test(body.codeChallenge ?? "")
      || !Number.isSafeInteger(body.redirectPort)
      || body.redirectPort < 1024 || body.redirectPort > 65535
      || typeof body.email !== "string"
      || body.email.trim().length < 3 || body.email.trim().length > 254
      || !plausibleEmail(body.email.trim())) {
    return invalid(400);
  }
  const nowMs = nowOf(options);
  const code = mintDesktopLoginCode();
  const expiresAtMs = nowMs + DESKTOP_CODE_TTL_MS;
  try {
    await env.CONTROL_DB.prepare(
      `INSERT INTO platform_desktop_login_codes
         (code_hash, account_id, binding_id, subject_ref, email,
          code_challenge, state_hash, redirect_port,
          idempotency_key_hash, attempts, expires_at_ms,
          consumed_at_ms, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?)`,
    ).bind(
      await desktopTokenHash(code),
      auth.account.id,
      auth.bindingId,
      auth.actor.subject,
      body.email.trim(),
      body.codeChallenge,
      await desktopTokenHash(body.state),
      body.redirectPort,
      await desktopTokenHash(idempotencyKey),
      expiresAtMs,
      nowMs,
    ).run();
  } catch {
    // A retry with the same Idempotency-Key cannot be answered
    // with the original code (only its hash is stored), so it is
    // a conflict: the portal confirms again with a fresh key.
    // Any other write failure is unavailable, never a code.
    try {
      const existing = await env.CONTROL_DB.prepare(
        `SELECT code_hash FROM platform_desktop_login_codes
          WHERE account_id = ? AND idempotency_key_hash = ?`,
      ).bind(auth.account.id, await desktopTokenHash(idempotencyKey)).first();
      if (existing) return invalid(409);
    } catch { /* fall through to unavailable */ }
    return unavailable();
  }
  // Plaintext code leaves exactly once, to the confirming portal.
  return jsonResponse(200, { code, expiresAtMs });
}

// --- POST /v1/desktop-login/redeem (code + PKCE verifier) ---
export async function handleDesktopLoginRedeem(request, env, options) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  if (!desktopWebLoginEnabled(env) || !env.CONTROL_DB) return unavailable();
  const body = await readBody(request);
  if (!body || !exactKeys(body, ["code", "codeVerifier", "state"])
      || !B64URL_43_RE.test(body.code ?? "")
      || !VERIFIER_RE.test(body.codeVerifier ?? "")
      || !B64URL_43_RE.test(body.state ?? "")) {
    return invalid();
  }
  const nowMs = nowOf(options);
  const db = env.CONTROL_DB;
  const codeHash = await desktopTokenHash(body.code);
  let row;
  try {
    row = await db.prepare(
      `SELECT account_id, binding_id, subject_ref, email,
              code_challenge, state_hash, attempts, expires_at_ms,
              consumed_at_ms
         FROM platform_desktop_login_codes WHERE code_hash = ?`,
    ).bind(codeHash).first();
  } catch { return unavailable(); }
  if (!row || row.consumed_at_ms !== null
      || Number(row.expires_at_ms) <= nowMs
      || Number(row.attempts) >= DESKTOP_CODE_MAX_ATTEMPTS) {
    return invalid();
  }
  const challengeOk = constantTimeEqual(
    await sha256B64Url(body.codeVerifier), row.code_challenge);
  const stateOk = constantTimeEqual(
    await desktopTokenHash(body.state), row.state_hash);
  if (!challengeOk || !stateOk) {
    try {
      await db.prepare(
        `UPDATE platform_desktop_login_codes
            SET attempts = attempts + 1
          WHERE code_hash = ? AND consumed_at_ms IS NULL`,
      ).bind(codeHash).run();
    } catch { return unavailable(); }
    return invalid();
  }
  // Atomic single-use consume: exactly one concurrent redeem
  // wins; every later presentation of the same code is invalid.
  let consumed;
  try {
    consumed = await db.prepare(
      `UPDATE platform_desktop_login_codes SET consumed_at_ms = ?
        WHERE code_hash = ? AND consumed_at_ms IS NULL
          AND expires_at_ms > ? AND attempts < ?`,
    ).bind(nowMs, codeHash, nowMs, DESKTOP_CODE_MAX_ATTEMPTS).run();
  } catch { return unavailable(); }
  if (Number(consumed?.meta?.changes ?? 0) !== 1) return invalid();
  try {
    if (!await bindingStillValid(db, {
      accountId: row.account_id,
      bindingId: row.binding_id,
      subjectRef: row.subject_ref,
    })) return invalid();
  } catch { return unavailable(); }
  const accessToken = mintDesktopAccessToken();
  const refreshToken = mintDesktopRefreshToken();
  const accessExpiresAtMs = nowMs + DESKTOP_ACCESS_TTL_MS;
  try {
    await db.prepare(
      `INSERT INTO platform_desktop_sessions
         (id, account_id, binding_id, subject_ref, email,
          access_hash, access_expires_at_ms, refresh_hash,
          prev_refresh_hash, refresh_expires_at_ms, revoked_at_ms,
          created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?)`,
    ).bind(
      `dls_${crypto.randomUUID()}`,
      row.account_id,
      row.binding_id,
      row.subject_ref,
      row.email,
      await desktopTokenHash(accessToken),
      accessExpiresAtMs,
      await desktopTokenHash(refreshToken),
      nowMs + DESKTOP_REFRESH_TTL_MS,
      nowMs,
      nowMs,
    ).run();
  } catch { return unavailable(); }
  return sessionResponse({
    accessToken, refreshToken, accessExpiresAtMs, nowMs,
    accountId: row.account_id, email: row.email,
  });
}

// --- POST /v1/desktop-login/refresh (rotate, prev grace,
// reuse after grace revokes) ---
export async function handleDesktopLoginRefresh(request, env, options) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  if (!desktopWebLoginEnabled(env) || !env.CONTROL_DB) return unavailable();
  const body = await readBody(request);
  if (!body || !exactKeys(body, ["refreshToken"])
      || !isDesktopRefreshToken(body.refreshToken)) {
    return invalid(401, "invalid");
  }
  const nowMs = nowOf(options);
  const db = env.CONTROL_DB;
  const refreshHash = await desktopTokenHash(body.refreshToken);
  const selectSession = (column) => db.prepare(
    `SELECT id, account_id, binding_id, subject_ref, email,
            refresh_hash, prev_refresh_hash, refresh_expires_at_ms,
            revoked_at_ms, updated_at_ms
       FROM platform_desktop_sessions WHERE ${column} = ?`,
  ).bind(refreshHash).first();

  // Rotate conditional on the row still being exactly as read:
  // a concurrent refresh that already rotated loses the UPDATE
  // (changes !== 1) instead of clobbering the winner.
  async function rotate(session) {
    const accessToken = mintDesktopAccessToken();
    const refreshToken = mintDesktopRefreshToken();
    const accessExpiresAtMs = Math.min(
      nowMs + DESKTOP_ACCESS_TTL_MS, Number(session.refresh_expires_at_ms));
    const rotated = await db.prepare(
      `UPDATE platform_desktop_sessions
          SET access_hash = ?, access_expires_at_ms = ?,
              prev_refresh_hash = refresh_hash, refresh_hash = ?,
              updated_at_ms = ?
        WHERE id = ? AND refresh_hash = ? AND prev_refresh_hash IS ?
          AND revoked_at_ms IS NULL AND refresh_expires_at_ms > ?`,
    ).bind(
      await desktopTokenHash(accessToken),
      accessExpiresAtMs,
      await desktopTokenHash(refreshToken),
      nowMs,
      session.id,
      session.refresh_hash,
      session.prev_refresh_hash ?? null,
      nowMs,
    ).run();
    if (Number(rotated?.meta?.changes ?? 0) !== 1) return null;
    return sessionResponse({
      accessToken, refreshToken, accessExpiresAtMs, nowMs,
      accountId: session.account_id, email: session.email,
    });
  }
  async function bindingOk(session) {
    return bindingStillValid(db, {
      accountId: session.account_id,
      bindingId: session.binding_id,
      subjectRef: session.subject_ref,
    });
  }
  // Why a found session cannot refresh, or null when it can.
  const deadReason = (session) =>
    session.revoked_at_ms !== null ? "revoked"
      : Number(session.refresh_expires_at_ms) <= nowMs ? "expired"
        : null;

  let session;
  try {
    session = await selectSession("refresh_hash");
  } catch { return unavailable(); }
  if (session) {
    const dead = deadReason(session);
    if (dead) return invalid(401, dead);
    try {
      if (!await bindingOk(session)) return invalid(401, "invalid");
      const rotated = await rotate(session);
      if (rotated) return rotated;
    } catch { return unavailable(); }
    // Lost a concurrent rotation: the presented token is now
    // the prev token. Fall through to the grace path below
    // instead of failing — the winner's session must not be
    // revoked and the loser is the same client retrying.
  }

  // Not (or no longer) the current refresh. If it is the
  // rotated-out prev token, updated_at_ms is when it was
  // rotated out (rotation and revoke are the only writers, and
  // revoked sessions are excluded by deadReason). Within the
  // grace window this is a lost-response retry: rotate again
  // and issue a fresh pair. After the grace it is reuse (theft
  // or replay) and the whole session is revoked.
  let prev;
  try {
    prev = await selectSession("prev_refresh_hash");
  } catch { return unavailable(); }
  if (!prev) return invalid(401, "invalid");
  const dead = deadReason(prev);
  if (dead) return invalid(401, dead);
  if (nowMs - Number(prev.updated_at_ms) > DESKTOP_REFRESH_PREV_GRACE_MS) {
    try {
      await db.prepare(
        `UPDATE platform_desktop_sessions SET revoked_at_ms = ?,
                updated_at_ms = ?
          WHERE id = ? AND revoked_at_ms IS NULL`,
      ).bind(nowMs, nowMs, prev.id).run();
    } catch { return unavailable(); }
    return invalid(401, "reuse");
  }
  try {
    if (!await bindingOk(prev)) return invalid(401, "invalid");
    const rotated = await rotate(prev);
    if (rotated) return rotated;
  } catch { return unavailable(); }
  // Another rotation raced the grace retry and won; the
  // presented token is no longer prev either. Plain invalid,
  // never a revocation.
  return invalid(401, "invalid");
}

// --- POST /v1/desktop-login/revoke (desktop sign-out) ---
export async function handleDesktopLoginRevoke(request, env, options) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  if (!desktopWebLoginEnabled(env) || !env.CONTROL_DB) return unavailable();
  const body = await readBody(request);
  if (!body || !exactKeys(body, ["refreshToken"])
      || !isDesktopRefreshToken(body.refreshToken)) {
    return invalid();
  }
  const nowMs = nowOf(options);
  try {
    // Current or rotated-out refresh both revoke the session.
    // Unknown-but-well-formed is also ok:true: sign-out is
    // idempotent and the response must not oracle which refresh
    // hashes exist.
    await env.CONTROL_DB.prepare(
      `UPDATE platform_desktop_sessions SET revoked_at_ms = ?,
              updated_at_ms = ?
        WHERE (refresh_hash = ? OR prev_refresh_hash = ?)
          AND revoked_at_ms IS NULL`,
    ).bind(nowMs, nowMs,
      await desktopTokenHash(body.refreshToken),
      await desktopTokenHash(body.refreshToken)).run();
  } catch { return unavailable(); }
  return jsonResponse(200, { ok: true });
}

export function isDesktopLoginPath(pathname) {
  return pathname === "/v1/desktop-login/confirm"
    || pathname === "/v1/desktop-login/redeem"
    || pathname === "/v1/desktop-login/refresh"
    || pathname === "/v1/desktop-login/revoke";
}
export async function handleDesktopLogin(request, env, options) {
  const { pathname } = new URL(request.url);
  if (pathname === "/v1/desktop-login/confirm") {
    return handleDesktopLoginConfirm(request, env, options);
  }
  if (pathname === "/v1/desktop-login/redeem") {
    return handleDesktopLoginRedeem(request, env, options);
  }
  if (pathname === "/v1/desktop-login/refresh") {
    return handleDesktopLoginRefresh(request, env, options);
  }
  if (pathname === "/v1/desktop-login/revoke") {
    return handleDesktopLoginRevoke(request, env, options);
  }
  return jsonError(404, "not_found", "not found");
}
