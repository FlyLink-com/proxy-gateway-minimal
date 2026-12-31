// Portal subscription link generate/display on the Worker (Cognito
// login surface). The D1 backfill deliberately carries no raw
// subscription_url and artifacts are hash-only, so an existing
// delivered order cannot be "revealed" from stored material: the
// first generate/reveal for a bound account with an active,
// in-window entitlement mints a fresh artifact for the order's
// existing tenant, stores the resulting public URL on the portal
// request row, and returns it. Later calls return the stored URL
// projected onto the current public origin (no silent rotation);
// reset explicitly rotates: mint a new artifact, revoke the
// order's previous artifact, replace URL.
//
// Routes (Cognito + D1 binding, same gate as /v1/me reads; writes
// additionally require the subscription production gate):
//   GET  /v1/me/subscription/requests  order list with current stored URL
//   POST /v1/me/subscription/generate  {planId, clientTarget}
//   POST /v1/me/subscription/reveal    {requestRef}
//   POST /v1/me/subscription/reset     {requestRef} + Idempotency-Key
// No entitlement is created, no coins move, and no BWH path is
// consulted: an account without a delivered order backed by an
// active entitlement fails closed instead of fabricating a link.

import { createHash } from "node:crypto";
import { authenticatePortalAccount } from "./business-read-routes.mjs";
import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import { isolatedLoopbackOrigin, publicBaseUrl }
  from "./subscription-public-base.mjs";
import { createEpochFencedD1Global } from "./epoch-fenced-d1.mjs";
import {
  internalAuthAllowsChannels, resolveInternalNodeAuth,
} from "./internal-node-auth.mjs";
import { createPortalTotpSecretProtector } from
  "../../../shared/domain/security/portal-totp-verifier.mjs";
import {
  displayCycleUsageFromRollup, usageCycleForBinding,
} from "../../../shared/domain/billing/usage-billing-cycle.mjs";
import { enforcedExtraBytes } from "./slope-billing.mjs";

const MAX_BODY_BYTES = 4096;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PLAN_IDS = new Set(["trial", "monthly", "monthly_basic", "monthly_plus", "yearly"]);
const CLIENT_TARGETS = new Set(["clash", "karing"]);

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
function jsonError(status, code) {
  return jsonResponse(status, { error: code });
}

const LEGACY_PUBLIC_ORIGIN = "https://sub.gccwebos.com";


// Stored URLs minted under the legacy origin are projected onto the
// current public origin (env override respected) without touching
// the stored row or the artifact secret: same /sub/ path and token,
// so links already handed out on the legacy domain keep working
// while every surface now displays the new domain.
function projectStoredUrl(env, storedUrl) {
  if (!storedUrl) return storedUrl || null;
  try {
    const parsed = new URL(storedUrl);
    // Isolated loopback: URLs minted under the production fallback
    // before the loopback origin was configured still project onto
    // the loopback origin, or the isolated client whitelist would
    // refuse its own subscription download.
    if (parsed.pathname.startsWith("/sub/")
        && (parsed.origin === LEGACY_PUBLIC_ORIGIN
          || isolatedLoopbackOrigin(env))) {
      return `${publicBaseUrl(env)}${parsed.pathname}${parsed.search}`;
    }
  } catch { /* unparsable stored value passes through unchanged */ }
  return storedUrl;
}

function randomArtifactSecret() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

const sha256Hex = (value) =>
  createHash("sha256").update(String(value), "utf8").digest("hex");

// Portal client contract shape (mapAccessRequest in the admin app).
function projectRequest(row, subscriptionUrl) {
  return {
    id: row.id,
    portalUserRef: row.portal_user_ref,
    plan: row.plan,
    clientTarget: row.client_target,
    durationDays: Number(row.duration_days),
    quantity: Number(row.quantity),
    status: row.status,
    nextAction: row.next_action,
    submittedAt: row.submitted_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    validUntil: row.valid_until,
    entitlementRef: row.entitlement_ref,
    accessGrantRef: row.access_grant_ref,
    ...(subscriptionUrl ? { subscriptionUrl } : {}),
  };
}

const REQUEST_COLUMNS = `p.id, p.portal_user_ref, p.plan, p.client_target,
  p.duration_days, p.quantity, p.status, p.next_action, p.submitted_at,
  p.updated_at, p.expires_at, p.valid_until, p.entitlement_ref,
  p.access_grant_ref, p.tenant_id, p.artifact_id, p.subscription_url`;

