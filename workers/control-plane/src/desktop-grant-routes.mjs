// BE-GRANT-01 desktop connection Grant — isolated issuance (M1).
//
// Yi approved the 10 decisions 2026-12-19 (all as recommended):
// ES256, config projection issued with the Grant, device limit from
// the plan's max_devices, expiry/exhaustion warn-then-disconnect
// (client/helper side), fail-closed offline, software device keys
// allowed with a registered grade, isolated build first with
// production接入 separately gated.
//
// ISOLATION GATE (hard): every handler fails closed with 503
// unless env.DESKTOP_GRANT_MODE === "isolated" AND a signing key
// set is injected via env.DESKTOP_GRANT_SIGNING_KEYS_JSON (secret
// binding; private JWKs never enter code, logs or responses).
// Mounting these routes therefore changes nothing for production
// traffic: no mode flag + no key = no issuance, ever.
//
// Contract (finalised here, mirrored in
// workspace/flylink-desktop-formal-20261219/be-grant-01-contract-v1.md):
//   issuer   = "flylink-desktop-grant"   (single pinned value)
//   audience = "windows"                 (single value; helper
//              rejects every other spelling)
//   Grant    = JWS compact, header {alg:"ES256",typ:"FLGRANT",kid},
//              21-claim payload identical to helper GRANT_FIELDS,
//              TTL 300s, low-s signature.
//   request config_hash = intent hash
//              sha256("flylink-config-v1|<node_id>|<mode>") — what
//              the client can compute before receiving bytes;
//   grant   config_hash = sha256(config projection bytes) — what
//              the helper recomputes over the staged bytes.
//   device_key_id = sha256("<x>.<y>") hex of the device public key.
//   projection = JSON v1 bytes (helper shape), base64 in response,
//              generated per issuance, never stored, never logged.
//
// Challenge atomicity: the challenge row PRIMARY KEY is the CAS.
// Validation happens before the claim so a refused application
// does not burn the Challenge; concurrent claims race on INSERT
// and exactly one wins. Same idempotency key + same request
// digest re-signs the identical claims (same grant_id) ONLY if the
// rebuilt projection still hashes to claims.config_hash and the
// original signing key is still publishable; a non-deterministic
// projection (credential rotation / time fields) refuses with
// GRANT_CONFIG_UNAVAILABLE so the client retries with a fresh
// Challenge instead of receiving a Grant the helper must reject.
// Same key with different semantics is an idempotency conflict; a
// consumed Challenge under a new key is a replay. Both are audited.
//
// Audit rows carry account/device/event/result category only —
// Grant text, projection and credentials never land in audit,
// logs or error bodies.

import { authenticatePortalAccount } from "./business-read-routes.mjs";
import { resolveEntitledNodeProjection } from "./desktop-grant-node-projection.mjs";
import { handleDesktopIsoLogin } from "./desktop-iso-auth.mjs";

export const GRANT_ISSUER = "flylink-desktop-grant";
export const GRANT_AUDIENCE = "windows";
export const GRANT_TTL_SEC = 300;
const PROOF_MAX_AGE_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 16384;
const P256_N = BigInt(
  "0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");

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
const unavailable = () =>
  jsonError(503, "GRANT_SERVICE_UNAVAILABLE", "grant service is unavailable");

const enc = new TextEncoder();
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
async function sha256Hex(data) {
  const buf = typeof data === "string" ? enc.encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}
const isHex64 = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const isId = (v) =>
  typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v);
// node_id carries the explicit node id OR the node's full display
// name verbatim (subscription artifacts do not always carry an id,
// and real names look like "US-专线优化-vless" or
// "[3P] HK 1 | Hong Kong 03"). Entitlement matching is exact
// (s.id === nodeId || s.name === nodeId) server-side, so the only
// validation needed is shape safety: 1-128 chars, non-blank, and
// no control characters — a newline in particular would break the
// line-joined canonical proof payload (field injection).
const isNodeName = (v) =>
  typeof v === "string" && v.length >= 1 && v.length <= 128
  && v.trim().length > 0 && !/[\u0000-\u001F\u007F-\u009F]/.test(v);
const isUuid = (v) => typeof v === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const isNonce = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(v);

