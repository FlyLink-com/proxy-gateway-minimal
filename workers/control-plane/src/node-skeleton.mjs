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

export const NODE_STATES = Object.freeze([
  "pending", "syncing", "ready", "degraded", "disabled", "retired",
]);

export const NODE_TOKEN_SCOPES = Object.freeze([
  "metering.write", "materials.read", "receipts.write",
  "backfill.run", "config.read",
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
// d1Channels: [{ channelRef, server, ready, authoritative }]
// Rules (order-preserving, byte-equivalence when D1 mirrors secret):
// - authoritative + ready: D1 server replaces the secret entry in
//   place (or appends by priority when the secret has none).
// - authoritative + not ready (degraded/disabled/retired/syncing
//   after first ready): channel removed, secret entry included.
// - not authoritative (adopted legacy, never ready yet): secret
//   entry wins untouched; D1 entry renders only when ready and no
//   secret entry exists (new node reaching ready before flip).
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
    if (entry.authoritative) {
      if (entry.ready) merged.push(entry.server);
      // not ready: dropped (auto-removal)
    } else {
      merged.push(server);
    }
  }
  const appended = (d1Channels ?? [])
    .filter((entry) => !seen.has(entry.channelRef) && entry.ready)
    .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100)
      || (a.channelRef < b.channelRef ? -1 : 1));
  for (const entry of appended) merged.push(entry.server);
  return merged;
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