// A delivered order is link-eligible only while its entitlement and
// tenant are both active and in window; anything else must not mint
// or reveal material.
async function eligibleRequest(db, accountId, requestRef, atIso) {
  const refClause = requestRef ? "AND p.id = ?" : "";
  const binds = requestRef
    ? [accountId, requestRef, atIso, atIso, atIso]
    : [accountId, atIso, atIso, atIso];
  return db.prepare(
    `SELECT ${REQUEST_COLUMNS}
       FROM platform_portal_access_requests p
       JOIN platform_entitlements e ON e.id = p.entitlement_ref
       JOIN subscription_tenants t ON t.id = p.tenant_id
      WHERE p.portal_user_ref = ? ${refClause}
        AND p.status IN ('delivered', 'issued')
        AND e.account_id = p.portal_user_ref
        AND e.status = 'active' AND e.valid_from <= ? AND e.valid_until > ?
        AND t.status = 'active' AND t.expires_at > ?
      ORDER BY e.valid_until DESC, p.updated_at DESC, p.id DESC
      LIMIT 1`).bind(...binds).first();
}

async function gateOrNull(env) {
  try {
    return await resolveMoneyWriteGate(env, {
      allowProduction: true,
      productionFlag: "SUBSCRIPTION_WRITE_PRODUCTION_ENABLED",
    });
  } catch {
    return null;
  }
}

async function authenticate(request, env, options) {
  const auth = options?.authenticator
    ? await options.authenticator(request, env)
    : await authenticatePortalAccount(request, env, options);
  if (auth.response) {
    return {
      response: auth.response.status === 401
        ? jsonError(401, "invalid_session")
        : jsonError(403, "subscription_account_ineligible"),
    };
  }
  return auth;
}

async function readBody(request, allowedKeys) {
  if ([...new URL(request.url).searchParams.keys()].length !== 0) return null;
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const keys = Object.keys(parsed).sort();
  if (keys.join(",") !== [...allowedKeys].sort().join(",")) return null;
  return parsed;
}

// Mint (or return the already-minted) link for an eligible order.
// The insert+update run in one epoch-fenced batch guarded on the
// stored URL still being empty, so concurrent first clicks converge
// on exactly one artifact/URL.
async function mintOrReveal(env, gate, row, atIso) {
  if (row.subscription_url) return projectStoredUrl(env, row.subscription_url);
  const secret = randomArtifactSecret();
  const artifactId = `art_${sha256Hex(secret).slice(0, 32)}`;
  const url = `${publicBaseUrl(env)}/sub/a/${secret}`;
  const fenced = createEpochFencedD1Global(env.CONTROL_DB, gate.epoch);
  await fenced.batch([
    // Rotate the legacy tenant token in the same batch: the old
    // /sub/clash.yaml?token= link must die when a new link is issued,
    // otherwise the previous subscription keeps rendering forever.
    // Guarded on the stored URL still being empty so a concurrent
    // first-click loser cannot rotate the token away from the winner.
    fenced.prepare(
      `UPDATE subscription_tenants
          SET token_hash = ?, token_prefix = ?, updated_at = ?
        WHERE id = ? AND EXISTS (SELECT 1 FROM platform_portal_access_requests
                       WHERE id = ? AND (subscription_url IS NULL
                                          OR subscription_url = ''))`)
      .bind(sha256Hex(secret), secret.slice(0, 12), atIso, row.tenant_id, row.id),
    fenced.prepare(
      `DELETE FROM subscription_temp_links
        WHERE tenant_id = ? AND EXISTS (SELECT 1 FROM platform_portal_access_requests
                       WHERE id = ? AND (subscription_url IS NULL
                                          OR subscription_url = ''))`)
      .bind(row.tenant_id, row.id),
    fenced.prepare(
      `INSERT INTO subscription_artifacts
         (id, tenant_id, artifact_hash, artifact_prefix, status,
          refresh_count, created_at, updated_at)
       SELECT ?, ?, ?, ?, 'active', 0, ?, ?
        WHERE EXISTS (SELECT 1 FROM platform_portal_access_requests
                       WHERE id = ? AND (subscription_url IS NULL
                                          OR subscription_url = ''))`)
      .bind(artifactId, row.tenant_id, sha256Hex(secret),
        secret.slice(0, 12), atIso, atIso, row.id),
    fenced.prepare(
      `UPDATE platform_portal_access_requests
          SET subscription_url = ?, artifact_id = ?, updated_at = ?
        WHERE id = ? AND (subscription_url IS NULL OR subscription_url = '')`)
      .bind(url, artifactId, atIso, row.id),
  ]);
  const stored = await env.CONTROL_DB.prepare(
    "SELECT subscription_url FROM platform_portal_access_requests WHERE id = ?")
    .bind(row.id).first();
  return projectStoredUrl(env, stored?.subscription_url || null);
}

