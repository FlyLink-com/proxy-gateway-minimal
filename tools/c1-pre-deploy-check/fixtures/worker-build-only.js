var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// target-pinned-source/workers/control-plane/src/auth.mjs
async function sha256(text) {
  const digest2 = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text)
  );
  return new Uint8Array(digest2);
}
__name(sha256, "sha256");
async function tokenMatches(request, expected) {
  if (typeof expected !== "string" || expected.length === 0) return false;
  const header = request.headers.get("authorization");
  if (typeof header !== "string") return false;
  const match = /^Bearer ([^\s]+)$/.exec(header);
  if (!match) return false;
  const [presentedDigest, expectedDigest] = await Promise.all([
    sha256(match[1]),
    sha256(expected)
  ]);
  let diff = 0;
  for (let i = 0; i < presentedDigest.length; i += 1) {
    diff |= presentedDigest[i] ^ expectedDigest[i];
  }
  return diff === 0;
}
__name(tokenMatches, "tokenMatches");
async function isAuthorized(request, env) {
  return tokenMatches(request, env ? env.CONTROL_PLANE_READ_TOKEN : void 0);
}
__name(isAuthorized, "isAuthorized");
async function isWriteAuthorized(request, env) {
  return tokenMatches(request, env ? env.CONTROL_PLANE_WRITE_TOKEN : void 0);
}
__name(isWriteAuthorized, "isWriteAuthorized");

// target-pinned-source/workers/control-plane/src/c1-writer-readback.mjs
var ORIGIN = "https://agent-control.flinkvpn.com";
var UPSTREAM = "https://flylink-control-plane.gccltd-co2026.workers.dev";
var PATH = "/v1/agent/writer-readback";
var REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
var IDENT = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
var UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
var HEX = /^[a-f0-9]{64}$/;
var TARGET_ID = "df4416ab-a22e-4d8c-a9e0-875155c3f0d3";
var NONCE = /^[A-Za-z0-9_-]{32}$/;
var basisKeys = ["intent", "source", "target", "scope", "version", "snapshot", "checkpoint", "t1", "manifest", "delta", "verification", "frozenEpoch", "initialEpoch", "expiresAt"];
var receiptKeys = [...basisKeys, "kind", "sourceEpoch", "sourcePhase", "sourceProof"];
var validEpoch = /* @__PURE__ */ __name((x) => Number.isSafeInteger(x) && x >= 1 && x <= 2147483647, "validEpoch");
var enc = new TextEncoder();
var exact = /* @__PURE__ */ __name((obj, keys) => obj !== null && typeof obj === "object" && !Array.isArray(obj) && Object.keys(obj).length === keys.length && keys.every((x) => Object.hasOwn(obj, x)), "exact");
var wire = /* @__PURE__ */ __name((obj) => enc.encode(JSON.stringify(Object.keys(obj).sort().map((k) => [k, obj[k]]))), "wire");
var digest = /* @__PURE__ */ __name(async (bytes) => Array.from(
  new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  (b) => b.toString(16).padStart(2, "0")
).join(""), "digest");
var b64 = /* @__PURE__ */ __name((s, max) => {
  if (typeof s !== "string" || s.length < 1 || s.length > max || !/^[A-Za-z0-9_-]+$/.test(s)) throw new Error();
  return Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
}, "b64");
var toB64 = /* @__PURE__ */ __name((b) => btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""), "toB64");
var json = /* @__PURE__ */ __name((status, body, extra = {}) => Response.json(body, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra } }), "json");
var error = /* @__PURE__ */ __name((status, code, extra) => json(status, { error: { code } }, extra), "error");
var unavailable = /* @__PURE__ */ __name(() => error(503, "writer_readback_unavailable"), "unavailable");
var routeKeys = ["nodeRef", "channelRef", "nonce"];
var QUERY = `SELECT w.authority, w.phase, w.epoch,
  e.basis,e.proof,e.source_proof,e.prior_epoch,e.next_epoch
  FROM platform_writer_authority w JOIN c1_target_event e ON e.intent=?1 AND e.kind='activate'
  JOIN c1_target_event p ON p.intent=e.intent AND p.kind='prepare' AND p.basis=e.basis
    AND p.next_epoch=e.prior_epoch
  WHERE w.singleton=1 AND NOT EXISTS (
    SELECT 1 FROM c1_target_event a WHERE a.intent=e.intent AND a.kind='abort'
  )`;
async function jsonBounded(response3) {
  if (response3.status !== 200 || !/^application\/json(?:;|$)/i.test(response3.headers.get("content-type") ?? "") || !response3.body) throw new Error();
  const reader = response3.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, text = "";
  try {
    for (; ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8192) {
        await reader.cancel();
        throw new Error();
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}
__name(jsonBounded, "jsonBounded");
function verifyShape(r, p, version) {
  if (!exact(r, receiptKeys) || r.kind !== "activate" || r.scope !== "agent-only" || r.sourcePhase !== "D1_ACTIVE" || r.source !== p.source || r.target !== TARGET_ID || r.version !== version || r.intent !== p.intent || ![r.intent, r.snapshot, r.checkpoint].every((x) => typeof x === "string" && IDENT.test(x)) || ![r.t1, r.manifest, r.delta, r.verification, r.sourceProof].every((x) => typeof x === "string" && HEX.test(x)) || ![r.initialEpoch, r.frozenEpoch, r.sourceEpoch].every(validEpoch) || r.initialEpoch >= r.frozenEpoch || r.sourceEpoch !== r.frozenEpoch + 1 || !Number.isSafeInteger(r.expiresAt) || r.expiresAt <= 0) throw new Error();
}
__name(verifyShape, "verifyShape");
async function handleC1WriterReadback(request, env) {
  const url = new URL(request.url);
  if (url.origin !== UPSTREAM || url.pathname !== PATH) return error(404, "not_found");
  if (request.method !== "GET") return error(405, "method_not_allowed", { allow: "GET" });
  const q = url.searchParams;
  if ([...q.keys()].length !== 3 || !routeKeys.every((k) => q.getAll(k).length === 1) || !REF.test(q.get("nodeRef") ?? "") || !REF.test(q.get("channelRef") ?? "") || !NONCE.test(q.get("nonce") ?? "")) return error(400, "invalid_writer_challenge");
  const nodeRef = q.get("nodeRef"), channelRef = q.get("channelRef"), nonce = q.get("nonce");
  try {
    if (typeof env.C1_WRITER_POLICY !== "string" || env.C1_WRITER_POLICY.length > 4096) return unavailable();
    const p = JSON.parse(env.C1_WRITER_POLICY), version = env.C1_WORKER_VERSION?.id;
    if (!exact(p, ["source", "intent", "nodeRef", "channelRef", "sourcePublicKey"]) || ![p.source, p.intent].every((x) => typeof x === "string" && IDENT.test(x)) || nodeRef !== p.nodeRef || channelRef !== p.channelRef || !UUID.test(version ?? "") || typeof env.C1_SOURCE_AUTHORITY?.fetch !== "function" || typeof env.C1_SOURCE_TRANSPORT_KEY !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(env.C1_SOURCE_TRANSPORT_KEY) || typeof env.CONTROL_DB?.withSession !== "function") return unavailable();
    const publicKey = await crypto.subtle.importKey("spki", b64(p.sourcePublicKey, 256), "Ed25519", false, ["verify"]);
    const privateKey = await crypto.subtle.importKey("pkcs8", b64(env.C1_WRITER_PRIVATE_KEY, 256), "Ed25519", false, ["sign"]);
    const source = /* @__PURE__ */ __name(async () => {
      const u = new URL("http://c1-source.internal/v1/committed-c1");
      u.searchParams.set("intent", p.intent);
      const response3 = await env.C1_SOURCE_AUTHORITY.fetch(new Request(u, { redirect: "manual", headers: { "cache-control": "no-store", "x-c1-source-key": env.C1_SOURCE_TRANSPORT_KEY } }));
      if (response3.redirected || response3.status >= 300 && response3.status < 400) throw new Error();
      const envelope = await jsonBounded(response3);
      if (!exact(envelope, ["record", "signature"])) throw new Error();
      verifyShape(envelope.record, p, version);
      const bytes = wire(envelope.record), sig = b64(envelope.signature, 86);
      if (sig.length !== 64 || !await crypto.subtle.verify("Ed25519", publicKey, sig, bytes)) throw new Error();
      const proof = await digest(bytes);
      const basis = await digest(wire(Object.fromEntries(basisKeys.map((k) => [k, envelope.record[k]]))));
      return { proof, basis, record: envelope.record };
    }, "source");
    const a = await source();
    const state = await env.CONTROL_DB.withSession("first-primary").prepare(QUERY).bind(p.intent).first();
    if (state?.authority !== "D1" || state.phase !== "D1_ACTIVE" || state.epoch !== a.record.sourceEpoch || state.proof !== a.proof || state.basis !== a.basis || state.source_proof !== a.record.sourceProof || state.prior_epoch !== a.record.frozenEpoch || state.next_epoch !== a.record.sourceEpoch) return unavailable();
    const latest = await source();
    if (latest.proof !== a.proof) return unavailable();
    const n = Date.now();
    const payload = {
      type: "flylink-c1-writer-readback-v1",
      origin: ORIGIN,
      nodeRef,
      channelRef,
      targetId: TARGET_ID,
      workerVersion: version,
      commitDigest: a.proof,
      epoch: a.record.sourceEpoch,
      phase: "D1_ACTIVE",
      nonce,
      issuedAt: new Date(n).toISOString(),
      expiresAt: new Date(n + 3e4).toISOString()
    };
    const canonical = JSON.stringify(Object.fromEntries(Object.keys(payload).sort().map((k) => [k, payload[k]])));
    const signature = toB64(await crypto.subtle.sign("Ed25519", privateKey, enc.encode(canonical)));
    return json(200, { payload, signature });
  } catch {
    return unavailable();
  }
}
__name(handleC1WriterReadback, "handleC1WriterReadback");

// target-pinned-source/workers/control-plane/src/cursor.mjs
var MAX_CURSOR_LENGTH = 512;
var REF_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
var BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
var InvalidCursorError = class extends Error {
  static {
    __name(this, "InvalidCursorError");
  }
  constructor(message = "cursor is invalid") {
    super(message);
    this.name = "InvalidCursorError";
    this.code = "invalid_query";
  }
};
var BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function base64UrlEncode(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += BASE64URL_ALPHABET[a >> 2];
    out += BASE64URL_ALPHABET[(a & 3) << 4 | b >> 4];
    if (i + 1 < bytes.length) out += BASE64URL_ALPHABET[(b & 15) << 2 | c >> 6];
    if (i + 2 < bytes.length) out += BASE64URL_ALPHABET[c & 63];
  }
  return out;
}
__name(base64UrlEncode, "base64UrlEncode");
function base64UrlDecode(text) {
  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of text) {
    const value = BASE64URL_ALPHABET.indexOf(ch);
    if (value < 0) throw new InvalidCursorError();
    buffer = buffer << 6 | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push(buffer >> bits & 255);
    }
  }
  return new Uint8Array(bytes);
}
__name(base64UrlDecode, "base64UrlDecode");
function encodeCursor(payload) {
  const text = JSON.stringify({ createdAt: payload.createdAt, id: payload.id });
  return base64UrlEncode(new TextEncoder().encode(text));
}
__name(encodeCursor, "encodeCursor");
function requireCanonicalIso(value) {
  if (typeof value !== "string") throw new InvalidCursorError();
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== value) {
    throw new InvalidCursorError();
  }
  return value;
}
__name(requireCanonicalIso, "requireCanonicalIso");
function requireRef(value) {
  if (typeof value !== "string" || !REF_PATTERN.test(value)) {
    throw new InvalidCursorError();
  }
  return value;
}
__name(requireRef, "requireRef");
function decodeCursor(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_CURSOR_LENGTH) {
    throw new InvalidCursorError();
  }
  if (!BASE64URL_PATTERN.test(raw)) throw new InvalidCursorError();
  let parsed;
  try {
    const bytes = base64UrlDecode(raw);
    if (base64UrlEncode(bytes) !== raw) throw new InvalidCursorError();
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error2) {
    if (error2 instanceof InvalidCursorError) throw error2;
    throw new InvalidCursorError();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new InvalidCursorError();
  }
  const keys = Object.keys(parsed);
  if (keys.length !== 2 || !("createdAt" in parsed) || !("id" in parsed)) {
    throw new InvalidCursorError();
  }
  return {
    createdAt: requireCanonicalIso(parsed.createdAt),
    id: requireRef(parsed.id)
  };
}
__name(decodeCursor, "decodeCursor");

// target-pinned-source/workers/control-plane/src/digests.mjs
var BASE64URL_ALPHABET2 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
async function sha256Hex(text) {
  const digest2 = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text)
  );
  return [...new Uint8Array(digest2)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
__name(sha256Hex, "sha256Hex");
function randomBase64Url(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += BASE64URL_ALPHABET2[a >> 2];
    out += BASE64URL_ALPHABET2[(a & 3) << 4 | b >> 4];
    if (i + 1 < bytes.length) out += BASE64URL_ALPHABET2[(b & 15) << 2 | c >> 6];
    if (i + 2 < bytes.length) out += BASE64URL_ALPHABET2[c & 63];
  }
  return out;
}
__name(randomBase64Url, "randomBase64Url");

// target-pinned-source/workers/control-plane/src/repositories/account-repository.mjs
var ACCOUNT_STATUSES = /* @__PURE__ */ new Set(["active", "suspended", "disabled"]);
var PROJECTION = "id, status, created_at, updated_at";
function toAccount(row) {
  return {
    id: row.id,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}
__name(toAccount, "toAccount");
var AccountRepository = class {
  static {
    __name(this, "AccountRepository");
  }
  constructor(db) {
    if (!db || typeof db.prepare !== "function") {
      throw new TypeError("AccountRepository requires a D1Database binding");
    }
    this.db = db;
  }
  async findById(accountId) {
    const row = await this.db.prepare(`SELECT ${PROJECTION} FROM platform_accounts WHERE id = ?`).bind(accountId).first();
    return row ? toAccount(row) : null;
  }
  // options: { status?: string|null, cursor?: string|null, limit: number }
  // Returns { items, nextCursor } with at most `limit` items.
  async listDirectory({ status = null, cursor = null, limit } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new TypeError("listDirectory requires a positive integer limit");
    }
    if (status !== null && !ACCOUNT_STATUSES.has(status)) {
      throw new TypeError(`unknown account status: ${status}`);
    }
    const after = cursor === null || cursor === void 0 ? null : decodeCursor(cursor);
    const afterCreatedAt = after ? after.createdAt : null;
    const afterId = after ? after.id : null;
    const { results } = await this.db.prepare(
      `SELECT ${PROJECTION}
           FROM platform_accounts
          WHERE (? IS NULL OR status = ?)
            AND (
              ? IS NULL
              OR created_at < ?
              OR (created_at = ? AND id < ?)
            )
          ORDER BY created_at DESC, id DESC
          LIMIT ?`
    ).bind(
      status,
      status,
      afterCreatedAt,
      afterCreatedAt,
      afterCreatedAt,
      afterId,
      limit + 1
    ).all();
    const hasMore = results.length > limit;
    const page = hasMore ? results.slice(0, limit) : results;
    const items = page.map(toAccount);
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: hasMore && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null
    };
  }
};

// target-pinned-source/workers/control-plane/src/writer-authority.mjs
var WRITER_EPOCH_HEADER = "x-writer-epoch";
var MAX_WRITER_EPOCH = 2147483647;
var WriterAuthorityError = class extends Error {
  static {
    __name(this, "WriterAuthorityError");
  }
  constructor(code) {
    super(code);
    this.name = "WriterAuthorityError";
    this.code = code;
  }
};
function parseWriterEpoch(value) {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,9}$/.test(value)) {
    throw new WriterAuthorityError("writer_epoch_required");
  }
  const epoch = Number(value);
  if (!Number.isSafeInteger(epoch) || epoch < 1 || epoch > MAX_WRITER_EPOCH) {
    throw new WriterAuthorityError("writer_epoch_required");
  }
  return epoch;
}
__name(parseWriterEpoch, "parseWriterEpoch");
var WriterAuthorityRepository = class {
  static {
    __name(this, "WriterAuthorityRepository");
  }
  constructor(db) {
    if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") {
      throw new TypeError("WriterAuthorityRepository requires a D1Database binding");
    }
    this.db = db;
  }
  async current() {
    let row;
    try {
      row = await this.db.prepare(
        "SELECT authority, phase, epoch FROM platform_writer_authority WHERE singleton = 1"
      ).first();
    } catch {
      throw new WriterAuthorityError("writer_authority_unavailable");
    }
    if (!row || !["BWH", "D1"].includes(row.authority) || !["BWH_ACTIVE", "FROZEN", "D1_ACTIVE", "RECOVERY"].includes(row.phase) || !Number.isSafeInteger(row.epoch) || row.epoch < 1 || row.epoch > MAX_WRITER_EPOCH) {
      throw new WriterAuthorityError("writer_authority_unavailable");
    }
    return { authority: row.authority, phase: row.phase, epoch: row.epoch };
  }
  async assertWritable(epoch) {
    if (!Number.isSafeInteger(epoch) || epoch < 1 || epoch > MAX_WRITER_EPOCH) {
      throw new WriterAuthorityError("writer_epoch_required");
    }
    const state = await this.current();
    if (state.authority !== "D1" || state.phase !== "D1_ACTIVE") {
      throw new WriterAuthorityError("writer_authority_not_d1");
    }
    if (state.epoch !== epoch) {
      throw new WriterAuthorityError("writer_epoch_stale");
    }
    return state;
  }
  // Include this statement as the FIRST statement of the same D1 batch as
  // every guarded business mutation. A trigger rejects stale epoch/BWH/frozen
  // authority atomically even when the state changed after assertWritable().
  gateStatement(epoch) {
    if (!Number.isSafeInteger(epoch) || epoch < 1 || epoch > MAX_WRITER_EPOCH) {
      throw new WriterAuthorityError("writer_epoch_required");
    }
    return this.db.prepare(
      "INSERT INTO platform_writer_gate (singleton, accepted_epoch) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET accepted_epoch = excluded.accepted_epoch"
    ).bind(epoch);
  }
};
function classifyAuthorityBatchFailure(error2) {
  const message = String(error2?.message ?? "");
  if (message.includes("writer_authority_denied") || message.includes("writer_authority_transition_denied")) {
    return new WriterAuthorityError("writer_epoch_stale");
  }
  if (message.includes("no such table: platform_writer_")) {
    return new WriterAuthorityError("writer_authority_unavailable");
  }
  return null;
}
__name(classifyAuthorityBatchFailure, "classifyAuthorityBatchFailure");