function canonical(fields) {
  return enc.encode(fields.map(([k, v]) => `${k}=${v}`).join("\n"));
}
export function registrationProofPayload({ x, y, keyGrade, clientNonce, issuedAtMs }) {
  return canonical([
    ["v", "1"], ["platform", "windows"], ["audience", "flylink-desktop"],
    ["alg", "ES256"], ["key_grade", keyGrade],
    ["public_key_x", x], ["public_key_y", y],
    ["client_nonce", clientNonce], ["issued_at_ms", String(issuedAtMs)],
  ]);
}
export function grantProofPayload(b) {
  return canonical([
    ["v", "1"], ["platform", "windows"], ["audience", "flylink-desktop"],
    ["device_id", b.deviceId], ["session_id", b.sessionId],
    ["challenge_id", b.challengeId], ["challenge_nonce", b.challengeNonce],
    ["config_hash", b.configHash], ["node_id", b.nodeId], ["mode", b.mode],
    ["idempotency_key", b.idempotencyKey], ["issued_at_ms", String(b.issuedAtMs)],
  ]);
}
export const configIntentHash = (nodeId, mode) =>
  sha256Hex(`flylink-config-v1|${nodeId}|${mode}`);

// --- signing key set (env-injected secret; public half publishable) ---
export function parseGrantKeys(env) {
  if (!env || env.DESKTOP_GRANT_MODE !== "isolated") return null;
  let raw;
  try { raw = JSON.parse(env.DESKTOP_GRANT_SIGNING_KEYS_JSON ?? ""); }
  catch { return null; }
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const keys = [];
  for (const k of raw) {
    if (!k || !isId(k.key_id) || !k.private_jwk
        || k.private_jwk.kty !== "EC" || k.private_jwk.crv !== "P-256"
        || typeof k.private_jwk.x !== "string"
        || typeof k.private_jwk.y !== "string"
        || typeof k.private_jwk.d !== "string"
        || !Number.isSafeInteger(k.not_before)
        || !Number.isSafeInteger(k.not_after)
        || k.not_after <= k.not_before
        || !["active", "retired", "blacklisted"].includes(k.status)) return null;
    keys.push(k);
  }
  return keys;
}
function activeSigningKey(keys, nowSec) {
  return keys
    .filter((k) => k.status === "active"
      && k.not_before <= nowSec && nowSec < k.not_after)
    .sort((a, b) => b.not_before - a.not_before)[0] ?? null;
}