export async function handleMySubscriptionRequests(request, env, options) {
  if (request.method !== "GET") return jsonError(405, "subscription_request_invalid");
  if ([...new URL(request.url).searchParams.keys()].length !== 0) {
    return jsonError(400, "subscription_request_invalid");
  }
  const auth = await authenticate(request, env, options);
  if (auth.response) return auth.response;
  try {
    const { results } = await env.CONTROL_DB.prepare(
      `SELECT ${REQUEST_COLUMNS}
         FROM platform_portal_access_requests p
        WHERE p.portal_user_ref = ?
        ORDER BY p.submitted_at ASC, p.id ASC
        LIMIT 50`).bind(auth.account.id).all();
    return jsonResponse(200, {
      // Carry the currently stored URL so a page reload displays the
      // live (post-reset) link instead of a stale in-memory one.
      items: results.map((row) => projectRequest(
        row, projectStoredUrl(env, row.subscription_url || null))),
    });
  } catch {
    return jsonError(503, "subscription_unavailable");
  }
}

async function generateOrReveal(request, env, options, requestRef) {
  if (request.method !== "POST") return jsonError(405, "subscription_request_invalid");
  const gate = await gateOrNull(env);
  if (!gate) return jsonError(503, "subscription_unavailable");
  const auth = await authenticate(request, env, options);
  if (auth.response) return auth.response;
  const atIso = new Date().toISOString();
  try {
    const row = await eligibleRequest(env.CONTROL_DB, auth.account.id, requestRef, atIso);
    if (!row) return jsonError(403, "subscription_not_active");
    const url = await mintOrReveal(env, gate, row, atIso);
    if (!url) return jsonError(503, "subscription_unavailable");
    return jsonResponse(200, { request: projectRequest(row, url) });
  } catch {
    return jsonError(503, "subscription_unavailable");
  }
}

export async function handleGenerateSubscriptionLink(request, env, options) {
  const body = await readBody(request, ["planId", "clientTarget"]);
  if (!body || !PLAN_IDS.has(body.planId) || !CLIENT_TARGETS.has(body.clientTarget)) {
    return jsonError(400, "subscription_request_invalid");
  }
  return generateOrReveal(request, env, options, null);
}

export async function handleRevealSubscriptionLink(request, env, options) {
  const body = await readBody(request, ["requestRef"]);
  if (!body || !REF_RE.test(body.requestRef ?? "")) {
    return jsonError(400, "subscription_request_invalid");
  }
  return generateOrReveal(request, env, options, body.requestRef);
}


// Reset must block the previously downloaded subscription on owned
// nodes, not only kill the link: rotate the per-order edge credential
// material rendered into the new subscription. Material is derived
// deterministically from the reset secret so an idempotent replay
// converges on the same credentials. TUIC keeps its uuid (the runtime
// user map is keyed by uuid) and rotates only the password; every
// other channel rotates uuid+password. The BWH runtime sync pulls the
// protected material and rewrites the owned-node user configs, so the
// old uuid/password pair stops authenticating.
function rotatedMaterial(secret, channelRef, current) {
  const digest = (label) => sha256Hex(
    `portal-subscription-reset-material:${secret}:${channelRef}:${label}`);
  const hex = digest("uuid");
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-`
    + `${"89ab"[parseInt(hex[16], 16) % 4]}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  const password = Buffer.from(digest("password"), "hex")
    .toString("base64url").slice(0, 32);
  const keepUuid = /tuic/i.test(channelRef) && current?.uuid;
  return { uuid: keepUuid ? current.uuid : uuid, password };
}

function materialDigest(material) {
  return `sha256:${createHash("sha256").update(material.uuid)
    .update("\0").update(material.password).digest("hex")}`;
}

const safeTenantRef = (tenantId) =>
  `tenantref_${sha256Hex(String(tenantId)).slice(0, 16)}`;