// target-pinned-source/workers/control-plane/src/repositories/challenge-repository.mjs
var CHALLENGE_TTL_MS = 10 * 60 * 1e3;
var ChallengeRepository = class {
  static {
    __name(this, "ChallengeRepository");
  }
  constructor(db) {
    if (!db || typeof db.prepare !== "function") {
      throw new TypeError("ChallengeRepository requires a D1Database binding");
    }
    this.db = db;
    this.authority = new WriterAuthorityRepository(db);
  }
  async findIdempotencyRecord(scope, idempotencyKey) {
    const row = await this.db.prepare(
      `SELECT scope, idempotency_key, request_fingerprint, response_status,
                response_body_json, created_at
           FROM platform_write_idempotency_keys
          WHERE scope = ? AND idempotency_key = ?`
    ).bind(scope, idempotencyKey).first();
    return row ?? null;
  }
  // challenge: { id, accountId, challengeHash, allowedFactorsJson,
  //              expiresAt, createdAt }
  // idempotency: { scope, key, fingerprint, responseStatus,
  //                responseBodyJson, createdAt }
  // Throws when either insert fails; the batch guarantees neither row
  // persists in that case.
  async issueChallengeAtomically({ challenge, idempotency, epoch }) {
    await this.db.batch([
      this.authority.gateStatement(epoch),
      this.db.prepare(
        `INSERT INTO platform_portal_second_factor_challenges
             (id, account_id, challenge_hash, allowed_factors_json, status,
              failure_count, expires_at, used_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'active', 0, ?, NULL, ?, ?)`
      ).bind(
        challenge.id,
        challenge.accountId,
        challenge.challengeHash,
        challenge.allowedFactorsJson,
        challenge.expiresAt,
        challenge.createdAt,
        challenge.createdAt
      ),
      this.db.prepare(
        `INSERT INTO platform_write_idempotency_keys
             (scope, idempotency_key, request_fingerprint, response_status,
              response_body_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(
        idempotency.scope,
        idempotency.key,
        idempotency.fingerprint,
        idempotency.responseStatus,
        idempotency.responseBodyJson,
        idempotency.createdAt
      )
    ]);
  }
};

// target-pinned-source/workers/control-plane/src/repositories/agent-repository.mjs
var MAX_OVERLAP_MS = 15 * 60 * 1e3;
var AGENT_TOKEN_PATTERN = /^\S{24,512}$/;
var KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
var NonceReplayError = class extends Error {
  static {
    __name(this, "NonceReplayError");
  }
  constructor() {
    super("Agent request nonce has already been used");
    this.name = "NonceReplayError";
    this.code = "replay_detected";
  }
};
var AgentCredentialError = class extends Error {
  static {
    __name(this, "AgentCredentialError");
  }
  constructor(code, message) {
    super(message);
    this.name = "AgentCredentialError";
    this.code = code;
  }
};
var AgentRepository = class {
  static {
    __name(this, "AgentRepository");
  }
  constructor(db) {
    if (!db || typeof db.prepare !== "function") {
      throw new TypeError("AgentRepository requires a D1Database binding");
    }
    this.db = db;
  }
  async findCredential(keyId) {
    return await this.db.prepare(
      "SELECT key_id, token_sha256, node_ref, channel_refs_json, status, activated_at, overlap_expires_at, rotation_from_key_id, last_authenticated_at, auth_confirmed_at, revoked_at, created_at FROM agent_api_credentials WHERE key_id = ?"
    ).bind(keyId).first() ?? null;
  }
  async consumeNonce({ keyId, nonce, nowIso }) {
    await this.db.prepare("DELETE FROM agent_request_nonces WHERE expires_at <= ?").bind(nowIso).run();
    const expiresAt = new Date(Date.parse(nowIso) + 10 * 60 * 1e3).toISOString();
    try {
      await this.db.prepare(
        "INSERT INTO agent_request_nonces (key_id, nonce, seen_at, expires_at) VALUES (?, ?, ?, ?)"
      ).bind(keyId, nonce, nowIso, expiresAt).run();
    } catch (error2) {
      if (error2 instanceof WriterAuthorityError) throw error2;
      const existing = await this.db.prepare("SELECT nonce FROM agent_request_nonces WHERE key_id = ? AND nonce = ?").bind(keyId, nonce).first();
      if (existing) throw new NonceReplayError();
      throw error2;
    }
  }
  async recordAuthenticatedRequest({ credential, nowIso }) {
    await this.db.prepare(
      "UPDATE agent_api_credentials SET last_authenticated_at = ?, auth_confirmed_at = CASE WHEN status = 'overlap' THEN COALESCE(auth_confirmed_at, ?) ELSE auth_confirmed_at END WHERE key_id = ? AND status IN ('active', 'overlap')"
    ).bind(nowIso, nowIso, credential.key_id).run();
    const current = await this.findCredential(credential.key_id);
    if (!current || !["active", "overlap"].includes(current.status) || current.revoked_at) {
      throw new AgentCredentialError("credential_revoked", "Agent credential was revoked during authentication");
    }
    if (current.status === "overlap" && !credential.auth_confirmed_at) {
      await this.db.prepare(
        "INSERT OR IGNORE INTO agent_credential_events (event_id, event_key, key_id, node_ref, event_type, occurred_at, detail_code) VALUES (?, ?, ?, ?, 'key_authenticated', ?, 'new_key_auth_confirmed')"
      ).bind(
        crypto.randomUUID(),
        credential.key_id + ":authenticated",
        credential.key_id,
        credential.node_ref,
        nowIso
      ).run();
    }
  }
  async expireOverlap(keyId, nowIso) {
    const credential = await this.findCredential(keyId);
    if (!credential || credential.status !== "overlap") return false;
    const results = await this.db.batch([
      this.db.prepare(
        "UPDATE agent_api_credentials SET status = 'revoked', revoked_at = ? WHERE key_id = ? AND status = 'overlap' AND overlap_expires_at <= ?"
      ).bind(nowIso, keyId, nowIso),
      this.db.prepare(
        "INSERT OR IGNORE INTO agent_credential_events (event_id, event_key, key_id, node_ref, event_type, occurred_at, detail_code) SELECT ?, ?, ?, ?, 'overlap_expired', ?, 'manual_ruling_required_current_key_retained' WHERE changes() = 1"
      ).bind(
        crypto.randomUUID(),
        keyId + ":overlap-expired",
        keyId,
        credential.node_ref,
        nowIso
      )
    ]);
    return Number(results?.[0]?.meta?.changes ?? 0) > 0;
  }
  async beginRotation({ currentKeyId, nextKeyId, nextToken, nowIso = (/* @__PURE__ */ new Date()).toISOString(), overlapMs = MAX_OVERLAP_MS }) {
    if (typeof currentKeyId !== "string" || typeof nextKeyId !== "string" || !KEY_ID_PATTERN.test(nextKeyId) || nextKeyId === currentKeyId || typeof nextToken !== "string" || !AGENT_TOKEN_PATTERN.test(nextToken) || !Number.isInteger(overlapMs) || overlapMs < 1 || overlapMs > MAX_OVERLAP_MS || !Number.isFinite(Date.parse(nowIso))) {
      throw new AgentCredentialError("rotation_invalid", "rotation parameters are invalid");
    }
    const current = await this.findCredential(currentKeyId);
    if (!current || current.status !== "active" || current.revoked_at) {
      throw new AgentCredentialError("current_key_invalid", "current communication key is not active");
    }
    const inProgress = await this.db.prepare(
      "SELECT key_id FROM agent_api_credentials WHERE rotation_from_key_id = ? AND status = 'overlap' LIMIT 1"
    ).bind(currentKeyId).first();
    if (inProgress) {
      throw new AgentCredentialError("rotation_in_progress", "a key rotation is already in progress");
    }
    const unresolvedException = await this.db.prepare(
      "SELECT expired.key_id FROM agent_api_credentials AS expired JOIN agent_credential_events AS event ON event.key_id = expired.key_id WHERE expired.rotation_from_key_id = ? AND event.event_type = 'overlap_expired' AND NOT EXISTS (SELECT 1 FROM agent_credential_events AS cleared WHERE cleared.key_id = ? AND cleared.event_type = 'rotation_exception_cleared' AND cleared.event_key = ? || ':rotation-exception-cleared:' || expired.key_id) LIMIT 1"
    ).bind(currentKeyId, currentKeyId, currentKeyId).first();
    if (unresolvedException) {
      throw new AgentCredentialError("rotation_exception_active", "manual ruling is required before another automatic rotation");
    }
    if (await this.findCredential(nextKeyId)) {
      throw new AgentCredentialError("key_id_reused", "next key id already exists");
    }
    const expiresAt = new Date(Date.parse(nowIso) + overlapMs).toISOString();
    const tokenDigest = await sha256Hex(nextToken);
    if (tokenDigest === current.token_sha256) {
      throw new AgentCredentialError("rotation_token_reused", "next communication token must be different");
    }
    let results;
    try {
      results = await this.db.batch([
        this.db.prepare(
          "INSERT INTO agent_api_credentials (key_id, token_sha256, node_ref, channel_refs_json, status, activated_at, overlap_expires_at, rotation_from_key_id, last_authenticated_at, auth_confirmed_at, revoked_at, created_at) SELECT ?, ?, ?, ?, 'overlap', ?, ?, ?, NULL, NULL, NULL, ? WHERE EXISTS (SELECT 1 FROM agent_api_credentials WHERE key_id = ? AND status = 'active' AND revoked_at IS NULL)"
        ).bind(
          nextKeyId,
          tokenDigest,
          current.node_ref,
          current.channel_refs_json,
          nowIso,
          expiresAt,
          currentKeyId,
          nowIso,
          currentKeyId
        ),
        this.db.prepare(
          "INSERT INTO agent_credential_events (event_id, event_key, key_id, node_ref, event_type, occurred_at, detail_code) SELECT ?, ?, ?, ?, 'rotation_started', ?, 'max_overlap_15_minutes' WHERE EXISTS (SELECT 1 FROM agent_api_credentials WHERE key_id = ? AND rotation_from_key_id = ? AND status = 'overlap')"
        ).bind(
          crypto.randomUUID(),
          nextKeyId + ":rotation-started",
          nextKeyId,
          current.node_ref,
          nowIso,
          nextKeyId,
          currentKeyId
        )
      ]);
    } catch (error2) {
      if (error2 instanceof WriterAuthorityError) throw error2;
      const winner = await this.db.prepare(
        "SELECT key_id FROM agent_api_credentials WHERE rotation_from_key_id = ? AND status = 'overlap' LIMIT 1"
      ).bind(currentKeyId).first();
      if (winner) {
        throw new AgentCredentialError("rotation_in_progress", "a concurrent key rotation already created a candidate");
      }
      throw error2;
    }
    const candidateChanges = Number(results?.[0]?.meta?.changes ?? 0);
    if (candidateChanges !== 1) {
      const winner = await this.db.prepare(
        "SELECT key_id FROM agent_api_credentials WHERE rotation_from_key_id = ? AND status = 'overlap' LIMIT 1"
      ).bind(currentKeyId).first();
      if (winner) {
        throw new AgentCredentialError("rotation_in_progress", "a concurrent key rotation already created a candidate");
      }
      throw new AgentCredentialError(
        "rotation_conflict",
        "current communication key changed before the rotation candidate could be created"
      );
    }
    return { nextKeyId, activatedAt: nowIso, overlapExpiresAt: expiresAt };
  }
  async revokeAfterRotation(currentKeyId, nowIso = (/* @__PURE__ */ new Date()).toISOString()) {
    const current = await this.findCredential(currentKeyId);
    const next = await this.db.prepare(
      "SELECT key_id, node_ref, status, overlap_expires_at, auth_confirmed_at FROM agent_api_credentials WHERE rotation_from_key_id = ? AND status = 'overlap' LIMIT 1"
    ).bind(currentKeyId).first();
    if (!current || current.status !== "active" || !next) {
      throw new AgentCredentialError("rotation_not_found", "no active key rotation exists");
    }
    const expiresAt = Date.parse(next.overlap_expires_at);
    if (!Number.isFinite(expiresAt) || Date.parse(nowIso) >= expiresAt) {
      await this.expireOverlap(next.key_id, nowIso);
      throw new AgentCredentialError("rotation_expired", "overlap expired; current key is retained and manual ruling is required");
    }
    if (!next.auth_confirmed_at) {
      throw new AgentCredentialError("rotation_ack_required", "new key must authenticate successfully before old key revocation");
    }
    const results = await this.db.batch([
      this.db.prepare(
        "UPDATE agent_api_credentials SET status = 'revoked', revoked_at = ? WHERE key_id = ? AND status = 'active' AND EXISTS (SELECT 1 FROM agent_api_credentials AS candidate WHERE candidate.key_id = ? AND candidate.status = 'overlap' AND candidate.auth_confirmed_at IS NOT NULL AND candidate.overlap_expires_at > ?)"
      ).bind(nowIso, currentKeyId, next.key_id, nowIso),
      this.db.prepare(
        "UPDATE agent_api_credentials SET status = 'active', overlap_expires_at = NULL, rotation_from_key_id = NULL WHERE key_id = ? AND status = 'overlap' AND auth_confirmed_at IS NOT NULL AND EXISTS (SELECT 1 FROM agent_api_credentials AS previous WHERE previous.key_id = ? AND previous.status = 'revoked' AND previous.revoked_at = ?)"
      ).bind(next.key_id, currentKeyId, nowIso),
      this.db.prepare(
        "INSERT OR IGNORE INTO agent_credential_events (event_id, event_key, key_id, node_ref, event_type, occurred_at, detail_code) SELECT ?, ?, ?, ?, 'rotation_revoked', ?, 'old_key_revoked_after_new_key_auth' WHERE changes() = 1"
      ).bind(
        crypto.randomUUID(),
        currentKeyId + ":rotation-revoked",
        currentKeyId,
        current.node_ref,
        nowIso
      ),
      this.db.prepare(
        "INSERT OR IGNORE INTO agent_credential_events (event_id, event_key, key_id, node_ref, event_type, occurred_at, detail_code) SELECT ?, ?, ?, ?, 'key_promoted', ?, 'new_key_promoted_after_auth' WHERE EXISTS (SELECT 1 FROM agent_credential_events WHERE event_key = ? AND event_type = 'rotation_revoked')"
      ).bind(
        crypto.randomUUID(),
        next.key_id + ":promoted",
        next.key_id,
        next.node_ref,
        nowIso,
        currentKeyId + ":rotation-revoked"
      )
    ]);
    const oldKeyChanges = Number(results?.[0]?.meta?.changes ?? 0);
    const nextKeyChanges = Number(results?.[1]?.meta?.changes ?? 0);
    if (oldKeyChanges !== 1 || nextKeyChanges !== 1) {
      throw new AgentCredentialError("rotation_conflict", "credential state changed during rotation; current key was not retired by this attempt");
    }
    return { revokedKeyId: currentKeyId, activeKeyId: next.key_id };
  }
  async clearRotationException({ currentKeyId, expiredCandidateKeyId, manualRulingRef, nowIso = (/* @__PURE__ */ new Date()).toISOString() }) {
    if (typeof currentKeyId !== "string" || typeof expiredCandidateKeyId !== "string" || typeof manualRulingRef !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(manualRulingRef) || !Number.isFinite(Date.parse(nowIso))) {
      throw new AgentCredentialError("manual_ruling_invalid", "a bounded manual ruling reference is required");
    }
    const current = await this.findCredential(currentKeyId);
    const expired = await this.findCredential(expiredCandidateKeyId);
    if (!current || current.status !== "active" || current.revoked_at || !expired || expired.status !== "revoked" || expired.rotation_from_key_id !== currentKeyId) {
      throw new AgentCredentialError("manual_ruling_target_invalid", "manual ruling must target the active current key and its expired revoked candidate");
    }
    const expiryEvent = await this.db.prepare(
      "SELECT event_key FROM agent_credential_events WHERE key_id = ? AND event_type = 'overlap_expired' LIMIT 1"
    ).bind(expiredCandidateKeyId).first();
    if (!expiryEvent) {
      throw new AgentCredentialError("manual_ruling_not_required", "the candidate has no recorded expired-overlap exception");
    }
    await this.db.prepare(
      "INSERT OR IGNORE INTO agent_credential_events (event_id, event_key, key_id, node_ref, event_type, occurred_at, detail_code) VALUES (?, ?, ?, ?, 'rotation_exception_cleared', ?, ?)"
    ).bind(
      crypto.randomUUID(),
      currentKeyId + ":rotation-exception-cleared:" + expiredCandidateKeyId,
      currentKeyId,
      current.node_ref,
      nowIso,
      "manual_ruling_ref:" + manualRulingRef
    ).run();
    return { currentKeyId, expiredCandidateKeyId, manualRulingRef };
  }
  async revokeForLeak(keyId, nowIso = (/* @__PURE__ */ new Date()).toISOString()) {
    const credential = await this.findCredential(keyId);
    if (!credential || credential.status === "revoked") return false;
    if (credential.status === "active") {
      const successor = await this.db.prepare(
        "SELECT key_id, overlap_expires_at FROM agent_api_credentials WHERE rotation_from_key_id = ? AND status = 'overlap' LIMIT 1"
      ).bind(keyId).first();
      if (successor && Date.parse(successor.overlap_expires_at) > Date.parse(nowIso)) {
        await this.db.batch([
          this.db.prepare(
            "UPDATE agent_api_credentials SET status = 'revoked', revoked_at = ? WHERE key_id = ?"
          ).bind(nowIso, keyId),
          this.db.prepare(
            "UPDATE agent_api_credentials SET status = 'active', overlap_expires_at = NULL, rotation_from_key_id = NULL WHERE key_id = ? AND status = 'overlap'"
          ).bind(successor.key_id),
          this.db.prepare(
            "INSERT OR IGNORE INTO agent_credential_events (event_id, event_key, key_id, node_ref, event_type, occurred_at, detail_code) VALUES (?, ?, ?, ?, 'key_revoked_leak', ?, 'emergency_leak_revocation')"
          ).bind(crypto.randomUUID(), keyId + ":leak-revoked", keyId, credential.node_ref, nowIso),
          this.db.prepare(
            "INSERT OR IGNORE INTO agent_credential_events (event_id, event_key, key_id, node_ref, event_type, occurred_at, detail_code) VALUES (?, ?, ?, ?, 'key_promoted', ?, 'successor_promoted_after_leak')"
          ).bind(
            crypto.randomUUID(),
            successor.key_id + ":leak-promoted",
            successor.key_id,
            credential.node_ref,
            nowIso
          )
        ]);
        return true;
      }
    }
    await this.db.batch([
      this.db.prepare(
        "UPDATE agent_api_credentials SET status = 'revoked', revoked_at = ? WHERE key_id = ?"
      ).bind(nowIso, keyId),
      this.db.prepare(
        "INSERT OR IGNORE INTO agent_credential_events (event_id, event_key, key_id, node_ref, event_type, occurred_at, detail_code) VALUES (?, ?, ?, ?, 'key_revoked_leak', ?, 'emergency_leak_revocation')"
      ).bind(
        crypto.randomUUID(),
        keyId + ":leak-revoked",
        keyId,
        credential.node_ref,
        nowIso
      )
    ]);
    return true;
  }
};

// target-pinned-source/workers/control-plane/src/epoch-fenced-d1.mjs
var PREPARED = /* @__PURE__ */ Symbol("fenced-d1-prepared");
function isPlainSelect(sql) {
  if (typeof sql !== "string") return false;
  const trimmed = sql.trim();
  return /^SELECT(?:\s|$)/iu.test(trimmed) && !/;/u.test(trimmed);
}
__name(isPlainSelect, "isPlainSelect");
function createEpochFencedD1(db, epoch) {
  const authority = new WriterAuthorityRepository(db);
  authority.gateStatement(epoch);
  async function gatedBatch(statements) {
    if (!Array.isArray(statements) || statements.length === 0) {
      throw new WriterAuthorityError("writer_batch_invalid");
    }
    const values = [];
    let mutation = false;
    for (const statement of statements) {
      const meta = statement?.[PREPARED];
      if (!meta || meta.owner !== db) {
        throw new WriterAuthorityError("writer_unfenced_statement_denied");
      }
      values.push(meta.statement);
      if (!meta.readOnly) mutation = true;
    }
    if (!mutation) return db.batch(values);
    try {
      const results = await db.batch([authority.gateStatement(epoch), ...values]);
      return results.slice(1);
    } catch (error2) {
      throw classifyAuthorityBatchFailure(error2) ?? error2;
    }
  }
  __name(gatedBatch, "gatedBatch");
  function wrappedPrepared(statement, sql) {
    const readOnly = isPlainSelect(sql);
    const prepared = {
      [PREPARED]: { owner: db, statement, readOnly },
      bind(...values) {
        return wrappedPrepared(statement.bind(...values), sql);
      },
      async run() {
        if (readOnly) return statement.run();
        const result = await gatedBatch([this]);
        return result[0];
      },
      all() {
        if (!readOnly) throw new WriterAuthorityError("writer_query_method_denied");
        return statement.all();
      },
      first(column) {
        if (!readOnly) throw new WriterAuthorityError("writer_query_method_denied");
        return column === void 0 ? statement.first() : statement.first(column);
      },
      raw() {
        if (!readOnly) throw new WriterAuthorityError("writer_query_method_denied");
        return statement.raw();
      }
    };
    return prepared;
  }
  __name(wrappedPrepared, "wrappedPrepared");
  return {
    prepare(sql) {
      if (typeof sql !== "string" || !sql.trim()) {
        throw new WriterAuthorityError("writer_statement_invalid");
      }
      return wrappedPrepared(db.prepare(sql), sql);
    },
    batch: gatedBatch,
    exec() {
      throw new WriterAuthorityError("writer_unfenced_exec_denied");
    }
  };
}
__name(createEpochFencedD1, "createEpochFencedD1");

// target-pinned-source/workers/control-plane/src/agent-protocol.mjs
var REF_PATTERN2 = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
var GENERATION_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
var KEY_ID_PATTERN2 = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
var DIGEST_PATTERN = /^[0-9a-f]{64}$/;
var NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
var MAX_CLOCK_SKEW_MS = 5 * 60 * 1e3;
var MAX_CLAIM_LEASE_MS = 120 * 1e3;
var IDEMPOTENCY_KEY_PATTERN = /^[!-~]{16,256}$/;
var MAX_RECEIPT_BODY_BYTES = 16 * 1024;
var MAX_RECEIPT_MATERIALS_PER_CHANNEL = 32;
var encoder = new TextEncoder();
function jsonResponse(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders
    }
  });
}
__name(jsonResponse, "jsonResponse");
function jsonError(status, code, message) {
  return jsonResponse(status, { error: { code, message } });
}
__name(jsonError, "jsonError");
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
}
__name(canonicalJson, "canonicalJson");
async function sha256Hex2(value) {
  const digest2 = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest2), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
__name(sha256Hex2, "sha256Hex");
function constantTimeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length) {
    return false;
  }
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}
__name(constantTimeEqual, "constantTimeEqual");
function parsePemBytes(pem) {
  if (typeof pem !== "string") throw new Error("manifest signing key is unavailable");
  const base64 = pem.replace(/-----BEGIN PRIVATE KEY-----/g, "").replace(/-----END PRIVATE KEY-----/g, "").replace(/\s/g, "");
  if (!base64 || !/^[A-Za-z0-9+/=]+$/.test(base64)) {
    throw new Error("manifest signing key is invalid");
  }
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}
__name(parsePemBytes, "parsePemBytes");
async function signManifest(manifest, privateKeyPem) {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    parsePemBytes(privateKeyPem),
    { name: "Ed25519" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    { name: "Ed25519" },
    key,
    encoder.encode(canonicalJson(manifest))
  );
  let binary = "";
  for (const byte of new Uint8Array(signature)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
__name(signManifest, "signManifest");
function sortChannelRefs(values) {
  return [...values].sort();
}
__name(sortChannelRefs, "sortChannelRefs");
function parseChannelRefs(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.includes(" ")) return null;
  const values = raw.split(",");
  if (values.length === 0 || values.some((value) => !REF_PATTERN2.test(value)) || new Set(values).size !== values.length) return null;
  return sortChannelRefs(values);
}
__name(parseChannelRefs, "parseChannelRefs");
function sortMaterials(values) {
  return [...values].sort((left, right) => {
    for (const key of ["channelRef", "edgeCredentialRef", "digest"]) {
      if (left[key] < right[key]) return -1;
      if (left[key] > right[key]) return 1;
    }
    return 0;
  });
}
__name(sortMaterials, "sortMaterials");
async function desiredStateDigest({ nodeRef, channelRefs, generation, desiredStateRef, materials }) {
  const normalizedMaterials = [...materials].map((item) => ({
    channelRef: item.channelRef,
    edgeCredentialRef: item.edgeCredentialRef,
    digest: item.digest
  })).sort((left, right) => {
    if (left.edgeCredentialRef < right.edgeCredentialRef) return -1;
    if (left.edgeCredentialRef > right.edgeCredentialRef) return 1;
    return 0;
  });
  return sha256Hex2(canonicalJson({
    nodeRef,
    channelRefs: sortChannelRefs(channelRefs),
    generation,
    desiredStateRef,
    materials: normalizedMaterials
  }));
}
__name(desiredStateDigest, "desiredStateDigest");
async function authenticateAgent(request, env, {
  nodeRef,
  channelRefs,
  exactChannelSet = false
}) {
  if (!env || !env.CONTROL_DB) {
    return { response: jsonError(503, "source_unavailable", "control database binding is not configured") };
  }
  const authorization = request.headers.get("authorization") ?? "";
  const bearer = /^Bearer ([^\s]+)$/.exec(authorization);
  const keyId = request.headers.get("x-agent-key-id") ?? "";
  const headerNodeRef = request.headers.get("x-agent-node-ref") ?? "";
  const timestamp = request.headers.get("x-agent-timestamp") ?? "";
  const nonce = request.headers.get("x-agent-nonce") ?? "";
  if (!bearer || !AGENT_TOKEN_PATTERN.test(bearer[1]) || !KEY_ID_PATTERN2.test(keyId) || !REF_PATTERN2.test(headerNodeRef) || !NONCE_PATTERN.test(nonce) || headerNodeRef !== nodeRef) {
    return { response: jsonError(401, "unauthorized", "valid scoped Agent credentials are required") };
  }
  const timestampMs = Date.parse(timestamp);
  const now = /* @__PURE__ */ new Date();
  if (!Number.isFinite(timestampMs) || new Date(timestampMs).toISOString() !== timestamp || Math.abs(now.getTime() - timestampMs) > MAX_CLOCK_SKEW_MS) {
    return { response: jsonError(401, "invalid_timestamp", "Agent timestamp is outside the allowed clock window") };
  }
  const credential = await new AgentRepository(env.CONTROL_DB).findCredential(keyId);
  if (!credential || credential.revoked_at) {
    return { response: jsonError(401, "unauthorized", "Agent credential is not active") };
  }
  const presentedDigest = await sha256Hex2(bearer[1]);
  if (!constantTimeEqual(presentedDigest, credential.token_sha256)) {
    return { response: jsonError(401, "unauthorized", "Agent credential is not active") };
  }
  let overlapExpired = false;
  if (credential.status === "overlap") {
    const activatedAt = Date.parse(credential.activated_at);
    const expiresAt = Date.parse(credential.overlap_expires_at);
    if (!Number.isFinite(activatedAt) || !Number.isFinite(expiresAt) || expiresAt <= activatedAt || expiresAt - activatedAt > MAX_OVERLAP_MS) {
      return { response: jsonError(401, "credential_overlap_invalid", "Agent credential overlap is invalid") };
    }
    overlapExpired = now.getTime() >= expiresAt;
  } else if (credential.status !== "active") {
    return { response: jsonError(401, "unauthorized", "Agent credential is not active") };
  }
  if (Date.parse(credential.activated_at) > now.getTime()) {
    return { response: jsonError(401, "unauthorized", "Agent credential is not yet active") };
  }
  let allowedChannels;
  try {
    allowedChannels = parseChannelRefs(JSON.parse(credential.channel_refs_json).join(","));
  } catch {
    allowedChannels = null;
  }
  if (credential.node_ref !== nodeRef || !allowedChannels || channelRefs.some((channelRef) => !allowedChannels.includes(channelRef)) || exactChannelSet && canonicalJson(allowedChannels) !== canonicalJson(channelRefs)) {
    return { response: jsonError(403, "scope_violation", "Agent credential is outside the requested node/channel scope") };
  }
  const node = await env.CONTROL_DB.prepare("SELECT node_ref FROM agent_nodes WHERE node_ref = ? AND status = 'active'").bind(nodeRef).first();
  if (!node) {
    return { response: jsonError(403, "scope_violation", "Agent node is not active") };
  }
  const placeholders = channelRefs.map(() => "?").join(", ");
  const assigned = await env.CONTROL_DB.prepare(
    "SELECT channel_ref FROM agent_node_channels WHERE node_ref = ? AND status = 'active' AND channel_ref IN (" + placeholders + ")"
  ).bind(nodeRef, ...channelRefs).all();
  const assignedChannels = sortChannelRefs((assigned.results ?? []).map((row) => row.channel_ref));
  if (canonicalJson(assignedChannels) !== canonicalJson(channelRefs)) {
    return { response: jsonError(403, "scope_violation", "Agent channel assignment is outside the requested scope") };
  }
  const nowIso = now.toISOString();
  let fencedDb;
  try {
    const epoch = parseWriterEpoch(request.headers.get(WRITER_EPOCH_HEADER));
    await new WriterAuthorityRepository(env.CONTROL_DB).assertWritable(epoch);
    fencedDb = createEpochFencedD1(env.CONTROL_DB, epoch);
    if (overlapExpired) {
      await new AgentRepository(fencedDb).expireOverlap(keyId, nowIso);
    }
  } catch (error2) {
    if (!(error2 instanceof WriterAuthorityError)) throw error2;
    if (!overlapExpired) {
      const status = error2.code === "writer_epoch_required" ? 400 : error2.code === "writer_epoch_stale" ? 409 : 503;
      return { response: jsonError(status, error2.code, "write authority does not permit this request") };
    }
  }
  if (overlapExpired) {
    return { response: jsonError(401, "credential_overlap_expired", "Agent credential overlap expired") };
  }
  const repository = new AgentRepository(fencedDb);
  try {
    await repository.consumeNonce({ keyId, nonce, nowIso });
  } catch (error2) {
    if (error2 instanceof NonceReplayError || error2?.code === "replay_detected") {
      return { response: jsonError(409, "replay_detected", "Agent request nonce has already been used") };
    }
    throw error2;
  }
  try {
    await repository.recordAuthenticatedRequest({ credential, nowIso });
  } catch (error2) {
    if (error2?.code === "credential_revoked") {
      return { response: jsonError(401, "unauthorized", "Agent credential is no longer active") };
    }
    throw error2;
  }
  return { credential, keyId, now, db: fencedDb };
}
__name(authenticateAgent, "authenticateAgent");
async function handleAgentDesiredState(request, env) {
  const url = new URL(request.url);
  for (const key of url.searchParams.keys()) {
    if (key !== "nodeRef" && key !== "channelRefs") {
      return jsonError(400, "invalid_query", "unknown desired-state query parameter");
    }
  }
  if (url.searchParams.getAll("nodeRef").length !== 1 || url.searchParams.getAll("channelRefs").length !== 1) {
    return jsonError(400, "invalid_query", "nodeRef and channelRefs are required exactly once");
  }
  const nodeRef = url.searchParams.get("nodeRef");
  const channelRefs = parseChannelRefs(url.searchParams.get("channelRefs"));
  const idempotencyKey = request.headers.get("idempotency-key") ?? "";
  if (!REF_PATTERN2.test(nodeRef ?? "") || !channelRefs) {
    return jsonError(400, "invalid_query", "nodeRef or channelRefs are invalid");
  }
  if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return jsonError(400, "invalid_idempotency_key", "Idempotency-Key is required for a manifest claim");
  }
  const auth = await authenticateAgent(request, env, {
    nodeRef,
    channelRefs,
    exactChannelSet: true
  });
  if (auth.response) return auth.response;
  const db = auth.db;
  const requestFingerprint = await sha256Hex2(canonicalJson({
    nodeRef,
    channelRefs
  }));
  const existing = await db.prepare(
    "SELECT request_fingerprint, manifest_json, materials_json, signature, lease_until, status FROM agent_manifest_claims WHERE idempotency_key = ?"
  ).bind(idempotencyKey).first();
  if (existing) {
    if (existing.request_fingerprint !== requestFingerprint) {
      return jsonError(409, "idempotency_conflict", "claim idempotency key was reused with a different scope");
    }
    if (existing.status === "expired" || Date.parse(existing.lease_until) <= auth.now.getTime()) {
      await db.prepare(
        "UPDATE agent_manifest_claims SET status = 'expired' WHERE idempotency_key = ? AND status = 'leased'"
      ).bind(idempotencyKey).run();
      return jsonError(410, "claim_expired", "manifest claim lease expired; request a new claim key");
    }
    return jsonResponse(200, {
      manifest: JSON.parse(existing.manifest_json),
      signature: existing.signature,
      materials: JSON.parse(existing.materials_json)
    });
  }
  const state = await db.prepare(
    "SELECT desired_state_ref, node_ref, generation, status, expires_at FROM agent_desired_states WHERE node_ref = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1"
  ).bind(nodeRef).first();
  if (!state) return jsonError(404, "desired_state_not_found", "no active desired state exists");
  const stateExpiry = Date.parse(state.expires_at);
  if (!Number.isFinite(stateExpiry) || stateExpiry <= auth.now.getTime()) {
    return jsonError(410, "desired_state_expired", "active desired state has expired");
  }
  const materialRows = await db.prepare(
    "SELECT channel_ref, edge_credential_ref, digest FROM agent_desired_state_materials WHERE desired_state_ref = ? ORDER BY edge_credential_ref"
  ).bind(state.desired_state_ref).all();
  const materials = (materialRows.results ?? []).map((row) => ({
    channelRef: row.channel_ref,
    edgeCredentialRef: row.edge_credential_ref,
    digest: row.digest
  }));
  const materialCounts = /* @__PURE__ */ new Map();
  for (const item of materials) {
    materialCounts.set(item.channelRef, (materialCounts.get(item.channelRef) ?? 0) + 1);
  }
  if ([...materialCounts.values()].some((count) => count > MAX_RECEIPT_MATERIALS_PER_CHANNEL)) {
    return jsonError(413, "desired_state_too_large", "desired state exceeds the per-channel receipt material limit");
  }
  const materialChannels = sortChannelRefs([...new Set(materials.map((item) => item.channelRef))]);
  if (materials.length === 0 || canonicalJson(materialChannels) !== canonicalJson(channelRefs) || materials.some((item) => !REF_PATTERN2.test(item.edgeCredentialRef) || !DIGEST_PATTERN.test(item.digest))) {
    return jsonError(409, "desired_state_incomplete", "desired state does not cover the scoped channels");
  }
  const signingKeyId = env.AGENT_MANIFEST_SIGNING_KEY_ID;
  const privateKeyPem = env.AGENT_MANIFEST_SIGNING_PRIVATE_KEY;
  if (typeof signingKeyId !== "string" || !KEY_ID_PATTERN2.test(signingKeyId) || typeof privateKeyPem !== "string") {
    return jsonError(503, "signing_unavailable", "manifest signing is not configured");
  }
  const leaseUntilMs = Math.min(stateExpiry, auth.now.getTime() + MAX_CLAIM_LEASE_MS);
  const leaseUntil = new Date(leaseUntilMs).toISOString();
  const antiReplayId = crypto.randomUUID();
  const manifest = {
    nodeRef,
    channelRefs,
    generation: state.generation,
    desiredStateRef: state.desired_state_ref,
    desiredStateDigest: await desiredStateDigest({
      nodeRef,
      channelRefs,
      generation: state.generation,
      desiredStateRef: state.desired_state_ref,
      materials
    }),
    issuedAt: auth.now.toISOString(),
    expiresAt: leaseUntil,
    antiReplayId,
    keyId: signingKeyId
  };
  const signature = await signManifest(manifest, privateKeyPem);
  const envelope = { manifest, signature, materials };
  try {
    await db.prepare(
      "INSERT INTO agent_manifest_claims (idempotency_key, request_fingerprint, node_ref, channel_refs_json, desired_state_ref, generation, manifest_json, materials_json, signature, anti_replay_id, claimed_at, lease_until, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'leased', ?)"
    ).bind(
      idempotencyKey,
      requestFingerprint,
      nodeRef,
      JSON.stringify(channelRefs),
      state.desired_state_ref,
      state.generation,
      JSON.stringify(manifest),
      JSON.stringify(materials),
      signature,
      antiReplayId,
      auth.now.toISOString(),
      leaseUntil,
      auth.now.toISOString()
    ).run();
  } catch (error2) {
    if (error2 instanceof WriterAuthorityError) throw error2;
    const committed = await db.prepare(
      "SELECT request_fingerprint, manifest_json, materials_json, signature, lease_until, status FROM agent_manifest_claims WHERE idempotency_key = ?"
    ).bind(idempotencyKey).first();
    if (!committed) throw new Error("manifest claim write failed");
    if (committed.request_fingerprint !== requestFingerprint) {
      return jsonError(409, "idempotency_conflict", "claim idempotency key was reused with a different scope");
    }
    if (committed.status === "expired" || Date.parse(committed.lease_until) <= auth.now.getTime()) {
      return jsonError(410, "claim_expired", "manifest claim lease expired; request a new claim key");
    }
    return jsonResponse(200, {
      manifest: JSON.parse(committed.manifest_json),
      signature: committed.signature,
      materials: JSON.parse(committed.materials_json)
    });
  }
  return jsonResponse(200, envelope);
}
__name(handleAgentDesiredState, "handleAgentDesiredState");
function exactKeys(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return canonicalJson(actual) === canonicalJson(expected);
}
__name(exactKeys, "exactKeys");
async function readReceiptBody(request) {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    if (!/^[0-9]+$/.test(contentLength)) {
      return { response: jsonError(400, "invalid_content_length", "receipt Content-Length is invalid") };
    }
    if (Number(contentLength) > MAX_RECEIPT_BODY_BYTES) {
      return { response: jsonError(413, "receipt_too_large", "receipt body exceeds the 16 KiB limit") };
    }
  }
  if (!request.body) {
    return { response: jsonError(400, "invalid_receipt", "receipt body is required") };
  }
  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_RECEIPT_BODY_BYTES) {
        try {
          await reader.cancel("receipt body exceeds the 16 KiB limit");
        } catch {
        }
        return { response: jsonError(413, "receipt_too_large", "receipt body exceeds the 16 KiB limit") };
      }
      chunks.push(value);
    }
  } catch {
    try {
      await reader.cancel();
    } catch {
    }
    return { response: jsonError(400, "invalid_receipt", "receipt body could not be read") };
  } finally {
    try {
      reader.releaseLock();
    } catch {
    }
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let raw;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { response: jsonError(400, "invalid_receipt", "receipt body must be valid UTF-8 JSON") };
  }
  try {
    return { payload: JSON.parse(raw) };
  } catch {
    return { response: jsonError(400, "invalid_receipt", "receipt body must be valid JSON") };
  }
}
__name(readReceiptBody, "readReceiptBody");
function receiptFingerprint(receipt, materialDigests) {
  return sha256Hex2(canonicalJson({
    type: receipt.type,
    nodeRef: receipt.nodeRef,
    channelRef: receipt.channelRef,
    generation: receipt.generation,
    desiredStateRef: receipt.desiredStateRef,
    materialDigests,
    status: receipt.status
  }));
}
__name(receiptFingerprint, "receiptFingerprint");
async function markClaimsCompleted(db, receipt) {
  if (receipt.status !== "applied") return;
  const expected = await db.prepare(
    "SELECT COUNT(DISTINCT channel_ref) AS n FROM agent_desired_state_materials WHERE desired_state_ref = ?"
  ).bind(receipt.desiredStateRef).first();
  const received = await db.prepare(
    "SELECT COUNT(DISTINCT channel_ref) AS n FROM agent_apply_receipts WHERE desired_state_ref = ? AND node_ref = ? AND generation = ? AND status = 'applied'"
  ).bind(receipt.desiredStateRef, receipt.nodeRef, receipt.generation).first();
  if (Number(received?.n ?? 0) >= Number(expected?.n ?? 0) && Number(expected?.n ?? 0) > 0) {
    await db.prepare(
      "UPDATE agent_manifest_claims SET status = 'completed' WHERE desired_state_ref = ? AND node_ref = ? AND generation = ? AND status = 'leased'"
    ).bind(receipt.desiredStateRef, receipt.nodeRef, receipt.generation).run();
  }
}
__name(markClaimsCompleted, "markClaimsCompleted");
function replayReceipt(existing, fingerprint) {
  if (existing.fingerprint !== fingerprint) {
    return jsonError(409, "idempotency_conflict", "receipt idempotency key was reused with a different outcome");
  }
  return jsonResponse(200, { recorded: false, replayed: true });
}
__name(replayReceipt, "replayReceipt");
async function handleAgentReceipt(request, env) {
  const body = await readReceiptBody(request);
  if (body.response) return body.response;
  const payload = body.payload;
  if (!exactKeys(payload, [
    "type",
    "nodeRef",
    "channelRef",
    "generation",
    "desiredStateRef",
    "materialDigests",
    "idempotencyKey",
    "status",
    "detail",
    "redacted"
  ])) {
    return jsonError(400, "invalid_receipt", "receipt shape is invalid");
  }
  if (request.headers.get("idempotency-key") !== payload.idempotencyKey) {
    return jsonError(400, "invalid_idempotency_key", "receipt Idempotency-Key header must match the body");
  }
  if (payload.type !== "gccgw_data_plane_apply_receipt" || payload.redacted !== true || !REF_PATTERN2.test(payload.nodeRef ?? "") || !REF_PATTERN2.test(payload.channelRef ?? "") || !GENERATION_PATTERN.test(payload.generation ?? "") || payload.generation === "." || payload.generation === ".." || !REF_PATTERN2.test(payload.desiredStateRef ?? "") || !["applied", "dry_run"].includes(payload.status) || payload.idempotencyKey !== "receipt:v1:" + await sha256Hex2(canonicalJson([
    payload.desiredStateRef,
    payload.generation,
    payload.channelRef
  ])) || !exactKeys(payload.detail, ["mode"]) || payload.detail.mode !== (payload.status === "applied" ? "apply" : "dry_run") || !Array.isArray(payload.materialDigests) || payload.materialDigests.length === 0 || payload.materialDigests.some((item) => !exactKeys(item, ["channelRef", "edgeCredentialRef", "digest"]) || item.channelRef !== payload.channelRef || !REF_PATTERN2.test(item.edgeCredentialRef ?? "") || !DIGEST_PATTERN.test(item.digest ?? ""))) {
    return jsonError(400, "invalid_receipt", "receipt fields or redaction boundary are invalid");
  }
  const materialDigests = sortMaterials(payload.materialDigests);
  if (new Set(materialDigests.map((item) => item.edgeCredentialRef)).size !== materialDigests.length) {
    return jsonError(400, "invalid_receipt", "receipt material references must be unique");
  }
  const auth = await authenticateAgent(request, env, {
    nodeRef: payload.nodeRef,
    channelRefs: [payload.channelRef]
  });
  if (auth.response) return auth.response;
  const db = auth.db;
  const state = await db.prepare(
    "SELECT desired_state_ref, node_ref, generation, status FROM agent_desired_states WHERE desired_state_ref = ? AND node_ref = ? AND generation = ?"
  ).bind(payload.desiredStateRef, payload.nodeRef, payload.generation).first();
  if (!state || !["active", "superseded", "revoked"].includes(state.status)) {
    return jsonError(409, "receipt_binding_mismatch", "receipt does not match a retained desired-state generation");
  }
  const expectedRows = await db.prepare(
    "SELECT channel_ref, edge_credential_ref, digest FROM agent_desired_state_materials WHERE desired_state_ref = ? AND channel_ref = ? ORDER BY edge_credential_ref"
  ).bind(payload.desiredStateRef, payload.channelRef).all();
  const expectedMaterials = sortMaterials((expectedRows.results ?? []).map((row) => ({
    channelRef: row.channel_ref,
    edgeCredentialRef: row.edge_credential_ref,
    digest: row.digest
  })));
  if (expectedMaterials.length === 0 || canonicalJson(expectedMaterials) !== canonicalJson(materialDigests)) {
    return jsonError(409, "receipt_binding_mismatch", "receipt material digests do not match desired state");
  }
  const fingerprint = await receiptFingerprint(payload, materialDigests);
  const existing = await db.prepare(
    "SELECT fingerprint FROM agent_apply_receipts WHERE idempotency_key = ?"
  ).bind(payload.idempotencyKey).first();
  if (existing) {
    await markClaimsCompleted(db, payload);
    return replayReceipt(existing, fingerprint);
  }
  const receivedAt = auth.now.toISOString();
  try {
    await db.prepare(
      "INSERT INTO agent_apply_receipts (idempotency_key, fingerprint, node_ref, channel_ref, generation, desired_state_ref, material_digests_json, status, detail_mode, key_id, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).bind(
      payload.idempotencyKey,
      fingerprint,
      payload.nodeRef,
      payload.channelRef,
      payload.generation,
      payload.desiredStateRef,
      JSON.stringify(materialDigests),
      payload.status,
      payload.detail.mode,
      auth.keyId,
      receivedAt
    ).run();
  } catch (error2) {
    if (error2 instanceof WriterAuthorityError) throw error2;
    const committed = await db.prepare("SELECT fingerprint FROM agent_apply_receipts WHERE idempotency_key = ?").bind(payload.idempotencyKey).first();
    if (committed) return replayReceipt(committed, fingerprint);
    throw new Error("receipt write failed");
  }
  await markClaimsCompleted(db, payload);
  return jsonResponse(201, { recorded: true, replayed: false });
}
__name(handleAgentReceipt, "handleAgentReceipt");

// target-pinned-source/workers/control-plane/src/oidc-gateway.mjs
var MAX_JWT_BYTES = 8192;
var MAX_JWKS_BYTES = 65536;
var MAX_JWKS_KEYS = 20;
var CACHE_MS = 3e5;
var CLOCK_SKEW_S = 60;
var DEFAULT_MAX_LIFETIME_S = 7200;
var caches = /* @__PURE__ */ new Map();
var inflight = /* @__PURE__ */ new Map();
var unknownKidRefreshAt = /* @__PURE__ */ new Map();
var UNKNOWN_KID_REFRESH_COOLDOWN_MS = 15e3;
var textDecoder = new TextDecoder("utf-8", { fatal: true });
var textEncoder = new TextEncoder();
var configs = {
  portal: { issuer: "AUTH0_PORTAL_ISSUER", audience: "AUTH0_PORTAL_AUDIENCE", clients: "AUTH0_PORTAL_ALLOWED_CLIENT_IDS", scope: "read:portal_identity" },
  admin: { issuer: "AUTH0_ADMIN_ISSUER", audience: "AUTH0_ADMIN_AUDIENCE", clients: "AUTH0_ADMIN_ALLOWED_CLIENT_IDS", scope: "read:admin_identity" }
};
var Auth0GatewayError = class extends Error {
  static {
    __name(this, "Auth0GatewayError");
  }
  constructor() {
    super("unauthorized");
    this.name = "Auth0GatewayError";
  }
};
function deny() {
  throw new Auth0GatewayError();
}
__name(deny, "deny");
function nonblank(v, max = 256) {
  return typeof v === "string" && v.length > 0 && v.length <= max && v.trim() === v;
}
__name(nonblank, "nonblank");
function safeJson(bytes) {
  const s = textDecoder.decode(bytes);
  let i = 0;
  function ws() {
    while (/\s/.test(s[i] ?? "")) i++;
  }
  __name(ws, "ws");
  function str() {
    const start = i++;
    while (i < s.length) {
      if (s[i] === "\\") {
        i += 2;
        continue;
      }
      if (s[i++] === '"') return JSON.parse(s.slice(start, i));
    }
    deny();
  }
  __name(str, "str");
  function value() {
    ws();
    if (s[i] === "{") {
      i++;
      const keys = /* @__PURE__ */ new Set();
      ws();
      if (s[i] === "}") {
        i++;
        return;
      }
      while (i < s.length) {
        ws();
        if (s[i] !== '"') deny();
        const key = str();
        if (keys.has(key)) deny();
        keys.add(key);
        ws();
        if (s[i++] !== ":") deny();
        value();
        ws();
        const delim = s[i++];
        if (delim === "}") return;
        if (delim !== ",") deny();
      }
      deny();
    }
    if (s[i] === "[") {
      i++;
      ws();
      if (s[i] === "]") {
        i++;
        return;
      }
      while (i < s.length) {
        value();
        ws();
        const delim = s[i++];
        if (delim === "]") return;
        if (delim !== ",") deny();
      }
      deny();
    }
    if (s[i] === '"') {
      str();
      return;
    }
    while (i < s.length && !/[\s,\]}]/.test(s[i])) i++;
  }
  __name(value, "value");
  try {
    value();
    ws();
    if (i !== s.length) deny();
    const parsed = JSON.parse(s);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) deny();
    return parsed;
  } catch {
    deny();
  }
}
__name(safeJson, "safeJson");
function b64url(s, max = MAX_JWT_BYTES) {
  if (typeof s !== "string" || s.length < 1 || s.length > max || !/^[A-Za-z0-9_-]+$/.test(s)) deny();
  try {
    const normalized = s.replace(/-/g, "+").replace(/_/g, "/");
    const b642 = normalized + "=".repeat((4 - normalized.length % 4) % 4);
    const binary = atob(b642);
    const canonical = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    if (canonical !== s) deny();
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    deny();
  }
}
__name(b64url, "b64url");
function readConfiguration(env, surface) {
  const names = configs[surface];
  if (!names || !env) deny();
  const issuer = env[names.issuer];
  const audience = env[names.audience];
  const clientsRaw = env[names.clients];
  if (!nonblank(issuer, 1024) || !nonblank(audience, 512) || !nonblank(clientsRaw, 2048)) deny();
  let url;
  try {
    url = new URL(issuer);
  } catch {
    deny();
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/" || url.href !== issuer) deny();
  const clients = clientsRaw.split(",").map((x) => x.trim());
  if (!clients.length || clients.some((x) => !/^[A-Za-z0-9_-]{3,256}$/.test(x)) || new Set(clients).size !== clients.length) deny();
  const other = surface === "portal" ? "admin" : "portal";
  if (env[configs[other].issuer] === issuer || env[configs[other].audience] === audience) deny();
  const maxRaw = env.AUTH0_MAX_TOKEN_LIFETIME_SECONDS;
  const maxLifetime = maxRaw === void 0 ? DEFAULT_MAX_LIFETIME_S : Number(maxRaw);
  if (!Number.isSafeInteger(maxLifetime) || maxLifetime < 60 || maxLifetime > 86400) deny();
  return { issuer, audience, clients: new Set(clients), scope: names.scope, maxLifetime };
}
__name(readConfiguration, "readConfiguration");
function validJwk(jwk) {
  if (!jwk || typeof jwk !== "object" || Array.isArray(jwk)) deny();
  if (!nonblank(jwk.kid, 128) || !/^[A-Za-z0-9_-]+$/.test(jwk.kid) || jwk.kty !== "RSA" || jwk.alg !== "RS256" || jwk.use !== "sig") deny();
  if (["d", "p", "q", "dp", "dq", "qi", "oth", "k"].some((x) => x in jwk)) deny();
  if (jwk.key_ops !== void 0 && (!Array.isArray(jwk.key_ops) || jwk.key_ops.length !== 1 || jwk.key_ops[0] !== "verify")) deny();
  const n = b64url(jwk.n, 1500);
  const e = b64url(jwk.e, 12);
  const exponent = e.reduce((number, byte) => number * 256 + byte, 0);
  if (n.length < 256 || n.length > 1024 || e.length < 1 || e.length > 4 || exponent < 3 || (exponent & 1) === 0) deny();
}
__name(validJwk, "validJwk");
async function fetchJwks(issuer, fetcher) {
  const response3 = await fetcher(`${issuer}.well-known/jwks.json`, { method: "GET", redirect: "manual", headers: { accept: "application/json" } });
  if (!response3.ok) deny();
  if (Number(response3.headers.get("content-length")) > MAX_JWKS_BYTES) deny();
  let bytes;
  if (response3.body) {
    const reader = response3.body.getReader();
    const chunks = [];
    let count = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        count += value.length;
        if (count > MAX_JWKS_BYTES) deny();
        chunks.push(value);
      }
      bytes = new Uint8Array(count);
      let p = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, p);
        p += chunk.length;
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    const s = await response3.text();
    bytes = textEncoder.encode(s);
    if (bytes.length > MAX_JWKS_BYTES) deny();
  }
  const data = safeJson(bytes);
  if (!Array.isArray(data.keys) || !data.keys.length || data.keys.length > MAX_JWKS_KEYS) deny();
  const keys = /* @__PURE__ */ new Map();
  for (const jwk of data.keys) {
    validJwk(jwk);
    if (keys.has(jwk.kid)) deny();
    keys.set(jwk.kid, { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true });
  }
  return keys;
}
__name(fetchJwks, "fetchJwks");
async function getKeys(issuer, fetcher, force = false) {
  const cached = caches.get(issuer);
  if (!force && cached && cached.expires > Date.now()) return cached.keys;
  if (!inflight.has(issuer)) {
    const refresh = (async () => {
      const keys = await fetchJwks(issuer, fetcher);
      caches.set(issuer, { keys, expires: Date.now() + CACHE_MS });
      return keys;
    })();
    inflight.set(issuer, refresh);
    refresh.finally(() => {
      if (inflight.get(issuer) === refresh) inflight.delete(issuer);
    }).catch(() => {
    });
  }
  return inflight.get(issuer);
}
__name(getKeys, "getKeys");
function resetUnknownKidRefresh(issuer) {
  unknownKidRefreshAt.set(issuer, Date.now());
}
__name(resetUnknownKidRefresh, "resetUnknownKidRefresh");
async function refreshForUnknownKid(issuer, fetcher) {
  if (inflight.has(issuer)) return getKeys(issuer, fetcher, true);
  const last = unknownKidRefreshAt.get(issuer) ?? 0;
  if (Date.now() - last < UNKNOWN_KID_REFRESH_COOLDOWN_MS) return caches.get(issuer)?.keys ?? /* @__PURE__ */ new Map();
  resetUnknownKidRefresh(issuer);
  return getKeys(issuer, fetcher, true);
}
__name(refreshForUnknownKid, "refreshForUnknownKid");
function jwtFromRequest(request) {
  const header = request.headers.get("authorization");
  if (!header || header.length > MAX_JWT_BYTES + 7) deny();
  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(header);
  if (!match || match[1].length > MAX_JWT_BYTES) deny();
  const [h, p, s] = match[1].split(".");
  const parsedHeader = safeJson(b64url(h));
  if (Object.keys(parsedHeader).some((k) => !["alg", "kid", "typ"].includes(k))) deny();
  if (parsedHeader.alg !== "RS256" || !nonblank(parsedHeader.kid, 128) || !/^[A-Za-z0-9_-]+$/.test(parsedHeader.kid) || parsedHeader.typ !== void 0 && parsedHeader.typ !== "JWT") deny();
  return { header: parsedHeader, claims: safeJson(b64url(p)), signature: b64url(s), signed: textEncoder.encode(`${h}.${p}`) };
}
__name(jwtFromRequest, "jwtFromRequest");
function verifiedClaims(claims, config2, surface, nowSeconds) {
  if (claims.iss !== config2.issuer || !nonblank(claims.sub, 512) || !config2.clients.has(claims.azp)) deny();
  if (!(claims.aud === config2.audience || Array.isArray(claims.aud) && claims.aud.includes(config2.audience))) deny();
  if (!Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) || claims.nbf !== void 0 && !Number.isSafeInteger(claims.nbf)) deny();
  if (claims.exp <= claims.iat || claims.exp - claims.iat > config2.maxLifetime || claims.exp <= nowSeconds - CLOCK_SKEW_S || claims.iat > nowSeconds + CLOCK_SKEW_S || claims.nbf !== void 0 && claims.nbf > nowSeconds + CLOCK_SKEW_S) deny();
  if (!nonblank(claims.scope, 4096) || !/^[A-Za-z0-9:_-]+(?: [A-Za-z0-9:_-]+)*$/.test(claims.scope)) deny();
  const scopes = [...new Set(claims.scope.split(" "))];
  if (!scopes.includes(config2.scope)) deny();
  return { surface, issuer: config2.issuer, subject: claims.sub, clientId: claims.azp, scopes, authenticationMethods: [], issuedAt: claims.iat, expiresAt: claims.exp };
}
__name(verifiedClaims, "verifiedClaims");
async function verifyAuth0AccessTokenInternal(request, env, surface, { fetcher = fetch, nowSeconds = Math.floor(Date.now() / 1e3) } = {}) {
  try {
    const config2 = readConfiguration(env, surface);
    const token = jwtFromRequest(request);
    const result = verifiedClaims(token.claims, config2, surface, nowSeconds);
    let keys = await getKeys(config2.issuer, fetcher);
    let jwk = keys.get(token.header.kid);
    if (!jwk) {
      keys = await refreshForUnknownKid(config2.issuer, fetcher);
      jwk = keys.get(token.header.kid);
    }
    if (!jwk) deny();
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, key, token.signature, token.signed);
    if (!valid) deny();
    return { actor: result, claims: token.claims };
  } catch {
    deny();
  }
}
__name(verifyAuth0AccessTokenInternal, "verifyAuth0AccessTokenInternal");
async function verifyAuth0AccessToken(request, env, surface, options) {
  return (await verifyAuth0AccessTokenInternal(request, env, surface, options)).actor;
}
__name(verifyAuth0AccessToken, "verifyAuth0AccessToken");
async function verifyAuth0AccessTokenWithClaims(request, env, surface, options) {
  return verifyAuth0AccessTokenInternal(request, env, surface, options);
}
__name(verifyAuth0AccessTokenWithClaims, "verifyAuth0AccessTokenWithClaims");
async function verifyAuth0IdToken(idToken, env, { nonce, fetcher = fetch, nowSeconds = Math.floor(Date.now() / 1e3) } = {}) {
  try {
    const config2 = readConfiguration(env, "admin");
    if (typeof idToken !== "string" || idToken.length > MAX_JWT_BYTES) deny();
    const parts = idToken.split(".");
    if (parts.length !== 3) deny();
    const [h, p, sig] = parts;
    const header = safeJson(b64url(h));
    if (Object.keys(header).some((k) => !["alg", "kid", "typ"].includes(k)) || header.alg !== "RS256" || !nonblank(header.kid, 128) || !/^[A-Za-z0-9_-]+$/.test(header.kid) || header.typ !== void 0 && header.typ !== "JWT") deny();
    const claims = safeJson(b64url(p));
    const clientId = env.AUTH0_ADMIN_CLIENT_ID;
    if (!nonblank(clientId, 256) || claims.iss !== config2.issuer || claims.sub === void 0 || !nonblank(claims.sub, 512) || !(claims.aud === clientId || Array.isArray(claims.aud) && claims.aud.includes(clientId)) || Array.isArray(claims.aud) && claims.azp !== clientId || claims.azp !== void 0 && claims.azp !== clientId || claims.nonce !== nonce || !nonblank(nonce, 256) || !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.auth_time) || claims.exp <= nowSeconds - CLOCK_SKEW_S || claims.iat > nowSeconds + CLOCK_SKEW_S || claims.exp <= claims.iat || claims.exp - claims.iat > 86400 || claims.auth_time > nowSeconds + CLOCK_SKEW_S || nowSeconds - claims.auth_time > 300 + CLOCK_SKEW_S) deny();
    const keys = await getKeys(config2.issuer, fetcher);
    let jwk = keys.get(header.kid);
    if (!jwk) jwk = (await refreshForUnknownKid(config2.issuer, fetcher)).get(header.kid);
    if (!jwk) deny();
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    if (!await crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" }, key, b64url(sig), textEncoder.encode(h + "." + p))) deny();
    return { subject: claims.sub, issuer: claims.iss, clientId, authTime: claims.auth_time, expiresAt: claims.exp };
  } catch {
    deny();
  }
}
__name(verifyAuth0IdToken, "verifyAuth0IdToken");
async function handleAuth0IdentityProof(request, env, surface, options) {
  if (request.method !== "GET") {
    return new Response(JSON.stringify({ error: { code: "method_not_allowed", message: "method not allowed" } }), {
      status: 405,
      headers: { "content-type": "application/json; charset=utf-8" }
    });
  }
  try {
    const actor = await verifyAuth0AccessToken(request, env, surface, options);
    if (surface === "admin") {
      return new Response(JSON.stringify({ error: { code: "admin_mfa_orchestration_unavailable", message: "admin authentication policy is not available" } }), {
        status: 503,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
      });
    }
    return new Response(JSON.stringify({ actor }), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
    });
  } catch {
    return new Response(JSON.stringify({ error: { code: "unauthorized", message: "a valid access token is required" } }), {
      status: 401,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
    });
  }
}
__name(handleAuth0IdentityProof, "handleAuth0IdentityProof");

// target-pinned-source/workers/control-plane/src/identity-boundary.mjs
var IDENTITY_ACTOR_CONTEXT_AUDIENCE = "flylink-control-plane";
var ACTOR_CONTEXT_KEYS = Object.freeze([
  "accountRef",
  "audience",
  "authTimeMs",
  "expiresAtMs",
  "factors",
  "issuerRef",
  "issuedAtMs",
  "sessionRef",
  "subjectRef"
]);
var IDENTITY_BINDING_KEYS = Object.freeze([
  "accountRef",
  "createdAtMs",
  "issuerRef",
  "revokedAtMs",
  "status",
  "subjectRef",
  "updatedAtMs"
]);
var ALLOWED_FACTORS = /* @__PURE__ */ new Set(["password", "totp", "passkey", "email_otp"]);
function fail(code) {
  const error2 = new Error(code);
  error2.code = code;
  return error2;
}
__name(fail, "fail");
function isPlainRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
__name(isPlainRecord, "isPlainRecord");
function hasExactKeys(value, expected) {
  if (!isPlainRecord(value) || Object.getOwnPropertySymbols(value).length !== 0) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Object.keys(descriptors).sort();
  const expectedKeys = [...expected].sort();
  if (keys.length !== expectedKeys.length || keys.some((key, index) => key !== expectedKeys[index])) return false;
  return keys.every((key) => Object.hasOwn(descriptors[key], "value") && descriptors[key].enumerable === true);
}
__name(hasExactKeys, "hasExactKeys");
function requireOpaque(value, pattern, code) {
  if (typeof value !== "string" || !pattern.test(value) || value.includes("@")) throw fail(code);
  return value;
}
__name(requireOpaque, "requireOpaque");
function requireTimestamp(value, code) {
  if (!Number.isSafeInteger(value) || value < 0) throw fail(code);
  return value;
}
__name(requireTimestamp, "requireTimestamp");
function parseTrustedIdentityActorContext(input, {
  allowedIssuers,
  nowMs = Date.now(),
  maxLifetimeMs = 3e5,
  clockSkewMs = 3e4,
  requiredFactors = []
} = {}) {
  if (!hasExactKeys(input, ACTOR_CONTEXT_KEYS)) throw fail("identity_actor_context_schema_invalid");
  if (!(Array.isArray(allowedIssuers) || allowedIssuers instanceof Set) || allowedIssuers instanceof Set && allowedIssuers.size === 0 || Array.isArray(allowedIssuers) && allowedIssuers.length === 0) {
    throw fail("identity_issuer_allowlist_invalid");
  }
  const issuerSet = new Set(allowedIssuers);
  const issuerRef = requireOpaque(input.issuerRef, /^[a-z][a-z0-9._-]{0,63}$/u, "identity_issuer_invalid");
  if (!issuerSet.has(issuerRef)) throw fail("identity_issuer_not_allowed");
  const subjectRef = requireOpaque(input.subjectRef, /^[A-Za-z0-9][A-Za-z0-9._|:/-]{0,191}$/u, "identity_subject_invalid");
  const accountRef = requireOpaque(input.accountRef, /^[A-Za-z0-9][A-Za-z0-9_:/-]{0,127}$/u, "identity_account_ref_invalid");
  const sessionRef = requireOpaque(input.sessionRef, /^[A-Za-z0-9][A-Za-z0-9._-]{7,191}$/u, "identity_session_ref_invalid");
  if (input.audience !== IDENTITY_ACTOR_CONTEXT_AUDIENCE) throw fail("identity_actor_audience_invalid");
  const issuedAtMs = requireTimestamp(input.issuedAtMs, "identity_token_issued_at_invalid");
  const authTimeMs = input.authTimeMs === null ? null : requireTimestamp(input.authTimeMs, "identity_auth_time_invalid");
  const expiresAtMs = requireTimestamp(input.expiresAtMs, "identity_context_expiry_invalid");
  if (!Number.isSafeInteger(nowMs) || !Number.isSafeInteger(maxLifetimeMs) || maxLifetimeMs <= 0 || !Number.isSafeInteger(clockSkewMs) || clockSkewMs < 0) {
    throw fail("identity_context_clock_invalid");
  }
  if (expiresAtMs <= nowMs || expiresAtMs - nowMs > maxLifetimeMs || issuedAtMs > nowMs + clockSkewMs || issuedAtMs > expiresAtMs || authTimeMs !== null && (authTimeMs > nowMs + clockSkewMs || authTimeMs > expiresAtMs)) {
    throw fail("identity_actor_context_time_invalid");
  }
  if (!Array.isArray(input.factors)) {
    throw fail("identity_actor_factors_invalid");
  }
  const actorFactors = /* @__PURE__ */ new Set();
  for (let index = 0; index < input.factors.length; index += 1) {
    if (!Object.hasOwn(input.factors, index)) throw fail("identity_actor_factors_invalid");
    const factor = input.factors[index];
    if (typeof factor !== "string" || !ALLOWED_FACTORS.has(factor) || actorFactors.has(factor)) {
      throw fail("identity_actor_factors_invalid");
    }
    actorFactors.add(factor);
  }
  if (!Array.isArray(requiredFactors)) throw fail("identity_required_factors_invalid");
  const requiredFactorSet = /* @__PURE__ */ new Set();
  for (let index = 0; index < requiredFactors.length; index += 1) {
    if (!Object.hasOwn(requiredFactors, index)) throw fail("identity_required_factors_invalid");
    const factor = requiredFactors[index];
    if (typeof factor !== "string" || !ALLOWED_FACTORS.has(factor) || requiredFactorSet.has(factor)) {
      throw fail("identity_required_factors_invalid");
    }
    requiredFactorSet.add(factor);
  }
  for (const factor of requiredFactorSet) {
    if (!actorFactors.has(factor)) throw fail("identity_actor_required_factor_missing");
  }
  return Object.freeze({
    issuerRef,
    subjectRef,
    accountRef,
    sessionRef,
    issuedAtMs,
    authTimeMs,
    expiresAtMs,
    factors: Object.freeze([...input.factors]),
    audience: IDENTITY_ACTOR_CONTEXT_AUDIENCE
  });
}
__name(parseTrustedIdentityActorContext, "parseTrustedIdentityActorContext");
function createD1IdentityBindingRecord(input) {
  if (!hasExactKeys(input, IDENTITY_BINDING_KEYS)) throw fail("identity_binding_schema_invalid");
  const accountRef = requireOpaque(input.accountRef, /^[A-Za-z0-9][A-Za-z0-9_:/-]{0,127}$/u, "identity_account_ref_invalid");
  const issuerRef = requireOpaque(input.issuerRef, /^[a-z][a-z0-9._-]{0,63}$/u, "identity_issuer_invalid");
  const subjectRef = requireOpaque(input.subjectRef, /^[A-Za-z0-9][A-Za-z0-9._|:/-]{0,191}$/u, "identity_subject_invalid");
  if (input.status !== "active" && input.status !== "revoked") throw fail("identity_binding_status_invalid");
  const createdAtMs = requireTimestamp(input.createdAtMs, "identity_binding_timestamp_invalid");
  const updatedAtMs = requireTimestamp(input.updatedAtMs, "identity_binding_timestamp_invalid");
  if (updatedAtMs < createdAtMs) throw fail("identity_binding_timestamp_invalid");
  let revokedAtMs = null;
  if (input.revokedAtMs !== null) revokedAtMs = requireTimestamp(input.revokedAtMs, "identity_binding_timestamp_invalid");
  if (input.status === "active" && revokedAtMs !== null || input.status === "revoked" && (revokedAtMs === null || revokedAtMs < createdAtMs || revokedAtMs > updatedAtMs)) {
    throw fail("identity_binding_lifecycle_invalid");
  }
  return Object.freeze({ accountRef, issuerRef, subjectRef, status: input.status, createdAtMs, updatedAtMs, revokedAtMs });
}
__name(createD1IdentityBindingRecord, "createD1IdentityBindingRecord");
function resolveD1IdentityBinding({ bindings, issuerRef, subjectRef, expectedAccountRef } = {}) {
  if (!Array.isArray(bindings)) throw fail("identity_bindings_invalid");
  const issuer = requireOpaque(issuerRef, /^[a-z][a-z0-9._-]{0,63}$/u, "identity_issuer_invalid");
  const subject = requireOpaque(subjectRef, /^[A-Za-z0-9][A-Za-z0-9._|:/-]{0,191}$/u, "identity_subject_invalid");
  if (expectedAccountRef !== void 0) {
    requireOpaque(expectedAccountRef, /^[A-Za-z0-9][A-Za-z0-9_:/-]{0,127}$/u, "identity_account_ref_invalid");
  }
  const valid = bindings.map((record) => createD1IdentityBindingRecord(record));
  const matches = valid.filter((record) => record.status === "active" && record.issuerRef === issuer && record.subjectRef === subject);
  if (matches.length === 0) return Object.freeze({ outcome: "not_found" });
  if (matches.length !== 1) return Object.freeze({ outcome: "ambiguous" });
  if (expectedAccountRef !== void 0 && matches[0].accountRef !== expectedAccountRef) {
    return Object.freeze({ outcome: "account_mismatch" });
  }
  return Object.freeze({ outcome: "resolved", accountRef: matches[0].accountRef });
}
__name(resolveD1IdentityBinding, "resolveD1IdentityBinding");
function planD1IdentityBinding({ existingBindings, incomingRecord } = {}) {
  if (!Array.isArray(existingBindings)) throw fail("identity_bindings_invalid");
  const incoming = createD1IdentityBindingRecord(incomingRecord);
  if (incoming.status !== "active") throw fail("identity_binding_new_record_must_be_active");
  const existing = existingBindings.map((record) => createD1IdentityBindingRecord(record)).filter((record) => record.status === "active");
  const sameSubject = existing.filter((record) => record.issuerRef === incoming.issuerRef && record.subjectRef === incoming.subjectRef);
  if (sameSubject.length > 1) return Object.freeze({ outcome: "ambiguous_existing_subject" });
  if (sameSubject.length === 1) {
    return sameSubject[0].accountRef === incoming.accountRef ? Object.freeze({ outcome: "already_bound", accountRef: incoming.accountRef }) : Object.freeze({ outcome: "subject_bound_to_other_account" });
  }
  const sameAccount = existing.filter((record) => record.accountRef === incoming.accountRef);
  if (sameAccount.length > 0) return Object.freeze({ outcome: "account_already_bound" });
  return Object.freeze({ outcome: "create", record: incoming });
}
__name(planD1IdentityBinding, "planD1IdentityBinding");

// target-pinned-source/workers/control-plane/src/repositories/identity-binding-repository.mjs
var PROJECTION2 = "id, account_id, issuer_ref, subject_ref, status, created_at_ms, updated_at_ms, revoked_at_ms";
var ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/;
var ALLOWED_ISSUER_REFS = /* @__PURE__ */ new Set(["portal", "admin"]);
function assertIssuerRef(issuerRef) {
  if (!ALLOWED_ISSUER_REFS.has(issuerRef)) {
    const error2 = new Error("identity_binding_issuer_invalid");
    error2.code = "identity_binding_issuer_invalid";
    throw error2;
  }
}
__name(assertIssuerRef, "assertIssuerRef");
function fromRow(row) {
  return {
    accountRef: row.account_id,
    issuerRef: row.issuer_ref,
    subjectRef: row.subject_ref,
    status: row.status,
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
    revokedAtMs: row.revoked_at_ms === null ? null : Number(row.revoked_at_ms)
  };
}
__name(fromRow, "fromRow");
function writeError() {
  const error2 = new Error("identity_binding_write_failed");
  error2.code = "identity_binding_write_failed";
  return error2;
}
__name(writeError, "writeError");
var IdentityBindingRepository = class {
  static {
    __name(this, "IdentityBindingRepository");
  }
  constructor(db) {
    if (!db || typeof db.prepare !== "function") {
      throw new TypeError("IdentityBindingRepository requires a D1Database binding");
    }
    this.db = db;
  }
  async findCandidates({ issuerRef, subjectRef, accountRef }) {
    const { results } = await this.db.prepare(
      `SELECT ${PROJECTION2}
           FROM platform_identity_bindings
          WHERE status = 'active'
            AND ((issuer_ref = ? AND subject_ref = ?) OR account_id = ?)`
    ).bind(issuerRef, subjectRef, accountRef).all();
    return results.map(fromRow);
  }
  async resolve({ issuerRef, subjectRef, expectedAccountRef } = {}) {
    assertIssuerRef(issuerRef);
    const { results } = await this.db.prepare(
      `SELECT ${PROJECTION2}
           FROM platform_identity_bindings
          WHERE issuer_ref = ? AND subject_ref = ?`
    ).bind(issuerRef, subjectRef).all();
    const resolved = resolveD1IdentityBinding({
      bindings: results.map(fromRow),
      issuerRef,
      subjectRef,
      ...expectedAccountRef === void 0 ? {} : { expectedAccountRef }
    });
    if (resolved.outcome !== "resolved") return resolved;
    const activeRow = results.find((row) => row.status === "active");
    if (!activeRow || typeof activeRow.id !== "string") return { outcome: "ambiguous" };
    return { ...resolved, bindingId: activeRow.id };
  }
  // This is an internal repository operation for a separately authorized
  // import/link workflow. No public route creates or rebinds identities.
  async createActive(input) {
    const record = createD1IdentityBindingRecord(input);
    assertIssuerRef(record.issuerRef);
    if (record.status !== "active") {
      const error2 = new Error("identity_binding_new_record_must_be_active");
      error2.code = "identity_binding_new_record_must_be_active";
      throw error2;
    }
    const plan = planD1IdentityBinding({
      existingBindings: await this.findCandidates(record),
      incomingRecord: record
    });
    if (plan.outcome !== "create") return plan;
    const id = `idb_${randomBase64Url(24)}`;
    try {
      await this.db.prepare(
        `INSERT INTO platform_identity_bindings
             (id, account_id, issuer_ref, subject_ref, status,
              created_at_ms, updated_at_ms, revoked_at_ms)
           VALUES (?, ?, ?, ?, 'active', ?, ?, NULL)`
      ).bind(
        id,
        record.accountRef,
        record.issuerRef,
        record.subjectRef,
        record.createdAtMs,
        record.updatedAtMs
      ).run();
    } catch {
      const retry = planD1IdentityBinding({
        existingBindings: await this.findCandidates(record),
        incomingRecord: record
      });
      if (retry.outcome !== "create") return retry;
      throw writeError();
    }
    return { outcome: "created", id, binding: record };
  }
  async revoke({ id, revokedAtMs } = {}) {
    if (typeof id !== "string" || !ID_PATTERN.test(id) || !Number.isSafeInteger(revokedAtMs) || revokedAtMs < 0) {
      const error2 = new Error("identity_binding_revoke_invalid");
      error2.code = "identity_binding_revoke_invalid";
      throw error2;
    }
    const row = await this.db.prepare(`SELECT created_at_ms FROM platform_identity_bindings WHERE id = ? AND status = 'active'`).bind(id).first();
    if (!row) return false;
    if (revokedAtMs < Number(row.created_at_ms)) {
      const error2 = new Error("identity_binding_timestamp_invalid");
      error2.code = "identity_binding_timestamp_invalid";
      throw error2;
    }
    const result = await this.db.prepare(
      `UPDATE platform_identity_bindings
            SET status = 'revoked', updated_at_ms = ?, revoked_at_ms = ?
          WHERE id = ? AND status = 'active'`
    ).bind(revokedAtMs, revokedAtMs, id).run();
    return Number(result.meta?.changes ?? 0) === 1;
  }
};

// target-pinned-source/workers/control-plane/src/portal-auth.mjs
var ACTOR_CONTEXT_TTL_MS = 5 * 60 * 1e3;
var MAX_SESSION_MS = 24 * 60 * 60 * 1e3;
function response(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}
__name(response, "response");
function unauthorized() {
  return response(401, { error: { code: "unauthorized", message: "unauthorized" } });
}
__name(unauthorized, "unauthorized");
function sessionTokenFromRequest(request) {
  const header = request.headers.get("authorization");
  if (typeof header !== "string" || header.length > 64) return null;
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header);
  return match ? match[1] : null;
}
__name(sessionTokenFromRequest, "sessionTokenFromRequest");
async function stateCall(env, sessionHash, path, body) {
  const namespace = env?.PORTAL_AUTH_STATE;
  if (!namespace || typeof namespace.idFromName !== "function" || typeof namespace.get !== "function") {
    throw new Error("portal_auth_state_unavailable");
  }
  const id = namespace.idFromName(`portal-session:${sessionHash}`);
  const stub = namespace.get(id);
  const result = await stub.fetch(`https://portal-auth-state.internal${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const raw = await result.text();
  if (raw.length > 8192) throw new Error("portal_auth_state_unavailable");
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("portal_auth_state_unavailable");
  }
  return { status: result.status, data };
}
__name(stateCall, "stateCall");
function trustedPortalActor({ subjectRef, accountRef, sessionRef, issuedAtMs, authTimeMs, expiresAtMs, nowMs }) {
  return parseTrustedIdentityActorContext({
    issuerRef: "portal",
    subjectRef,
    accountRef,
    sessionRef,
    issuedAtMs,
    authTimeMs,
    expiresAtMs: Math.min(expiresAtMs, nowMs + ACTOR_CONTEXT_TTL_MS),
    factors: [],
    audience: IDENTITY_ACTOR_CONTEXT_AUDIENCE
  }, {
    allowedIssuers: ["portal"],
    nowMs,
    maxLifetimeMs: ACTOR_CONTEXT_TTL_MS
  });
}
__name(trustedPortalActor, "trustedPortalActor");
async function createPortalSession(request, env, {
  fetcher = fetch,
  now = Date.now()
} = {}) {
  if (request.method !== "POST") {
    return response(405, { error: { code: "method_not_allowed", message: "method not allowed" } });
  }
  if (request.body !== null) {
    return response(400, { error: { code: "invalid_request", message: "request body must be empty" } });
  }
  if (!env?.CONTROL_DB || !Number.isSafeInteger(now) || now < 0) {
    return response(503, { error: { code: "portal_auth_unavailable", message: "authentication is unavailable" } });
  }
  let verified;
  try {
    verified = await verifyAuth0AccessTokenWithClaims(request, env, "portal", {
      fetcher,
      nowSeconds: Math.floor(now / 1e3)
    });
  } catch {
    return unauthorized();
  }
  const sessionExpiresAtMs = verified.actor.expiresAt * 1e3;
  const issuedAtMs = verified.actor.issuedAt * 1e3;
  const nowSeconds = Math.floor(now / 1e3);
  const authTimeSeconds = Number.isSafeInteger(verified.claims.auth_time) ? verified.claims.auth_time : null;
  const authTimeMs = authTimeSeconds === null ? null : authTimeSeconds * 1e3;
  if (!Number.isSafeInteger(sessionExpiresAtMs) || sessionExpiresAtMs <= now || sessionExpiresAtMs - now > MAX_SESSION_MS || !Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0 || authTimeSeconds !== null && (!Number.isSafeInteger(authTimeMs) || authTimeSeconds < 0 || authTimeSeconds > nowSeconds + 60)) {
    return unauthorized();
  }
  let accountRef;
  let bindingRef;
  try {
    const bindings = new IdentityBindingRepository(env.CONTROL_DB);
    const resolved = await bindings.resolve({ issuerRef: "portal", subjectRef: verified.actor.subject });
    if (resolved.outcome !== "resolved" || typeof resolved.bindingId !== "string") return unauthorized();
    accountRef = resolved.accountRef;
    bindingRef = resolved.bindingId;
    const account = await new AccountRepository(env.CONTROL_DB).findById(accountRef);
    if (!account || account.status !== "active") return unauthorized();
  } catch {
    return response(503, { error: { code: "identity_binding_unavailable", message: "authentication is unavailable" } });
  }
  const sessionToken = randomBase64Url(32);
  const sessionHash = await sha256Hex(sessionToken);
  const sessionRef = `sess_${randomBase64Url(24)}`;
  let actor;
  try {
    actor = trustedPortalActor({
      subjectRef: verified.actor.subject,
      accountRef,
      sessionRef,
      issuedAtMs,
      authTimeMs,
      expiresAtMs: sessionExpiresAtMs,
      nowMs: now
    });
  } catch {
    return unauthorized();
  }
  const actorRecord = {
    issuerRef: actor.issuerRef,
    subjectRef: actor.subjectRef,
    accountRef: actor.accountRef,
    sessionRef: actor.sessionRef,
    issuedAtMs: actor.issuedAtMs,
    authTimeMs: actor.authTimeMs,
    factors: [...actor.factors],
    audience: actor.audience
  };
  try {
    const created = await stateCall(env, sessionHash, "/session/create", {
      actor: actorRecord,
      bindingRef,
      createdAtMs: now,
      expiresAtMs: sessionExpiresAtMs,
      nowMs: now
    });
    if (created.status !== 201) {
      return response(503, { error: { code: "portal_session_unavailable", message: "authentication is unavailable" } });
    }
  } catch {
    return response(503, { error: { code: "portal_session_unavailable", message: "authentication is unavailable" } });
  }
  return response(201, {
    sessionToken,
    expiresAt: new Date(sessionExpiresAtMs).toISOString()
  });
}
__name(createPortalSession, "createPortalSession");
async function logoutPortalSession(request, env) {
  if (request.method !== "POST") {
    return response(405, { error: { code: "method_not_allowed", message: "method not allowed" } });
  }
  const sessionToken = sessionTokenFromRequest(request);
  if (!sessionToken) return unauthorized();
  const sessionHash = await sha256Hex(sessionToken);
  try {
    const result = await stateCall(env, sessionHash, "/session/revoke", {});
    if (result.status !== 200) throw new Error("portal_logout_unavailable");
  } catch {
    return response(503, { error: { code: "portal_logout_unavailable", message: "logout is unavailable" } });
  }
  return response(200, { ok: true });
}
__name(logoutPortalSession, "logoutPortalSession");

// target-pinned-source/workers/control-plane/src/admin-auth-state.mjs
var TX_TTL_MS = 5 * 60 * 1e3;
var SESSION_TTL_MS = 15 * 60 * 1e3;
function json2(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}
__name(json2, "json");
async function readBody(request) {
  const raw = await request.text();
  if (raw.length > 8192) throw new Error("body_too_large");
  const value = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid_body");
  return value;
}
__name(readBody, "readBody");
function validHash(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
__name(validHash, "validHash");
function finiteTime(value) {
  return Number.isSafeInteger(value) && value > 0;
}
__name(finiteTime, "finiteTime");
var AdminAuthState = class {
  static {
    __name(this, "AdminAuthState");
  }
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }
  async fetch(request) {
    if (request.method !== "POST") return json2(405, { error: "method_not_allowed" });
    const path = new URL(request.url).pathname;
    let body;
    try {
      body = await readBody(request);
    } catch {
      return json2(400, { error: "invalid_request" });
    }
    try {
      if (path === "/transaction/create") return await this.createTransaction(body);
      if (path === "/transaction/consume") return await this.consumeTransaction(body);
      if (path === "/session/create") return await this.createSession(body);
      if (path === "/session/validate") return await this.validateSession(body);
      if (path === "/session/revoke") return await this.revokeSession();
      return json2(404, { error: "not_found" });
    } catch {
      return json2(503, { error: "state_unavailable" });
    }
  }
  async createTransaction(body) {
    const now = Date.now();
    if (!validHash(body.stateHash) || typeof body.nonce !== "string" || body.nonce.length < 32 || typeof body.encryptedVerifier !== "string" || body.encryptedVerifier.length > 2048 || !finiteTime(body.createdAt) || !finiteTime(body.expiresAt) || body.createdAt > now + 3e4 || body.expiresAt <= now || body.expiresAt - body.createdAt > TX_TTL_MS) {
      return json2(400, { error: "invalid_transaction" });
    }
    const record = {
      kind: "transaction",
      stateHash: body.stateHash,
      nonce: body.nonce,
      encryptedVerifier: body.encryptedVerifier,
      redirectUri: body.redirectUri,
      createdAt: body.createdAt,
      expiresAt: body.expiresAt
    };
    await this.state.storage.setAlarm(record.expiresAt);
    let created = false;
    await this.state.storage.transaction(async (txn) => {
      if (await txn.get("record")) return;
      await txn.put("record", record);
      created = true;
    });
    if (!created) return json2(409, { error: "transaction_exists" });
    return json2(201, { ok: true });
  }
  async consumeTransaction(body) {
    if (!validHash(body.stateHash)) return json2(400, { error: "invalid_transaction" });
    const now = finiteTime(body.now) ? body.now : Date.now();
    let record = null;
    await this.state.storage.transaction(async (txn) => {
      const current = await txn.get("record");
      if (!current || current.kind !== "transaction" || current.stateHash !== body.stateHash) return;
      await txn.delete("record");
      if (current.expiresAt > now) record = current;
    });
    await this.state.storage.deleteAlarm();
    if (!record) return json2(401, { error: "transaction_invalid" });
    return json2(200, { transaction: record });
  }
  async createSession(body) {
    const now = Date.now();
    const actor = body.actor;
    if (!actor || actor.surface !== "admin" || typeof actor.issuer !== "string" || typeof actor.subject !== "string" || typeof actor.clientId !== "string" || !Array.isArray(actor.scopes) || actor.scopes.length > 32 || !finiteTime(body.mfaVerifiedAt) || !finiteTime(body.authTime) || !finiteTime(body.createdAt) || !finiteTime(body.expiresAt) || body.createdAt > now + 3e4 || body.expiresAt <= now || body.expiresAt - body.createdAt > SESSION_TTL_MS || body.mfaVerifiedAt > now + 3e4 || now - body.mfaVerifiedAt > 5 * 60 * 1e3 || body.authTime > now + 3e4 || now - body.authTime > 5 * 60 * 1e3) {
      return json2(400, { error: "invalid_session" });
    }
    const record = {
      kind: "session",
      actor: {
        surface: "admin",
        issuer: actor.issuer,
        subject: actor.subject,
        clientId: actor.clientId,
        scopes: actor.scopes
      },
      mfaVerifiedAt: body.mfaVerifiedAt,
      authTime: body.authTime,
      createdAt: body.createdAt,
      expiresAt: body.expiresAt
    };
    await this.state.storage.setAlarm(record.expiresAt);
    let created = false;
    await this.state.storage.transaction(async (txn) => {
      if (await txn.get("record")) return;
      await txn.put("record", record);
      created = true;
    });
    if (!created) return json2(409, { error: "session_exists" });
    return json2(201, { ok: true });
  }
  async validateSession(body) {
    const now = finiteTime(body.now) ? body.now : Date.now();
    let record = null;
    await this.state.storage.transaction(async (txn) => {
      const current = await txn.get("record");
      if (!current || current.kind !== "session") return;
      if (current.expiresAt <= now) {
        await txn.delete("record");
        return;
      }
      record = current;
    });
    if (!record) {
      await this.state.storage.deleteAlarm();
      return json2(401, { error: "session_invalid" });
    }
    return json2(200, { actor: record.actor, mfaVerifiedAt: record.mfaVerifiedAt, mfaFresh: now - record.mfaVerifiedAt <= 5 * 60 * 1e3, authTime: record.authTime, expiresAt: record.expiresAt });
  }
  async revokeSession() {
    await this.state.storage.delete("record");
    await this.state.storage.deleteAlarm();
    return json2(200, { ok: true });
  }
  async alarm() {
    await this.state.storage.deleteAll();
  }
};
var ADMIN_AUTH_STATE_TTLS = Object.freeze({ transactionMs: TX_TTL_MS, sessionMs: SESSION_TTL_MS });

// target-pinned-source/workers/control-plane/src/portal-auth-state.mjs
var MAX_SESSION_MS2 = 24 * 60 * 60 * 1e3;
var ACTOR_KEYS = Object.freeze([
  "accountRef",
  "audience",
  "authTimeMs",
  "factors",
  "issuerRef",
  "issuedAtMs",
  "sessionRef",
  "subjectRef"
]);
function json3(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}
__name(json3, "json");
function exactKeys2(value, expected) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return keys.length === wanted.length && keys.every((key, index) => key === wanted[index]);
}
__name(exactKeys2, "exactKeys");
function validOpaque(value, pattern) {
  return typeof value === "string" && pattern.test(value) && !value.includes("@");
}
__name(validOpaque, "validOpaque");
function validActor(actor, nowMs, expiresAtMs) {
  if (!exactKeys2(actor, ACTOR_KEYS) || actor.issuerRef !== "portal" || !validOpaque(actor.subjectRef, /^[A-Za-z0-9][A-Za-z0-9._|:/-]{0,191}$/u) || !validOpaque(actor.accountRef, /^[A-Za-z0-9][A-Za-z0-9_:/-]{0,127}$/u) || !validOpaque(actor.sessionRef, /^[A-Za-z0-9][A-Za-z0-9._-]{7,191}$/u) || actor.audience !== "flylink-control-plane" || !Number.isSafeInteger(actor.issuedAtMs) || actor.issuedAtMs < 0 || actor.issuedAtMs > nowMs + 3e4 || actor.issuedAtMs > expiresAtMs || actor.authTimeMs !== null && (!Number.isSafeInteger(actor.authTimeMs) || actor.authTimeMs < 0 || actor.authTimeMs > nowMs + 3e4 || actor.authTimeMs > expiresAtMs) || !Array.isArray(actor.factors) || actor.factors.length !== 0) {
    return false;
  }
  return true;
}
__name(validActor, "validActor");
async function readBody2(request) {
  const raw = await request.text();
  if (raw.length > 8192) throw new Error("body_too_large");
  const value = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("body_invalid");
  return value;
}
__name(readBody2, "readBody");
var PortalAuthState = class {
  static {
    __name(this, "PortalAuthState");
  }
  constructor(state) {
    this.state = state;
  }
  async fetch(request) {
    if (request.method !== "POST") return json3(405, { error: "method_not_allowed" });
    let body;
    try {
      body = await readBody2(request);
    } catch {
      return json3(400, { error: "invalid_request" });
    }
    const path = new URL(request.url).pathname;
    try {
      if (path === "/session/create") return await this.createSession(body);
      if (path === "/session/validate") return await this.validateSession(body);
      if (path === "/session/revoke") return await this.revokeSession(body);
      return json3(404, { error: "not_found" });
    } catch {
      return json3(503, { error: "state_unavailable" });
    }
  }
  async createSession(body) {
    if (!exactKeys2(body, ["actor", "bindingRef", "createdAtMs", "expiresAtMs", "nowMs"])) {
      return json3(400, { error: "invalid_session" });
    }
    const { actor, bindingRef, createdAtMs, expiresAtMs, nowMs } = body;
    if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isSafeInteger(createdAtMs) || createdAtMs < 0 || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= nowMs || expiresAtMs <= createdAtMs || createdAtMs > nowMs + 3e4 || expiresAtMs - createdAtMs > MAX_SESSION_MS2 || !validOpaque(bindingRef, /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/u) || !validActor(actor, nowMs, expiresAtMs)) {
      return json3(400, { error: "invalid_session" });
    }
    const record = {
      kind: "portal_session",
      bindingRef,
      actor: {
        issuerRef: actor.issuerRef,
        subjectRef: actor.subjectRef,
        accountRef: actor.accountRef,
        sessionRef: actor.sessionRef,
        issuedAtMs: actor.issuedAtMs,
        authTimeMs: actor.authTimeMs,
        factors: [...actor.factors],
        audience: actor.audience
      },
      createdAtMs,
      expiresAtMs
    };
    let created = false;
    await this.state.storage.transaction(async (txn) => {
      if (await txn.get("record")) return;
      await txn.put("record", record);
      created = true;
    });
    if (!created) return json3(409, { error: "session_exists" });
    try {
      await this.state.storage.setAlarm(expiresAtMs);
    } catch {
      await this.state.storage.delete("record");
      throw new Error("session_alarm_unavailable");
    }
    return json3(201, { ok: true });
  }
  async validateSession(body) {
    if (!exactKeys2(body, ["nowMs"]) || !Number.isSafeInteger(body.nowMs) || body.nowMs < 0) {
      return json3(400, { error: "invalid_request" });
    }
    let record = null;
    await this.state.storage.transaction(async (txn) => {
      const current = await txn.get("record");
      if (!current || current.kind !== "portal_session") return;
      if (current.expiresAtMs <= body.nowMs) {
        await txn.delete("record");
        return;
      }
      record = current;
    });
    if (!record) {
      await this.state.storage.deleteAlarm();
      return json3(401, { error: "session_invalid" });
    }
    return json3(200, { actor: record.actor, bindingRef: record.bindingRef, expiresAtMs: record.expiresAtMs });
  }
  async revokeSession(body) {
    if (!exactKeys2(body, [])) return json3(400, { error: "invalid_request" });
    await this.state.storage.delete("record");
    await this.state.storage.deleteAlarm();
    return json3(200, { ok: true });
  }
  async alarm() {
    await this.state.storage.deleteAll();
  }
};
var PORTAL_AUTH_STATE_POLICY = Object.freeze({ maxSessionMs: MAX_SESSION_MS2 });

// target-pinned-source/workers/control-plane/src/admin-auth.mjs
var STATE_COOKIE = "__Host-flylink_admin_oauth_state";
var SESSION_COOKIE = "__Host-flylink_admin_session";
var TX_TTL_MS2 = 5 * 60 * 1e3;
var SESSION_TTL_MS2 = 15 * 60 * 1e3;
var MFA_MAX_AGE_MS = 5 * 60 * 1e3;
var MAX_TOKEN_RESPONSE_BYTES = 16384;
var encoder2 = new TextEncoder();
function b64url2(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
__name(b64url2, "b64url");
function decodeB64url(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("invalid_encoding");
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  if (b64url2(bytes) !== value) throw new Error("invalid_encoding");
  return bytes;
}
__name(decodeB64url, "decodeB64url");
async function sha2562(value) {
  const digest2 = await crypto.subtle.digest("SHA-256", encoder2.encode(value));
  return [...new Uint8Array(digest2)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
__name(sha2562, "sha256");
function required(value, max = 2048) {
  if (typeof value !== "string" || value.length < 1 || value.length > max || value.trim() !== value) throw new Error("configuration");
  return value;
}
__name(required, "required");
function config(env) {
  const issuer = required(env.AUTH0_ADMIN_ISSUER, 1024);
  const clientId = required(env.AUTH0_ADMIN_CLIENT_ID, 256);
  const clientSecret = required(env.AUTH0_ADMIN_CLIENT_SECRET, 4096);
  const audience = required(env.AUTH0_ADMIN_AUDIENCE, 512);
  const redirectUri = required(env.AUTH0_ADMIN_REDIRECT_URI, 2048);
  const appOrigin = required(env.ADMIN_APP_ORIGIN, 512);
  const mfaClaim = required(env.AUTH0_ADMIN_MFA_CLAIM, 512);
  const txKey = required(env.AUTH0_ADMIN_TX_ENCRYPTION_KEY, 128);
  const issuerUrl = new URL(issuer);
  const redirectUrl = new URL(redirectUri);
  const appUrl = new URL(appOrigin);
  if (issuerUrl.protocol !== "https:" || issuerUrl.pathname !== "/" || issuerUrl.search || issuerUrl.hash || issuerUrl.href !== issuer || redirectUrl.protocol !== "https:" || redirectUrl.pathname !== "/v1/auth/admin/callback" || redirectUrl.search || redirectUrl.hash || redirectUrl.origin !== appOrigin || appUrl.protocol !== "https:" || appUrl.pathname !== "/" || appUrl.search || appUrl.hash || appUrl.origin !== appOrigin || !mfaClaim.startsWith("https://") || !env.AUTH0_ADMIN_ALLOWED_CLIENT_IDS?.split(",").map((x) => x.trim()).includes(clientId)) {
    throw new Error("configuration");
  }
  const keyBytes = decodeB64url(txKey);
  if (keyBytes.length !== 32) throw new Error("configuration");
  return { issuer, clientId, clientSecret, audience, redirectUri, appOrigin, mfaClaim, keyBytes };
}
__name(config, "config");
function cookieValue(request, name) {
  const header = request.headers.get("cookie") ?? "";
  if (header.length > 4096) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
__name(cookieValue, "cookieValue");
function setCookie(name, value, maxAge, sameSite) {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=${sameSite}`;
}
__name(setCookie, "setCookie");
function clearCookie(name, sameSite) {
  return `${name}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=${sameSite}`;
}
__name(clearCookie, "clearCookie");
function response2(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers }
  });
}
__name(response2, "response");
function redirect(location, cookieHeaders = []) {
  const headers = new Headers({ location, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  for (const value of cookieHeaders) headers.append("set-cookie", value);
  return new Response(null, { status: 302, headers });
}
__name(redirect, "redirect");
function originAllowed(request, appOrigin, requireOrigin = false) {
  const origin = request.headers.get("origin");
  return origin ? origin === appOrigin : !requireOrigin;
}
__name(originAllowed, "originAllowed");
function loginInitiationAllowed(request, appOrigin) {
  const origin = request.headers.get("origin");
  if (origin) return origin === appOrigin;
  const fetchSite = request.headers.get("sec-fetch-site");
  return fetchSite === "none" || fetchSite === "same-origin";
}
__name(loginInitiationAllowed, "loginInitiationAllowed");
async function stateCall2(env, name, path, body) {
  if (!env.ADMIN_AUTH_STATE || typeof env.ADMIN_AUTH_STATE.idFromName !== "function") throw new Error("state_unavailable");
  const id = env.ADMIN_AUTH_STATE.idFromName(name);
  const stub = env.ADMIN_AUTH_STATE.get(id);
  const result = await stub.fetch(`https://admin-auth-state.internal${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const raw = await result.text();
  if (raw.length > 8192) throw new Error("state_unavailable");
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("state_unavailable");
  }
  if (!result.ok) throw new Error("state_unavailable");
  return data;
}
__name(stateCall2, "stateCall");
async function encryptionKey(rawBytes) {
  return crypto.subtle.importKey("raw", rawBytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}
__name(encryptionKey, "encryptionKey");
async function encryptVerifier(verifier, rawKey, stateHash) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await encryptionKey(rawKey);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder2.encode(`admin-auth-tx:${stateHash}`), tagLength: 128 },
    key,
    encoder2.encode(verifier)
  );
  return `${b64url2(iv)}.${b64url2(new Uint8Array(ciphertext))}`;
}
__name(encryptVerifier, "encryptVerifier");
async function decryptVerifier(envelope, rawKey, stateHash) {
  if (typeof envelope !== "string" || envelope.length > 2048) throw new Error("transaction_invalid");
  const parts = envelope.split(".");
  if (parts.length !== 2) throw new Error("transaction_invalid");
  const iv = decodeB64url(parts[0]);
  const ciphertext = decodeB64url(parts[1]);
  if (iv.length !== 12 || ciphertext.length < 17 || ciphertext.length > 1024) throw new Error("transaction_invalid");
  const key = await encryptionKey(rawKey);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: encoder2.encode(`admin-auth-tx:${stateHash}`), tagLength: 128 },
    key,
    ciphertext
  );
  const verifier = new TextDecoder("utf-8", { fatal: true }).decode(plain);
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(verifier)) throw new Error("transaction_invalid");
  return verifier;
}
__name(decryptVerifier, "decryptVerifier");
async function readJsonBounded(response3, maxBytes) {
  const raw = await response3.text();
  if (encoder2.encode(raw).length > maxBytes) throw new Error("provider_error");
  const value = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("provider_error");
  return value;
}
__name(readJsonBounded, "readJsonBounded");
async function revokeUnexpectedRefreshToken(cfg, token, fetcher) {
  const form = new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, token });
  try {
    const response3 = await fetcher(`${cfg.issuer}oauth/revoke`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString()
    });
    return response3.ok;
  } catch {
    return false;
  }
}
__name(revokeUnexpectedRefreshToken, "revokeUnexpectedRefreshToken");
async function startAdminLogin(request, env, { now = Date.now() } = {}) {
  if (request.method !== "GET") return response2(405, { error: { code: "method_not_allowed" } });
  let cfg;
  try {
    cfg = config(env);
  } catch {
    return response2(503, { error: { code: "admin_auth_unavailable" } });
  }
  if (!loginInitiationAllowed(request, cfg.appOrigin)) return response2(403, { error: { code: "origin_denied" } });
  try {
    const state = randomBase64Url(32);
    const nonce = randomBase64Url(32);
    const verifier = randomBase64Url(32);
    const stateHash = await sha2562(state);
    const challenge = b64url2(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder2.encode(verifier))));
    const encryptedVerifier = await encryptVerifier(verifier, cfg.keyBytes, stateHash);
    const createdAt = now;
    const expiresAt = now + TX_TTL_MS2;
    await stateCall2(env, `tx:${stateHash}`, "/transaction/create", {
      stateHash,
      nonce,
      encryptedVerifier,
      redirectUri: cfg.redirectUri,
      createdAt,
      expiresAt
    });
    const authorize = new URL(`${cfg.issuer}authorize`);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: cfg.clientId,
      redirect_uri: cfg.redirectUri,
      audience: cfg.audience,
      scope: "openid read:admin_identity",
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
      prompt: "login",
      max_age: "0"
    }).toString();
    return redirect(authorize.toString(), [setCookie(STATE_COOKIE, state, TX_TTL_MS2 / 1e3, "Lax")]);
  } catch {
    return response2(503, { error: { code: "admin_auth_unavailable" } });
  }
}
__name(startAdminLogin, "startAdminLogin");
async function completeAdminLogin(request, env, { fetcher = fetch, now = Date.now() } = {}) {
  if (request.method !== "GET") return response2(405, { error: { code: "method_not_allowed" } });
  let cfg;
  try {
    cfg = config(env);
  } catch {
    return response2(503, { error: { code: "admin_auth_unavailable" } });
  }
  const url = new URL(request.url);
  const stateValues = url.searchParams.getAll("state");
  const codeValues = url.searchParams.getAll("code");
  const errorValues = url.searchParams.getAll("error");
  const state = stateValues.length === 1 ? stateValues[0] : null;
  const cookieState = cookieValue(request, STATE_COOKIE);
  if (!state || !cookieState || state !== cookieState || !/^[A-Za-z0-9_-]{43}$/.test(state) || codeValues.length > 1 || errorValues.length > 1) {
    return response2(401, { error: { code: "admin_login_failed" } }, { "set-cookie": clearCookie(STATE_COOKIE, "Lax") });
  }
  if (url.searchParams.has("iss") && url.searchParams.get("iss") !== cfg.issuer) {
    return response2(401, { error: { code: "admin_login_failed" } }, { "set-cookie": clearCookie(STATE_COOKIE, "Lax") });
  }
  const stateHash = await sha2562(state);
  let transaction;
  try {
    const consumed = await stateCall2(env, `tx:${stateHash}`, "/transaction/consume", { stateHash, now });
    transaction = consumed.transaction;
  } catch {
    return response2(401, { error: { code: "admin_login_failed" } }, { "set-cookie": clearCookie(STATE_COOKIE, "Lax") });
  }
  const clearState = clearCookie(STATE_COOKIE, "Lax");
  if (errorValues.length || !codeValues[0] || codeValues[0].length > 4096 || transaction.redirectUri !== cfg.redirectUri) {
    return redirect(`${cfg.appOrigin}`, [clearState]);
  }
  try {
    const verifier = await decryptVerifier(transaction.encryptedVerifier, cfg.keyBytes, stateHash);
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      code: codeValues[0],
      redirect_uri: cfg.redirectUri,
      code_verifier: verifier
    });
    const tokenResponse = await fetcher(`${cfg.issuer}oauth/token`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString()
    });
    if (!tokenResponse.ok) throw new Error("provider_error");
    const tokens = await readJsonBounded(tokenResponse, MAX_TOKEN_RESPONSE_BYTES);
    if (typeof tokens.refresh_token === "string" && tokens.refresh_token.length) {
      const revoked = await revokeUnexpectedRefreshToken(cfg, tokens.refresh_token, fetcher);
      if (!revoked) throw new Error("unexpected_refresh_token_revoke_failed");
      throw new Error("unexpected_refresh_token");
    }
    if (tokens.token_type !== "Bearer" || !Number.isSafeInteger(tokens.expires_in) || tokens.expires_in < 1 || tokens.expires_in > 3600 || typeof tokens.access_token !== "string" || tokens.access_token.length > 8192 || typeof tokens.id_token !== "string" || tokens.id_token.length > 8192) throw new Error("provider_error");
    const [verifiedAccess, verifiedId] = await Promise.all([
      verifyAuth0AccessTokenWithClaims(new Request("https://worker.internal/", {
        headers: { authorization: `Bearer ${tokens.access_token}` }
      }), env, "admin", { fetcher, nowSeconds: Math.floor(now / 1e3) }),
      verifyAuth0IdToken(tokens.id_token, env, { nonce: transaction.nonce, fetcher, nowSeconds: Math.floor(now / 1e3) })
    ]);
    if (verifiedAccess.actor.subject !== verifiedId.subject || verifiedAccess.actor.issuer !== verifiedId.issuer || verifiedAccess.actor.clientId !== cfg.clientId) throw new Error("identity_mismatch");
    const mfa = verifiedAccess.claims[cfg.mfaClaim];
    if (!mfa || typeof mfa !== "object" || Array.isArray(mfa) || mfa.method !== "otp" || typeof mfa.completed_at !== "string") throw new Error("mfa_missing");
    const mfaVerifiedAt = Date.parse(mfa.completed_at);
    if (!Number.isSafeInteger(mfaVerifiedAt) || mfaVerifiedAt > now + 3e4 || now - mfaVerifiedAt > MFA_MAX_AGE_MS || mfaVerifiedAt < verifiedId.authTime * 1e3 - 3e4 || Math.floor(now / 1e3) - verifiedId.authTime > 300) throw new Error("mfa_stale");
    const sessionToken = randomBase64Url(32);
    const sessionHash = await sha2562(sessionToken);
    const createdAt = now;
    const expiresAt = now + SESSION_TTL_MS2;
    await stateCall2(env, `session:${sessionHash}`, "/session/create", {
      actor: verifiedAccess.actor,
      mfaVerifiedAt,
      authTime: verifiedId.authTime * 1e3,
      createdAt,
      expiresAt
    });
    return redirect(cfg.appOrigin, [
      clearState,
      setCookie(SESSION_COOKIE, sessionToken, SESSION_TTL_MS2 / 1e3, "Strict")
    ]);
  } catch {
    return redirect(`${cfg.appOrigin}`, [clearState, clearCookie(SESSION_COOKIE, "Strict")]);
  }
}
__name(completeAdminLogin, "completeAdminLogin");
async function getAdminSession(request, env, { now = Date.now() } = {}) {
  let cfg;
  try {
    cfg = config(env);
  } catch {
    return response2(503, { error: { code: "admin_auth_unavailable" } });
  }
  if (request.method !== "GET") return response2(405, { error: { code: "method_not_allowed" } });
  if (!originAllowed(request, cfg.appOrigin)) return response2(403, { error: { code: "origin_denied" } });
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    return response2(401, { error: { code: "unauthorized" } }, { "set-cookie": clearCookie(SESSION_COOKIE, "Strict") });
  }
  try {
    const hash = await sha2562(token);
    const result = await stateCall2(env, `session:${hash}`, "/session/validate", { now });
    return response2(200, result);
  } catch {
    return response2(401, { error: { code: "unauthorized" } }, { "set-cookie": clearCookie(SESSION_COOKIE, "Strict") });
  }
}
__name(getAdminSession, "getAdminSession");
async function logoutAdminSession(request, env) {
  let cfg;
  try {
    cfg = config(env);
  } catch {
    return response2(503, { error: { code: "admin_auth_unavailable" } });
  }
  if (request.method !== "POST") return response2(405, { error: { code: "method_not_allowed" } });
  if (!originAllowed(request, cfg.appOrigin, true)) return response2(403, { error: { code: "origin_denied" } });
  const token = cookieValue(request, SESSION_COOKIE);
  if (token && /^[A-Za-z0-9_-]{43}$/.test(token)) {
    try {
      const hash = await sha2562(token);
      await stateCall2(env, `session:${hash}`, "/session/revoke", {});
    } catch {
      return response2(503, { error: { code: "logout_unavailable" } });
    }
  }
  return response2(200, { ok: true }, { "set-cookie": clearCookie(SESSION_COOKIE, "Strict") });
}
__name(logoutAdminSession, "logoutAdminSession");
var ADMIN_AUTH_POLICY = Object.freeze({
  transactionTtlMs: TX_TTL_MS2,
  sessionTtlMs: SESSION_TTL_MS2,
  mfaMaxAgeMs: MFA_MAX_AGE_MS,
  refreshTokens: "not-requested-not-stored"
});

