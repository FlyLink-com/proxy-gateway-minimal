// Desktop web-login session tokens (2026-12-22 contract).
//
// The desktop client signs in through the web portal; the Worker
// mints its OWN revocable session instead of sharing the Cognito
// refresh token (no provider token is stored or forwarded).
//   access  fldt_<43 base64url>   15 min, Bearer on the same
//           authenticatePortalAccount gate as Cognito tokens
//   refresh fldtr_<43 base64url>  absolute 30 d from creation,
//           rotated on every use; the rotated-out token has a
//           120 s grace (lost-response retry), reuse after the
//           grace revokes the whole session
// Only SHA-256 hashes are stored in D1 (migration 0034).
//
// HARD GATE: inert unless env.DESKTOP_WEB_LOGIN_ENABLED === "true".
// With the flag off, fldt_ bearers are rejected (never fall back
// to Cognito) and the four /v1/desktop-login/* endpoints 503, so
// mounting this changes no production behaviour. Password change
// / web sign-out do not auto-revoke a desktop session; the 30 d
// absolute cap, desktop sign-out revoke and reuse detection are
// the bounds (documented in the contract).

import { randomBase64Url, sha256Hex } from "./digests.mjs";
import { AccountRepository } from "./repositories/account-repository.mjs";
import { IdentityBindingRepository } from "./repositories/identity-binding-repository.mjs";

export const DESKTOP_ACCESS_PREFIX = "fldt_";
export const DESKTOP_REFRESH_PREFIX = "fldtr_";
export const DESKTOP_ACCESS_TTL_MS = 15 * 60 * 1000;
export const DESKTOP_REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const DESKTOP_CODE_TTL_MS = 5 * 60 * 1000;
export const DESKTOP_CODE_MAX_ATTEMPTS = 5;
// Grace for the rotated-out (prev) refresh token: if a refresh
// response is lost in transit (proxy timeout), the client still
// holds the prev token and will present it again. Within this
// window that is treated as the same client retrying, not reuse
// theft: rotate again and issue a fresh pair. Outside it, prev
// presentation still revokes the whole session. 120 s covers a
// client retry cycle while keeping the theft window short.
export const DESKTOP_REFRESH_PREV_GRACE_MS = 120 * 1000;

const ACCESS_RE = /^fldt_[A-Za-z0-9_-]{43}$/;
const REFRESH_RE = /^fldtr_[A-Za-z0-9_-]{43}$/;

export const desktopWebLoginEnabled = (env) =>
  env?.DESKTOP_WEB_LOGIN_ENABLED === "true";
export const isDesktopAccessToken = (v) =>
  typeof v === "string" && ACCESS_RE.test(v);
export const isDesktopRefreshToken = (v) =>
  typeof v === "string" && REFRESH_RE.test(v);

export const mintDesktopAccessToken = () =>
  `${DESKTOP_ACCESS_PREFIX}${randomBase64Url(32)}`;
export const mintDesktopRefreshToken = () =>
  `${DESKTOP_REFRESH_PREFIX}${randomBase64Url(32)}`;
export const mintDesktopLoginCode = () => randomBase64Url(32);
export const desktopTokenHash = (token) => sha256Hex(token);

function jsonError(status, code, message) {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
const unauthorized = () => ({
  response: jsonError(401, "unauthorized", "a valid access token is required"),
});

// Bearer extraction for the fldt_ branch only. Returns the token
// string when the Authorization header carries an fldt_ bearer
// (well-formed or not), or null when this request is not a
// desktop-session request at all and the caller should continue
// down the existing iso/Cognito path unchanged.
export function desktopAccessBearer(request) {
  const header = request.headers.get("authorization") ?? "";
  // fldtr_ (refresh) presented as a Bearer is also claimed here
  // so it gets a plain 401 instead of falling through to Cognito.
  const match = /^Bearer (fldtr?_\S*)$/.exec(header.trim());
  return match ? match[1] : null;
}

// authenticatePortalAccount's fldt_ branch. Returns null when the
// request carries no fldt_ bearer (other token paths are then
// byte-for-byte unchanged), otherwise { account, actor,
// bindingId } or { response }. A malformed, unknown, expired or
// revoked fldt_ token is a plain 401 and NEVER falls back to
// Cognito verification. The identity binding must still resolve
// to the same binding/account the session was minted for, and
// the account must still be active.
export async function authenticateDesktopWebSession(request, env, nowMs) {
  const token = desktopAccessBearer(request);
  if (token === null) return null;
  if (!desktopWebLoginEnabled(env) || !isDesktopAccessToken(token)) {
    return unauthorized();
  }
  let session;
  try {
    session = await env.CONTROL_DB.prepare(
      `SELECT id, account_id, binding_id, subject_ref,
              access_expires_at_ms, revoked_at_ms
         FROM platform_desktop_sessions WHERE access_hash = ?`,
    ).bind(await desktopTokenHash(token)).first();
  } catch {
    return {
      response: jsonError(503, "source_unavailable",
        "desktop session source is unavailable"),
    };
  }
  if (!session || session.revoked_at_ms !== null
      || Number(session.access_expires_at_ms) <= nowMs) {
    return unauthorized();
  }
  let resolved;
  try {
    resolved = await new IdentityBindingRepository(env.CONTROL_DB).resolve({
      issuerRef: "cognito-portal",
      subjectRef: session.subject_ref,
    });
  } catch {
    return {
      response: jsonError(503, "source_unavailable",
        "identity binding source is unavailable"),
    };
  }
  if (resolved.outcome !== "resolved"
      || resolved.bindingId !== session.binding_id
      || resolved.accountRef !== session.account_id) {
    return unauthorized();
  }
  let account;
  try {
    account = await new AccountRepository(env.CONTROL_DB)
      .findById(session.account_id);
  } catch {
    return {
      response: jsonError(503, "source_unavailable",
        "account source is unavailable"),
    };
  }
  if (!account || account.status !== "active") return unauthorized();
  return {
    account,
    actor: {
      subject: session.subject_ref,
      expiresAt: Math.floor(Number(session.access_expires_at_ms) / 1000),
      desktopWeb: true,
    },
    bindingId: session.binding_id,
  };
}
