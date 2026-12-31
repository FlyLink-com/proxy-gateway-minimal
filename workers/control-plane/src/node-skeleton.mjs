// Child-node generic skeleton, phase 1 (2026-12-28, Yi approved).
//
// Core logic behind admin-node-routes.mjs (Admin surface) and
// node-agent-routes.mjs (node-facing enroll/receipts/config). The
// manual JP onboarding steps become machinery:
//   register (Admin, fresh MFA + node.write, audited)
//     -> one-time install token (hash stored, 30 min, single use)
//     -> agent enrolls: per-node API token (hash stored, scoped,
//        rotatable with dual-key overlap, revocable) + per-node
//        protector key (wrapped in D1, plaintext shown once)
//     -> stock-carrier backfill job (chunked, idempotent, x/y)
//     -> readiness receipts (listener + sync + metering heartbeat)
//     -> ready: channels enter D1-driven rendering
//   heartbeat stale > 15 min -> degraded: auto-removed from
//     rendering + ops-outbox alert hook; fresh receipts recover it.
//   disable stops distribution (rendering + new issuance), retire is
//     terminal and refused while alias_until protects the row (BWH
//     vless alias until 2027-03-17).
//
// Safety shape, same as the rest of the Worker:
// - Every mutation runs through the caller's epoch-fenced D1 batch;
//   this module never writes unfenced except the best-effort
//   last_used_at touch in token auth (touchTenant precedent).
// - Token/key plaintext exists only in the single response that
//   issues it; D1 stores SHA-256 hashes (tokens) and protector-
//   wrapped blobs (protector keys, server configs). Audit detail
//   carries refs/counts only.
// - Rendering from D1 is behind NODE_RENDER_FROM_D1_ENABLED
//   (default off). Off = the secret package renders exactly as
//   before. On = D1 channels merge over the secret entries (see
//   mergeOwnedServers); an adopted legacy node keeps its secret
//   entry until it first reaches ready, so adoption alone can never
//   interrupt JP. Equivalence is pinned by byte-identical YAML
//   tests (test/node-skeleton.test.mjs).
// - Phase 1 version data is display only: component versions are
//   reported by the agent and compared with Admin-set targets.
//   Upgrade dispatch / canary / auto-rollback are phase 2.

import { createHash } from "node:crypto";
import { randomBase64Url, sha256Hex } from "./digests.mjs";
import { createPortalTotpSecretProtector } from
  "../../../shared/domain/security/portal-totp-verifier.mjs";
import { edgeCredentialRefForOrderChannel } from
  "../../../server/services/edge/order-credential-issuer.mjs";
import { syncNodeDegradedAlerts } from "./ops-alert-evaluators.mjs";
import { hasOpsAlertPhase1Columns } from "./ops-alerts.mjs";
import {
  EXPECTED_COLLECTOR_KEYS, channelsForNodeRef,
} from "./commerce/node-traffic-metering-isolated.mjs";

export const NODE_STATES = Object.freeze([
  "pending", "syncing", "ready", "degraded", "disabled", "retired",
]);

export const NODE_TOKEN_SCOPES = Object.freeze([
  "metering.write", "materials.read", "receipts.write",
  "backfill.run", "config.read", "rate.read", "rate.receipt.write",
]);

// Legacy INTERNAL_NODE_TOKENS_JSON entries (JP today) keep exactly
// the powers they already exercise; new skeleton surfaces require a
// D1-issued token so scope/revocation are enforceable per node.
export const LEGACY_NODE_TOKEN_SCOPES = Object.freeze([
  "metering.write", "materials.read",
]);

export const INSTALL_TOKEN_TTL_MS = 30 * 60_000;
export const HEARTBEAT_STALE_MS = 15 * 60_000;
export const RECEIPT_FRESH_MS = 15 * 60_000;
export const TOKEN_ROTATION_GRACE_MS = 24 * 3600_000;
export const PROTECTOR_ROTATION_GRACE_MS = 24 * 3600_000;
export const RECEIPT_RETENTION_MS = 90 * 24 * 3600_000;
export const BACKFILL_CLAIM_LEASE_MS = 5 * 60_000;
// Cloudflare Workers secret size limit (5.1 kB). The whole-package
// SUBSCRIPTION_PROXY_CONFIG_JSON must stay under it; D1-held channel
// configs are the slimming path (slimProxyConfig drops D1 channels
// from the package, and with every owned channel in D1 the secret
// can shrink to the non-server remainder or go away entirely).
export const SECRET_SIZE_LIMIT_BYTES = 5100;

export const NODE_SKELETON_WRITE_FLAG =
  "NODE_SKELETON_WRITE_PRODUCTION_ENABLED";
export const NODE_RENDER_FROM_D1_FLAG = "NODE_RENDER_FROM_D1_ENABLED";

const REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PROTOCOLS = new Set(["vless", "hysteria2", "hy2", "tuic", "ss",
  "shadowsocks"]);
const VERSION_COMPONENTS = ["agent", "protocol", "sync", "metering"];

export class NodeSkeletonError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}
function fail(status, code) {
  throw new NodeSkeletonError(status, code);
}

export function isNodeRef(value) {
  return typeof value === "string" && REF.test(value);
}

function iso(now) {
  const ms = now instanceof Date ? now.getTime()
    : typeof now === "string" ? Date.parse(now)
      : Number(now ?? Date.now());
  if (!Number.isFinite(ms)) fail(503, "source_unavailable");
  return new Date(ms).toISOString();
}
function msOf(value) {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function protectorFromEnv(env) {
  try {
    return createPortalTotpSecretProtector({
      key: env?.THIRD_PARTY_SUBSCRIPTION_SECRET_KEY,
    });
  } catch {
    return null;
  }
}
function requireProtector(env) {
  const protector = protectorFromEnv(env);
  if (!protector) fail(503, "node_protector_unavailable");
  return protector;
}

function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function newId(prefix) {
  return `${prefix}_${randomHex(12)}`;
}

// ---- pure helpers (unit-tested) ------------------------------------

// Compare dotted versions ("1.2.3", "agent/2", "v1.10"). Numeric
// segments compare numerically; a missing segment is 0. Returns
// -1/0/1, or null when either side has no numeric segment at all
// (unknown version is never "behind" by guessing).
export function compareVersions(a, b) {
  const parse = (value) => {
    if (typeof value !== "string") return null;
    const match = /(\d+(?:\.\d+)*)/.exec(value);
    if (!match) return null;
    return match[1].split(".").map(Number);
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return null;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

export function versionBehind(current, target) {
  if (!target) return false;
  const cmp = compareVersions(current, target);
  return cmp !== null && cmp < 0;
}

// Readiness = fresh ok receipts for listener + sync + metering.
// Heartbeat alone never makes a node ready.
export function receiptsComplete(row, nowMs) {
  if (!row) return false;
  return ["listener_receipt_at", "sync_receipt_at", "metering_receipt_at"]
    .every((column) => {
      const at = msOf(row[column]);
      return at !== null && nowMs - at <= RECEIPT_FRESH_MS
        && at <= nowMs + 60_000;
    });
}

export function heartbeatStale(row, nowMs) {
  const at = msOf(row?.heartbeat_at) ?? msOf(row?.metering_receipt_at);
  return at === null || nowMs - at > HEARTBEAT_STALE_MS;
}

// Effective display state: a ready node whose heartbeat went stale
// reads degraded even before the evaluator tick persists it, so
// Admin and rendering never disagree about a silent node.
export function effectiveNodeState(row, nowMs) {
  if (!row) return null;
  if (row.state === "ready" && heartbeatStale(row, nowMs)) return "degraded";
  return row.state;
}

// Secret size gate: byte length of the raw secret value against the
// Cloudflare limit. Rendering does not fail closed on an oversize
// legacy secret (that would break live subscriptions); the gate is
// surfaced in Admin health and enforced by the ops packaging path.
export function secretSizeGate(raw) {
  const bytes = typeof raw === "string"
    ? new TextEncoder().encode(raw).byteLength : 0;
  return {
    bytes,
    limitBytes: SECRET_SIZE_LIMIT_BYTES,
    ok: bytes <= SECRET_SIZE_LIMIT_BYTES,
    headroomBytes: SECRET_SIZE_LIMIT_BYTES - bytes,
  };
}

// Slimming rule: once a channel lives in D1, its server entry leaves
// the secret package. Returns the package that remains (non-server
// keys preserved verbatim) plus its size-gate verdict.
export function slimProxyConfig(proxyConfig, d1ChannelRefs) {
  const drop = new Set(d1ChannelRefs ?? []);
  const servers = (proxyConfig?.servers ?? [])
    .filter((server) => !drop.has(server?.name) && !drop.has(server?.id));
  const slimmed = { ...(proxyConfig ?? {}), servers };
  return { config: slimmed, gate: secretSizeGate(JSON.stringify(slimmed)) };
}

// Merge D1 owned channels over secret-package servers.
// d1Channels: [{ channelRef, server|null, ready, authoritative, state }]
// Rules (order-preserving, byte-equivalence when D1 mirrors secret):
// - disabled/retired: channel removed unconditionally, secret entry
//   included -- even for an adopted node that never reached ready.
//   An Admin stop must stop distribution; the secret fallback below
//   only protects a live adopted node still coming up.
// - authoritative + ready: D1 server replaces the secret entry in
//   place (or appends by priority when the secret has none).
// - authoritative + not ready (degraded/syncing after first ready):
//   channel removed, secret entry included.
// - not authoritative (adopted legacy, never ready yet) in
//   pending/syncing/degraded: secret entry wins untouched, so
//   adoption (or a heartbeat gap before first ready) can never
//   interrupt JP. The D1 entry renders only when ready and no
//   secret entry exists (new node reaching ready before the flip).
// - server === null (undecryptable D1 blob): never renders the D1
//   entry; the rules above still decide the secret entry's fate, so
//   a corrupt blob on a disabled/authoritative channel cannot let a
//   stale secret entry resurrect it, while a not-yet-authoritative
//   adopted channel keeps its secret entry (see
//   undecryptableShouldFail for when the whole render must 503).
export function mergeOwnedServers(secretServers, d1Channels) {
  const byChannel = new Map(
    (d1Channels ?? []).map((entry) => [entry.channelRef, entry]));
  const seen = new Set();
  const merged = [];
  for (const server of secretServers ?? []) {
    const channelRef = byChannel.has(server?.name) ? server.name
      : byChannel.has(server?.id) ? server.id : null;
    if (!channelRef) {
      merged.push(server);
      continue;
    }
    seen.add(channelRef);
    const entry = byChannel.get(channelRef);
    if (entry.state === "disabled" || entry.state === "retired") {
      continue;
    }
    if (entry.authoritative) {
      if (entry.ready && entry.server) merged.push(entry.server);
      // not ready / undecryptable: dropped (auto-removal)
    } else {
      merged.push(server);
    }
  }
  const appended = (d1Channels ?? [])
    .filter((entry) => !seen.has(entry.channelRef) && entry.ready
      && entry.server
      && entry.state !== "disabled" && entry.state !== "retired")
    .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100)
      || (a.channelRef < b.channelRef ? -1 : 1));
  for (const entry of appended) merged.push(entry.server);
  return merged;
}

// Which undecryptable channels must fail the whole render (503)
// instead of being dropped / secret-fallbacked: only a channel that
// SHOULD render from D1 in this response -- ready, and either
// authoritative (D1 entry replaces the secret entry, so a corrupt
// blob would silently shrink the subscription) or with no secret
// entry to fall back to. Every other undecryptable channel
// (pending/syncing/degraded adopted with a secret entry,
// degraded/disabled/retired authoritative) is handled by
// mergeOwnedServers without taking the whole subscription down.
export function undecryptableShouldFail(undecryptable, secretServers) {
  const secretRefs = new Set();
  for (const server of secretServers ?? []) {
    if (server?.name) secretRefs.add(server.name);
    if (server?.id) secretRefs.add(server.id);
  }
  return (undecryptable ?? []).filter((entry) => entry.ready
    && entry.state !== "disabled" && entry.state !== "retired"
    && (entry.authoritative || !secretRefs.has(entry.channelRef)));
}

// Quota burn projection: linear rate since cycle start. Returns
// percent used (0-100+, one decimal) and the projected exhaustion
// instant, or nulls when quota/usage/cycle are unknown -- unknown
// is never rendered as zero.
export function estimateQuotaBurn({
  usedBytes, quotaBytes, cycleStartMs, cycleEndMs, nowMs,
}) {
  const used = Number(usedBytes);
  const quota = Number(quotaBytes);
  if (!Number.isFinite(used) || used < 0
      || !Number.isFinite(quota) || quota <= 0) {
    return { percentUsed: null, projectedExhaustionAt: null };
  }
  const percentUsed = Math.round((used / quota) * 1000) / 10;
  let projectedExhaustionAt = null;
  if (Number.isFinite(cycleStartMs) && Number.isFinite(nowMs)
      && nowMs > cycleStartMs && used > 0) {
    if (used >= quota) {
      projectedExhaustionAt = new Date(nowMs).toISOString();
    } else {
      const ratePerMs = used / (nowMs - cycleStartMs);
      const exhaustMs = nowMs + (quota - used) / ratePerMs;
      if (Number.isFinite(exhaustMs)
          && (!Number.isFinite(cycleEndMs) || exhaustMs <= cycleEndMs)) {
        projectedExhaustionAt = new Date(exhaustMs).toISOString();
      }
    }
  }
  return { percentUsed, projectedExhaustionAt };
}

// Allowed skeleton transitions via Admin actions. Receipt-driven
// transitions (syncing->ready, ready->degraded, degraded->ready)
// happen in recordReceipt/evaluateDegraded, not here.
export const ADMIN_STATE_TRANSITIONS = Object.freeze({
  enable: Object.freeze({ from: ["disabled"], to: "syncing" }),
  disable: Object.freeze({
    from: ["pending", "syncing", "ready", "degraded"], to: "disabled",
  }),
  retire: Object.freeze({
    from: ["pending", "syncing", "ready", "degraded", "disabled"],
    to: "retired",
  }),
});

export function registryStatusForState(state) {
  if (state === "disabled") return "disabled";
  if (state === "retired") return "retired";
  return "active";
}

// ---- input validation ----------------------------------------------

function requireRef(value, code = "invalid_node") {
  if (!isNodeRef(value)) fail(400, code);
  return value;
}
function optionalText(value, maxLength, code = "invalid_node") {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || value.length > maxLength
      || /[\u0000-\u001f\u007f]/.test(value)) fail(400, code);
  return value;
}
function requireText(value, maxLength, code = "invalid_node") {
  const text = optionalText(value, maxLength, code);
  if (!text.trim()) fail(400, code);
  return text;
}

