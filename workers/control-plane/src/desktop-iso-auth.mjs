// BE-GRANT-01 isolated-only desktop login (Yi 2026-12-20 定版).
//
// Test-account login that never touches production Cognito: the
// credential lives only in env bindings of an isolated instance
// (DESKTOP_ISO_LOGIN_JSON = {username, password_pbkdf2, account_id},
// DESKTOP_ISO_AUTH_SECRET = HMAC secret), and the account it maps
// to exists only in the isolated database.
//
// HARD GATE: everything here is inert unless
// env.DESKTOP_GRANT_MODE === "isolated" AND both bindings are
// present and well-formed. In every other mode the login route
// fails closed (503) and authenticatePortalAccount never accepts
// an iso token — production behaviour is byte-for-byte unchanged.
//
// Token: HS256 JWT, header {alg:"HS256",typ:"JWT"}, claims
// {iss:"flylink-desktop-iso", aud:"flylink-desktop-iso",
//  sub:<isolated account_id>, username, iat, exp} with
// exp - iat <= 7200s. Passwords and secrets never enter logs,
// audit rows or error bodies; wrong username and wrong password
// are indistinguishable (401 invalid_credentials).

export const ISO_ISSUER = "flylink-desktop-iso";
export const ISO_AUDIENCE = "flylink-desktop-iso";
export const ISO_TOKEN_TTL_SEC = 3600;
const MAX_BODY_BYTES = 4096;
const enc = new TextEncoder();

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
const unavailable = () =>
  jsonError(503, "ISO_LOGIN_UNAVAILABLE", "isolated login is unavailable");

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
function b64urlDecode(text) {
  const norm = text.replaceAll("-", "+").replaceAll("_", "/");
  const bin = atob(norm + "=".repeat((4 - (norm.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
// PBKDF2-HMAC-SHA256 (100k iterations = Workers cap), format
// "pbkdf2-sha256$<iterations>$<salt_hex>$<hash_hex>".
const PBKDF2_RE = /^pbkdf2-sha256\$(\d{5,7})\$([0-9a-f]{32,64})\$([0-9a-f]{64})$/;
async function pbkdf2Hex(password, iterations, saltHex) {
  const salt = Uint8Array.from(
    saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return [...new Uint8Array(bits)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}
function constantTimeEqual(a, b) {
  const ba = enc.encode(String(a));
  const bb = enc.encode(String(b));
  let diff = ba.length ^ bb.length;
  const len = Math.max(ba.length, bb.length);
  for (let i = 0; i < len; i++) diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  return diff === 0;
}

// Returns { username, passwordPbkdf2, accountId, secret } or null
// (fail closed) unless isolated mode + well-formed bindings.
export function parseIsoLoginConfig(env) {
  if (!env || env.DESKTOP_GRANT_MODE !== "isolated") return null;
  const secret = env.DESKTOP_ISO_AUTH_SECRET;
  if (typeof secret !== "string" || secret.length < 32) return null;
  let raw;
  try { raw = JSON.parse(env.DESKTOP_ISO_LOGIN_JSON ?? ""); }
  catch { return null; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)
      || typeof raw.username !== "string"
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw.username)
      || typeof raw.password_pbkdf2 !== "string"
      || !PBKDF2_RE.test(raw.password_pbkdf2)
      || Number(PBKDF2_RE.exec(raw.password_pbkdf2)[1]) < 100000
      || Number(PBKDF2_RE.exec(raw.password_pbkdf2)[1]) > 1000000
      || typeof raw.account_id !== "string"
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(raw.account_id)) {
    return null;
  }
  return {
    username: raw.username,
    passwordPbkdf2: raw.password_pbkdf2,
    accountId: raw.account_id,
    secret,
  };
}

async function hmacKey(secret, usages) {
  return crypto.subtle.importKey(
    "raw", enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, usages);
}

export async function mintIsoToken(config, nowMs = Date.now()) {
  const iat = Math.floor(nowMs / 1000);
  const claims = {
    iss: ISO_ISSUER,
    aud: ISO_AUDIENCE,
    sub: config.accountId,
    username: config.username,
    iat,
    exp: iat + ISO_TOKEN_TTL_SEC,
  };
  const input = `${b64url(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })))}.${
    b64url(enc.encode(JSON.stringify(claims)))}`;
  const sig = new Uint8Array(await crypto.subtle.sign(
    "HMAC", await hmacKey(config.secret, ["sign"]), enc.encode(input)));
  return { token: `${input}.${b64url(sig)}`, claims };
}

// Verifies a Bearer iso token. Returns { accountId, username } or
// null. Null covers: non-isolated mode, missing bindings, malformed
// token, wrong alg/iss/aud, bad signature, expired, over-long TTL,
// account mismatch with the configured isolated account.
export async function verifyIsoBearer(request, env, nowMs = Date.now()) {
  const config = parseIsoLoginConfig(env);
  if (!config) return null;
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/
    .exec(header.trim());
  if (!match) return null;
  const [h, p, s] = match[1].split(".");
  let head, claims;
  try {
    head = JSON.parse(new TextDecoder().decode(b64urlDecode(h)));
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(p)));
  } catch { return null; }
  if (!head || head.alg !== "HS256" || head.typ !== "JWT") return null;
  const nowSec = Math.floor(nowMs / 1000);
  if (!claims || claims.iss !== ISO_ISSUER || claims.aud !== ISO_AUDIENCE
      || claims.sub !== config.accountId
      || claims.username !== config.username
      || !Number.isSafeInteger(claims.iat)
      || !Number.isSafeInteger(claims.exp)
      || claims.exp <= nowSec
      || claims.iat > nowSec + 60
      || claims.exp - claims.iat <= 0
      || claims.exp - claims.iat > 7200) return null;
  let ok = false;
  try {
    ok = await crypto.subtle.verify(
      "HMAC", await hmacKey(config.secret, ["verify"]),
      b64urlDecode(s), enc.encode(`${h}.${p}`));
  } catch { return null; }
  if (!ok) return null;
  return { accountId: claims.sub, username: claims.username };
}

// --- POST /api/desktop/iso-login ---
export async function handleDesktopIsoLogin(request, env, options) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const config = parseIsoLoginConfig(env);
  if (!config || !env.CONTROL_DB) return unavailable();
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) {
    return jsonError(400, "ISO_LOGIN_INVALID", "login request is invalid");
  }
  let body;
  try { body = JSON.parse(raw); } catch { body = null; }
  if (!body || typeof body !== "object" || Array.isArray(body)
      || Object.keys(body).length !== 2
      || typeof body.username !== "string"
      || typeof body.password !== "string"
      || body.password.length === 0 || body.password.length > 256) {
    return jsonError(400, "ISO_LOGIN_INVALID", "login request is invalid");
  }
  const [, iter, saltHex, hashHex] = PBKDF2_RE.exec(config.passwordPbkdf2);
  const passwordOk = constantTimeEqual(
    await pbkdf2Hex(body.password, Number(iter), saltHex), hashHex);
  const usernameOk = constantTimeEqual(body.username, config.username);
  if (!usernameOk || !passwordOk) {
    return jsonError(401, "invalid_credentials", "invalid username or password");
  }
  const nowMs = Number.isSafeInteger(options?.nowMs) ? options.nowMs : Date.now();
  const { token, claims } = await mintIsoToken(config, nowMs);
  return jsonResponse(200, {
    access_token: token,
    token_type: "Bearer",
    expires_at_ms: claims.exp * 1000,
    account_id: config.accountId,
    username: config.username,
  });
}