async function credentialRotationStatements(env, fenced, row, secret, atIso) {
  let credentials;
  // Rotate every credential the subscription renderer can pick for
  // this tenant (tenantMaterials unions all portal requests for the
  // tenant plus the issued-link request), not only the eligible
  // request's rows: rotating one request while another request's
  // material stays live would leave the old config authenticating.
  const scopes = [
    { sql: `SELECT DISTINCT c.edge_channel_ref, c.edge_credential_ref
              FROM platform_portal_edge_credentials c
             WHERE c.request_id = ?
                OR c.request_id IN (SELECT id
                      FROM platform_portal_access_requests
                     WHERE tenant_id = ?)
                OR c.request_id IN (SELECT request_id
                      FROM platform_issued_subscription_links
                     WHERE tenant_ref IN (?, ?))`,
      binds: [row.id, row.tenant_id, row.tenant_id,
        safeTenantRef(row.tenant_id)] },
    { sql: `SELECT DISTINCT c.edge_channel_ref, c.edge_credential_ref
              FROM platform_portal_edge_credentials c
             WHERE c.request_id = ?
                OR c.request_id IN (SELECT id
                      FROM platform_portal_access_requests
                     WHERE tenant_id = ?)`,
      binds: [row.id, row.tenant_id] },
    { sql: `SELECT edge_channel_ref, edge_credential_ref
              FROM platform_portal_edge_credentials WHERE request_id = ?`,
      binds: [row.id] },
  ];
  for (const scope of scopes) {
    try {
      const { results } = await env.CONTROL_DB.prepare(scope.sql)
        .bind(...scope.binds).all();
      credentials = results || [];
      break;
    } catch (error) {
      // Missing optional tables fall through to the narrower scope;
      // no edge-credential table at all means no per-order material
      // to rotate (legacy/synthetic tenants). Anything else fails
      // closed.
      if (!/no such table/i.test(String(error?.message || error))) return null;
      credentials = null;
    }
  }
  if (credentials === null) return [];
  // One rotation per credential ref even if several requests or
  // channels reference it.
  const byRef = new Map();
  for (const credential of credentials) {
    if (!byRef.has(credential.edge_credential_ref)) {
      byRef.set(credential.edge_credential_ref, credential);
    }
  }
  credentials = [...byRef.values()];
  if (!credentials.length) return [];
  let protector;
  try {
    protector = createPortalTotpSecretProtector({
      key: env.THIRD_PARTY_SUBSCRIPTION_SECRET_KEY });
  } catch { return null; }
  const statements = [];
  for (const credential of credentials) {
    let current = null;
    try {
      const stored = await env.CONTROL_DB.prepare(
        `SELECT protected_material FROM subscription_credential_materials
          WHERE credential_ref = ?`).bind(credential.edge_credential_ref).first();
      if (stored?.protected_material) {
        current = JSON.parse(protector.unprotect(stored.protected_material));
      }
    } catch { return null; }
    const material = rotatedMaterial(
      secret, credential.edge_channel_ref, current);
    const digest = materialDigest(material);
    statements.push(fenced.prepare(
      `INSERT INTO subscription_credential_materials
         (credential_ref, material_digest, protected_material, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(credential_ref) DO UPDATE SET
         material_digest = excluded.material_digest,
         protected_material = excluded.protected_material,
         updated_at = excluded.updated_at`)
      .bind(credential.edge_credential_ref, digest,
        protector.protect(JSON.stringify(material)), atIso, atIso));
    statements.push(fenced.prepare(
      `UPDATE platform_portal_edge_credentials
          SET edge_material_digest = ?
        WHERE edge_credential_ref = ?`)
      .bind(digest, credential.edge_credential_ref));
  }
  return statements;
}

// Retro-rotation for resets that happened before reset-time material
// rotation shipped: those tenants' old downloaded configs still carry
// the current material, so the runtime sync faithfully keeps the old
// credentials valid. When the sync caller passes retroRotateCutoffIso
// (the rotation ship time), rotate material for every tenant with a
// revoked/rotated artifact whose material has not been updated since
// the cutoff, on the caller's channels only. Idempotent: rotated rows
// get a fresh updated_at and drop out of the candidate set. Counts
// only in the response; no refs or material values leave the Worker
// beyond the already-protected sync payload.
async function retroRotateMaterials(env, channels, cutoffIso, atIso) {
  const gate = await gateOrNull(env);
  if (!gate) return null;
  let protector;
  try {
    protector = createPortalTotpSecretProtector({
      key: env.THIRD_PARTY_SUBSCRIPTION_SECRET_KEY });
  } catch { return null; }
  const placeholders = channels.map(() => "?").join(", ");
  const { results } = await env.CONTROL_DB.prepare(
    `SELECT DISTINCT c.edge_channel_ref AS channel,
            c.edge_credential_ref AS ref, p.tenant_id AS tenant,
            m.protected_material AS protected,
            m.material_digest AS digest
       FROM subscription_artifacts a
       JOIN platform_portal_access_requests p ON p.tenant_id = a.tenant_id
       JOIN platform_portal_edge_credentials c ON c.request_id = p.id
       JOIN subscription_credential_materials m
         ON m.credential_ref = c.edge_credential_ref
      WHERE a.status IN ('revoked', 'rotated')
        AND m.updated_at < ?
        AND c.edge_channel_ref IN (${placeholders})`)
    .bind(cutoffIso, ...channels).all();
  const byRef = new Map();
  for (const row of results || []) {
    if (!byRef.has(row.ref)) byRef.set(row.ref, row);
  }
  const candidates = [...byRef.values()];
  if (candidates.length > 1000) return null;
  const fenced = createEpochFencedD1Global(env.CONTROL_DB, gate.epoch);
  const statements = [];
  const byChannel = {};
  const tenants = new Set();
  for (const candidate of candidates) {
    let current = null;
    try {
      current = JSON.parse(protector.unprotect(candidate.protected));
    } catch { return null; }
    const secret = sha256Hex(
      `portal-subscription-retro-rotate:${candidate.ref}:${candidate.digest}`);
    const material = rotatedMaterial(secret, candidate.channel, current);
    const digest = materialDigest(material);
    statements.push(fenced.prepare(
      `UPDATE subscription_credential_materials
          SET material_digest = ?, protected_material = ?, updated_at = ?
        WHERE credential_ref = ? AND updated_at < ?`)
      .bind(digest, protector.protect(JSON.stringify(material)),
        atIso, candidate.ref, cutoffIso));
    statements.push(fenced.prepare(
      `UPDATE platform_portal_edge_credentials
          SET edge_material_digest = ?
        WHERE edge_credential_ref = ?`)
      .bind(digest, candidate.ref));
    byChannel[candidate.channel] = (byChannel[candidate.channel] || 0) + 1;
    tenants.add(candidate.tenant);
  }
  if (statements.length) await fenced.batch(statements);
  return {
    candidates: candidates.length,
    rotated: candidates.length,
    tenants: tenants.size,
    byChannel,
  };
}