// Validate the channels array Admin submits at register/adopt time.
// Each channel carries the full subscription server object (the same
// shape the secret package carried); it is stored protector-
// encrypted and rendered verbatim, so shape checks stay structural:
// name must equal channelRef (material lookup keys on it), protocol
// must be known, host/port must exist, and no ${ENV} placeholder may
// survive (the serverRenderable rule, enforced at write time here).
export function validateChannelsInput(channels) {
  if (!Array.isArray(channels) || channels.length === 0
      || channels.length > 16) fail(400, "invalid_node_channels");
  const seen = new Set();
  return channels.map((channel, index) => {
    if (!channel || typeof channel !== "object" || Array.isArray(channel)) {
      fail(400, "invalid_node_channels");
    }
    const channelRef = requireRef(channel.channelRef, "invalid_node_channels");
    if (seen.has(channelRef)) fail(400, "invalid_node_channels");
    seen.add(channelRef);
    const protocol = typeof channel.protocol === "string"
      ? channel.protocol.trim().toLowerCase() : "";
    if (!PROTOCOLS.has(protocol)) fail(400, "invalid_node_channels");
    const server = channel.serverConfig;
    if (!server || typeof server !== "object" || Array.isArray(server)) {
      fail(400, "invalid_node_channels");
    }
    if (server.name !== channelRef) fail(400, "invalid_node_channels");
    const serverProtocol = String(
      server.protocol || server.clashType || server.type || "",
    ).trim().toLowerCase();
    if (serverProtocol && !PROTOCOLS.has(serverProtocol)) {
      fail(400, "invalid_node_channels");
    }
    if (typeof server.host !== "string" || !server.host.trim()
        || /\$\{[A-Z0-9_]+\}/.test(JSON.stringify(server))) {
      fail(400, "invalid_node_channels");
    }
    const port = Number(server.port);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      fail(400, "invalid_node_channels");
    }
    const priority = channel.priority === undefined
      ? (Number.isSafeInteger(server.strategyPriority)
        ? server.strategyPriority : 100 + index)
      : channel.priority;
    if (!Number.isSafeInteger(priority)) fail(400, "invalid_node_channels");
    return { channelRef, protocol, priority, serverConfig: server };
  });
}

export function validateRegisterInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    fail(400, "invalid_node");
  }
  const nodeRef = requireRef(body.nodeRef);
  const displayName = requireText(body.displayName, 128);
  const providerRef = requireRef(body.providerRef ?? "provider-unknown");
  const regionRef = requireRef(body.regionRef ?? "region-unknown");
  const countryCode = optionalText(body.countryCode, 8).toUpperCase();
  if (countryCode && !/^[A-Z]{2}$/.test(countryCode)) fail(400, "invalid_node");
  const monthlyQuotaBytes = body.monthlyQuotaBytes ?? 0;
  if (!Number.isSafeInteger(monthlyQuotaBytes) || monthlyQuotaBytes < 0) {
    fail(400, "invalid_node");
  }
  const renderPriority = body.renderPriority ?? 100;
  if (!Number.isSafeInteger(renderPriority)) fail(400, "invalid_node");
  if (body.autoIssuance !== undefined
      && typeof body.autoIssuance !== "boolean") fail(400, "invalid_node");
  let aliasUntil = null;
  if (body.aliasUntil !== undefined && body.aliasUntil !== null) {
    if (typeof body.aliasUntil !== "string"
        || msOf(body.aliasUntil) === null) fail(400, "invalid_node");
    aliasUntil = new Date(body.aliasUntil).toISOString();
  }
  return {
    nodeRef, displayName, providerRef, regionRef, countryCode,
    monthlyQuotaBytes, renderPriority,
    autoIssuance: body.autoIssuance === true,
    aliasUntil,
    channels: validateChannelsInput(body.channels),
  };
}

function validateScopes(scopes) {
  if (scopes === undefined) return [...NODE_TOKEN_SCOPES];
  if (!Array.isArray(scopes) || scopes.length === 0
      || scopes.some((scope) => !NODE_TOKEN_SCOPES.includes(scope))) {
    fail(400, "invalid_node_scopes");
  }
  return [...new Set(scopes)];
}

// ---- shared row helpers ---------------------------------------------

async function skeletonRow(db, nodeRef) {
  return await db.prepare(
    "SELECT * FROM platform_node_skeleton WHERE node_ref = ?",
  ).bind(nodeRef).first() ?? null;
}
async function channelRows(db, nodeRef) {
  const { results } = await db.prepare(
    `SELECT channel_ref, node_ref, protocol, priority,
            protected_server_config
       FROM platform_node_channels WHERE node_ref = ?
      ORDER BY priority ASC, channel_ref ASC`,
  ).bind(nodeRef).all();
  return results ?? [];
}

function auditStatement(db, { nodeRef, actorRef, action, detail, at, id }) {
  return db.prepare(
    `INSERT INTO platform_node_audit_log
       (id, node_ref, actor_ref, action, detail_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(id ?? newId("naudit"), nodeRef, actorRef, action,
    JSON.stringify(detail ?? {}), at);
}

// Guarded audit insert: the row lands only when `guardSql` (an EXISTS
// subquery over the pre-mutation state, with `guardBinds`) still
// holds at batch time. Race rule for every state mutation below:
// guarded side effects (audit, registry mirror, token revocation)
// are ordered BEFORE the CAS update inside the same atomic batch and
// each carries the pre-state guard, so a concurrent winner makes
// the loser's whole batch a no-op -- no false audit, no registry
// flip, no state resurrection. The CAS update's meta.changes is
// then checked and a loser fails with a conflict instead of
// reporting success.
function guardedAuditStatement(db, {
  nodeRef, actorRef, action, detail, at, id, guardSql, guardBinds = [],
}) {
  return db.prepare(
    `INSERT INTO platform_node_audit_log
       (id, node_ref, actor_ref, action, detail_json, created_at)
     SELECT ?, ?, ?, ?, ?, ? WHERE ${guardSql}`,
  ).bind(id ?? newId("naudit"), nodeRef, actorRef, action,
    JSON.stringify(detail ?? {}), at, ...guardBinds);
}

// Registry metadata.autoIssuance mirror. The giftcard-mall default
// node query keys off the registry flag, so it must track skeleton
// readiness, not registration intent: a freshly registered node
// stays autoIssuance=false in the registry until it first reaches
// ready (pending nodes must never become the default issuance node
// before backfill + receipts), and disable/retire/degraded clear it
// again. An adopted live node keeps whatever the registry already
// carries until a skeleton transition says otherwise.
function registryAutoIssuanceStatement(db, nodeRef, enabled, at, guard) {
  const value = enabled ? "json('true')" : "json('false')";
  return db.prepare(
    `UPDATE platform_edge_registered_nodes
        SET metadata_json = json_set(
              CASE WHEN json_valid(metadata_json)
                   THEN metadata_json ELSE '{}' END,
              '$.autoIssuance', ${value}),
            updated_at = ?
      WHERE node_ref = ?${guard ? ` AND ${guard.sql}` : ""}`,
  ).bind(at, nodeRef, ...(guard?.binds ?? []));
}

// Claim pattern for issue-style mutations (rotate/reissue/create):
// a guarded audit row lands only while the node is in an allowed
// state at batch time; every other statement is guarded on that
// unique audit id, so a concurrent disable/retire makes the whole
// batch no-op and the caller fails on the audit CAS check instead
// of issuing credentials for a stopped node.
function claimAudit(db, { nodeRef, actorRef, action, detail, at,
  forbidStates = ['disabled', 'retired'] }) {
  const auditId = newId("naudit");
  return {
    auditId,
    guard: {
      sql: "EXISTS(SELECT 1 FROM platform_node_audit_log WHERE id = ?)",
      binds: [auditId],
    },
    statement: guardedAuditStatement(db, {
      id: auditId, nodeRef, actorRef, action, detail, at,
      guardSql: `EXISTS(SELECT 1 FROM platform_node_skeleton
                    WHERE node_ref = ?
                      AND state NOT IN (${forbidStates
                        .map((state) => `'${state}'`).join(", ")}))`,
      guardBinds: [nodeRef],
    }),
  };
}

// autoIssuance mutual exclusion: at most one registry row may carry
// metadata.autoIssuance=true (the giftcard-mall default node query
// picks it). Registering/adopting a second one would hijack default
// issuance, so it is refused unless it is the same node.
async function assertAutoIssuanceFree(db, nodeRef) {
  const { results } = await db.prepare(
    `SELECT node_ref FROM platform_edge_registered_nodes
      WHERE json_valid(metadata_json)
        AND json_extract(metadata_json, '$.autoIssuance') = 1
        AND node_ref <> ?`,
  ).bind(nodeRef).all();
  if ((results ?? []).length > 0) fail(409, "node_auto_issuance_conflict");
  const skeleton = await db.prepare(
    `SELECT node_ref FROM platform_node_skeleton
      WHERE auto_issuance = 1 AND node_ref <> ? AND state <> 'retired'`,
  ).bind(nodeRef).all();
  if ((skeleton.results ?? []).length > 0) {
    fail(409, "node_auto_issuance_conflict");
  }
}

async function assertChannelsFree(db, nodeRef, channels) {
  for (const channel of channels) {
    const owner = await db.prepare(
      "SELECT node_ref FROM platform_node_channels WHERE channel_ref = ?",
    ).bind(channel.channelRef).first();
    if (owner && owner.node_ref !== nodeRef) {
      fail(409, "node_channel_conflict");
    }
    // A channel already claimed by another live registry row must not
    // be re-registered under a new node (channel hijack guard).
    const { results } = await db.prepare(
      `SELECT node_ref, channel_refs_json FROM platform_edge_registered_nodes
        WHERE node_ref <> ? AND status <> 'retired'`,
    ).bind(nodeRef).all();
    for (const row of results ?? []) {
      let refs = [];
      try { refs = JSON.parse(row.channel_refs_json || "[]"); } catch { refs = []; }
      if (Array.isArray(refs) && refs.includes(channel.channelRef)) {
        fail(409, "node_channel_conflict");
      }
    }
  }
}

function channelInsertStatements(db, env, nodeRef, channels, at) {
  const protector = requireProtector(env);
  return channels.map((channel) => db.prepare(
    `INSERT INTO platform_node_channels
       (channel_ref, node_ref, protocol, priority,
        protected_server_config, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel_ref) DO UPDATE SET
       protocol = excluded.protocol, priority = excluded.priority,
       protected_server_config = excluded.protected_server_config,
       updated_at = excluded.updated_at
     WHERE platform_node_channels.node_ref = excluded.node_ref`,
  ).bind(channel.channelRef, nodeRef, channel.protocol, channel.priority,
    protector.protect(JSON.stringify(channel.serverConfig)), at, at));
}

async function issueInstallTokenStatement(db, nodeRef, actorRef, at,
  guard = null) {
  const token = `ninst_${randomBase64Url(32)}`;
  const expiresAt = new Date(Date.parse(at) + INSTALL_TOKEN_TTL_MS)
    .toISOString();
  const tokenHash = await sha256Hex(token);
  const statement = guard
    ? db.prepare(
      `INSERT INTO platform_node_install_tokens
         (id, node_ref, token_hash, expires_at, consumed_at,
          created_by, created_at)
       SELECT ?, ?, ?, ?, NULL, ?, ? WHERE ${guard.sql}`,
    ).bind(newId("ninst"), nodeRef, tokenHash, expiresAt,
      actorRef, at, ...guard.binds)
    : db.prepare(
      `INSERT INTO platform_node_install_tokens
         (id, node_ref, token_hash, expires_at, consumed_at,
          created_by, created_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?)`,
    ).bind(newId("ninst"), nodeRef, tokenHash, expiresAt,
      actorRef, at);
  return { token, expiresAt, statement };
}

// ---- registration / adoption ----------------------------------------

// Register a brand-new node: registry row (status active so issuance
// mints material for its channels immediately, autoIssuance only
// when explicitly requested and free), skeleton row (pending),
// channel configs, a one-time install token (plaintext returned
// once), and the stock-carrier backfill job. All in one fenced
// batch; any conflict aborts with zero writes.
export async function registerNode({ db, env, actorRef, body, now }) {
  const input = validateRegisterInput(body);
  const at = iso(now);
  const existingSkeleton = await skeletonRow(db, input.nodeRef);
  if (existingSkeleton) fail(409, "node_already_registered");
  const existingRegistry = await db.prepare(
    "SELECT node_ref FROM platform_edge_registered_nodes WHERE node_ref = ?",
  ).bind(input.nodeRef).first();
  if (existingRegistry) fail(409, "node_already_registered");
  if (input.autoIssuance) await assertAutoIssuanceFree(db, input.nodeRef);
  await assertChannelsFree(db, input.nodeRef, input.channels);

  const install = await issueInstallTokenStatement(
    db, input.nodeRef, actorRef, at);
  const jobId = newId("nbackfill");
  const total = await countCarriers(db, at);
  const channelRefs = input.channels.map((channel) => channel.channelRef);
  await db.batch([
    db.prepare(
      `INSERT INTO platform_edge_registered_nodes
         (node_ref, provider_ref, region_ref, role_ref,
          channel_refs_json, image_manifest_ref, release_ref,
          lifecycle, status, first_boot_packet_ref, registered_at,
          updated_at, metadata_json)
       VALUES (?, ?, ?, 'data-plane', ?, 'node-skeleton-phase1',
               'node-skeleton-phase1', 'registered', 'active',
               'node-skeleton-phase1', ?, ?, ?)`,
    ).bind(input.nodeRef, input.providerRef, input.regionRef,
      JSON.stringify(channelRefs), at, at, JSON.stringify({
        displayName: input.displayName,
        // Ready gate: registry autoIssuance flips true only when
        // the node first reaches ready (recordNodeReceipt), never
        // at registration while it is still pending.
        autoIssuance: false,
        pendingAutoIssuance: input.autoIssuance,
        source: "node-skeleton-register",
        credentialMode: "per-order",
        noRuntimeMaterialStored: true,
      })),
    db.prepare(
      `INSERT INTO platform_node_skeleton
         (node_ref, state, display_name, provider_ref, region_ref,
          country_code, monthly_quota_bytes, render_priority,
          auto_issuance, alias_until, adopted, created_by,
          created_at, updated_at)
       VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).bind(input.nodeRef, input.displayName, input.providerRef,
      input.regionRef, input.countryCode, input.monthlyQuotaBytes,
      input.renderPriority, input.autoIssuance ? 1 : 0,
      input.aliasUntil, actorRef, at, at),
    ...channelInsertStatements(db, env, input.nodeRef, input.channels, at),
    install.statement,
    db.prepare(
      `INSERT INTO platform_node_backfill_jobs
         (id, node_ref, state, total, done, failed, created_by,
          created_at, updated_at)
       VALUES (?, ?, 'pending', ?, 0, 0, ?, ?, ?)`,
    ).bind(jobId, input.nodeRef, total, actorRef, at, at),
    auditStatement(db, {
      nodeRef: input.nodeRef, actorRef, action: "node.registered",
      detail: {
        channels: channelRefs, autoIssuance: input.autoIssuance,
        backfillJobId: jobId, backfillTotal: total,
      }, at,
    }),
  ]);
  return {
    nodeRef: input.nodeRef,
    state: "pending",
    channels: channelRefs,
    installToken: install.token,
    installTokenExpiresAt: install.expiresAt,
    backfillJobId: jobId,
    backfillTotal: total,
  };
}