function auditStatement(db, { nodeRef, actorRef, action, detail, at }) {
  return db.prepare(
    `INSERT INTO platform_node_audit_log
       (id, node_ref, actor_ref, action, detail_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(newId("naudit"), nodeRef, actorRef, action,
    JSON.stringify(detail ?? {}), at);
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

async function issueInstallTokenStatement(db, nodeRef, actorRef, at) {
  const token = `ninst_${randomBase64Url(32)}`;
  const expiresAt = new Date(Date.parse(at) + INSTALL_TOKEN_TTL_MS)
    .toISOString();
  const statement = db.prepare(
    `INSERT INTO platform_node_install_tokens
       (id, node_ref, token_hash, expires_at, consumed_at,
        created_by, created_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?)`,
  ).bind(newId("ninst"), nodeRef, await sha256Hex(token), expiresAt,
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
        autoIssuance: input.autoIssuance,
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
  const install = await issueInstallTokenStatement(db, nodeRef, actorRef, at);
  await db.batch([
    install.statement,
    auditStatement(db, {
      nodeRef, actorRef, action: "node.install_token_issued",
      detail: { expiresAt: install.expiresAt }, at,
    }),
  ]);
  return {
    nodeRef,
    installToken: install.token,
    installTokenExpiresAt: install.expiresAt,
  };
}

// ---- enrollment / tokens / protector keys ----------------------------

async function issueApiTokenStatements(db, nodeRef, actorRef, scopes, at) {
  const token = `napi_${randomBase64Url(32)}`;
  const tokenId = newId("napi");
  return {
    token,
    tokenId,
    statement: db.prepare(
      `INSERT INTO platform_node_api_tokens
         (id, node_ref, token_hash, scopes_json, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(tokenId, nodeRef, await sha256Hex(token),
      JSON.stringify(scopes), actorRef, at),
  };
}

async function issueProtectorKeyStatements(db, env, nodeRef, at) {
  const protector = requireProtector(env);
  const key = randomHex(32);
  const keyId = newId("nprot");
  return {
    key,
    keyId,
    statements: [
      db.prepare(
        `UPDATE platform_node_protector_keys
            SET status = 'retired', retired_at = ?
          WHERE node_ref = ? AND status = 'active'`,
      ).bind(at, nodeRef),
      db.prepare(
        `INSERT INTO platform_node_protector_keys
           (id, node_ref, wrapped_key, status, created_at)
         VALUES (?, ?, ?, 'active', ?)`,
      ).bind(keyId, nodeRef, protector.protect(key), at),
    ],
  };
}

// Redeem a one-time install token: consumes it atomically (a second
// redeem, an expired token, or a retired node all fail closed) and
// issues the node's API token + per-node protector key, plaintext
// returned exactly once to the enrolling agent.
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
  if (!row || row.consumed_at || Date.parse(row.expires_at) <= Date.parse(at)
      || row.state === "retired") {
    fail(401, "node_install_token_invalid");
  }
  const consumed = await db.batch([
    db.prepare(
      `UPDATE platform_node_install_tokens SET consumed_at = ?
        WHERE id = ? AND consumed_at IS NULL AND expires_at > ?`,
    ).bind(at, row.id, at),
  ]);
  if ((consumed[0]?.meta?.changes ?? 0) !== 1) {
    fail(401, "node_install_token_invalid");
  }
  const api = await issueApiTokenStatements(
    db, row.node_ref, "node:enroll", [...NODE_TOKEN_SCOPES], at);
  const protectorKey = await issueProtectorKeyStatements(
    db, env, row.node_ref, at);
  const versionSets = versionColumnSets(versions);
  await db.batch([
    api.statement,
    ...protectorKey.statements,
    db.prepare(
      `UPDATE platform_node_skeleton
          SET state = CASE WHEN state = 'pending' THEN 'syncing'
                           ELSE state END,
              enrolled_at = COALESCE(enrolled_at, ?),
              heartbeat_at = ?${versionSets.sql}, updated_at = ?
        WHERE node_ref = ?`,
    ).bind(at, at, ...versionSets.binds, at, row.node_ref),
    auditStatement(db, {
      nodeRef: row.node_ref, actorRef: "node:enroll",
      action: "node.enrolled",
      detail: { tokenId: api.tokenId, protectorKeyId: protectorKey.keyId },
      at,
    }),
  ]);
  const channels = await channelRows(db, row.node_ref);
  return {
    nodeRef: row.node_ref,
    apiToken: api.token,
    apiTokenId: api.tokenId,
    scopes: [...NODE_TOKEN_SCOPES],
    protectorKey: protectorKey.key,
    protectorKeyId: protectorKey.keyId,
    channels: channels.map((channel) => channel.channel_ref),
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
  const api = await issueApiTokenStatements(db, nodeRef, actorRef, scopes, at);
  const overlapExpiresAt = new Date(Date.parse(at) + graceMs).toISOString();
  await db.batch([
    db.prepare(
      `UPDATE platform_node_api_tokens SET expires_at = ?
        WHERE node_ref = ? AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?)`,
    ).bind(overlapExpiresAt, nodeRef, overlapExpiresAt),
    api.statement,
    auditStatement(db, {
      nodeRef, actorRef, action: "node.token_rotated",
      detail: { tokenId: api.tokenId, scopes, overlapExpiresAt }, at,
    }),
  ]);
  return {
    nodeRef, apiToken: api.token, apiTokenId: api.tokenId, scopes,
    previousTokensExpireAt: overlapExpiresAt,
  };
}

export async function revokeApiToken({ db, actorRef, nodeRef, tokenId, now }) {
  requireRef(nodeRef);
  requireRef(tokenId, "invalid_node_token");
  const at = iso(now);
  const results = await db.batch([
    db.prepare(
      `UPDATE platform_node_api_tokens SET revoked_at = ?
        WHERE id = ? AND node_ref = ? AND revoked_at IS NULL`,
    ).bind(at, tokenId, nodeRef),
    auditStatement(db, {
      nodeRef, actorRef, action: "node.token_revoked",
      detail: { tokenId }, at,
    }),
  ]);
  if ((results[0]?.meta?.changes ?? 0) !== 1) {
    fail(404, "node_token_not_found");
  }
  return { nodeRef, tokenId, revoked: true };
}

// Rotate the per-node protector key. Plaintext returned once to
// Admin for the agent env swap; sync re-encryption always uses the
// newest active key, so the agent must declare the new key id (see
// node-agent config/receipt flow) -- until it does, material sync
// with the old key id fails closed instead of silently mixing keys.
export async function rotateProtectorKey({ db, env, actorRef, nodeRef, now }) {
  requireRef(nodeRef);
  const at = iso(now);
  const row = await skeletonRow(db, nodeRef);
  if (!row) fail(404, "node_not_found");
  if (row.state === "retired") fail(409, "node_retired");
  const protectorKey = await issueProtectorKeyStatements(db, env, nodeRef, at);
  await db.batch([
    ...protectorKey.statements,
    auditStatement(db, {
      nodeRef, actorRef, action: "node.protector_rotated",
      detail: { protectorKeyId: protectorKey.keyId }, at,
    }),
  ]);
  return {
    nodeRef,
    protectorKey: protectorKey.key,
    protectorKeyId: protectorKey.keyId,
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

// ---- state machine ----------------------------------------------------

// Admin enable/disable/retire. Disable = stop distribution:
// skeleton disabled + registry disabled (no rendering, no new
// issuance; existing connections and material untouched). Retire is
// terminal, revokes every token, and is refused while alias_until
// is in the future (BWH vless alias row protection). Enable returns
// to syncing; fresh receipts promote it back to ready.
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
  if (action === "retire" && row.alias_until
      && Date.parse(row.alias_until) > Date.parse(at)) {
    fail(409, "node_alias_protected");
  }
  const statements = [
    db.prepare(
      `UPDATE platform_node_skeleton
          SET state = ?, degraded_since = NULL, updated_at = ?
        WHERE node_ref = ? AND state = ?`,
    ).bind(transition.to, at, nodeRef, row.state),
    db.prepare(
      `UPDATE platform_edge_registered_nodes
          SET status = ?, updated_at = ? WHERE node_ref = ?`,
    ).bind(registryStatusForState(transition.to), at, nodeRef),
  ];
  if (action === "retire") {
    statements.push(db.prepare(
      `UPDATE platform_node_api_tokens SET revoked_at = ?
        WHERE node_ref = ? AND revoked_at IS NULL`,
    ).bind(at, nodeRef));
    statements.push(db.prepare(
      `UPDATE platform_node_install_tokens SET consumed_at = ?
        WHERE node_ref = ? AND consumed_at IS NULL`,
    ).bind(at, nodeRef));
    statements.push(db.prepare(
      `UPDATE platform_ops_alerts
          SET state = 'resolved', resolved_at = ?
        WHERE node_ref = ? AND kind = 'node_degraded'
          AND state = 'firing'`,
    ).bind(at, nodeRef));
  }
  statements.push(auditStatement(db, {
    nodeRef, actorRef,
    action: { enable: "node.enabled", disable: "node.disabled",
      retire: "node.retired" }[action],
    detail: { from: row.state, to: transition.to }, at,
  }));
  const results = await db.batch(statements);
  if ((results[0]?.meta?.changes ?? 0) !== 1) {
    fail(409, "node_state_conflict");
  }
  return { nodeRef, state: transition.to, previousState: row.state };
}

// Record an agent receipt and recompute readiness. Kinds:
// listener/sync/metering feed the readiness gate, heartbeat is
// liveness, version carries component versions. A complete fresh
// set promotes syncing/degraded -> ready (first ready flips
// render_authoritative) and resolves any firing degraded alert.
// Disabled/retired nodes record nothing (fail closed: a stopped
// node must not heartbeat itself back into rendering).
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
  const promote = complete
    && (row.state === "syncing" || row.state === "degraded"
      || row.state === "pending");
  const versionSets = versionColumnSets(versions);
  const statements = [
    db.prepare(
      `INSERT INTO platform_node_receipts
         (id, node_ref, kind, ok, detail_json, reported_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(newId("nrcpt"), nodeRef, kind, ok ? 1 : 0,
      JSON.stringify(safeDetail), at, at),
    db.prepare(
      `UPDATE platform_node_skeleton
          SET heartbeat_at = CASE WHEN ? = 1 THEN ? ELSE heartbeat_at END
              ${ok && column ? `, ${column} = ?` : ""}
              ${promote
                ? `, state = 'ready', render_authoritative = 1,
                    degraded_since = NULL` : ""}
              ${versionSets.sql}, updated_at = ?
        WHERE node_ref = ?`,
    ).bind(ok ? 1 : 0, at,
      ...(ok && column ? [at] : []), ...versionSets.binds, at, nodeRef),
  ];
  if (promote) {
    statements.push(db.prepare(
      `UPDATE platform_ops_alerts
          SET state = 'resolved', resolved_at = ?
        WHERE node_ref = ? AND kind = 'node_degraded'
          AND state = 'firing'`,
    ).bind(at, nodeRef));
    statements.push(auditStatement(db, {
      nodeRef, actorRef: "system", action: "node.ready",
      detail: { from: row.state }, at,
    }));
  }
  await db.batch(statements);
  return {
    nodeRef,
    state: promote ? "ready" : row.state,
    receiptsComplete: complete,
  };
}

// Degraded evaluator (scheduled tick + Admin health read path):
// ready nodes whose heartbeat is stale > 15 min flip to degraded
// (rendering drops them via mergeOwnedServers), an audit row and an
// ops-outbox alert (kind node_degraded, deduped by alert_key) are
// written. Delivery follows the existing ops-alert channel config;
// default is outbox-only, nothing sent.
export async function evaluateDegradedNodes({ db, now }) {
  const at = iso(now);
  const nowMs = Date.parse(at);
  const { results } = await db.prepare(
    "SELECT * FROM platform_node_skeleton WHERE state = 'ready'",
  ).all();
  const degraded = (results ?? [])
    .filter((row) => heartbeatStale(row, nowMs));
  for (const row of degraded) {
    await db.batch([
      db.prepare(
        `UPDATE platform_node_skeleton
            SET state = 'degraded', degraded_since = ?, updated_at = ?
          WHERE node_ref = ? AND state = 'ready'`,
      ).bind(at, at, row.node_ref),
      db.prepare(
        `INSERT INTO platform_ops_alerts
           (id, alert_key, kind, node_ref, state, first_fired_at,
            delivery_state, payload_json)
         VALUES (?, ?, 'node_degraded', ?, 'firing', ?, 'disabled', ?)
         ON CONFLICT(alert_key) WHERE state = 'firing' DO NOTHING`,
      ).bind(newId("alert"), `node_degraded:${row.node_ref}`,
        row.node_ref, at, JSON.stringify({
          heartbeatAt: row.heartbeat_at ?? null,
          staleThresholdMinutes: HEARTBEAT_STALE_MS / 60000,
        })),
      auditStatement(db, {
        nodeRef: row.node_ref, actorRef: "system",
        action: "node.degraded",
        detail: { heartbeatAt: row.heartbeat_at ?? null }, at,
      }),
    ]);
  }
  return { degraded: degraded.map((row) => row.node_ref) };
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
  const jobId = newId("nbackfill");
  const total = await countCarriers(db, at);
  await db.batch([
    db.prepare(
      `INSERT INTO platform_node_backfill_jobs
         (id, node_ref, state, total, done, failed, created_by,
          created_at, updated_at)
       VALUES (?, ?, 'pending', ?, 0, 0, ?, ?, ?)`,
    ).bind(jobId, nodeRef, total, actorRef, at, at),
    auditStatement(db, {
      nodeRef, actorRef, action: "node.backfill_created",
      detail: { jobId, total }, at,
    }),
  ]);
  return { jobId, nodeRef, state: "pending", total, done: 0, failed: 0 };
}

function materialDigest(material) {
  return `sha256:${createHash("sha256").update(material.uuid)
    .update("\0").update(material.password).digest("hex")}`;
}
function randomMaterial() {
  const uuid = [
    randomHex(4), randomHex(2), `4${randomHex(2).slice(1)}`,
    `${(8 + Math.floor(Math.random() * 4)).toString(16)}${randomHex(2).slice(1)}`,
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
export async function runBackfillChunk({
  db, env, nodeRef, jobId, limit = 50, now,
}) {
  requireRef(nodeRef);
  const at = iso(now);
  const chunkLimit = Number.isSafeInteger(limit)
    ? Math.min(Math.max(limit, 1), 200) : 50;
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
  if (job.state === "done") {
    return { jobId: job.id, nodeRef, state: "done",
      total: job.total, done: job.done, failed: job.failed };
  }
  const channels = (await channelRows(db, nodeRef))
    .map((channel) => channel.channel_ref);
  if (channels.length === 0) fail(409, "node_has_no_channels");
  const protector = requireProtector(env);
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
    await db.batch([
      db.prepare(
        `UPDATE platform_node_backfill_jobs
            SET state = 'done', finished_at = ?, updated_at = ?
          WHERE id = ?`,
      ).bind(at, at, job.id),
      auditStatement(db, {
        nodeRef, actorRef: "system", action: "node.backfill_done",
        detail: { jobId: job.id, total: job.total, done: job.done }, at,
      }),
    ]);
    return { jobId: job.id, nodeRef, state: "done",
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
           ON CONFLICT(credential_ref) DO NOTHING`,
        ).bind(ref, digest, protector.protect(JSON.stringify(material)),
          at, at, carrier.entitlement_ref));
      }
      if (prior) {
        statements.push(db.prepare(
          `UPDATE platform_portal_edge_credentials
              SET edge_credential_ref = ?, edge_material_digest = ?
            WHERE request_id = ? AND edge_channel_ref = ?
              AND EXISTS(SELECT 1 FROM subscription_credential_materials
                          WHERE credential_ref = ?
                            AND material_digest = ?)`,
        ).bind(ref, digest, carrier.request_id, channel, ref, digest));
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
                                AND edge_channel_ref = ?)`,
        ).bind(carrier.request_id, channel, ref, digest,
          (carrier.max_ordinal ?? -1) + 1 + index,
          carrier.request_id, ref, digest, carrier.request_id, channel));
      }
    });
  }
  const done = job.done + batch.length;
  const lastRequestId = batch[batch.length - 1].request_id;
  const finished = batch.length < chunkLimit;
  statements.push(db.prepare(
    `UPDATE platform_node_backfill_jobs
        SET state = ?, done = ?, cursor_request_id = ?,
            finished_at = ?, updated_at = ?
      WHERE id = ?`,
  ).bind(finished ? "done" : "running", done, lastRequestId,
    finished ? at : null, at, job.id));
  if (finished) {
    statements.push(auditStatement(db, {
      nodeRef, actorRef: "system", action: "node.backfill_done",
      detail: { jobId: job.id, total: job.total, done }, at,
    }));
  }
  await db.batch(statements);
  return {
    jobId: job.id, nodeRef,
    state: finished ? "done" : "running",
    total: job.total, done, failed: job.failed, minted,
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
  ]);
  return { component, latestVersion: version };
}

// Node-traffic tables (0036) may be absent in older deployments;
// usage then reads unknown (null), never zero.
async function nodeUsage(db, nodeRef, skeleton, nowMs) {
  const unknown = {
    quotaBytes: skeleton.monthly_quota_bytes > 0
      ? String(skeleton.monthly_quota_bytes) : null,
    usedBytes: null, percentUsed: null, projectedExhaustionAt: null,
    cycleStartAt: null, cycleEndAt: null,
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
  let usedBytes = null;
  try {
    const row = await db.prepare(
      `SELECT COALESCE(SUM(rx_delta_bytes), 0) AS rx,
              COALESCE(SUM(tx_delta_bytes), 0) AS tx
         FROM platform_node_traffic_samples
        WHERE node_ref = ? AND counter_kind = 'nic'
          AND observed_at >= ? AND observed_at < ?`,
    ).bind(nodeRef, new Date(cycleStartMs).toISOString(),
      new Date(cycleEndMs).toISOString()).first();
    const rx = Number(row?.rx ?? 0);
    const tx = Number(row?.tx ?? 0);
    const mode = quotaRow?.counting_mode ?? "tx";
    usedBytes = mode === "rx" ? rx
      : mode === "rx_tx" ? rx + tx
        : mode === "max_rx_tx" ? Math.max(rx, tx) : tx;
  } catch {
    return { ...unknown, quotaBytes: quotaBytes ? String(quotaBytes) : null };
  }
  const burn = estimateQuotaBurn({
    usedBytes, quotaBytes, cycleStartMs, cycleEndMs, nowMs,
  });
  return {
    quotaBytes: quotaBytes ? String(quotaBytes) : null,
    usedBytes: String(usedBytes),
    percentUsed: burn.percentUsed,
    projectedExhaustionAt: burn.projectedExhaustionAt,
    cycleStartAt: new Date(cycleStartMs).toISOString(),
    cycleEndAt: new Date(cycleEndMs).toISOString(),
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
  if (!row) fail(404, "node_not_found");
  const targets = await versionTargets(db);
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
// whose blob does not decrypt is dropped (fail closed for that
// channel, same口径 as third-party nodes) and reported in
// undecryptable so the caller can fail the whole render when an
// authoritative ready channel is unreadable instead of silently
// shrinking subscriptions.
export async function d1OwnedChannels({ db, env, now }) {
  const at = iso(now);
  const nowMs = Date.parse(at);
  const protector = protectorFromEnv(env);
  const { results } = await db.prepare(
    `SELECT c.channel_ref, c.node_ref, c.priority,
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
      undecryptable.push(row.channel_ref);
      continue;
    }
    channels.push({
      channelRef: row.channel_ref,
      nodeRef: row.node_ref,
      priority: row.priority,
      server,
      ready,
      authoritative: row.render_authoritative === 1,
      state: effective,
    });
  }
  return { channels, undecryptable };
}