// Quota-exhausted entitlements among material candidate rows, in
// the exact display / quotaView caliber: current-cycle usage via
// displayCycleUsageFromRollup aggregated over every channel rollup
// of the entitlement; legacy rows without a cycle baseline
// contribute zero known bytes and never false-stop; an unmetered
// limit (<= 0) never blocks. Unreadable rollups keep the
// established material path (mirrors usageForTenant returning
// null) rather than mass-removing runtime users on a read fault.
async function quotaExhaustedEntitlements(db, rows, atIso) {
  const byId = new Map();
  for (const row of rows) {
    if (row.entitlement && Number(row.traffic_limit_bytes) > 0
        && !byId.has(row.entitlement)) {
      byId.set(row.entitlement, row);
    }
  }
  const exhausted = new Set();
  if (!byId.size) return exhausted;
  const rollups = [];
  try {
    // D1 caps bound parameters per query at 100; batch the IN list
    // the same way the admin usage lookup does, or a channel with
    // more than 100 metered entitlements would throw here, be
    // swallowed below, and silently un-exhaust every credential.
    // Any batch failure keeps the established semantics: empty
    // exhausted set, no false stop on a read fault.
    const ids = [...byId.keys()];
    for (let offset = 0; offset < ids.length; offset += 100) {
      const chunk = ids.slice(offset, offset + 100);
      const { results } = await db.prepare(
        `SELECT entitlement_id, upload_bytes, download_bytes, total_bytes,
                cycle_started_at, cycle_baseline_upload_bytes,
                cycle_baseline_download_bytes, cycle_baseline_total_bytes
           FROM platform_usage_rollups
          WHERE entitlement_id IN (${chunk.map(() => "?").join(", ")})`)
        .bind(...chunk).all();
      rollups.push(...(results || []));
    }
  } catch { return exhausted; }
  const usedByEntitlement = new Map();
  for (const rollup of rollups) {
    const binding = byId.get(rollup.entitlement_id);
    if (!binding) continue;
    const cycle = displayCycleUsageFromRollup(rollup, {
      plan: binding.plan, validFrom: binding.valid_from,
      validUntil: binding.valid_until,
    }, atIso);
    usedByEntitlement.set(rollup.entitlement_id,
      (usedByEntitlement.get(rollup.entitlement_id) || 0) + cycle.totalBytes);
  }
  for (const [id, binding] of byId) {
    // Slope billing: enforced extra bytes count toward exhaustion
    // exactly as in quotaView; shadow rows never do. Read fault
    // yields 0 (raw caliber), never a false stop.
    const extra = await enforcedExtraBytes(db, {
      entitlementId: id,
      cycleStartedAt: usageCycleForBinding({
        plan: binding.plan, validFrom: binding.valid_from,
        validUntil: binding.valid_until,
      }, atIso)?.startedAt ?? null,
    });
    if ((usedByEntitlement.get(id) || 0) + extra
        >= Number(binding.traffic_limit_bytes)) {
      exhausted.add(id);
    }
  }
  return exhausted;
}