// target-pinned-source/workers/control-plane/src/index.mjs
var DEFAULT_LIMIT = 20;
var MAX_LIMIT = 100;
var MAX_BODY_BYTES = 4096;
var IDEMPOTENCY_KEY_PATTERN2 = /^[!-~]{16,128}$/;
var ALLOWED_FACTORS2 = /* @__PURE__ */ new Set(["totp", "webauthn", "sms", "email"]);
function jsonResponse2(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders }
  });
}
__name(jsonResponse2, "jsonResponse");
function jsonError2(status, code, message) {
  return jsonResponse2(status, { error: { code, message } });
}
__name(jsonError2, "jsonError");
function writerAuthorityHttpError(error2) {
  if (!(error2 instanceof WriterAuthorityError)) return null;
  const status = error2.code === "writer_epoch_required" ? 400 : error2.code === "writer_epoch_stale" ? 409 : 503;
  return jsonError2(status, error2.code, "write authority does not permit this request");
}
__name(writerAuthorityHttpError, "writerAuthorityHttpError");
function parseLimit(raw) {
  if (raw === null || raw === void 0) return DEFAULT_LIMIT;
  if (typeof raw === "string" && /^[1-9]\d{0,2}$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed <= MAX_LIMIT) return parsed;
  }
  throw new InvalidCursorError("limit is invalid");
}
__name(parseLimit, "parseLimit");
async function handleListAccounts(request, env) {
  const url = new URL(request.url);
  const allowed = /* @__PURE__ */ new Set(["status", "cursor", "limit"]);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key)) {
      return jsonError2(400, "invalid_query", `unknown query parameter: ${key}`);
    }
  }
  const status = url.searchParams.get("status");
  if (status !== null && !ACCOUNT_STATUSES.has(status)) {
    return jsonError2(400, "invalid_query", "status is invalid");
  }
  let limit;
  try {
    limit = parseLimit(url.searchParams.get("limit"));
  } catch {
    return jsonError2(400, "invalid_query", "limit is invalid");
  }
  const repository = new AccountRepository(env.CONTROL_DB);
  try {
    const { items, nextCursor } = await repository.listDirectory({
      status,
      cursor: url.searchParams.get("cursor"),
      limit
    });
    return jsonResponse2(200, { items, nextCursor });
  } catch (error2) {
    if (error2 instanceof InvalidCursorError) {
      return jsonError2(400, "invalid_query", "cursor is invalid");
    }
    throw error2;
  }
}
__name(handleListAccounts, "handleListAccounts");
async function handleGetAccount(accountId, env) {
  if (!REF_PATTERN.test(accountId)) {
    return jsonError2(400, "invalid_query", "accountId is invalid");
  }
  const repository = new AccountRepository(env.CONTROL_DB);
  const account = await repository.findById(accountId);
  if (!account) {
    return jsonError2(404, "account_not_found", "account not found");
  }
  return jsonResponse2(200, { account });
}
__name(handleGetAccount, "handleGetAccount");
function replayOrConflict(record, fingerprint) {
  if (record.request_fingerprint !== fingerprint) {
    return jsonError2(
      409,
      "idempotency_key_conflict",
      "Idempotency-Key was already used with a different request"
    );
  }
  return new Response(record.response_body_json, {
    status: record.response_status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "idempotency-replayed": "true"
    }
  });
}
__name(replayOrConflict, "replayOrConflict");
async function handleCreateChallenge(accountId, request, env) {
  if (!REF_PATTERN.test(accountId)) {
    return jsonError2(400, "invalid_query", "accountId is invalid");
  }
  const idempotencyKey = request.headers.get("idempotency-key");
  if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY_PATTERN2.test(idempotencyKey)) {
    return jsonError2(
      400,
      "invalid_idempotency_key",
      "Idempotency-Key header is required (16-128 visible ASCII characters)"
    );
  }
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return jsonError2(400, "invalid_body", "request body is too large");
  }
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return jsonError2(400, "invalid_body", "request body must be a JSON object");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return jsonError2(400, "invalid_body", "request body must be a JSON object");
  }
  const bodyKeys = Object.keys(parsed);
  if (bodyKeys.length !== 1 || bodyKeys[0] !== "allowedFactors") {
    return jsonError2(400, "invalid_body", "request body must contain exactly: allowedFactors");
  }
  const factors = parsed.allowedFactors;
  if (!Array.isArray(factors) || factors.length < 1 || factors.length > ALLOWED_FACTORS2.size || factors.some((factor) => typeof factor !== "string" || !ALLOWED_FACTORS2.has(factor)) || new Set(factors).size !== factors.length) {
    return jsonError2(
      400,
      "invalid_body",
      "allowedFactors must be a non-empty array of unique values from: email, sms, totp, webauthn"
    );
  }
  let epoch;
  try {
    epoch = parseWriterEpoch(request.headers.get("x-writer-epoch"));
    await new WriterAuthorityRepository(env.CONTROL_DB).assertWritable(epoch);
  } catch (error2) {
    const denied = writerAuthorityHttpError(error2);
    if (denied) return denied;
    throw error2;
  }
  const canonicalFactors = [...factors].sort();
  const scope = `POST:/v1/accounts/${accountId}/second-factor-challenges`;
  const fingerprint = await sha256Hex(
    `${scope}
${JSON.stringify({ allowedFactors: canonicalFactors })}`
  );
  const challenges = new ChallengeRepository(env.CONTROL_DB);
  const existing = await challenges.findIdempotencyRecord(scope, idempotencyKey);
  if (existing) {
    return replayOrConflict(existing, fingerprint);
  }
  const accounts = new AccountRepository(env.CONTROL_DB);
  const account = await accounts.findById(accountId);
  if (!account) {
    return jsonError2(404, "account_not_found", "account not found");
  }
  const now = /* @__PURE__ */ new Date();
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString();
  const challengeId = crypto.randomUUID();
  const secret = randomBase64Url(32);
  const challengeHash = await sha256Hex(secret);
  const body = {
    challenge: {
      id: challengeId,
      accountId,
      status: "active",
      allowedFactors: canonicalFactors,
      expiresAt,
      createdAt
    }
  };
  try {
    await challenges.issueChallengeAtomically({
      epoch,
      challenge: {
        id: challengeId,
        accountId,
        challengeHash,
        allowedFactorsJson: JSON.stringify(canonicalFactors),
        expiresAt,
        createdAt
      },
      idempotency: {
        scope,
        key: idempotencyKey,
        fingerprint,
        responseStatus: 201,
        responseBodyJson: JSON.stringify(body),
        createdAt
      }
    });
  } catch (error2) {
    const denied = writerAuthorityHttpError(classifyAuthorityBatchFailure(error2));
    if (denied) return denied;
    const committed = await challenges.findIdempotencyRecord(scope, idempotencyKey);
    if (committed) {
      return replayOrConflict(committed, fingerprint);
    }
    throw new Error("challenge issuance failed");
  }
  return jsonResponse2(201, body);
}
__name(handleCreateChallenge, "handleCreateChallenge");
var index_default = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    try {
      if (pathname === "/healthz") {
        if (request.method !== "GET") {
          return jsonError2(405, "method_not_allowed", "method not allowed");
        }
        return jsonResponse2(200, { ok: true, service: "flylink-control-plane" });
      }
      if (pathname === "/v1/auth/portal/identity") {
        return await handleAuth0IdentityProof(request, env, "portal");
      }
      if (pathname === "/v1/auth/portal/session") return await createPortalSession(request, env);
      if (pathname === "/v1/auth/portal/logout") return await logoutPortalSession(request, env);
      if (pathname === "/v1/auth/admin/login") return await startAdminLogin(request, env);
      if (pathname === "/v1/auth/admin/callback") return await completeAdminLogin(request, env);
      if (pathname === "/v1/auth/admin/identity") return await getAdminSession(request, env);
      if (pathname === "/v1/auth/admin/logout") return await logoutAdminSession(request, env);
      if (pathname === "/v1/agent/writer-readback") return await handleC1WriterReadback(request, env);
      if (pathname === "/v1/agent/desired-state") {
        if (request.method !== "GET") {
          return jsonError2(405, "method_not_allowed", "method not allowed");
        }
        return await handleAgentDesiredState(request, env);
      }
      if (pathname === "/v1/agent/receipts") {
        if (request.method !== "POST") {
          return jsonError2(405, "method_not_allowed", "method not allowed");
        }
        return await handleAgentReceipt(request, env);
      }
      const challengeMatch = /^\/v1\/accounts\/([^/]+)\/second-factor-challenges$/.exec(pathname);
      if (challengeMatch) {
        if (request.method !== "POST") {
          return jsonError2(405, "method_not_allowed", "method not allowed");
        }
        if (!await isWriteAuthorized(request, env)) {
          return jsonError2(401, "unauthorized", "a valid bearer token is required");
        }
        if (!env || !env.CONTROL_DB) {
          return jsonError2(503, "source_unavailable", "control database binding is not configured");
        }
        return await handleCreateChallenge(decodeURIComponent(challengeMatch[1]), request, env);
      }
      const accountMatch = /^\/v1\/accounts\/([^/]+)$/.exec(pathname);
      if (pathname === "/v1/accounts" || accountMatch) {
        if (request.method !== "GET") {
          return jsonError2(405, "method_not_allowed", "method not allowed");
        }
        if (!await isAuthorized(request, env)) {
          return jsonError2(401, "unauthorized", "a valid bearer token is required");
        }
        if (!env || !env.CONTROL_DB) {
          return jsonError2(503, "source_unavailable", "control database binding is not configured");
        }
        return accountMatch ? await handleGetAccount(decodeURIComponent(accountMatch[1]), env) : await handleListAccounts(request, env);
      }
      return jsonError2(404, "not_found", "route not found");
    } catch (error2) {
      const denied = writerAuthorityHttpError(error2);
      if (denied) return denied;
      return jsonError2(500, "internal_error", "internal error");
    }
  }
};
export {
  AdminAuthState,
  PortalAuthState,
  index_default as default
};
//# sourceMappingURL=index.js.map