async function signGrant(key, claims) {
  const header = { alg: "ES256", typ: "FLGRANT", kid: key.key_id };
  const input = `${b64url(enc.encode(JSON.stringify(header)))}.${
    b64url(enc.encode(JSON.stringify(claims)))}`;
  const privateKey = await crypto.subtle.importKey(
    "jwk", key.private_jwk,
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, privateKey, enc.encode(input)));
  // Normalise to low-s: the helper rejects high-s signatures.
  let s = BigInt(`0x${[...sig.slice(32)]
    .map((b) => b.toString(16).padStart(2, "0")).join("")}`);
  if (s > P256_N / 2n) {
    s = P256_N - s;
    const hex = s.toString(16).padStart(64, "0");
    for (let i = 0; i < 32; i++) sig[32 + i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return `${input}.${b64url(sig)}`;
}

async function verifyDeviceProof(x, y, payload, signatureB64) {
  try {
    const sig = b64urlDecode(signatureB64);
    if (sig.length !== 64) return false;
    const publicKey = await crypto.subtle.importKey(
      "jwk", { kty: "EC", crv: "P-256", x, y },
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, publicKey, sig, payload);
  } catch { return false; }
}

async function audit(db, { accountId = null, deviceId = null, event, code, grantId = null, at }) {
  try {
    await db.prepare(
      `INSERT INTO platform_desktop_grant_audit
         (account_id, device_id, event, result_code, grant_id, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(accountId, deviceId, event, code, grantId, at).run();
  } catch { /* audit failure never changes the decision */ }
}

async function readBody(request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed : null;
  } catch { return null; }
}
const exactKeys = (obj, keys) =>
  Object.keys(obj).length === keys.length
  && keys.every((k) => Object.hasOwn(obj, k));
const freshProof = (issuedAtMs, nowMs) =>
  Number.isSafeInteger(issuedAtMs)
  && Math.abs(nowMs - issuedAtMs) <= PROOF_MAX_AGE_MS;

// Current entitlement for grant purposes: latest valid_until wins.
// Returns { entitlement } or { code } refusal category.
async function currentEntitlement(db, accountId, nowMs) {
  const { results } = await db.prepare(
    `SELECT id, plan, status, valid_from, valid_until, max_devices,
            traffic_limit_bytes
       FROM platform_entitlements WHERE account_id = ?
      ORDER BY valid_until DESC, id DESC LIMIT 10`,
  ).bind(accountId).all();
  if (!results.length) return { code: "ENTITLEMENT_EXPIRED" };
  const nowIso = new Date(nowMs).toISOString();
  const active = results.find((r) => r.status === "active"
    && r.valid_from <= nowIso && nowIso < r.valid_until);
  if (!active) {
    if (results.some((r) => r.status === "suspended" || r.status === "revoked")) {
      return { code: "ACCOUNT_DISABLED" };
    }
    return { code: "ENTITLEMENT_EXPIRED" };
  }
  const limit = Number(active.traffic_limit_bytes) || 0;
  if (limit > 0) {
    try {
      const row = await db.prepare(
        `SELECT COALESCE(SUM(total_bytes), 0) AS used
           FROM platform_usage_rollups
          WHERE account_id = ? AND entitlement_id = ?`,
      ).bind(accountId, active.id).first();
      if (row && Number(row.used) >= limit) {
        return { code: "TRAFFIC_EXHAUSTED" };
      }
    } catch { /* rollup source absent in isolated slice: no meter, no block */ }
  }
  return { entitlement: active };
}

async function epochs(db, accountId, device) {
  const global = await db.prepare(
    "SELECT epoch FROM platform_desktop_grant_global_epoch WHERE singleton = 1",
  ).first();
  const account = await db.prepare(
    "SELECT epoch FROM platform_desktop_grant_account_epochs WHERE account_id = ?",
  ).bind(accountId).first();
  return {
    global: Number(global?.epoch ?? 1),
    account: Number(account?.epoch ?? 1),
    device: Number(device.device_epoch ?? 1),
  };
}
export async function bumpDesktopGrantAccountEpoch(db, accountId, nowMs = Date.now()) {
  await db.prepare(
    `INSERT INTO platform_desktop_grant_account_epochs (account_id, epoch, updated_at_ms)
     VALUES (?, 2, ?)
     ON CONFLICT(account_id) DO UPDATE SET epoch = epoch + 1, updated_at_ms = excluded.updated_at_ms`,
  ).bind(accountId, nowMs).run();
}
export async function bumpDesktopGrantGlobalEpoch(db, nowMs = Date.now()) {
  await db.prepare(
    `UPDATE platform_desktop_grant_global_epoch
        SET epoch = epoch + 1, updated_at_ms = ? WHERE singleton = 1`,
  ).bind(nowMs).run();
}

// --- POST /api/desktop/devices/register ---
export async function handleDesktopDeviceRegister(request, env, options) {
  if (request.method !== "POST") return jsonError(405, "method_not_allowed", "method not allowed");
  const keys = parseGrantKeys(env);
  if (!keys || !env.CONTROL_DB) return unavailable();
  const auth = options?.authenticator
    ? await options.authenticator(request, env)
    : await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth.response;
  const accountId = auth.account.id;
  const nowMs = Number.isSafeInteger(options?.nowMs) ? options.nowMs : Date.now();
  const body = await readBody(request);
  const refuse = async (status, code, msg) => {
    await audit(env.CONTROL_DB, { accountId, event: "device_register", code, at: nowMs });
    return jsonError(status, code, msg);
  };
  if (!body || !exactKeys(body, ["platform", "audience", "alg", "key_grade",
      "public_key", "client_nonce", "issued_at_ms", "proof_signature"])
      || body.platform !== "windows" || body.audience !== "flylink-desktop"
      || body.alg !== "ES256"
      || !["tpm", "software"].includes(body.key_grade)
      || !body.public_key || typeof body.public_key !== "object"
      || body.public_key.kty !== "EC" || body.public_key.crv !== "P-256"
      || typeof body.public_key.x !== "string" || body.public_key.x.length !== 43
      || typeof body.public_key.y !== "string" || body.public_key.y.length !== 43
      || !isNonce(body.client_nonce)
      || !freshProof(body.issued_at_ms, nowMs)
      || typeof body.proof_signature !== "string") {
    return refuse(400, "DEVICE_REGISTRATION_INVALID", "registration is invalid");
  }
  const { x, y } = body.public_key;
  const proofOk = await verifyDeviceProof(x, y, registrationProofPayload({
    x, y, keyGrade: body.key_grade,
    clientNonce: body.client_nonce, issuedAtMs: body.issued_at_ms,
  }), body.proof_signature);
  if (!proofOk) {
    return refuse(403, "DEVICE_PROOF_INVALID", "device proof is invalid");
  }
  const db = env.CONTROL_DB;
  const deviceKeyId = await sha256Hex(`${x}.${y}`);
  const nonceHash = await sha256Hex(body.client_nonce);
  try {
    const existing = await db.prepare(
      `SELECT * FROM platform_desktop_devices
        WHERE account_id = ? AND public_key_x = ? AND public_key_y = ?`,
    ).bind(accountId, x, y).first();
    if (existing && existing.status === "active") {
      // Idempotent re-registration of the same key (same nonce or a
      // fresh proof): same device_id, no extra slot consumed.
      await audit(db, { accountId, deviceId: existing.device_id,
        event: "device_register", code: "OK_EXISTING", at: nowMs });
      return jsonResponse(200, {
        device_id: existing.device_id, device_key_id: deviceKeyId,
      });
    }
    const nonceReuse = await db.prepare(
      `SELECT device_id FROM platform_desktop_devices
        WHERE account_id = ? AND registration_nonce_hash = ?`,
    ).bind(accountId, nonceHash).first();
    if (nonceReuse) {
      return refuse(409, "DEVICE_REGISTRATION_NONCE_REPLAY",
        "registration nonce was already used");
    }
    const ent = await currentEntitlement(db, accountId, nowMs);
    if (!ent.entitlement) {
      return refuse(403, ent.code, "no active entitlement for device registration");
    }
    const maxDevices = Number(ent.entitlement.max_devices) || 0;
    const count = await db.prepare(
      `SELECT COUNT(*) AS n FROM platform_desktop_devices
        WHERE account_id = ? AND status = 'active'`,
    ).bind(accountId).first();
    if (maxDevices <= 0 || Number(count?.n ?? 0) >= maxDevices) {
      return refuse(403, "DEVICE_LIMIT_EXCEEDED",
        "device limit reached; unregister an old device first");
    }
    const deviceId = existing?.device_id ?? `dev_${crypto.randomUUID()}`;
    if (existing) {
      // Re-registering an unregistered key revives it with a bumped
      // device epoch so Grants minted before unregistration stay dead.
      await db.prepare(
        `UPDATE platform_desktop_devices
            SET status = 'active', key_grade = ?, device_key_id = ?,
                device_epoch = device_epoch + 1,
                registration_nonce_hash = ?, updated_at_ms = ?,
                unregistered_at_ms = NULL
          WHERE device_id = ?`,
      ).bind(body.key_grade, deviceKeyId, nonceHash, nowMs, deviceId).run();
    } else {
      await db.prepare(
        `INSERT INTO platform_desktop_devices
           (device_id, account_id, device_key_id, public_key_x, public_key_y,
            key_grade, status, device_epoch, registration_nonce_hash,
            created_at_ms, updated_at_ms, unregistered_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?, NULL)`,
      ).bind(deviceId, accountId, deviceKeyId, x, y, body.key_grade,
        nonceHash, nowMs, nowMs).run();
    }
    await audit(db, { accountId, deviceId, event: "device_register", code: "OK", at: nowMs });
    return jsonResponse(200, { device_id: deviceId, device_key_id: deviceKeyId });
  } catch {
    return unavailable();
  }
}

// --- POST /api/desktop/devices/unregister ---
export async function handleDesktopDeviceUnregister(request, env, options) {
  if (request.method !== "POST") return jsonError(405, "method_not_allowed", "method not allowed");
  const keys = parseGrantKeys(env);
  if (!keys || !env.CONTROL_DB) return unavailable();
  const auth = options?.authenticator
    ? await options.authenticator(request, env)
    : await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth.response;
  const accountId = auth.account.id;
  const nowMs = Number.isSafeInteger(options?.nowMs) ? options.nowMs : Date.now();
  const body = await readBody(request);
  if (!body || !exactKeys(body, ["device_id"]) || !isId(body.device_id)) {
    return jsonError(400, "DEVICE_UNREGISTER_INVALID", "unregister is invalid");
  }
  try {
    const res = await env.CONTROL_DB.prepare(
      `UPDATE platform_desktop_devices
          SET status = 'unregistered', device_epoch = device_epoch + 1,
              updated_at_ms = ?, unregistered_at_ms = ?
        WHERE device_id = ? AND account_id = ? AND status = 'active'`,
    ).bind(nowMs, nowMs, body.device_id, accountId).run();
    const changed = Number(res?.meta?.changes ?? 0);
    await audit(env.CONTROL_DB, { accountId, deviceId: body.device_id,
      event: "device_unregister", code: changed ? "OK" : "DEVICE_NOT_REGISTERED", at: nowMs });
    if (!changed) {
      return jsonError(404, "DEVICE_NOT_REGISTERED", "device is not registered");
    }
    return jsonResponse(200, { device_id: body.device_id, unregistered: true });
  } catch { return unavailable(); }
}

// --- GET /api/desktop/grant-keys (public halves + blacklist) ---
export async function handleDesktopGrantKeys(request, env) {
  if (request.method !== "GET") return jsonError(405, "method_not_allowed", "method not allowed");
  const keys = parseGrantKeys(env);
  if (!keys) return unavailable();
  return jsonResponse(200, {
    issuer: GRANT_ISSUER,
    audience: GRANT_AUDIENCE,
    keys: keys.filter((k) => k.status !== "blacklisted").map((k) => ({
      key_id: k.key_id, kty: "EC", crv: "P-256",
      x: k.private_jwk.x, y: k.private_jwk.y,
      not_before: k.not_before, not_after: k.not_after,
      status: k.status,
    })),
    blacklisted_key_ids: keys
      .filter((k) => k.status === "blacklisted").map((k) => k.key_id),
  });
}

// Config projection: generated server-side from real node
// material with ownership validation (desktop-grant-node-
// projection.mjs). No client template and no injected builder can
// bypass entitlement: unknown or unentitled nodes refuse with
// NODE_NOT_ENTITLED before the Challenge is claimed.

// Idempotent replay response: re-sign the stored claims with the
// ORIGINAL key (header kid must equal claims.key_id even after
// rotation) and only when the rebuilt projection is byte-identical
// to the one the claims bind. Returns { grant } or { code, status }.
async function replayGrant(keys, row, projection, nowMs) {
  if (nowMs >= Number(row.expires_at_ms)) {
    return { status: 410, code: "GRANT_EXPIRED" };
  }
  let claims;
  try { claims = JSON.parse(row.claims_json); }
  catch { return { status: 503, code: "GRANT_SERVICE_UNAVAILABLE" }; }
  if (await sha256Hex(projection) !== claims.config_hash) {
    return { status: 503, code: "GRANT_CONFIG_UNAVAILABLE" };
  }
  const key = keys.find((k) => k.key_id === claims.key_id
    && k.status !== "blacklisted"
    && k.not_before <= claims.issued_at && claims.issued_at < k.not_after);
  if (!key) return { status: 503, code: "GRANT_SERVICE_UNAVAILABLE" };
  return { grant: await signGrant(key, claims) };
}

// --- POST /api/desktop/grants ---
export async function handleDesktopGrantIssue(request, env, options) {
  if (request.method !== "POST") return jsonError(405, "method_not_allowed", "method not allowed");
  const keys = parseGrantKeys(env);
  if (!keys || !env.CONTROL_DB) return unavailable();
  const auth = options?.authenticator
    ? await options.authenticator(request, env)
    : await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth.response;
  const accountId = auth.account.id;
  const nowMs = Number.isSafeInteger(options?.nowMs) ? options.nowMs : Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const db = env.CONTROL_DB;
  const body = await readBody(request);
  const idempotencyKey = request.headers.get("idempotency-key");
  const refuse = async (status, code, msg, deviceId = null) => {
    await audit(db, { accountId, deviceId, event: "grant_issue", code, at: nowMs });
    return jsonError(status, code, msg);
  };
  if (!body || !exactKeys(body, ["device_id", "session_id", "challenge_id",
        "challenge_nonce", "config_hash", "node_id", "mode",
        "issued_at_ms", "proof_signature"])
      || !isId(body.device_id) || !isUuid(body.session_id)
      || !isUuid(body.challenge_id) || !isNonce(body.challenge_nonce)
      || !isHex64(body.config_hash) || !isNodeName(body.node_id)
      || !isId(body.mode) || !freshProof(body.issued_at_ms, nowMs)
      || typeof body.proof_signature !== "string"
      || !isId(idempotencyKey)) {
    return refuse(400, "GRANT_REQUEST_INVALID", "grant request is invalid");
  }
  const signingKey = activeSigningKey(keys, nowSec);
  if (!signingKey) return unavailable();
  try {
    const device = await db.prepare(
      "SELECT * FROM platform_desktop_devices WHERE device_id = ?",
    ).bind(body.device_id).first();
    if (!device || device.account_id !== accountId || device.status !== "active") {
      return refuse(403, "DEVICE_NOT_REGISTERED",
        "device is not registered", body.device_id);
    }
    const proofOk = await verifyDeviceProof(
      device.public_key_x, device.public_key_y, grantProofPayload({
        deviceId: body.device_id, sessionId: body.session_id,
        challengeId: body.challenge_id, challengeNonce: body.challenge_nonce,
        configHash: body.config_hash, nodeId: body.node_id, mode: body.mode,
        idempotencyKey, issuedAtMs: body.issued_at_ms,
      }), body.proof_signature);
    if (!proofOk) {
      return refuse(403, "DEVICE_PROOF_INVALID",
        "device proof is invalid", body.device_id);
    }
    if (body.config_hash !== await configIntentHash(body.node_id, body.mode)) {
      return refuse(400, "CONFIG_HASH_MISMATCH",
        "config hash does not match node/mode", body.device_id);
    }
    const ent = await currentEntitlement(db, accountId, nowMs);
    if (!ent.entitlement) {
      return refuse(403, ent.code, "entitlement does not allow connection",
        body.device_id);
    }
    const requestDigest = await sha256Hex(JSON.stringify([
      accountId, body.device_id, body.session_id, body.challenge_id,
      await sha256Hex(body.challenge_nonce), body.config_hash,
      body.node_id, body.mode,
    ]));
    // Idempotent replay / replay / conflict classification happens
    // on the existing row before claiming a fresh Challenge — and
    // before projection, so a conflicting retry is classified
    // 409 even if its (different) mode would not project.
    const existing = await db.prepare(
      "SELECT * FROM platform_desktop_grant_challenges WHERE challenge_id = ?",
    ).bind(body.challenge_id).first();
    const exactReplay = existing
      && existing.idempotency_key === idempotencyKey
      && existing.request_digest === requestDigest
      && existing.account_id === accountId;
    if (existing && !exactReplay) {
      const code = existing.idempotency_key === idempotencyKey
        ? "IDEMPOTENCY_CONFLICT" : "CHALLENGE_REPLAY";
      return refuse(409, code, "challenge was already used", body.device_id);
    }
    const resolved = await resolveEntitledNodeProjection(env, {
      accountId, nodeId: body.node_id, mode: body.mode,
      entitlement: ent.entitlement,
      resolveHostname: options?.resolveHostname,
    });
    if (!resolved.projection) {
      return refuse(resolved.status, resolved.code,
        resolved.code === "NODE_NOT_ENTITLED"
          ? "node is not in this account's entitlement"
          : "config projection is unavailable", body.device_id);
    }
    const projection = resolved.projection;
    if (projection.length === 0 || projection.length > 2 * 1024 * 1024) {
      return refuse(503, "GRANT_CONFIG_UNAVAILABLE",
        "config projection is unavailable", body.device_id);
    }
    if (exactReplay) {
      const replay = await replayGrant(keys, existing, projection, nowMs);
      if (!replay.grant) {
        return refuse(replay.status, replay.code,
          "idempotent replay cannot reproduce the issued grant",
          body.device_id);
      }
      await audit(db, { accountId, deviceId: body.device_id,
        event: "grant_issue", code: "OK_IDEMPOTENT_REPLAY",
        grantId: existing.grant_id, at: nowMs });
      return jsonResponse(200, {
        grant: replay.grant,
        config_projection: b64url(projection),
        expires_at_ms: Number(existing.expires_at_ms),
        grant_id: existing.grant_id,
      });
    }
    const ep = await epochs(db, accountId, device);
    const grantId = `grant_${crypto.randomUUID()}`;
    const claims = {
      schema_version: "1",
      signature_format: "jws-compact",
      issuer: GRANT_ISSUER,
      subject: accountId,
      audience: GRANT_AUDIENCE,
      grant_id: grantId,
      session_id: body.session_id,
      challenge_id: body.challenge_id,
      device_id: body.device_id,
      device_key_id: device.device_key_id,
      config_hash: await sha256Hex(projection),
      config_version: "cfg-v1",
      entitlement_version: 1,
      issued_at: nowSec,
      not_before: nowSec,
      expires_at: nowSec + GRANT_TTL_SEC,
      challenge_nonce: body.challenge_nonce,
      global_revocation_epoch: ep.global,
      account_revocation_epoch: ep.account,
      device_revocation_epoch: ep.device,
      key_id: signingKey.key_id,
    };
    // Atomic CAS claim: exactly one concurrent application inserts.
    let claimed;
    try {
      claimed = await db.prepare(
        `INSERT INTO platform_desktop_grant_challenges
           (challenge_id, account_id, device_id, session_id,
            challenge_nonce_hash, state, idempotency_key, request_digest,
            grant_id, claims_json, expires_at_ms, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, 'RESERVED', ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(body.challenge_id, accountId, body.device_id, body.session_id,
        await sha256Hex(body.challenge_nonce), idempotencyKey, requestDigest,
        grantId, JSON.stringify(claims), (nowSec + GRANT_TTL_SEC) * 1000,
        nowMs, nowMs).run();
    } catch {
      // Lost the race: re-read and classify like the replay path.
      const raced = await db.prepare(
        "SELECT * FROM platform_desktop_grant_challenges WHERE challenge_id = ?",
      ).bind(body.challenge_id).first();
      if (raced && raced.idempotency_key === idempotencyKey
          && raced.request_digest === requestDigest
          && raced.account_id === accountId) {
        const replay = await replayGrant(keys, raced, projection, nowMs);
        if (!replay.grant) {
          return refuse(replay.status, replay.code,
            "idempotent replay cannot reproduce the issued grant",
            body.device_id);
        }
        return jsonResponse(200, {
          grant: replay.grant, config_projection: b64url(projection),
          expires_at_ms: Number(raced.expires_at_ms), grant_id: raced.grant_id,
        });
      }
      return refuse(409, "CHALLENGE_REPLAY",
        "challenge was already used", body.device_id);
    }
    if (Number(claimed?.meta?.changes ?? 1) === 0) {
      return refuse(409, "CHALLENGE_REPLAY",
        "challenge was already used", body.device_id);
    }
    const grant = await signGrant(signingKey, claims);
    await db.prepare(
      `UPDATE platform_desktop_grant_challenges
          SET state = 'CONSUMED', updated_at_ms = ?
        WHERE challenge_id = ? AND state = 'RESERVED'`,
    ).bind(nowMs, body.challenge_id).run();
    await audit(db, { accountId, deviceId: body.device_id,
      event: "grant_issue", code: "OK", grantId, at: nowMs });
    return jsonResponse(200, {
      grant,
      config_projection: b64url(projection),
      expires_at_ms: (nowSec + GRANT_TTL_SEC) * 1000,
      grant_id: grantId,
    });
  } catch {
    return unavailable();
  }
}

export function isDesktopGrantPath(pathname) {
  return pathname === "/api/desktop/devices/register"
    || pathname === "/api/desktop/devices/unregister"
    || pathname === "/api/desktop/grants"
    || pathname === "/api/desktop/grant-keys"
    || pathname === "/api/desktop/iso-login";
}
export async function handleDesktopGrant(request, env, options) {
  const { pathname } = new URL(request.url);
  if (pathname === "/api/desktop/devices/register") {
    return handleDesktopDeviceRegister(request, env, options);
  }
  if (pathname === "/api/desktop/devices/unregister") {
    return handleDesktopDeviceUnregister(request, env, options);
  }
  if (pathname === "/api/desktop/grants") {
    return handleDesktopGrantIssue(request, env, options);
  }
  if (pathname === "/api/desktop/grant-keys") {
    return handleDesktopGrantKeys(request, env);
  }
  if (pathname === "/api/desktop/iso-login") {
    return handleDesktopIsoLogin(request, env, options);
  }
  return jsonError(404, "not_found", "not found");
}