// Owned-node runtime sync (BWH): the node host pulls the current
// protected credential material for its channels with the Worker
// write token (same credential as metering) and rewrites its local
// hysteria2/tuic/xray user configs. Material stays protector-
// encrypted in transit; the host decrypts with its local key.
export async function handleCredentialMaterialSync(request, env) {
  if (request.method !== "POST") return jsonError(405, "subscription_request_invalid");
  // Legacy global write token (unrestricted, transition) or a
  // node-scoped token from INTERNAL_NODE_TOKENS_JSON (subset-only,
  // checked against the requested channels below).
  const nodeAuth = await resolveInternalNodeAuth(request, env);
  if (!nodeAuth) {
    return jsonError(401, "unauthorized");
  }
  const raw = await request.text();
  let body = null;
  if (raw.length <= MAX_BODY_BYTES
      && [...new URL(request.url).searchParams.keys()].length === 0) {
    try { body = JSON.parse(raw); } catch { body = null; }
  }
  const keys = body && typeof body === "object" && !Array.isArray(body)
    ? Object.keys(body).sort() : [];
  const keysOk = keys.join(",") === "channels"
    || keys.join(",") === "channels,retroRotateCutoffIso"
    || keys.join(",") === "channels,protectorKeyId"
    || keys.join(",") === "channels,protectorKeyId,retroRotateCutoffIso";
  if (!keysOk || !Array.isArray(body.channels) || body.channels.length === 0
      || body.channels.length > 16
      || body.channels.some((c) => typeof c !== "string" || !REF_RE.test(c))) {
    return jsonError(400, "subscription_request_invalid");
  }
  if (nodeAuth.kind === "node"
      && !(nodeAuth.scopes instanceof Set
        && nodeAuth.scopes.has("materials.read"))) {
    return jsonError(403, "node_scope_forbidden");
  }
  if (!internalAuthAllowsChannels(nodeAuth, body.channels)) {
    return jsonError(403, "node_channel_forbidden");
  }
  // Per-node protector (skeleton phase 1): a D1-token agent declares
  // the protector key id it holds; material is re-encrypted from the
  // global key to that node's own key in transit, so the node host
  // never needs the global key. The declared key id must be the
  // active key or the previous key inside its rotation overlap
  // window; a stale/unknown/expired-overlap id fails closed. Legacy
  // global / secret-map callers (JP today) keep global encryption
  // untouched.
  let nodeProtector = null;
  if (body.protectorKeyId !== undefined) {
    if (nodeAuth.kind !== "node" || nodeAuth.source !== "d1"
        || typeof body.protectorKeyId !== "string"
        || !REF_RE.test(body.protectorKeyId)) {
      return jsonError(403, "node_protector_forbidden");
    }
    const { nodeProtectorForSync } = await import("./node-skeleton.mjs");
    nodeProtector = await nodeProtectorForSync(
      env.CONTROL_DB, env, nodeAuth.nodeRef, body.protectorKeyId);
    if (!nodeProtector) {
      return jsonError(409, "node_protector_key_mismatch");
    }
  }
  let retro = null;
  if (body.retroRotateCutoffIso !== undefined) {
    const cutoff = body.retroRotateCutoffIso;
    if (typeof cutoff !== "string"
        || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(cutoff)
        || Number.isNaN(Date.parse(cutoff))) {
      return jsonError(400, "subscription_request_invalid");
    }
    try {
      retro = await retroRotateMaterials(
        env, body.channels, cutoff, new Date().toISOString());
    } catch { retro = null; }
    if (!retro) return jsonError(503, "subscription_unavailable");
  }
  try {
    // P1-1: only credentials whose entitlement is currently in window
    // may exist as runtime users. Same eligibility rule as
    // eligibleRequest (delivered/issued request, active entitlement
    // with valid_from <= now < valid_until, active unexpired tenant);
    // expired/revoked/not-yet-started (queued) credentials are omitted
    // so sync never creates them and the node-side orphan guard
    // removes any already-created runtime entry. No grace period
    // exists in the entitlement model.
    const atIso = new Date().toISOString();
    const placeholders = body.channels.map(() => "?").join(", ");
    const { results } = await env.CONTROL_DB.prepare(
      `SELECT c.edge_channel_ref AS channel, c.edge_credential_ref AS ref,
              c.edge_material_digest AS digest, m.protected_material AS protected,
              e.id AS entitlement, e.plan, e.valid_from, e.valid_until,
              e.traffic_limit_bytes
         FROM platform_portal_edge_credentials c
         JOIN subscription_credential_materials m
           ON m.credential_ref = c.edge_credential_ref
         JOIN platform_portal_access_requests p ON p.id = c.request_id
         JOIN platform_entitlements e ON e.id = p.entitlement_ref
         JOIN subscription_tenants t ON t.id = p.tenant_id
        WHERE c.edge_channel_ref IN (${placeholders})
          AND p.status IN ('delivered', 'issued')
          AND e.account_id = p.portal_user_ref
          AND e.status = 'active' AND e.valid_from <= ? AND e.valid_until > ?
          AND t.status = 'active' AND t.expires_at > ?`)
      .bind(...body.channels, atIso, atIso, atIso).all();
    // Completeness proof for the node-side majority-orphan guard:
    // entitlement filtering legitimately shrinks the material set to
    // a minority of runtime entries (most historical credentials are
    // expired), which the guard would otherwise refuse forever --
    // blocking both orphan removal and additions of new eligible
    // users. Counts alone cannot prove completeness (an unknown
    // runtime entry could hide behind a large total), so alongside
    // total/eligible this sends identity hashes of every excluded
    // credential on the channel: by credentialRef (hysteria2/xray
    // join key) and by lowercase material uuid (tuic join key).
    // Sync lifts the majority refusal only when every orphan pending
    // deletion is covered by the excluded set. The same proof
    // authorizes an authoritative empty set (eligible 0, every
    // orphan covered) so the last quota-exhausted credential is
    // still removed; without full coverage sync fails closed.
    // Hashes only -- no refs/uuids leave in clear.
    // Quota gate on the material set itself: this set is the
    // runtime truth credential-sync rewrites node configs from.
    // Subscription rendering already refuses exhausted tenants,
    // but issued credentials stayed live because material
    // eligibility never read usage and the collector-side
    // suspend writes to the frozen BWH store (writer fence
    // rejects it post-C1). A credential shared by several
    // bindings stays live while ANY binding is in-window and
    // within quota (OR keep-alive); it is omitted only when
    // every binding is exhausted or otherwise ineligible, so
    // the next sync removes it and restarts the protocols.
    const exhausted = await quotaExhaustedEntitlements(
      env.CONTROL_DB, results || [], atIso);
    const keptByKey = new Map();
    for (const row of results || []) {
      if (exhausted.has(row.entitlement)) continue;
      const key = `${row.channel}\0${row.ref}`;
      if (!keptByKey.has(key)) {
        keptByKey.set(key, {
          channel: row.channel, ref: row.ref,
          digest: row.digest, protected: row.protected,
        });
      }
    }
    const kept = [...keptByKey.values()];
    const all = await env.CONTROL_DB.prepare(
      `SELECT c.edge_channel_ref AS channel,
              c.edge_credential_ref AS ref,
              m.protected_material AS protected,
              CASE WHEN p.status IN ('delivered', 'issued')
                        AND e.account_id = p.portal_user_ref
                        AND e.status = 'active'
                        AND e.valid_from <= ? AND e.valid_until > ?
                        AND t.status = 'active' AND t.expires_at > ?
                       THEN 1 ELSE 0 END AS eligible
         FROM platform_portal_edge_credentials c
         JOIN subscription_credential_materials m
           ON m.credential_ref = c.edge_credential_ref
         LEFT JOIN platform_portal_access_requests p ON p.id = c.request_id
         LEFT JOIN platform_entitlements e ON e.id = p.entitlement_ref
         LEFT JOIN subscription_tenants t ON t.id = p.tenant_id
        WHERE c.edge_channel_ref IN (${placeholders})`)
      .bind(atIso, atIso, atIso, ...body.channels).all();
    let protector = null;
    try {
      protector = createPortalTotpSecretProtector({
        key: env.THIRD_PARTY_SUBSCRIPTION_SECRET_KEY });
    } catch { protector = null; }
    const completeness = {};
    for (const row of all.results || []) {
      const entry = completeness[row.channel] ??= {
        total: 0, eligible: 0,
        excludedRefHashes: [], excludedUuidHashes: [],
      };
      entry.total += 1;
      // Kept (in-window, within quota, OR keep-alive) credentials
      // are eligible; quota-exhausted ones join the excluded set
      // so the orphan guard lets sync remove them.
      if (keptByKey.has(`${row.channel}\0${row.ref}`)) continue;
      const refHash = sha256Hex(row.ref);
      if (!entry.excludedRefHashes.includes(refHash)) {
        entry.excludedRefHashes.push(refHash);
      }
      // Tuic joins on uuid, which lives inside the protected
      // material. If it cannot be read, omit the hash: sync then
      // keeps the guard for that orphan (fail closed), while
      // ref-joined channels are unaffected.
      try {
        const material = protector
          ? JSON.parse(protector.unprotect(row.protected)) : null;
        if (material?.uuid) {
          const uuidHash = sha256Hex(String(material.uuid).toLowerCase());
          if (!entry.excludedUuidHashes.includes(uuidHash)) {
            entry.excludedUuidHashes.push(uuidHash);
          }
        }
      } catch { /* omitted hash keeps the tuic guard closed */ }
    }
    for (const item of kept) {
      const entry = completeness[item.channel] ??= {
        total: 0, eligible: 0,
        excludedRefHashes: [], excludedUuidHashes: [],
      };
      entry.eligible += 1;
    }
    let items = kept;
    if (nodeProtector) {
      if (!protector) return jsonError(503, "subscription_unavailable");
      items = [];
      for (const item of kept) {
        const plain = protector.unprotect(item.protected);
        if (typeof plain !== "string" || !plain) {
          return jsonError(503, "subscription_unavailable");
        }
        items.push({
          ...item,
          protected: nodeProtector.protector.protect(plain),
        });
      }
    }
    return jsonResponse(200, {
      items, completeness,
      ...(nodeProtector
        ? { protectorKeyId: nodeProtector.keyId } : {}),
      ...(retro ? { retro } : {}) });
  } catch {
    return jsonError(503, "subscription_unavailable");
  }
}