// Adopt an existing registry node (JP today, BWH rows) into the
// skeleton without touching its registry status/channels/
// autoIssuance: the skeleton row starts syncing, channel configs are
// captured into D1, and an install token lets the running agent
// enroll for a D1 token + per-node protector key. Rendering keeps
// using the secret entry until the node first reaches ready
// (render_authoritative), so adoption cannot interrupt service.
// No backfill job is created: existing carriers already hold this
// node's material (that was the JP one-shot backfill); Admin can
// still create a job explicitly, it will converge to done.
export async function adoptNode({ db, env, actorRef, nodeRef, body, now }) {
  requireRef(nodeRef);
  const at = iso(now);
  const registry = await db.prepare(
    "SELECT * FROM platform_edge_registered_nodes WHERE node_ref = ?",
  ).bind(nodeRef).first();
  if (!registry) fail(404, "node_not_found");
  if (await skeletonRow(db, nodeRef)) fail(409, "node_already_registered");
  let registryChannels = [];
  try {
    registryChannels = JSON.parse(registry.channel_refs_json || "[]");
  } catch { registryChannels = []; }
  let metadata = {};
  try { metadata = JSON.parse(registry.metadata_json || "{}"); } catch { metadata = {}; }
  const input = validateRegisterInput({
    ...body,
    nodeRef,
    displayName: body?.displayName ?? metadata.displayName ?? nodeRef,
    providerRef: body?.providerRef ?? registry.provider_ref,
    regionRef: body?.regionRef ?? registry.region_ref,
    autoIssuance: metadata.autoIssuance === true,
  });
  const channelRefs = input.channels.map((channel) => channel.channelRef);
  const registrySet = new Set(registryChannels);
  if (channelRefs.length !== registrySet.size
      || channelRefs.some((ref) => !registrySet.has(ref))) {
    fail(400, "node_channel_mismatch");
  }
  await assertChannelsFree(db, nodeRef, input.channels);
  const install = await issueInstallTokenStatement(db, nodeRef, actorRef, at);
  await db.batch([
    db.prepare(
      `INSERT INTO platform_node_skeleton
         (node_ref, state, display_name, provider_ref, region_ref,
          country_code, monthly_quota_bytes, render_priority,
          auto_issuance, alias_until, adopted, created_by,
          created_at, updated_at)
       VALUES (?, 'syncing', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    ).bind(nodeRef, input.displayName, input.providerRef,
      input.regionRef, input.countryCode, input.monthlyQuotaBytes,
      input.renderPriority, input.autoIssuance ? 1 : 0,
      input.aliasUntil, actorRef, at, at),
    ...channelInsertStatements(db, env, nodeRef, input.channels, at),
    install.statement,
    auditStatement(db, {
      nodeRef, actorRef, action: "node.adopted",
      detail: { channels: channelRefs, registryStatus: registry.status },
      at,
    }),
  ]);
  return {
    nodeRef,
    state: "syncing",
    channels: channelRefs,
    installToken: install.token,
    installTokenExpiresAt: install.expiresAt,
  };
}

// Re-issue an install token (previous unconsumed tokens stay valid
// until their own expiry; each is single-use). Admin-only surface.
export async function reissueInstallToken({ db, actorRef, nodeRef, now }) {
  requireRef(nodeRef);
  const at = iso(now);
  const row = await skeletonRow(db, nodeRef);
  if (!row) fail(404, "node_not_found");
  if (row.state === "retired") fail(409, "node_retired");
  if (row.state === "disabled") fail(409, "node_disabled");
  const claim = claimAudit(db, {
    nodeRef, actorRef, action: "node.install_token_issued",
    detail: {
      expiresAt: new Date(Date.parse(at) + INSTALL_TOKEN_TTL_MS)
        .toISOString(),
    }, at,
  });
  const install = await issueInstallTokenStatement(
    db, nodeRef, actorRef, at, claim.guard);
  const results = await db.batch([claim.statement, install.statement]);
  if ((results[0]?.meta?.changes ?? 0) !== 1) {
    fail(409, "node_state_conflict");
  }
  return {
    nodeRef,
    installToken: install.token,
    installTokenExpiresAt: install.expiresAt,
  };
}

// ---- enrollment / tokens / protector keys ----------------------------

async function issueApiTokenStatements(db, nodeRef, actorRef, scopes, at,
  guard = null) {
  const token = `napi_${randomBase64Url(32)}`;
  const tokenId = newId("napi");
  const tokenHash = await sha256Hex(token);
  return {
    token,
    tokenId,
    statement: guard
      ? db.prepare(
        `INSERT INTO platform_node_api_tokens
           (id, node_ref, token_hash, scopes_json, created_by, created_at)
         SELECT ?, ?, ?, ?, ?, ? WHERE ${guard.sql}`,
      ).bind(tokenId, nodeRef, tokenHash, JSON.stringify(scopes),
        actorRef, at, ...guard.binds)
      : db.prepare(
        `INSERT INTO platform_node_api_tokens
           (id, node_ref, token_hash, scopes_json, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(tokenId, nodeRef, tokenHash, JSON.stringify(scopes),
        actorRef, at),
  };
}

// Issue a fresh protector key. The previous active key does NOT die
// instantly: it moves to status='overlap' for
// PROTECTOR_ROTATION_GRACE_MS, during which material sync declaring
// the old key id still re-encrypts to the old key, so the agent env
// swap (Admin rotate -> update node env -> restart sync) has a real
// overlap window instead of a fail-closed gap. After the window the
// old key id is refused (nodeProtectorForSync). `guard` (EXISTS
// subquery + binds) makes every statement conditional for the
// enroll claim pattern below.
function issueProtectorKeyStatements(db, env, nodeRef, at, guard = null) {
  const protector = requireProtector(env);
  const key = randomHex(32);
  const keyId = newId("nprot");
  const overlapExpiresAt = new Date(
    Date.parse(at) + PROTECTOR_ROTATION_GRACE_MS).toISOString();
  const guardSql = guard ? ` AND ${guard.sql}` : "";
  const guardBinds = guard?.binds ?? [];
  return {
    key,
    keyId,
    overlapExpiresAt,
    statements: [
      db.prepare(
        `UPDATE platform_node_protector_keys
            SET status = 'overlap', expires_at = ?
          WHERE node_ref = ? AND status = 'active'${guardSql}`,
      ).bind(overlapExpiresAt, nodeRef, ...guardBinds),
      guard
        ? db.prepare(
          `INSERT INTO platform_node_protector_keys
             (id, node_ref, wrapped_key, status, created_at)
           SELECT ?, ?, ?, 'active', ? WHERE ${guard.sql}`,
        ).bind(keyId, nodeRef, protector.protect(key), at, ...guardBinds)
        : db.prepare(
          `INSERT INTO platform_node_protector_keys
             (id, node_ref, wrapped_key, status, created_at)
           VALUES (?, ?, ?, 'active', ?)`,
        ).bind(keyId, nodeRef, protector.protect(key), at),
    ],
  };
}

// Redeem a one-time install token and issue the node's API token +
// per-node protector key, plaintext returned exactly once.
//
// Verify-before-consume: every check that can fail (token shape /
// expiry / already consumed, node disabled or retired, channels
// present, master protector available, credential material
// pre-generated and pre-wrapped) runs BEFORE the token is consumed,
// so a refused enroll never burns the one-time token -- fix the
// cause (enable the node, restore the secret) and the same token
// still redeems. Consumption itself is a single atomic batch using
// the audit row as the claim: the guarded audit insert lands only
// while the token is unconsumed and the node enrollable, and every
// other statement (consume, old-token overlap, new credentials,
// skeleton update) is guarded on that unique audit id. A concurrent
// second redeem therefore no-ops end to end and fails on the CAS
// check; exactly one enroll can win.
//
// Re-enroll (Admin re-issued an install token for a live node): the
// previous API tokens move into the standard rotation overlap
// (expires_at = now + grace) instead of staying immortal or dying
// instantly, and the previous protector key enters its overlap
// window -- the running sync/metering units keep working until
// their next run picks up the new env file.
export async function enrollNode({ db, env, installToken, versions, now }) {
  if (typeof installToken !== "string"
      || !/^ninst_[A-Za-z0-9_-]{16,128}$/.test(installToken)) {
    fail(401, "node_install_token_invalid");
  }
  const at = iso(now);
  const tokenHash = await sha256Hex(installToken);
  const row = await db.prepare(
    `SELECT t.id, t.node_ref, t.expires_at, t.consumed_at, s.state
       FROM platform_node_install_tokens t
       JOIN platform_node_skeleton s ON s.node_ref = t.node_ref
      WHERE t.token_hash = ?`,
  ).bind(tokenHash).first();
  if (!row || row.consumed_at
      || Date.parse(row.expires_at) <= Date.parse(at)) {
    fail(401, "node_install_token_invalid");
  }
  if (row.state === "retired") fail(409, "node_retired");
  if (row.state === "disabled") fail(409, "node_disabled");
  const channels = await channelRows(db, row.node_ref);
  if (channels.length === 0) fail(409, "node_has_no_channels");
  // Pre-generate + pre-wrap everything before consuming (throws
  // here leave the install token untouched).
  requireProtector(env);
  const claimAuditId = newId("naudit");
  const guard = {
    sql: "EXISTS(SELECT 1 FROM platform_node_audit_log WHERE id = ?)",
    binds: [claimAuditId],
  };
  const api = await issueApiTokenStatements(
    db, row.node_ref, "node:enroll", [...NODE_TOKEN_SCOPES], at, guard);
  const protectorKey = issueProtectorKeyStatements(
    db, env, row.node_ref, at, guard);
  const versionSets = versionColumnSets(versions);
  const overlapExpiresAt = new Date(
    Date.parse(at) + TOKEN_ROTATION_GRACE_MS).toISOString();
  const results = await db.batch([
    guardedAuditStatement(db, {
      id: claimAuditId,
      nodeRef: row.node_ref, actorRef: "node:enroll",
      action: "node.enrolled",
      detail: {
        installTokenId: row.id, tokenId: api.tokenId,
        protectorKeyId: protectorKey.keyId,
        previousTokensExpireAt: overlapExpiresAt,
      },
      at,
      guardSql: `EXISTS(SELECT 1 FROM platform_node_install_tokens t
        JOIN platform_node_skeleton s ON s.node_ref = t.node_ref
        WHERE t.id = ? AND t.consumed_at IS NULL AND t.expires_at > ?
          AND s.state NOT IN ('disabled', 'retired'))`,
      guardBinds: [row.id, at],
    }),
    db.prepare(
      `UPDATE platform_node_install_tokens SET consumed_at = ?
        WHERE id = ? AND consumed_at IS NULL AND expires_at > ?
          AND ${guard.sql}`,
    ).bind(at, row.id, at, ...guard.binds),
    // Re-enroll overlap for the previous API tokens.
    db.prepare(
      `UPDATE platform_node_api_tokens SET expires_at = ?
        WHERE node_ref = ? AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?) AND ${guard.sql}`,
    ).bind(overlapExpiresAt, row.node_ref, overlapExpiresAt,
      ...guard.binds),
    api.statement,
    ...protectorKey.statements,
    db.prepare(
      `UPDATE platform_node_skeleton
          SET state = CASE WHEN state = 'pending' THEN 'syncing'
                           ELSE state END,
              enrolled_at = COALESCE(enrolled_at, ?),
              heartbeat_at = ?${versionSets.sql}, updated_at = ?
        WHERE node_ref = ? AND state NOT IN ('disabled', 'retired')
          AND ${guard.sql}`,
    ).bind(at, at, ...versionSets.binds, at, row.node_ref,
      ...guard.binds),
  ]);
  if ((results[1]?.meta?.changes ?? 0) !== 1) {
    // Lost a concurrent redeem, or the node was disabled/retired
    // between the pre-check and the batch. Token state decides the
    // error; nothing was issued either way.
    const current = await skeletonRow(db, row.node_ref);
    if (current?.state === "disabled") fail(409, "node_disabled");
    if (current?.state === "retired") fail(409, "node_retired");
    fail(401, "node_install_token_invalid");
  }
  return {
    nodeRef: row.node_ref,
    apiToken: api.token,
    apiTokenId: api.tokenId,
    scopes: [...NODE_TOKEN_SCOPES],
    protectorKey: protectorKey.key,
    protectorKeyId: protectorKey.keyId,
    previousTokensExpireAt: overlapExpiresAt,
    channels: channels.map((channel) => channel.channel_ref),
    // Protocol detail so the agent can order the positional
    // hy2,tuic,vless channel lists sync/metering expect (priority
    // order is render order, not protocol order).
    channelDetails: channels.map((channel) => ({
      channelRef: channel.channel_ref,
      protocol: channel.protocol,
      priority: channel.priority,
    })),
  };
}

function versionColumnSets(versions) {
  const sets = [];
  const binds = [];
  if (versions && typeof versions === "object" && !Array.isArray(versions)) {
    for (const component of VERSION_COMPONENTS) {
      const value = versions[component];
      if (typeof value === "string" && value.length > 0
          && value.length <= 64 && !/[\u0000-\u001f\u007f]/.test(value)) {
        sets.push(`, ${component}_version = ?`);
        binds.push(value);
      }
    }
  }
  return { sql: sets.join(""), binds };
}

// Resolve a D1-issued node API token. Returns the same shape as
// internal-node-auth ({kind:"node", nodeRef, channels:Set}) plus
// scopes/tokenId/source, or null. Revoked/expired tokens and tokens
// of retired nodes fail closed. Hash lookup only; the presented
// token is never stored or logged.
export async function resolveNodeApiToken(request, env) {
  const header = request.headers.get("authorization");
  const match = typeof header === "string"
    ? /^Bearer ([^\s]+)$/.exec(header) : null;
  if (!match || !match[1].startsWith("napi_") || !env?.CONTROL_DB) {
    return null;
  }
  const tokenHash = await sha256Hex(match[1]);
  let row;
  try {
    row = await env.CONTROL_DB.prepare(
      `SELECT t.id, t.node_ref, t.scopes_json, t.expires_at,
              t.revoked_at, t.last_used_at, s.state
         FROM platform_node_api_tokens t
         JOIN platform_node_skeleton s ON s.node_ref = t.node_ref
        WHERE t.token_hash = ?`,
    ).bind(tokenHash).first();
  } catch {
    return null;
  }
  if (!row || row.revoked_at || row.state === "retired") return null;
  const nowMs = Date.now();
  if (row.expires_at && Date.parse(row.expires_at) <= nowMs) return null;
  let scopes = [];
  try { scopes = JSON.parse(row.scopes_json || "[]"); } catch { scopes = []; }
  scopes = Array.isArray(scopes)
    ? scopes.filter((scope) => NODE_TOKEN_SCOPES.includes(scope)) : [];
  if (scopes.length === 0) return null;
  let channels;
  try {
    channels = await channelRows(env.CONTROL_DB, row.node_ref);
  } catch {
    return null;
  }
  // Best-effort last-used touch, throttled (touchTenant precedent:
  // metadata write never breaks the request, never fenced).
  const lastUsedMs = msOf(row.last_used_at);
  if (lastUsedMs === null || nowMs - lastUsedMs > 5 * 60_000) {
    try {
      await env.CONTROL_DB.prepare(
        "UPDATE platform_node_api_tokens SET last_used_at = ? WHERE id = ?",
      ).bind(new Date(nowMs).toISOString(), row.id).run();
    } catch { /* ignore */ }
  }
  return {
    kind: "node",
    source: "d1",
    nodeRef: row.node_ref,
    tokenId: row.id,
    channels: new Set(channels.map((channel) => channel.channel_ref)),
    scopes: new Set(scopes),
  };
}

export function internalAuthHasScope(auth, scope) {
  if (!auth) return false;
  if (auth.kind === "global") return true;
  return auth.scopes instanceof Set && auth.scopes.has(scope);
}

// Rotate the API token: new token issued (plaintext once, to Admin),
// every previous live token gets expires_at = now + grace so the
// agent can swap env without downtime (dual-key overlap). Revoking
// is the immediate kill switch for a leaked token.
export async function rotateApiToken({ db, actorRef, nodeRef, body, now }) {
  requireRef(nodeRef);
  const at = iso(now);
  const row = await skeletonRow(db, nodeRef);
  if (!row) fail(404, "node_not_found");
  if (row.state === "retired") fail(409, "node_retired");
  const scopes = validateScopes(body?.scopes);
  const graceMs = body?.graceMs === undefined
    ? TOKEN_ROTATION_GRACE_MS : body.graceMs;
  if (!Number.isSafeInteger(graceMs) || graceMs < 0
      || graceMs > 7 * 24 * 3600_000) fail(400, "invalid_node");
  const overlapExpiresAt = new Date(Date.parse(at) + graceMs).toISOString();
  const claim = claimAudit(db, {
    nodeRef, actorRef, action: "node.token_rotated",
    detail: { scopes, overlapExpiresAt }, at,
    forbidStates: ["retired"],
  });
  const api = await issueApiTokenStatements(
    db, nodeRef, actorRef, scopes, at, claim.guard);
  const results = await db.batch([
    claim.statement,
    db.prepare(
      `UPDATE platform_node_api_tokens SET expires_at = ?
        WHERE node_ref = ? AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?)
          AND ${claim.guard.sql}`,
    ).bind(overlapExpiresAt, nodeRef, overlapExpiresAt,
      ...claim.guard.binds),
    api.statement,
  ]);
  if ((results[0]?.meta?.changes ?? 0) !== 1) {
    fail(409, "node_state_conflict");
  }
  return {
    nodeRef, apiToken: api.token, apiTokenId: api.tokenId, scopes,
    previousTokensExpireAt: overlapExpiresAt,
  };
}

export async function revokeApiToken({ db, actorRef, nodeRef, tokenId, now }) {
  requireRef(nodeRef);
  requireRef(tokenId, "invalid_node_token");
  const at = iso(now);
  // Guarded audit first (pre-state: token live), CAS revoke last:
  // a concurrent revoke makes this batch a no-op -- no duplicate
  // false audit row for a revocation that did not happen here.
  const results = await db.batch([
    guardedAuditStatement(db, {
      nodeRef, actorRef, action: "node.token_revoked",
      detail: { tokenId }, at,
      guardSql: `EXISTS(SELECT 1 FROM platform_node_api_tokens
        WHERE id = ? AND node_ref = ? AND revoked_at IS NULL)`,
      guardBinds: [tokenId, nodeRef],
    }),
    db.prepare(
      `UPDATE platform_node_api_tokens SET revoked_at = ?
        WHERE id = ? AND node_ref = ? AND revoked_at IS NULL`,
    ).bind(at, tokenId, nodeRef),
  ]);
  if ((results[1]?.meta?.changes ?? 0) !== 1) {
    fail(404, "node_token_not_found");
  }
  return { nodeRef, tokenId, revoked: true };
}

// Rotate the per-node protector key. Plaintext returned once to
// Admin for the agent env swap. The previous key enters the overlap
// window (status='overlap', PROTECTOR_ROTATION_GRACE_MS): material
// sync declaring the old key id keeps working until the window
// closes, so rotation no longer needs a perfectly timed env swap;
// after the window a stale key id fails closed. The node config
// pull exposes the active key id so the agent can see a rotation is
// pending before the window closes.
export async function rotateProtectorKey({ db, env, actorRef, nodeRef, now }) {
  requireRef(nodeRef);
  const at = iso(now);
  const row = await skeletonRow(db, nodeRef);
  if (!row) fail(404, "node_not_found");
  if (row.state === "retired") fail(409, "node_retired");
  const claim = claimAudit(db, {
    nodeRef, actorRef, action: "node.protector_rotated",
    detail: {
      previousKeyOverlapExpiresAt: new Date(
        Date.parse(at) + PROTECTOR_ROTATION_GRACE_MS).toISOString(),
    }, at, forbidStates: ["retired"],
  });
  const protectorKey = issueProtectorKeyStatements(
    db, env, nodeRef, at, claim.guard);
  const results = await db.batch([
    claim.statement, ...protectorKey.statements,
  ]);
  if ((results[0]?.meta?.changes ?? 0) !== 1) {
    fail(409, "node_state_conflict");
  }
  return {
    nodeRef,
    protectorKey: protectorKey.key,
    protectorKeyId: protectorKey.keyId,
    previousKeyOverlapExpiresAt: protectorKey.overlapExpiresAt,
  };
}

// Unwrap the node's active protector key for in-transit material
// re-encryption. Returns { keyId, protector } or null when the node
// has no active key / the blob does not unwrap (fail closed).
export async function activeNodeProtector(db, env, nodeRef) {
  const master = protectorFromEnv(env);
  if (!master) return null;
  let row;
  try {
    row = await db.prepare(
      `SELECT id, wrapped_key FROM platform_node_protector_keys
        WHERE node_ref = ? AND status = 'active'
        ORDER BY created_at DESC, id DESC LIMIT 1`,
    ).bind(nodeRef).first();
  } catch {
    return null;
  }
  if (!row) return null;
  const key = master.unprotect(row.wrapped_key);
  if (!key) return null;
  try {
    return {
      keyId: row.id,
      protector: createPortalTotpSecretProtector({ key }),
    };
  } catch {
    return null;
  }
}

// Protector for a material sync declaring `declaredKeyId`: the
// active key, or the previous key while its rotation overlap window
// is still open. Anything else (unknown id, retired key, expired
// overlap) returns null and the sync fails closed.
export async function nodeProtectorForSync(db, env, nodeRef, declaredKeyId, now) {
  const master = protectorFromEnv(env);
  if (!master || typeof declaredKeyId !== "string" || !declaredKeyId) {
    return null;
  }
  const at = iso(now);
  let row;
  try {
    row = await db.prepare(
      `SELECT id, wrapped_key, status, expires_at
         FROM platform_node_protector_keys
        WHERE node_ref = ? AND id = ?
          AND (status = 'active'
               OR (status = 'overlap' AND expires_at > ?))`,
    ).bind(nodeRef, declaredKeyId, at).first();
  } catch {
    return null;
  }
  if (!row) return null;
  const key = master.unprotect(row.wrapped_key);
  if (!key) return null;
  try {
    return {
      keyId: row.id,
      status: row.status,
      overlapExpiresAt: row.status === "overlap" ? row.expires_at : null,
      protector: createPortalTotpSecretProtector({ key }),
    };
  } catch {
    return null;
  }
}

// Active protector key id (+ overlap deadline of the previous key)
// for the node config pull: lets the agent/Admin see a pending
// rotation without exposing key material.
export async function nodeProtectorKeyStatus(db, nodeRef, now) {
  const at = iso(now);
  try {
    const { results } = await db.prepare(
      `SELECT id, status, expires_at FROM platform_node_protector_keys
        WHERE node_ref = ?
          AND (status = 'active'
               OR (status = 'overlap' AND expires_at > ?))
        ORDER BY created_at DESC, id DESC`,
    ).bind(nodeRef, at).all();
    const rows = results ?? [];
    const active = rows.find((row) => row.status === "active");
    const overlap = rows.find((row) => row.status === "overlap");
    return {
      activeProtectorKeyId: active?.id ?? null,
      previousProtectorKeyId: overlap?.id ?? null,
      previousProtectorOverlapExpiresAt: overlap?.expires_at ?? null,
    };
  } catch {
    return {
      activeProtectorKeyId: null,
      previousProtectorKeyId: null,
      previousProtectorOverlapExpiresAt: null,
    };
  }
}

// ---- state machine ----------------------------------------------------

// Latest backfill job gate for ready promotion: the newest job must
// be done, or there is no job at all (adopted legacy nodes create
// none -- their carriers already hold material). A pending/running/
// failed latest job blocks promotion even when receipts are
// complete, so a node never renders before its stock carriers have
// material for its channels.
const BACKFILL_GATE_SQL = `NOT EXISTS(
  SELECT 1 FROM platform_node_backfill_jobs
   WHERE node_ref = ?
     AND id = (SELECT id FROM platform_node_backfill_jobs
                WHERE node_ref = ?
                ORDER BY created_at DESC, id DESC LIMIT 1)
     AND state <> 'done')`;

async function latestBackfillJob(db, nodeRef) {
  return await db.prepare(
    `SELECT id, state, total, done, failed
       FROM platform_node_backfill_jobs
      WHERE node_ref = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
  ).bind(nodeRef).first() ?? null;
}

// Admin enable/disable/retire. Disable = stop distribution:
// skeleton disabled + registry disabled + registry autoIssuance
// cleared (no rendering -- mergeOwnedServers removes the channels
// unconditionally, secret entry included, even for an adopted node
// that never reached ready; no new issuance; existing connections
// and material untouched). Retire is terminal and revokes every
// token. Enable returns to syncing; fresh receipts (plus the
// backfill gate) promote it back to ready and only then does
// registry autoIssuance return.
//
// Alias semantics (BWH vless alias row, old gift cards claimable
// until 2027-03-17): while alias_until is in the future BOTH retire
// and disable are refused (409 node_alias_protected). Disable is a
// distribution stop, and stopping distribution of the alias channel
// before the claim window closes would break those gift cards
// exactly like retiring it; there is no "soft disable" that keeps
// rendering, because a disabled node must not render. After
// alias_until passes, disable/retire proceed normally and the
// channel leaves rendering unconditionally.
export async function transitionNodeState({
  db, actorRef, nodeRef, action, now,
}) {
  requireRef(nodeRef);
  const transition = ADMIN_STATE_TRANSITIONS[action];
  if (!transition) fail(400, "invalid_node_action");
  const at = iso(now);
  const row = await skeletonRow(db, nodeRef);
  if (!row) fail(404, "node_not_found");
  if (!transition.from.includes(row.state)) {
    fail(409, "node_state_conflict");
  }
  if ((action === "retire" || action === "disable") && row.alias_until
      && Date.parse(row.alias_until) > Date.parse(at)) {
    fail(409, "node_alias_protected");
  }
  // Guarded side effects first (pre-state guard), CAS update last:
  // a concurrent transition wins and this batch no-ops instead of
  // flipping the registry / writing a false audit for a transition
  // that never happened.
  const guard = {
    sql: `EXISTS(SELECT 1 FROM platform_node_skeleton
            WHERE node_ref = ? AND state = ?)`,
    binds: [nodeRef, row.state],
  };
  const statements = [
    guardedAuditStatement(db, {
      nodeRef, actorRef,
      action: { enable: "node.enabled", disable: "node.disabled",
        retire: "node.retired" }[action],
      detail: { from: row.state, to: transition.to }, at,
      guardSql: guard.sql, guardBinds: guard.binds,
    }),
    db.prepare(
      `UPDATE platform_edge_registered_nodes
          SET status = ?, updated_at = ?
        WHERE node_ref = ? AND ${guard.sql}`,
    ).bind(registryStatusForState(transition.to), at, nodeRef,
      ...guard.binds),
  ];
  if (action === "disable" || action === "retire"
      || action === "enable") {
    // autoIssuance follows readiness: any Admin transition away
    // from (or not yet back to) ready clears the registry flag.
    statements.push(registryAutoIssuanceStatement(
      db, nodeRef, false, at, guard));
  }
  if (action === "retire") {
    statements.push(db.prepare(
      `UPDATE platform_node_api_tokens SET revoked_at = ?
        WHERE node_ref = ? AND revoked_at IS NULL AND ${guard.sql}`,
    ).bind(at, nodeRef, ...guard.binds));
    statements.push(db.prepare(
      `UPDATE platform_node_install_tokens SET consumed_at = ?
        WHERE node_ref = ? AND consumed_at IS NULL AND ${guard.sql}`,
    ).bind(at, nodeRef, ...guard.binds));
    statements.push(db.prepare(
      `UPDATE platform_ops_alerts
          SET state = 'resolved', resolved_at = ?
        WHERE node_ref = ? AND kind = 'node_degraded'
          AND state IN ('firing', 'acked') AND ${guard.sql}`,
    ).bind(at, nodeRef, ...guard.binds));
  }
  statements.push(db.prepare(
    `UPDATE platform_node_skeleton
        SET state = ?, degraded_since = NULL, updated_at = ?
      WHERE node_ref = ? AND state = ?`,
  ).bind(transition.to, at, nodeRef, row.state));
  const results = await db.batch(statements);
  if ((results.at(-1)?.meta?.changes ?? 0) !== 1) {
    fail(409, "node_state_conflict");
  }
  return { nodeRef, state: transition.to, previousState: row.state };
}

// Record an agent receipt and recompute readiness. Kinds:
// listener/sync/metering feed the readiness gate, heartbeat is
// liveness, version carries component versions. Promotion to ready
// requires BOTH a complete fresh receipt set AND the backfill gate
// (latest job done, or no job -- adopted legacy). First ready flips
// render_authoritative and registry autoIssuance, and resolves any
// firing degraded alert.
//
// Race shape: the receipt insert and the skeleton update are
// conditional on the node still accepting receipts at batch time
// (state not disabled/retired), and the promote side effects
// (alert resolve, autoIssuance, audit) are guarded on the exact
// pre-state + backfill gate and ordered before the CAS update. A
// node disabled concurrently therefore records nothing and can
// never heartbeat itself back into rendering; a concurrent promote
// makes this batch's side effects no-op instead of double-auditing.
export async function recordNodeReceipt({
  db, nodeRef, kind, ok, detail, versions, now,
}) {
  requireRef(nodeRef);
  if (!["listener", "sync", "metering", "version", "heartbeat"]
    .includes(kind)) fail(400, "invalid_node_receipt");
  if (typeof ok !== "boolean") fail(400, "invalid_node_receipt");
  const at = iso(now);
  const nowMs = Date.parse(at);
  const row = await skeletonRow(db, nodeRef);
  if (!row) fail(404, "node_not_found");
  if (row.state === "disabled" || row.state === "retired") {
    fail(409, "node_not_accepting_receipts");
  }
  const safeDetail = {};
  if (detail && typeof detail === "object" && !Array.isArray(detail)) {
    for (const [key, value] of Object.entries(detail).slice(0, 16)) {
      if (/^[A-Za-z0-9._:-]{1,64}$/.test(key)
          && (typeof value === "number" || typeof value === "boolean"
            || (typeof value === "string" && value.length <= 128))) {
        safeDetail[key] = value;
      }
    }
  }
  const column = {
    listener: "listener_receipt_at",
    sync: "sync_receipt_at",
    metering: "metering_receipt_at",
  }[kind];
  const projected = { ...row };
  if (ok && column) projected[column] = at;
  if (ok) projected.heartbeat_at = at;
  const complete = receiptsComplete(projected, nowMs);
  const job = await latestBackfillJob(db, nodeRef);
  const backfillGateOpen = !job || job.state === "done";
  const promote = complete && backfillGateOpen
    && (row.state === "syncing" || row.state === "degraded"
      || row.state === "pending");
  const versionSets = versionColumnSets(versions);
  const accepting = `EXISTS(SELECT 1 FROM platform_node_skeleton
    WHERE node_ref = ? AND state NOT IN ('disabled', 'retired'))`;
  const statements = [];
  if (promote) {
    const guard = {
      sql: `EXISTS(SELECT 1 FROM platform_node_skeleton
              WHERE node_ref = ? AND state = ?)
            AND ${BACKFILL_GATE_SQL}`,
      binds: [nodeRef, row.state, nodeRef, nodeRef],
    };
    statements.push(guardedAuditStatement(db, {
      nodeRef, actorRef: "system", action: "node.ready",
      detail: { from: row.state }, at,
      guardSql: guard.sql, guardBinds: guard.binds,
    }));
    statements.push(db.prepare(
      `UPDATE platform_ops_alerts
          SET state = 'resolved', resolved_at = ?
        WHERE node_ref = ? AND kind = 'node_degraded'
          AND state IN ('firing', 'acked') AND ${guard.sql}`,
    ).bind(at, nodeRef, ...guard.binds));
    if (row.auto_issuance === 1) {
      statements.push(registryAutoIssuanceStatement(
        db, nodeRef, true, at, guard));
    }
  }
  statements.push(db.prepare(
    `INSERT INTO platform_node_receipts
       (id, node_ref, kind, ok, detail_json, reported_at, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${accepting}`,
  ).bind(newId("nrcpt"), nodeRef, kind, ok ? 1 : 0,
    JSON.stringify(safeDetail), at, at, nodeRef));
  statements.push(db.prepare(
    `UPDATE platform_node_skeleton
        SET heartbeat_at = CASE WHEN ? = 1 THEN ? ELSE heartbeat_at END
            ${ok && column ? `, ${column} = ?` : ""}
            ${promote
              ? `, state = CASE WHEN state = ? THEN 'ready' ELSE state END,
                  render_authoritative = CASE WHEN state = ?
                    THEN 1 ELSE render_authoritative END,
                  degraded_since = CASE WHEN state = ?
                    THEN NULL ELSE degraded_since END` : ""}
            ${versionSets.sql}, updated_at = ?
      WHERE node_ref = ? AND state NOT IN ('disabled', 'retired')`,
  ).bind(ok ? 1 : 0, at,
    ...(ok && column ? [at] : []),
    ...(promote ? [row.state, row.state, row.state] : []),
    ...versionSets.binds, at, nodeRef));
  const results = await db.batch(statements);
  if ((results.at(-1)?.meta?.changes ?? 0) !== 1) {
    fail(409, "node_not_accepting_receipts");
  }
  const current = await skeletonRow(db, nodeRef);
  return {
    nodeRef,
    state: current?.state ?? row.state,
    receiptsComplete: complete,
    backfillGateOpen,
    backfill: job ? { jobId: job.id, state: job.state } : null,
  };
}

// Degraded evaluator (scheduled tick + Admin health read path):
// ready nodes whose heartbeat is stale > 15 min flip to degraded
// (rendering drops them via mergeOwnedServers), registry
// autoIssuance clears, an audit row and an ops-outbox alert (kind
// node_degraded, deduped by alert_key) are written. Delivery
// follows the existing ops-alert channel config; default is
// outbox-only, nothing sent -- the render flip runbook requires a
// delivery proof before NODE_RENDER_FROM_D1_ENABLED is flipped.
//
// Race shape: alert/audit/autoIssuance side effects are guarded on
// (state='ready' AND heartbeat still stale) at batch time and the
// CAS update re-checks both, so a heartbeat landing between the
// scan and the batch keeps the node ready with zero side effects.
// Receipt rows older than RECEIPT_RETENTION_MS are pruned on the
// same tick (the skeleton row caches the latest timestamps, so
// pruning never affects readiness).
export async function evaluateDegradedNodes({ db, now, env = {}, fetchFn }) {
  const at = iso(now);
  const nowMs = Date.parse(at);
  const staleBefore = new Date(nowMs - HEARTBEAT_STALE_MS).toISOString();
  const { results } = await db.prepare(
    "SELECT * FROM platform_node_skeleton WHERE state = 'ready'",
  ).all();
  const degraded = (results ?? [])
    .filter((row) => heartbeatStale(row, nowMs));
  const flipped = [];
  // Deploy-order guard: pre-0040 the alert insert uses the old
  // shape so a missing severity/subject_ref column can never roll
  // back the degraded flip batch. Hard order remains: bookmark +
  // apply 0040 -> deploy Worker -> open the ops-alert switch.
  const phase1Alerts = await hasOpsAlertPhase1Columns(db);
  for (const row of degraded) {
    const stalePredicate = `(COALESCE(heartbeat_at, metering_receipt_at)
        IS NULL
      OR COALESCE(heartbeat_at, metering_receipt_at) < ?)`;
    const alertPayload = JSON.stringify({
      heartbeatAt: row.heartbeat_at ?? null,
      staleThresholdMinutes: HEARTBEAT_STALE_MS / 60000,
    });
    const alertInsert = phase1Alerts
      ? db.prepare(
        `INSERT INTO platform_ops_alerts
           (id, alert_key, kind, node_ref, subject_ref, severity,
            state, first_fired_at, delivery_state, payload_json)
         SELECT ?, ?, 'node_degraded', ?, ?, 'P1', 'firing', ?,
                'pending', ?
          WHERE EXISTS(SELECT 1 FROM platform_node_skeleton
                        WHERE node_ref = ? AND state = 'ready'
                          AND ${stalePredicate})
         ON CONFLICT(alert_key) WHERE state IN ('firing', 'acked')
           DO NOTHING`,
      ).bind(newId("alert"), `node_degraded:${row.node_ref}`,
        row.node_ref, row.node_ref, at, alertPayload,
        row.node_ref, staleBefore)
      : db.prepare(
        `INSERT INTO platform_ops_alerts
           (id, alert_key, kind, node_ref, state, first_fired_at,
            delivery_state, payload_json)
         SELECT ?, ?, 'node_degraded', ?, 'firing', ?, 'disabled', ?
          WHERE EXISTS(SELECT 1 FROM platform_node_skeleton
                        WHERE node_ref = ? AND state = 'ready'
                          AND ${stalePredicate})
         ON CONFLICT(alert_key) WHERE state = 'firing' DO NOTHING`,
      ).bind(newId("alert"), `node_degraded:${row.node_ref}`,
        row.node_ref, at, alertPayload, row.node_ref, staleBefore);
    const results2 = await db.batch([
      alertInsert,
      guardedAuditStatement(db, {
        nodeRef: row.node_ref, actorRef: "system",
        action: "node.degraded",
        detail: { heartbeatAt: row.heartbeat_at ?? null }, at,
        guardSql: `EXISTS(SELECT 1 FROM platform_node_skeleton
                    WHERE node_ref = ? AND state = 'ready'
                      AND ${stalePredicate})`,
        guardBinds: [row.node_ref, staleBefore],
      }),
      ...(row.auto_issuance === 1
        ? [registryAutoIssuanceStatement(db, row.node_ref, false, at, {
          sql: `EXISTS(SELECT 1 FROM platform_node_skeleton
                  WHERE node_ref = ? AND state = 'ready'
                    AND ${stalePredicate})`,
          binds: [row.node_ref, staleBefore],
        })]
        : []),
      db.prepare(
        `UPDATE platform_node_skeleton
            SET state = 'degraded', degraded_since = ?, updated_at = ?
          WHERE node_ref = ? AND state = 'ready'
            AND ${stalePredicate}`,
      ).bind(at, at, row.node_ref, staleBefore),
    ]);
    if ((results2.at(-1)?.meta?.changes ?? 0) === 1) {
      flipped.push(row.node_ref);
    }
  }
  const pruneBefore = new Date(nowMs - RECEIPT_RETENTION_MS).toISOString();
  await db.batch([
    db.prepare(
      "DELETE FROM platform_node_receipts WHERE reported_at < ?",
    ).bind(pruneBefore),
  ]);
  // Alarm phase 1: degraded alerts are delivered (Telegram via the
  // existing OPS_ALERT_CHANNEL config; unconfigured = outbox only),
  // re-notified per severity, and recovery-noticed after promote.
  // Delivery failure must never fail the degraded flip itself.
  let delivery = null;
  try {
    delivery = await syncNodeDegradedAlerts({ db, env, now: at, fetchFn });
  } catch { delivery = { error: "degraded_delivery_failed" }; }
  return { degraded: flipped, delivery };
}

// ---- stock-carrier backfill -------------------------------------------

// Carrier definition identical to ops/jp-node/backfill-jp-materials
// .mjs: delivered/issued request, active entitlement not yet expired
// (queued not-yet-valid kept), active unexpired tenant.
const CARRIER_WHERE = `
  p.status IN ('delivered', 'issued')
  AND e.account_id = p.portal_user_ref
  AND e.status = 'active'
  AND e.valid_until > ?
  AND t.status = 'active'
  AND t.expires_at > ?`;

async function countCarriers(db, at) {
  const row = await db.prepare(
    `SELECT COUNT(*) AS total
       FROM platform_portal_access_requests p
       JOIN platform_entitlements e ON e.id = p.entitlement_ref
       JOIN subscription_tenants t ON t.id = p.tenant_id
      WHERE ${CARRIER_WHERE}`,
  ).bind(at, at).first();
  return Number(row?.total ?? 0);
}

export async function createBackfillJob({ db, actorRef, nodeRef, now }) {
  requireRef(nodeRef);
  const at = iso(now);
  const row = await skeletonRow(db, nodeRef);
  if (!row) fail(404, "node_not_found");
  if (row.state === "retired") fail(409, "node_retired");
  if (row.state === "disabled") fail(409, "node_disabled");
  const jobId = newId("nbackfill");
  const total = await countCarriers(db, at);
  const claim = claimAudit(db, {
    nodeRef, actorRef, action: "node.backfill_created",
    detail: { jobId, total }, at,
  });
  const results = await db.batch([
    claim.statement,
    db.prepare(
      `INSERT INTO platform_node_backfill_jobs
         (id, node_ref, state, total, done, failed, created_by,
          created_at, updated_at)
       SELECT ?, ?, 'pending', ?, 0, 0, ?, ?, ?
        WHERE ${claim.guard.sql}`,
    ).bind(jobId, nodeRef, total, actorRef, at, at,
      ...claim.guard.binds),
  ]);
  if ((results[0]?.meta?.changes ?? 0) !== 1) {
    fail(409, "node_state_conflict");
  }
  return { jobId, nodeRef, state: "pending", total, done: 0, failed: 0 };
}

function materialDigest(material) {
  return `sha256:${createHash("sha256").update(material.uuid)
    .update("\0").update(material.password).digest("hex")}`;
}
function randomMaterial() {
  // UUID variant nibble (8/9/a/b) from the same CSPRNG source as the
  // rest of the material (crypto.getRandomValues via randomHex).
  const variant = "89ab"[parseInt(randomHex(1), 16) & 0x03];
  const uuid = [
    randomHex(4), randomHex(2), `4${randomHex(2).slice(1)}`,
    `${variant}${randomHex(2).slice(1)}`,
    randomHex(6),
  ].join("-");
  return { uuid, password: randomBase64Url(24) };
}

// Run one chunk of a backfill job. Idempotent and convergent under
// partial failure, same semantics as the JP script: deterministic
// credential refs, orphan material digests pre-read and bound
// instead of re-minted, insert-or-ignore everywhere. Progress is
// persisted per chunk (done = carriers processed), so x/y is
// queryable mid-run and a crashed chunk simply re-runs.
//
// Concurrency + state gates:
// - disabled/retired nodes mint nothing: the claim, every mint
//   statement and the cursor advance all re-check skeleton state
//   at batch time, so disabling mid-chunk stops the chunk.
// - one runner at a time: a chunk first claims the job
//   (run_claim_id + lease, CAS on the cursor it read). A second
//   runner -- agent timer racing Admin, or two agent runs -- gets
//   409 node_backfill_in_progress instead of double-counting done
//   or regressing the cursor. A crashed runner's claim expires
//   after BACKFILL_CLAIM_LEASE_MS and the chunk re-runs from the
//   same cursor (minting is idempotent).
// - failed counting: after the mint batch, the chunk verifies how
//   many (carrier, channel) pairs actually hold material; the
//   shortfall (entitlement/request deleted mid-chunk, material
//   insert refused) accumulates into job.failed. A job that
//   finishes with failed > 0 lands in state 'failed' (not 'done'),
//   which also keeps the ready-promotion backfill gate closed
//   until a fresh job converges clean.
export async function runBackfillChunk({
  db, env, nodeRef, jobId, limit = 50, now,
}) {
  requireRef(nodeRef);
  const at = iso(now);
  const chunkLimit = Number.isSafeInteger(limit)
    ? Math.min(Math.max(limit, 1), 200) : 50;
  const skeleton = await skeletonRow(db, nodeRef);
  if (!skeleton) fail(404, "node_not_found");
  if (skeleton.state === "disabled" || skeleton.state === "retired") {
    fail(409, "node_not_accepting_backfill");
  }
  const job = jobId
    ? await db.prepare(
      "SELECT * FROM platform_node_backfill_jobs WHERE id = ? AND node_ref = ?",
    ).bind(jobId, nodeRef).first()
    : await db.prepare(
      `SELECT * FROM platform_node_backfill_jobs
        WHERE node_ref = ? AND state IN ('pending', 'running')
        ORDER BY created_at ASC, id ASC LIMIT 1`,
    ).bind(nodeRef).first();
  if (!job) fail(404, "node_backfill_not_found");
  if (job.state === "done" || job.state === "failed") {
    return { jobId: job.id, nodeRef, state: job.state,
      total: job.total, done: job.done, failed: job.failed };
  }
  const channels = (await channelRows(db, nodeRef))
    .map((channel) => channel.channel_ref);
  if (channels.length === 0) fail(409, "node_has_no_channels");
  const protector = requireProtector(env);
  // Claim the chunk (cursor CAS + lease + state gate).
  const claimId = newId("nclaim");
  const claimExpiresAt = new Date(
    Date.parse(at) + BACKFILL_CLAIM_LEASE_MS).toISOString();
  const claimGuard = {
    sql: `EXISTS(SELECT 1 FROM platform_node_backfill_jobs
            WHERE id = ? AND run_claim_id = ?)
          AND EXISTS(SELECT 1 FROM platform_node_skeleton
            WHERE node_ref = ?
              AND state NOT IN ('disabled', 'retired'))`,
    binds: [job.id, claimId, nodeRef],
  };
  const claimed = await db.batch([
    db.prepare(
      `UPDATE platform_node_backfill_jobs
          SET state = 'running', run_claim_id = ?,
              claim_expires_at = ?, updated_at = ?
        WHERE id = ? AND state IN ('pending', 'running')
          AND cursor_request_id IS ?
          AND (run_claim_id IS NULL OR claim_expires_at IS NULL
               OR claim_expires_at <= ?)
          AND EXISTS(SELECT 1 FROM platform_node_skeleton
                      WHERE node_ref = ?
                        AND state NOT IN ('disabled', 'retired'))`,
    ).bind(claimId, claimExpiresAt, at, job.id,
      job.cursor_request_id ?? null, at, nodeRef),
  ]);
  if ((claimed[0]?.meta?.changes ?? 0) !== 1) {
    const current = await skeletonRow(db, nodeRef);
    if (current?.state === "disabled" || current?.state === "retired") {
      fail(409, "node_not_accepting_backfill");
    }
    fail(409, "node_backfill_in_progress");
  }
  const releaseClaim = async ({ state, done, failed, errorCode }) => {
    const results = await db.batch([
      ...(state === "running" ? [] : [guardedAuditStatement(db, {
        nodeRef, actorRef: "system",
        action: state === "done" ? "node.backfill_done"
          : "node.backfill_failed",
        detail: { jobId: job.id, total: job.total, done, failed },
        at,
        guardSql: `EXISTS(SELECT 1 FROM platform_node_backfill_jobs
                    WHERE id = ? AND run_claim_id = ?)`,
        guardBinds: [job.id, claimId],
      })]),
      db.prepare(
        `UPDATE platform_node_backfill_jobs
            SET state = ?, failed = ?, error_code = ?,
                finished_at = ?, run_claim_id = NULL,
                claim_expires_at = NULL, updated_at = ?
          WHERE id = ? AND run_claim_id = ?`,
      ).bind(state, failed, errorCode ?? null,
        state === "running" ? null : at, at, job.id, claimId),
    ]);
    const updateIndex = state === "running" ? 0 : 1;
    if ((results[updateIndex]?.meta?.changes ?? 0) !== 1) {
      fail(409, "node_backfill_in_progress");
    }
  };
  const cursor = job.cursor_request_id ?? "";
  const { results: carriers } = await db.prepare(
    `SELECT p.id AS request_id, p.entitlement_ref AS entitlement_ref,
            COALESCE((SELECT MAX(c.ordinal)
                        FROM platform_portal_edge_credentials c
                       WHERE c.request_id = p.id), -1) AS max_ordinal
       FROM platform_portal_access_requests p
       JOIN platform_entitlements e ON e.id = p.entitlement_ref
       JOIN subscription_tenants t ON t.id = p.tenant_id
      WHERE ${CARRIER_WHERE} AND p.id > ?
      ORDER BY p.id LIMIT ?`,
  ).bind(at, at, cursor, chunkLimit).all();
  const batch = carriers ?? [];
  if (batch.length === 0) {
    const state = job.failed > 0 ? "failed" : "done";
    await releaseClaim({
      state, done: job.done, failed: job.failed,
      errorCode: state === "failed" ? "backfill_incomplete" : null,
    });
    return { jobId: job.id, nodeRef, state,
      total: job.total, done: job.done, failed: job.failed };
  }
  const requestIds = batch.map((carrier) => carrier.request_id);
  const placeholders = channels.map(() => "?").join(", ");
  const idPlaceholders = requestIds.map(() => "?").join(", ");
  const { results: existingRows } = await db.prepare(
    `SELECT c.request_id AS request_id, c.edge_channel_ref AS channel,
            c.edge_credential_ref AS ref,
            m.material_digest AS material_digest,
            CASE WHEN m.credential_ref IS NULL THEN 0 ELSE 1 END
              AS has_material
       FROM platform_portal_edge_credentials c
       LEFT JOIN subscription_credential_materials m
         ON m.credential_ref = c.edge_credential_ref
      WHERE c.edge_channel_ref IN (${placeholders})
        AND c.request_id IN (${idPlaceholders})`,
  ).bind(...channels, ...requestIds).all();
  const existing = new Map((existingRows ?? []).map((row) => [
    `${row.request_id}\0${row.channel}`,
    { ref: row.ref, hasMaterial: row.has_material === 1 },
  ]));
  // Orphan materials under deterministic refs (material landed, edge
  // row did not): bind the existing digest, never re-mint.
  const orphanRefs = [];
  for (const carrier of batch) {
    for (const channel of channels) {
      if (!existing.get(`${carrier.request_id}\0${channel}`)?.hasMaterial) {
        orphanRefs.push(edgeCredentialRefForOrderChannel(
          carrier.request_id, channel));
      }
    }
  }
  const orphanDigests = new Map();
  for (let i = 0; i < orphanRefs.length; i += 100) {
    const slice = orphanRefs.slice(i, i + 100);
    const { results } = await db.prepare(
      `SELECT credential_ref AS ref, material_digest AS digest
         FROM subscription_credential_materials
        WHERE credential_ref IN (${slice.map(() => "?").join(", ")})`,
    ).bind(...slice).all();
    for (const row of results ?? []) orphanDigests.set(row.ref, row.digest);
  }
  const statements = [];
  let minted = 0;
  for (const carrier of batch) {
    channels.forEach((channel, index) => {
      const prior = existing.get(`${carrier.request_id}\0${channel}`);
      if (prior?.hasMaterial) return;
      const deterministicRef = edgeCredentialRefForOrderChannel(
        carrier.request_id, channel);
      const orphanDigest = orphanDigests.get(deterministicRef) ?? null;
      const ref = orphanDigest ? deterministicRef
        : (prior?.ref ?? deterministicRef);
      let digest = orphanDigest;
      if (!digest) {
        const material = randomMaterial();
        digest = materialDigest(material);
        minted += 1;
        statements.push(db.prepare(
          `INSERT INTO subscription_credential_materials
             (credential_ref, material_digest, protected_material,
              created_at, updated_at)
           SELECT ?, ?, ?, ?, ?
            WHERE EXISTS(SELECT 1 FROM platform_entitlements WHERE id = ?)
              AND ${claimGuard.sql}
           ON CONFLICT(credential_ref) DO NOTHING`,
        ).bind(ref, digest, protector.protect(JSON.stringify(material)),
          at, at, carrier.entitlement_ref, ...claimGuard.binds));
      }
      if (prior) {
        statements.push(db.prepare(
          `UPDATE platform_portal_edge_credentials
              SET edge_credential_ref = ?, edge_material_digest = ?
            WHERE request_id = ? AND edge_channel_ref = ?
              AND EXISTS(SELECT 1 FROM subscription_credential_materials
                          WHERE credential_ref = ?
                            AND material_digest = ?)
              AND ${claimGuard.sql}`,
        ).bind(ref, digest, carrier.request_id, channel, ref, digest,
          ...claimGuard.binds));
      } else {
        statements.push(db.prepare(
          `INSERT INTO platform_portal_edge_credentials
             (request_id, edge_channel_ref, edge_credential_ref,
              edge_material_digest, ordinal)
           SELECT ?, ?, ?, ?, ?
            WHERE EXISTS(SELECT 1 FROM platform_portal_access_requests
                          WHERE id = ?)
              AND EXISTS(SELECT 1 FROM subscription_credential_materials
                          WHERE credential_ref = ?
                            AND material_digest = ?)
              AND NOT EXISTS(SELECT 1 FROM platform_portal_edge_credentials
                              WHERE request_id = ?
                                AND edge_channel_ref = ?)
              AND ${claimGuard.sql}`,
        ).bind(carrier.request_id, channel, ref, digest,
          (carrier.max_ordinal ?? -1) + 1 + index,
          carrier.request_id, ref, digest, carrier.request_id, channel,
          ...claimGuard.binds));
      }
    });
  }
  const done = job.done + batch.length;
  const lastRequestId = batch[batch.length - 1].request_id;
  const finished = batch.length < chunkLimit;
  // Cursor advance is the chunk CAS: same claim, same cursor we
  // claimed from, node still accepting. Claim stays held through
  // the failed-count verification below.
  statements.push(db.prepare(
    `UPDATE platform_node_backfill_jobs
        SET done = ?, cursor_request_id = ?, updated_at = ?
      WHERE id = ? AND run_claim_id = ?
        AND cursor_request_id IS ?
        AND EXISTS(SELECT 1 FROM platform_node_skeleton
                    WHERE node_ref = ?
                      AND state NOT IN ('disabled', 'retired'))`,
  ).bind(done, lastRequestId, at, job.id, claimId,
    job.cursor_request_id ?? null, nodeRef));
  const mintResults = await db.batch(statements);
  if ((mintResults.at(-1)?.meta?.changes ?? 0) !== 1) {
    const current = await skeletonRow(db, nodeRef);
    if (current?.state === "disabled" || current?.state === "retired") {
      // Best-effort claim release so re-enable does not wait out
      // the lease; mint statements were state-guarded, so nothing
      // was minted for a stopped node.
      try {
        await db.batch([db.prepare(
          `UPDATE platform_node_backfill_jobs
              SET run_claim_id = NULL, claim_expires_at = NULL,
                  updated_at = ?
            WHERE id = ? AND run_claim_id = ?`,
        ).bind(at, job.id, claimId)]);
      } catch { /* lease expiry is the backstop */ }
      fail(409, "node_not_accepting_backfill");
    }
    fail(409, "node_backfill_in_progress");
  }
  // Failed counting: pairs that still hold no material after the
  // chunk (mid-chunk deletions / refused inserts).
  const present = await db.prepare(
    `SELECT COUNT(*) AS n
       FROM platform_portal_edge_credentials c
       JOIN subscription_credential_materials m
         ON m.credential_ref = c.edge_credential_ref
      WHERE c.edge_channel_ref IN (${placeholders})
        AND c.request_id IN (${idPlaceholders})`,
  ).bind(...channels, ...requestIds).first();
  const failedChunk = Math.max(0,
    batch.length * channels.length - Number(present?.n ?? 0));
  const failed = job.failed + failedChunk;
  const state = !finished ? "running" : failed > 0 ? "failed" : "done";
  await releaseClaim({
    state, done, failed,
    errorCode: state === "failed" ? "backfill_incomplete" : null,
  });
  return {
    jobId: job.id, nodeRef, state,
    total: job.total, done, failed, minted,
  };
}

// ---- health / usage projection ----------------------------------------

async function versionTargets(db) {
  try {
    const { results } = await db.prepare(
      "SELECT component, latest_version FROM platform_node_version_targets",
    ).all();
    return Object.fromEntries(
      (results ?? []).map((row) => [row.component, row.latest_version]));
  } catch {
    return {};
  }
}

export async function setVersionTarget({
  db, actorRef, component, latestVersion, now,
}) {
  if (!VERSION_COMPONENTS.includes(component)) {
    fail(400, "invalid_node_version_component");
  }
  const version = requireText(latestVersion, 64, "invalid_node_version");
  const at = iso(now);
  const previous = await db.prepare(
    `SELECT latest_version FROM platform_node_version_targets
      WHERE component = ?`,
  ).bind(component).first();
  await db.batch([
    db.prepare(
      `INSERT INTO platform_node_version_targets
         (component, latest_version, updated_by, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(component) DO UPDATE SET
         latest_version = excluded.latest_version,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    ).bind(component, version, actorRef, at),
    // Version targets are fleet-wide Admin state: audit them like
    // every other skeleton mutation (node_ref 'system').
    auditStatement(db, {
      nodeRef: "system", actorRef,
      action: "node.version_target_set",
      detail: {
        component, latestVersion: version,
        previousVersion: previous?.latest_version ?? null,
      },
      at,
    }),
  ]);
  return { component, latestVersion: version };
}

// Node-traffic tables (0036) may be absent in older deployments;
// usage then reads unknown (null), never zero. Counting mode is
// explicit in the projection: the default is "tx" (NIC egress
// only, the Vultr cost caliber); a quota row may override it.
// No NIC sample in the cycle reads not_collected (usedBytes
// null), never a fabricated measured zero.
async function nodeUsage(db, nodeRef, skeleton, nowMs) {
  const unknown = {
    state: "unknown",
    quotaBytes: skeleton.monthly_quota_bytes > 0
      ? String(skeleton.monthly_quota_bytes) : null,
    usedBytes: null, percentUsed: null, projectedExhaustionAt: null,
    cycleStartAt: null, cycleEndAt: null,
    countingMode: null, sampleCount: null,
  };
  let quotaRow = null;
  try {
    quotaRow = await db.prepare(
      "SELECT * FROM platform_node_traffic_quotas WHERE node_ref = ?",
    ).bind(nodeRef).first();
  } catch { return unknown; }
  const quotaBytes = quotaRow?.quota_bytes > 0
    ? Number(quotaRow.quota_bytes)
    : (skeleton.monthly_quota_bytes > 0
      ? skeleton.monthly_quota_bytes : null);
  // Cycle: provider anchor when configured, else calendar month UTC.
  let cycleStartMs;
  let cycleEndMs;
  const anchorMs = msOf(quotaRow?.cycle_anchor_at);
  const cycleMonths = quotaRow?.cycle_months ?? 1;
  if (anchorMs !== null) {
    const anchor = new Date(anchorMs);
    cycleStartMs = anchorMs;
    while (true) {
      const next = new Date(cycleStartMs);
      next.setUTCMonth(next.getUTCMonth() + cycleMonths);
      if (next.getTime() > nowMs) { cycleEndMs = next.getTime(); break; }
      cycleStartMs = next.getTime();
      if (cycleStartMs > nowMs) break;
    }
    void anchor;
  } else {
    const nowDate = new Date(nowMs);
    cycleStartMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1);
    cycleEndMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() + 1, 1);
  }
  const countingMode = quotaRow?.counting_mode ?? "tx";
  let usedBytes = null;
  let sampleCount = 0;
  try {
    const ifaceFilter = quotaRow?.interface_name
      ? " AND counter_key = ?" : "";
    const binds = quotaRow?.interface_name
      ? [nodeRef, quotaRow.interface_name,
        new Date(cycleStartMs).toISOString(),
        new Date(cycleEndMs).toISOString()]
      : [nodeRef, new Date(cycleStartMs).toISOString(),
        new Date(cycleEndMs).toISOString()];
    const row = await db.prepare(
      `SELECT COUNT(*) AS sample_count,
              COALESCE(SUM(rx_delta_bytes), 0) AS rx,
              COALESCE(SUM(tx_delta_bytes), 0) AS tx
         FROM platform_node_traffic_samples
        WHERE node_ref = ? AND counter_kind = 'nic'${ifaceFilter}
          AND observed_at >= ? AND observed_at < ?`,
    ).bind(...binds).first();
    sampleCount = Number(row?.sample_count ?? 0);
    const rx = Number(row?.rx ?? 0);
    const tx = Number(row?.tx ?? 0);
    usedBytes = countingMode === "rx" ? rx
      : countingMode === "rx_tx" ? rx + tx
        : countingMode === "max_rx_tx" ? Math.max(rx, tx) : tx;
  } catch {
    return {
      ...unknown,
      quotaBytes: quotaBytes ? String(quotaBytes) : null,
      countingMode,
    };
  }
  if (sampleCount === 0) {
    return {
      state: "not_collected",
      quotaBytes: quotaBytes ? String(quotaBytes) : null,
      usedBytes: null, percentUsed: null, projectedExhaustionAt: null,
      cycleStartAt: new Date(cycleStartMs).toISOString(),
      cycleEndAt: new Date(cycleEndMs).toISOString(),
      countingMode, sampleCount,
    };
  }
  const burn = estimateQuotaBurn({
    usedBytes, quotaBytes, cycleStartMs, cycleEndMs, nowMs,
  });
  return {
    state: "measured",
    quotaBytes: quotaBytes ? String(quotaBytes) : null,
    usedBytes: String(usedBytes),
    percentUsed: burn.percentUsed,
    projectedExhaustionAt: burn.projectedExhaustionAt,
    cycleStartAt: new Date(cycleStartMs).toISOString(),
    cycleEndAt: new Date(cycleEndMs).toISOString(),
    countingMode, sampleCount,
  };
}

function ageSeconds(at, nowMs) {
  const ms = msOf(at);
  return ms === null ? null : Math.max(0, Math.round((nowMs - ms) / 1000));
}

async function projectNode(db, row, targets, nowMs) {
  const channels = await channelRows(db, row.node_ref);
  const job = await db.prepare(
    `SELECT id, state, total, done, failed FROM platform_node_backfill_jobs
      WHERE node_ref = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
  ).bind(row.node_ref).first();
  const versions = {};
  let anyBehind = false;
  for (const component of VERSION_COMPONENTS) {
    const current = row[`${component}_version`] ?? null;
    const target = targets[component] ?? null;
    const behind = versionBehind(current, target);
    anyBehind = anyBehind || behind;
    versions[component] = { current, latest: target, behind };
  }
  return {
    nodeRef: row.node_ref,
    // "skeleton" = registered/adopted into platform_node_skeleton;
    // "stock_metering" = read-only projection of a legacy metering
    // node that was never adopted (see stockMeteringNodes below).
    // Admin must not offer skeleton write actions for the latter.
    source: "skeleton",
    skeletonRegistered: true,
    displayName: row.display_name,
    providerRef: row.provider_ref,
    regionRef: row.region_ref,
    countryCode: row.country_code,
    state: effectiveNodeState(row, nowMs),
    storedState: row.state,
    adopted: row.adopted === 1,
    renderAuthoritative: row.render_authoritative === 1,
    autoIssuance: row.auto_issuance === 1,
    aliasUntil: row.alias_until ?? null,
    channels: channels.map((channel) => ({
      channelRef: channel.channel_ref,
      protocol: channel.protocol,
      priority: channel.priority,
    })),
    heartbeatAt: row.heartbeat_at ?? null,
    heartbeatAgeSeconds: ageSeconds(row.heartbeat_at, nowMs),
    receipts: {
      listenerAt: row.listener_receipt_at ?? null,
      syncAt: row.sync_receipt_at ?? null,
      meteringAt: row.metering_receipt_at ?? null,
      complete: receiptsComplete(row, nowMs),
    },
    backfill: job ? {
      jobId: job.id, state: job.state,
      total: job.total, done: job.done, failed: job.failed,
    } : null,
    usage: await nodeUsage(db, row.node_ref, row, nowMs),
    versions,
    versionBehind: anyBehind,
    enrolledAt: row.enrolled_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---- stock metering node projection (read-only) ---------------------
//
// Legacy owned nodes (JP today) report collector heartbeats + NIC
// samples through the metering agent but were never registered or
// adopted into platform_node_skeleton, so the skeleton list alone
// shows nothing for them and the Admin node page heartbeat /
// traffic / version columns stay blank. This projection merges
// such nodes into the same list shape the Admin client already
// parses, sourced only from real metering evidence:
//
// - a node appears ONLY when platform_node_collector_heartbeats
//   has rows for it (heartbeat evidence). Quota/cursor rows alone
//   never create a row, so a retired node with stale quota config
//   (BWH) and third-party nodes (no collector) never appear as
//   ghost rows; third-party rows keep showing no collection.
// - heartbeatAt / receipts.syncAt / receipts.meteringAt are the
//   newest collector last_success_at (vless/hy2/tuic/nic); the
//   per-collector detail rides along as heartbeatCollectors.
// - usage is nodeUsage: NIC samples summed over the billing
//   cycle, countingMode explicit (default "tx" egress).
// - versions.agent.current is the newest heartbeat agent_version.
// - channels come from the canonical NODE_TRAFFIC_NODE_CHANNELS
//   mapping only; an unknown stock node gets channels=[] rather
//   than a fabricated channelRef (the Admin owned-row merge keys
//   on channelRef, so inventing one would mis-merge rows).
// - state is "syncing" while the heartbeat is fresh and
//   "degraded" once it is stale (>15 min): the node is serving
//   via the legacy path but is NOT skeleton-ready and never
//   render-authoritative. source/skeletonRegistered mark it so
//   Admin can withhold skeleton write actions; every skeleton
//   write for such a ref still fails node_not_found.
// Missing metering tables (pre-0036) degrade to no stock rows,
// never an error blanking the skeleton list.
function protocolForChannelRef(channelRef) {
  if (channelRef.includes("vless")) return "vless";
  if (channelRef.endsWith("-hy2") || channelRef.includes("hysteria")) {
    return "hysteria2";
  }
  if (channelRef.endsWith("-tuic") || channelRef.includes("tuic")) {
    return "tuic";
  }
  return channelRef.split("-").at(-1) || "unknown";
}

async function projectStockMeteringNode(db, nodeRef, heartbeats, targets, nowMs) {
  const byKey = new Map(heartbeats.map((row) => [row.collector_key, row]));
  const collectors = EXPECTED_COLLECTOR_KEYS.map((collectorKey) => {
    const row = byKey.get(collectorKey) ?? null;
    const successMs = msOf(row?.last_success_at);
    return {
      collectorKey,
      state: !row ? "never_reported"
        : successMs === null || nowMs - successMs > HEARTBEAT_STALE_MS
          ? "stalled" : "ok",
      lastSeenAt: row?.last_seen_at ?? null,
      lastSuccessAt: row?.last_success_at ?? null,
      lastErrorCode: row?.last_error_code ?? null,
      agentVersion: row?.agent_version ?? null,
    };
  });
  // Any non-expected collector keys still count as evidence and
  // surface after the expected four, never silently dropped.
  for (const row of heartbeats) {
    if (EXPECTED_COLLECTOR_KEYS.includes(row.collector_key)) continue;
    const successMs = msOf(row.last_success_at);
    collectors.push({
      collectorKey: row.collector_key,
      state: successMs === null || nowMs - successMs > HEARTBEAT_STALE_MS
        ? "stalled" : "ok",
      lastSeenAt: row.last_seen_at ?? null,
      lastSuccessAt: row.last_success_at ?? null,
      lastErrorCode: row.last_error_code ?? null,
      agentVersion: row.agent_version ?? null,
    });
  }
  const successTimes = heartbeats
    .map((row) => row.last_success_at).filter((at) => msOf(at) !== null)
    .sort();
  const heartbeatAt = successTimes.at(-1) ?? null;
  const heartbeatMs = msOf(heartbeatAt);
  const stale = heartbeatMs === null
    || nowMs - heartbeatMs > HEARTBEAT_STALE_MS;
  const versionRows = heartbeats.filter((row) => row.agent_version);
  const agentVersion = versionRows.length > 0
    ? versionRows.reduce((latest, row) =>
      row.last_seen_at > latest.last_seen_at ? row : latest).agent_version
    : null;
  const versions = {};
  let anyBehind = false;
  for (const component of VERSION_COMPONENTS) {
    const current = component === "agent" ? agentVersion : null;
    const target = targets[component] ?? null;
    const behind = versionBehind(current, target);
    anyBehind = anyBehind || behind;
    versions[component] = { current, latest: target, behind };
  }
  let providerRef = "unknown";
  try {
    const quota = await db.prepare(
      "SELECT provider_ref FROM platform_node_traffic_quotas WHERE node_ref = ?",
    ).bind(nodeRef).first();
    if (quota?.provider_ref) providerRef = quota.provider_ref;
  } catch { /* quota table absent: provider stays unknown */ }
  const seenTimes = heartbeats
    .map((row) => row.last_seen_at).filter((at) => msOf(at) !== null)
    .sort();
  const channels = (channelsForNodeRef(nodeRef) ?? []).map(
    (channelRef, index) => ({
      channelRef,
      protocol: protocolForChannelRef(channelRef),
      priority: 100 + index,
    }));
  return {
    nodeRef,
    source: "stock_metering",
    skeletonRegistered: false,
    displayName: nodeRef,
    providerRef,
    regionRef: "unknown",
    countryCode: "",
    state: stale ? "degraded" : "syncing",
    storedState: null,
    adopted: false,
    renderAuthoritative: false,
    autoIssuance: false,
    aliasUntil: null,
    channels,
    heartbeatAt,
    heartbeatAgeSeconds: ageSeconds(heartbeatAt, nowMs),
    heartbeatCollectors: collectors,
    receipts: {
      listenerAt: null,
      syncAt: heartbeatAt,
      meteringAt: heartbeatAt,
      complete: false,
    },
    backfill: null,
    usage: await nodeUsage(
      db, nodeRef, { monthly_quota_bytes: 0 }, nowMs),
    versions,
    versionBehind: anyBehind,
    enrolledAt: null,
    // No skeleton registration time exists; the earliest heartbeat
    // evidence is the honest lower bound the client can render.
    createdAt: seenTimes[0] ?? heartbeatAt
      ?? new Date(nowMs).toISOString(),
    updatedAt: seenTimes.at(-1) ?? heartbeatAt
      ?? new Date(nowMs).toISOString(),
  };
}

async function stockMeteringNodes(db, skeletonRefs, targets, nowMs) {
  let rows;
  try {
    const { results } = await db.prepare(
      `SELECT node_ref, collector_key, last_seen_at, last_success_at,
              last_error_code, agent_version
         FROM platform_node_collector_heartbeats
        ORDER BY node_ref ASC, collector_key ASC`,
    ).all();
    rows = results ?? [];
  } catch {
    return [];
  }
  const byNode = new Map();
  for (const row of rows) {
    if (!row?.node_ref || skeletonRefs.has(row.node_ref)) continue;
    if (!byNode.has(row.node_ref)) byNode.set(row.node_ref, []);
    byNode.get(row.node_ref).push(row);
  }
  const nodes = [];
  for (const nodeRef of [...byNode.keys()].sort()) {
    nodes.push(await projectStockMeteringNode(
      db, nodeRef, byNode.get(nodeRef), targets, nowMs));
  }
  return nodes;
}

export async function listNodesHealth({ db, env, now }) {
  const at = iso(now);
  const nowMs = Date.parse(at);
  const targets = await versionTargets(db);
  const { results } = await db.prepare(
    `SELECT * FROM platform_node_skeleton
      ORDER BY render_priority ASC, node_ref ASC`,
  ).all();
  const nodes = [];
  for (const row of results ?? []) {
    nodes.push(await projectNode(db, row, targets, nowMs));
  }
  // Stock metering nodes (heartbeat evidence, never adopted)
  // ride the same list shape; skeleton rows win on nodeRef.
  nodes.push(...await stockMeteringNodes(
    db, new Set(nodes.map((node) => node.nodeRef)), targets, nowMs));
  return {
    schemaVersion: "admin-nodes/v1",
    generatedAt: at,
    secret: secretSizeGate(env?.SUBSCRIPTION_PROXY_CONFIG_JSON),
    renderFromD1Enabled: env?.[NODE_RENDER_FROM_D1_FLAG] === "true",
    nodes,
  };
}

export async function nodeDetail({ db, env, nodeRef, now }) {
  requireRef(nodeRef);
  const at = iso(now);
  const nowMs = Date.parse(at);
  const row = await skeletonRow(db, nodeRef);
  const targets = await versionTargets(db);
  if (!row) {
    // Stock metering node: read-only detail from heartbeat
    // evidence (no skeleton tokens/receipts/audit exist). A ref
    // with no heartbeat rows stays node_not_found.
    const stock = await stockMeteringNodes(db, new Set(), targets, nowMs);
    const node = stock.find((entry) => entry.nodeRef === nodeRef);
    if (!node) fail(404, "node_not_found");
    return {
      schemaVersion: "admin-node-detail/v1",
      generatedAt: at,
      node,
      tokens: [],
      receipts: (node.heartbeatCollectors ?? [])
        .filter((collector) => collector.lastSeenAt)
        .map((collector) => ({
          kind: collector.collectorKey,
          ok: collector.state === "ok",
          detail: {
            lastSuccessAt: collector.lastSuccessAt,
            lastErrorCode: collector.lastErrorCode,
            agentVersion: collector.agentVersion,
          },
          reportedAt: collector.lastSeenAt,
        })),
      audit: [],
    };
  }
  const node = await projectNode(db, row, targets, nowMs);
  const { results: tokens } = await db.prepare(
    `SELECT id, scopes_json, created_by, created_at, expires_at,
            revoked_at, last_used_at
       FROM platform_node_api_tokens WHERE node_ref = ?
      ORDER BY created_at DESC, id DESC LIMIT 20`,
  ).bind(nodeRef).all();
  const { results: receipts } = await db.prepare(
    `SELECT kind, ok, detail_json, reported_at
       FROM platform_node_receipts WHERE node_ref = ?
      ORDER BY reported_at DESC, id DESC LIMIT 50`,
  ).bind(nodeRef).all();
  const { results: audit } = await db.prepare(
    `SELECT actor_ref, action, detail_json, created_at
       FROM platform_node_audit_log WHERE node_ref = ?
      ORDER BY created_at DESC, id DESC LIMIT 50`,
  ).bind(nodeRef).all();
  const parse = (json) => {
    try { return JSON.parse(json || "{}"); } catch { return {}; }
  };
  return {
    schemaVersion: "admin-node-detail/v1",
    generatedAt: at,
    node,
    tokens: (tokens ?? []).map((token) => ({
      tokenId: token.id,
      scopes: parse(token.scopes_json),
      createdBy: token.created_by,
      createdAt: token.created_at,
      expiresAt: token.expires_at ?? null,
      revokedAt: token.revoked_at ?? null,
      lastUsedAt: token.last_used_at ?? null,
    })),
    receipts: (receipts ?? []).map((receipt) => ({
      kind: receipt.kind, ok: receipt.ok === 1,
      detail: parse(receipt.detail_json),
      reportedAt: receipt.reported_at,
    })),
    audit: (audit ?? []).map((entry) => ({
      actorRef: entry.actor_ref, action: entry.action,
      detail: parse(entry.detail_json), createdAt: entry.created_at,
    })),
  };
}

// ---- D1-driven rendering ----------------------------------------------

export function nodeRenderFromD1Enabled(env) {
  return env?.[NODE_RENDER_FROM_D1_FLAG] === "true";
}

// Decrypt every skeleton channel config for rendering. A channel
// whose blob does not decrypt stays in `channels` with server=null
// (mergeOwnedServers then decides the secret entry's fate by state:
// disabled/authoritative drops it, not-yet-authoritative adopted
// keeps it) and is also reported in `undecryptable` with its
// state/ready/authoritative flags. Only undecryptableShouldFail()
// entries -- channels that should render from D1 in this response
// -- may fail the whole render; the rest must not take every
// subscription down with them.
export async function d1OwnedChannels({ db, env, now }) {
  const at = iso(now);
  const nowMs = Date.parse(at);
  const protector = protectorFromEnv(env);
  const { results } = await db.prepare(
    `SELECT c.channel_ref, c.node_ref, c.protocol, c.priority,
            c.protected_server_config, s.state, s.render_authoritative,
            s.heartbeat_at, s.listener_receipt_at, s.sync_receipt_at,
            s.metering_receipt_at
       FROM platform_node_channels c
       JOIN platform_node_skeleton s ON s.node_ref = c.node_ref
      ORDER BY c.priority ASC, c.channel_ref ASC`,
  ).all();
  const channels = [];
  const undecryptable = [];
  for (const row of results ?? []) {
    const effective = effectiveNodeState(row, nowMs);
    const ready = effective === "ready" && receiptsComplete(row, nowMs);
    let server = null;
    if (protector) {
      try {
        const plain = protector.unprotect(row.protected_server_config);
        server = typeof plain === "string" ? JSON.parse(plain) : null;
      } catch { server = null; }
    }
    if (!server || typeof server !== "object" || Array.isArray(server)) {
      server = null;
      undecryptable.push({
        channelRef: row.channel_ref,
        nodeRef: row.node_ref,
        state: effective,
        ready,
        authoritative: row.render_authoritative === 1,
      });
    }
    channels.push({
      channelRef: row.channel_ref,
      nodeRef: row.node_ref,
      protocol: row.protocol,
      priority: row.priority,
      server,
      ready,
      authoritative: row.render_authoritative === 1,
      state: effective,
    });
  }
  return { channels, undecryptable };
}

// Single owned-server resolution shared by every surface that
// distributes owned nodes -- subscription rendering, the desktop
// Grant projection and the Admin distribution inventory -- so the
// three can never disagree about D1 state. Flag off: the secret
// list passes through untouched and D1 is not read. Flag on: D1
// channels merge over the secret entries (mergeOwnedServers:
// ready authoritative replaces/appends, degraded/disabled/retired
// authoritative and disabled/retired adopted are removed even if
// a stale secret entry remains, adopted-not-yet-ready keeps its
// secret entry), and `shouldFail` carries the undecryptable
// grading (channels that should render from D1 but whose blob
// does not decrypt). Callers decide the failure shape: renders
// fail the whole response, the Admin inventory shows the channel
// as unavailable instead. `channels` is returned either way the
// flag is on so inventory can annotate node state.
export async function resolveOwnedServers({ db, env, secretServers, now }) {
  const secret = secretServers ?? [];
  if (!nodeRenderFromD1Enabled(env)) {
    return {
      fromD1: false, servers: secret, channels: [],
      undecryptable: [], shouldFail: [],
    };
  }
  const d1 = await d1OwnedChannels({ db, env, now });
  return {
    fromD1: true,
    servers: mergeOwnedServers(secret, d1.channels),
    channels: d1.channels,
    undecryptable: d1.undecryptable,
    shouldFail: undecryptableShouldFail(d1.undecryptable, secret),
  };
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
function serverDigest(server) {
  return createHash("sha256").update(canonicalJson(server)).digest("hex");
}

// D1-vs-secret render equivalence check -- the flip gate for
// NODE_RENDER_FROM_D1_ENABLED. Compares, in order, the secret
// package's server list with what D1-mode rendering would merge
// (mergeOwnedServers over the same secret list), by canonical
// per-server digest. Equivalent means flipping the flag changes
// nothing a subscriber sees: same servers, same order, same
// fields, and no should-render channel undecryptable. Differences
// are reported as channel refs only (never server configs), so
// Admin can see exactly which entries would appear/disappear/
// change before anyone flips the switch. A deliberately added new
// node shows up as an expected difference to review, not a pass.
export async function renderEquivalence({ db, env, now }) {
  const at = iso(now);
  const raw = env?.SUBSCRIPTION_PROXY_CONFIG_JSON;
  let secretServers = [];
  let secretParseOk = true;
  if (typeof raw === "string" && raw.length > 0) {
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
          || !Array.isArray(parsed.servers)) {
        secretParseOk = false;
      } else {
        secretServers = parsed.servers;
      }
    } catch { secretParseOk = false; }
  }
  const d1 = await d1OwnedChannels({ db, env, now: at });
  const merged = mergeOwnedServers(secretServers, d1.channels);
  const refOf = (server) => server?.name ?? server?.id ?? null;
  const secretDigests = secretServers.map(serverDigest);
  const mergedDigests = merged.map(serverDigest);
  const secretByRef = new Map(secretServers.map(
    (server, index) => [refOf(server), secretDigests[index]]));
  const mergedByRef = new Map(merged.map(
    (server, index) => [refOf(server), mergedDigests[index]]));
  const differences = [];
  for (const [ref, digest] of secretByRef) {
    if (!mergedByRef.has(ref)) {
      differences.push({ channelRef: ref, change: "removed" });
    } else if (mergedByRef.get(ref) !== digest) {
      differences.push({ channelRef: ref, change: "changed" });
    }
  }
  for (const ref of mergedByRef.keys()) {
    if (!secretByRef.has(ref)) {
      differences.push({ channelRef: ref, change: "added" });
    }
  }
  const orderChanged = secretDigests.length === mergedDigests.length
    && secretDigests.some((digest, index) => digest !== mergedDigests[index])
    && differences.length === 0;
  const shouldFail = undecryptableShouldFail(d1.undecryptable, secretServers)
    .map((entry) => entry.channelRef);
  const equivalent = secretParseOk && differences.length === 0
    && !orderChanged && shouldFail.length === 0;
  return {
    schemaVersion: "admin-node-render-equivalence/v1",
    generatedAt: at,
    renderFromD1Enabled: nodeRenderFromD1Enabled(env),
    equivalent,
    secretParseOk,
    secret: secretSizeGate(raw),
    secretServerCount: secretServers.length,
    mergedServerCount: merged.length,
    orderChanged,
    differences,
    undecryptable: d1.undecryptable,
    undecryptableShouldFail: shouldFail,
  };
}