export async function handleResetSubscriptionLink(request, env, options) {
  if (request.method !== "POST") return jsonError(405, "subscription_request_invalid");
  const idempotencyKey = request.headers.get("idempotency-key") ?? "";
  if (!/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)) {
    return jsonError(400, "subscription_request_invalid");
  }
  const body = await readBody(request, ["requestRef"]);
  if (!body || !REF_RE.test(body.requestRef ?? "")) {
    return jsonError(400, "subscription_request_invalid");
  }
  const gate = await gateOrNull(env);
  if (!gate) return jsonError(503, "subscription_unavailable");
  const auth = await authenticate(request, env, options);
  if (auth.response) return auth.response;
  const atIso = new Date().toISOString();
  try {
    const row = await eligibleRequest(
      env.CONTROL_DB, auth.account.id, body.requestRef, atIso);
    if (!row) return jsonError(403, "subscription_not_active");
    // Deterministic artifact per idempotency key: a retried reset
    // converges on the same new link instead of rotating twice.
    const secret = sha256Hex(
      `portal-subscription-reset:${auth.account.id}:${row.id}:${idempotencyKey}`)
      .slice(0, 43);
    const artifactId = `art_${sha256Hex(secret).slice(0, 32)}`;
    if (row.artifact_id === artifactId && row.subscription_url) {
      return jsonResponse(200, {
        request: {
          ...projectRequest(row, projectStoredUrl(env, row.subscription_url)),
          event: { type: "subscription_link_reset", occurredAt: row.updated_at },
        },
      });
    }
    const url = `${publicBaseUrl(env)}/sub/a/${secret}`;
    const fenced = createEpochFencedD1Global(env.CONTROL_DB, gate.epoch);
    const rotation = await credentialRotationStatements(
      env, fenced, row, secret, atIso);
    if (rotation === null) return jsonError(503, "subscription_unavailable");
    await fenced.batch([
      ...rotation,
      fenced.prepare(
        `INSERT INTO subscription_artifacts
           (id, tenant_id, artifact_hash, artifact_prefix, status,
            refresh_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', 0, ?, ?)
         ON CONFLICT(id) DO NOTHING`)
        .bind(artifactId, row.tenant_id, sha256Hex(secret),
          secret.slice(0, 12), atIso, atIso),
      fenced.prepare(
        `UPDATE subscription_artifacts
            SET status = 'revoked', updated_at = ?
          WHERE tenant_id = ? AND status = 'active' AND id <> ?`)
        .bind(atIso, row.tenant_id, artifactId),
      // Revoke the legacy tenant token + temp links too: reset must
      // kill every previous subscription link form, not only the
      // artifact form. The new secret becomes the tenant token, so
      // /sub/clash.yaml?token=<new> renders the new subscription.
      fenced.prepare(
        `UPDATE subscription_tenants
            SET token_hash = ?, token_prefix = ?, updated_at = ?
          WHERE id = ?`)
        .bind(sha256Hex(secret), secret.slice(0, 12), atIso, row.tenant_id),
      fenced.prepare(
        "DELETE FROM subscription_temp_links WHERE tenant_id = ?")
        .bind(row.tenant_id),
      fenced.prepare(
        `UPDATE platform_portal_access_requests
            SET subscription_url = ?, artifact_id = ?, updated_at = ?
          WHERE id = ?`)
        .bind(url, artifactId, atIso, row.id),
    ]);
    return jsonResponse(200, {
      request: {
        ...projectRequest({ ...row, updated_at: atIso }, url),
        event: { type: "subscription_link_reset", occurredAt: atIso },
      },
    });
  } catch {
    return jsonError(503, "subscription_unavailable");
  }
}
