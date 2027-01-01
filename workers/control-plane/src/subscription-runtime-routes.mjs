// Subscription runtime rendering on the Worker (takeover batch
// 2026-12-09). Mirrors the BWH routes in server/routes/subscription.mjs
// + core resolve semantics:
//   GET /sub/a/:artifact                 clash subscription yaml
//   GET /sub/a/:artifact/profile.yaml    provider-mode profile yaml
//   GET /sub/a/:artifact/provider.yaml   proxy-provider yaml
//   GET /sub/clash.yaml?token=           legacy token subscription
//   GET /api/subscription/status         summary projection
// Auth is by SHA-256 hash lookup only (artifact_hash / token_hash in
// the D1 runtime tables backfilled from BWH); raw secrets are never
// stored or logged. Rendering reuses the BWH clash generator and node
// registry verbatim via relative import, scoped to the tenant node.
// The proxy server config (node credentials) arrives only as the
// SUBSCRIPTION_PROXY_CONFIG_JSON secret binding; absent/invalid config
// or a closed domain switch fails closed with 503 and zero rendering.
// Per-order credential servers are dropped when no tenant material is
// available, matching BWH applyTenantCredentialMaterial. Third-party
// nodes render from the D1 protected blobs decrypted with the
// THIRD_PARTY_SUBSCRIPTION_SECRET_KEY secret binding (same v2
// aes-256-gcm protector as BWH), selected by the tenant's bound
// entitlement plan exactly like BWH applyThirdPartyProxyConfig
// (distribution disabled there: third-party servers append to owned;
// a stored distribution route, when present, selects owned-only or
// the routed third-party subset). A resolved plan with active nodes
// but a missing/invalid secret fails closed instead of silently
// degrading to owned-only after cutover.

import { createHash } from "node:crypto";
import { configuredPublicOrigin } from "./subscription-public-base.mjs";
import {
  generateClashProviderSubscription,
  generateClashProxyProvider,
  generateClashSubscription,
  subscriptionSummary,
} from "../../../server/services/clash-subscription.mjs";
import { createNodeRegistry } from "../../../server/services/subscriptions/node-registry.mjs";
import {
  generateSubscriptionExpiryNotice,
  generateSubscriptionQuotaExhaustedNotice,
  SUBSCRIPTION_RENEWAL_URL,
} from "../../../shared/domain/subscription/subscription-expiry-notice.mjs";
import { createPortalTotpSecretProtector } from "../../../shared/domain/security/portal-totp-verifier.mjs";
import {
  bilingualThirdPartyName,
  decorateThirdPartyServers,
  FLINK_AD_SERVERS,
  nameOwnServers,
  THIRD_PARTY_NAME_INDEX,
  THIRD_PARTY_NAME_RESERVATIONS,
  thirdPartyDisplayNameBase,
} from "../../../server/services/platform/third-party-subscription-render.mjs";
import { resolveThirdPartyPlanIdFromBinding } from "../../../server/services/platform/third-party-subscription-tier.mjs";
import {
  displayCycleUsageFromRollup, usageCycleFiltersForBinding,
  usageCycleForBinding,
} from "../../../shared/domain/billing/usage-billing-cycle.mjs";
import { enforcedExtraBytes } from "./slope-billing.mjs";
import {
  activatePendingLink, activationForTenant, voidPendingLink,
} from "./subscription-activation.mjs";
import { filterServersBySupply, supplyForTenant } from
  "./subscription-supply.mjs";
import {
  nodeRenderFromD1Enabled, resolveOwnedServers,
} from "./node-skeleton.mjs";
import {
  recordRenderOutcome,
  recordSubscriptionRenderHeartbeatDetailed,
} from "./ops-health-signals.mjs";
import { applyProtocolHealthFilter } from
  "./node-protocol-health-filter.mjs";
import { log } from "./structured-log.mjs";

const sha256Hex = (value) => createHash("sha256").update(String(value), "utf8").digest("hex");

function jsonError(status, code, message) {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status, headers: { "content-type": "application/json; charset=utf-8" },
  });
}

// Domain switch: production rendering only when the subscription
// batch switch is exactly "true" in production mode; synthetic_only
// keeps the isolated slice testable. Anything else fails closed.
export function subscriptionRuntimeEnabled(env) {
  if (env?.BUSINESS_WRITE_ISOLATION_MODE === "synthetic_only") return true;
  return env?.BUSINESS_WRITE_ISOLATION_MODE === "production"
    && env?.BUSINESS_WRITE_PRODUCTION_ENABLED === "true"
    && env?.SUBSCRIPTION_WRITE_PRODUCTION_ENABLED === "true";
}

export function proxyConfigFromEnv(env) {
  const raw = env?.SUBSCRIPTION_PROXY_CONFIG_JSON;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 262144) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
        || !Array.isArray(parsed.servers) || parsed.servers.length === 0) return null;
    return parsed;
  } catch { return null; }
}

function tenantStatus(tenant, now = new Date()) {
  if (tenant.status === "disabled") return "disabled";
  const expiry = Date.parse(tenant.expires_at);
  if (!Number.isFinite(expiry)) return "disabled";
  if (expiry <= now.getTime()) return "expired";
  return expiry <= now.getTime() + 7 * 86_400_000 ? "expiring" : "active";
}

export function requiresTenantMaterial(server) {
  const mode = String(server.credentialMode || server.dataPlaneCredentialMode || "")
    .trim().toLowerCase().replace(/[\s_]+/g, "-");
  return ["per-order", "per-order-credential", "per-user",
    "per-user-credential", "dedicated"].includes(mode);
}

function protocolFor(server) {
  const raw = String(server.protocol || server.clashType || server.type || "ss")
    .trim().toLowerCase();
  if (["ss", "shadowsocks", "shadowsocks-libev", "shadowsocks-rust"].includes(raw)) return "ss";
  if (raw === "hysteria2" || raw === "hy2") return "hysteria2";
  return raw;
}

// BWH resolves ${ENV} placeholders in proxy-servers.json at load time
// (server/services/config.mjs). If the raw file reaches the Worker
// secret unresolved, reality-opts.public-key renders as the literal
// placeholder and Clash rejects the whole subscription ("invalid
// REALITY public key"). Drop any server whose non-material fields are
// still placeholders or whose REALITY key is not a 43-char base64url
// X25519 public key, instead of emitting an invalid config.
const PLACEHOLDER = /^\$\{[A-Z0-9_]+\}$/;
export function serverRenderable(server) {
  const reality = server.realityOpts || server["reality-opts"] || server.realityOptions || {};
  const fields = [server.host, server.sni, server.serverName, server.servername,
    reality.publicKey, reality["public-key"], reality.shortId, reality["short-id"]];
  if (fields.some((v) => typeof v === "string" && PLACEHOLDER.test(v.trim()))) return false;
  const publicKey = String(reality.publicKey || reality["public-key"] || "").trim();
  if (publicKey && !/^[A-Za-z0-9_-]{43}$/.test(publicKey)) return false;
  const shortId = String(reality.shortId || reality["short-id"] || "").trim();
  if (shortId && !/^[0-9a-fA-F]{2,16}$/.test(shortId)) return false;
  return true;
}

export function applyMaterial(server, material) {  const protocol = protocolFor(server);
  if (protocol === "vless") return { ...server, uuid: material.uuid };
  if (protocol === "hysteria2") {
    return { ...server, password: material.credentialRef
      ? `${material.credentialRef}:${material.password}` : material.password };
  }
  if (protocol === "ss") {
    const serverPassword = String(server.serverPassword || server["server-password"] || "").trim();
    return { ...server, password: serverPassword
      ? `${serverPassword}:${material.password}` : material.password };
  }
  return { ...server, uuid: material.uuid, password: material.password };
}

// Per-order servers need the tenant's edge credential material, which
// BWH resolved from its local material file. On the Worker the same
// material lives encrypted in D1 (subscription_credential_materials,
// protector key = THIRD_PARTY_SUBSCRIPTION_SECRET_KEY binding), keyed
// by the edge credential ref bound to the tenant's issued request.
// Without this every production node (all per-order) was dropped and
// rendering failed 403 node-unavailable after the sub cutover.
async function tenantMaterials(env, tenant) {
  const materials = new Map();
  let protector;
  try {
    protector = createPortalTotpSecretProtector({
      key: env.THIRD_PARTY_SUBSCRIPTION_SECRET_KEY,
    });
  } catch { return materials; }
  const id = String(tenant.id || "").trim();
  if (!id) return materials;
  try {
    const { results } = await env.CONTROL_DB.prepare(
      `SELECT c.edge_channel_ref AS channel, c.edge_credential_ref AS ref,
              m.protected_material AS protected
         FROM platform_portal_edge_credentials c
         JOIN subscription_credential_materials m
           ON m.credential_ref = c.edge_credential_ref
        WHERE c.request_id IN (
                SELECT request_id FROM platform_issued_subscription_links
                 WHERE tenant_ref IN (?, ?)
                 ORDER BY updated_at DESC, id DESC LIMIT 1)
           OR c.request_id IN (
                SELECT id FROM platform_portal_access_requests
                 WHERE tenant_id = ?)`).bind(id, safeTenantRef(id), id).all();
    for (const row of results || []) {
      try {
        const plain = protector.unprotect(row.protected);
        const material = typeof plain === "string" ? JSON.parse(plain) : null;
        if (material?.uuid && material?.password && row.channel) {
          materials.set(row.channel, { ...material, credentialRef: row.ref });
        }
      } catch { /* undecryptable row: server stays dropped, fail closed */ }
    }
  } catch { /* material table absent: fail closed like before */ }
  return materials;
}

async function scopedProxyConfig(env, proxyConfig, tenant) {
  const registry = createNodeRegistry({ proxyConfig });
  const scoped = registry.cloneProxyConfigForSubscriptionOutput(tenant.node_id);
  const servers = (scoped.servers || []).filter(serverRenderable);
  if (!servers.some(requiresTenantMaterial)) {
    return { ...scoped, servers: nameOwnServers(servers) };
  }
  const materials = await tenantMaterials(env, tenant);
  return {
    ...scoped,
    servers: nameOwnServers(servers.flatMap((server) => {
      if (!requiresTenantMaterial(server)) return [server];
      const material = materials.get(server.name) || materials.get(server.id);
      return material ? [applyMaterial(server, material)] : [];
    })),
  };
}


const safeTenantRef = (tenantId) =>
  `tenantref_${createHash("sha256").update(String(tenantId)).digest("hex").slice(0, 16)}`;

// D1 mirror of BWH getThirdPartySubscriptionEligibilityByTenantRefs:
// bound only when every latest link per alias is active/issued with
// an active entitlement+account inside its validity window and no
// concurrent live binding points at a different owner/entitlement.
async function thirdPartyPlanForTenant(db, tenant, status, pendingActivation = false) {
  const id = String(tenant.id || "").trim();
  if (!id || id.length > 512) return null;
  const refs = [...new Set([id, safeTenantRef(id)])];
  const placeholders = refs.map(() => "?").join(", ");
  const atMs = Date.now();
  const { results: rows } = await db.prepare(
    `SELECT l.id, l.tenant_ref, l.status AS link_status,
            r.account_id, r.entitlement_id, r.status AS request_status,
            e.account_id AS entitlement_account_id, e.status AS entitlement_status,
            e.plan, e.traffic_limit_bytes, e.valid_from, e.valid_until,
            a.status AS account_status, p.status AS portal_status
       FROM platform_issued_subscription_links l
       LEFT JOIN platform_issuance_requests r ON r.id = l.request_id
       LEFT JOIN platform_entitlements e ON e.id = r.entitlement_id
       LEFT JOIN platform_accounts a ON a.id = r.account_id
       LEFT JOIN platform_portal_access_requests p ON p.id = r.id
      WHERE l.tenant_ref IN (${placeholders})
      ORDER BY l.created_at DESC, l.id DESC`).bind(...refs).all();
  if (!rows.length) return null;
  const valid = (row) => {
    const fromMs = Date.parse(row.valid_from);
    const untilMs = Date.parse(row.valid_until);
    return row.link_status === "active" && row.request_status === "issued"
      && row.entitlement_status === "active" && row.account_status === "active"
      && row.account_id === row.entitlement_account_id
      && (row.portal_status == null || ["delivered", "issued"].includes(row.portal_status))
      && Number.isFinite(fromMs) && Number.isFinite(untilMs)
      // Pending first-pull activation: the placeholder window may
      // already have passed inside the 90-day activation window;
      // this pull shifts it, so eligibility must not key off it.
      && (pendingActivation || (fromMs <= atMs && atMs < untilMs));
  };
  const latest = new Map();
  for (const row of rows) if (!latest.has(row.tenant_ref)) latest.set(row.tenant_ref, row);
  if ([...latest.values()].some((row) => !valid(row))) return null;
  const binding = latest.values().next().value;
  if (rows.some((row) => valid(row) && (row.account_id !== binding.account_id
      || row.entitlement_id !== binding.entitlement_id))) return null;
  return resolveThirdPartyPlanIdFromBinding(
    { plan: binding.plan, trafficLimitBytes: binding.traffic_limit_bytes }, status);
}

function protocolServerFromStoredNode(config, row) {
  const server = {
    ...config, id: row.id, sourceId: row.source_id, name: row.display_name,
    countryCode: row.country_code, region: row.region, protocol: row.protocol,
    thirdParty: true, autoEligible: false, qualityClass: "",
  };
  const legacyDedupFingerprint = !Object.hasOwn(config, "dedupKey")
    && server.fingerprint === row.fingerprint;
  delete server.dedupKey;
  delete server.adminDisplayName;
  if (Object.hasOwn(config, "adminDisplayName")) server.thirdPartyDisplayAlias = config.adminDisplayName;
  delete server.adminCountryCode;
  if (Object.hasOwn(config, "adminCountryCode")) server.thirdPartyCountryOverride = config.adminCountryCode;
  delete server.adminDisabled;
  delete server.thirdPartyNameIndex;
  delete server.thirdPartyNameReservations;
  if (legacyDedupFingerprint) delete server.fingerprint;
  return server;
}

// D1 mirror of BWH listActiveServersForPlan (same row order, paused
// tombstone name reservations, adminDisabled handling).
export async function thirdPartyServersForPlan(env, planId) {
  const { results: rows } = await env.CONTROL_DB.prepare(
    `SELECT n.id, n.source_id, n.fingerprint, n.display_name, n.country_code,
            n.region, n.protocol, n.protected_config, n.active
       FROM platform_third_party_nodes n
       JOIN platform_third_party_sources s ON s.id = n.source_id
       JOIN platform_third_party_source_tiers t ON t.source_id = n.source_id
      WHERE s.enabled = 1 AND t.plan_id = ?
      ORDER BY n.country_code ASC, n.fingerprint ASC, n.id ASC`).bind(planId).all();
  if (!rows.length) return [];
  let protector;
  try {
    protector = createPortalTotpSecretProtector({ key: env.THIRD_PARTY_SUBSCRIPTION_SECRET_KEY });
  } catch { return null; }
  const servers = [];
  let undecryptableActive = 0;
  const nameCounters = new Map();
  let nameReservations = [];
  for (const row of rows) {
    let config;
    try {
      const plain = protector.unprotect(row.protected_config);
      if (typeof plain !== "string" || !plain) throw new Error("unprotect_failed");
      config = JSON.parse(plain);
      if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("config_invalid");
    } catch {
      if (row.active === 1) undecryptableActive += 1;
      continue;
    }
    if (row.active !== 1 && config.adminDisabled !== true) continue;
    const index = (nameCounters.get(row.country_code) || 0) + 1;
    nameCounters.set(row.country_code, index);
    if (config.adminDisabled === true) {
      nameReservations.push(thirdPartyDisplayNameBase({
        countryCode: row.country_code, countryOverride: config.adminCountryCode,
        index, originalName: config.displayName || row.display_name,
        managedAlias: config.adminDisplayName,
      }));
    }
    if (row.active !== 1 || (Object.hasOwn(config, "adminDisabled") && config.adminDisabled !== false)) continue;
    const server = protocolServerFromStoredNode(config, row);
    server[THIRD_PARTY_NAME_INDEX] = index;
    if (nameReservations.length > 0) {
      server[THIRD_PARTY_NAME_RESERVATIONS] = nameReservations;
      nameReservations = [];
    }
    servers.push(server);
  }
  // Active rows exist for the plan but none decrypted/renderable:
  // secret or blob failure must not silently degrade after cutover.
  // Only paused/tombstone rows is a legitimately empty selection.
  if (!servers.length && undecryptableActive > 0) return null;
  return servers;
}

async function applyThirdPartyServers(env, tenant, status, scoped, pendingActivation = false) {
  let planId;
  try {
    planId = await thirdPartyPlanForTenant(
      env.CONTROL_DB, tenant, pendingActivation ? "active" : status,
      pendingActivation);
  }
  catch { return scoped; }
  if (!planId) return scoped;
  let route = null;
  try {
    route = await env.CONTROL_DB.prepare(
      "SELECT mode, node_ids_json FROM platform_subscription_distribution_routes WHERE plan_id=?")
      .bind(planId).first();
  } catch { route = null; }
  if (route?.mode === "owned") return scoped;
  let nodes;
  try { nodes = await thirdPartyServersForPlan(env, planId); }
  catch { return scoped; }
  if (nodes === null) return null;
  if (!nodes.length) return scoped;
  if (route?.mode === "third-party") {
    let selected;
    try { selected = new Set(JSON.parse(route.node_ids_json)); } catch { return null; }
    const active = nodes.filter((node) => selected.has(node.id));
    if (!active.length || active.length !== selected.size) return null;
    return { ...scoped, servers: [...FLINK_AD_SERVERS, ...decorateThirdPartyServers(active)] };
  }
  return { ...scoped, servers: [...scoped.servers, ...FLINK_AD_SERVERS, ...decorateThirdPartyServers(nodes, scoped.servers)] };
}

// Mirror BWH subscriptionTrafficUsage binding selection: the issued
// link's tenant_ref is the safe alias form (tenantref_<hash>) in
// production, never the raw tenant id, so match both refs. Binding
// is the latest active/issued link with an active entitlement.
// Usage is current-cycle usage from the D1 rollups by entitlement
// (same source as the portal /me/usage display): rollups are
// cumulative and each row carries a cycle baseline snapshot, so the
// monthly quota refreshes at the cycle boundary without deleting
// history. Legacy rows without a baseline have unknown cycle usage
// and contribute no known bytes to subscription-userinfo (display
// isolation; their historical cumulative must not read as current
// usage in clients). Falls back to current-cycle samples when no
// rollup exists yet.
async function usageForTenant(db, tenantId) {
  const id = String(tenantId || "").trim();
  if (!id) return null;
  try {
    const binding = await db.prepare(
      `SELECT q.id AS request_id, q.entitlement_id, e.plan,
              e.valid_from, e.valid_until, e.traffic_limit_bytes,
              p.edge_credential_ref
         FROM platform_issued_subscription_links l
         JOIN platform_issuance_requests q ON q.id = l.request_id
         JOIN platform_entitlements e ON e.id = q.entitlement_id
         LEFT JOIN platform_portal_access_requests p ON p.id = q.id
        WHERE l.status = 'active' AND q.status = 'issued'
          AND e.status = 'active' AND l.tenant_ref IN (?, ?)
        ORDER BY l.created_at DESC, l.id DESC LIMIT 1`)
      .bind(id, safeTenantRef(id)).first();
    if (!binding) return null;
    const totalBytes = Number(binding.traffic_limit_bytes) || 0;
    // Slope billing: enforced extra bytes for the current cycle
    // count toward the quota stop gate exactly as in quotaView /
    // quotaExhaustedEntitlements; shadow rows never do. Read
    // fault / pre-0047 yields 0 (raw caliber, no false stop).
    // Extra rides on downloadBytes so subscription-userinfo
    // (upload+download) matches the billed usedBytes clients see.
    const slopeExtraBytes = await enforcedExtraBytes(db, {
      entitlementId: binding.entitlement_id,
      cycleStartedAt: usageCycleForBinding({
        plan: binding.plan, validFrom: binding.valid_from,
        validUntil: binding.valid_until,
      }, new Date().toISOString())?.startedAt ?? null,
    });
    const withSlopeExtra = (usage) => ({
      ...usage,
      downloadBytes: usage.downloadBytes + slopeExtraBytes,
      usedBytes: usage.usedBytes + slopeExtraBytes,
      slopeExtraBytes,
    });
    const { results: rollupRows } = await db.prepare(
      `SELECT upload_bytes, download_bytes, total_bytes, cycle_started_at,
              cycle_baseline_upload_bytes, cycle_baseline_download_bytes,
              cycle_baseline_total_bytes
         FROM platform_usage_rollups WHERE entitlement_id = ?`)
      .bind(binding.entitlement_id).all();
    if (rollupRows.length > 0) {
      const nowIso = new Date().toISOString();
      let uploadBytes = 0, downloadBytes = 0, usedBytes = 0;
      for (const row of rollupRows) {
        const cycle = displayCycleUsageFromRollup(row, {
          plan: binding.plan, validFrom: binding.valid_from,
          validUntil: binding.valid_until,
        }, nowIso);
        uploadBytes += cycle.uploadBytes;
        downloadBytes += cycle.downloadBytes;
        usedBytes += cycle.totalBytes;
      }
      return withSlopeExtra({ uploadBytes, downloadBytes, usedBytes, totalBytes });
    }
    const cycle = usageCycleFiltersForBinding({
      plan: binding.plan, validFrom: binding.valid_from,
      validUntil: binding.valid_until,
    }, new Date().toISOString());
    const clauses = ["request_id = ?"];
    const params = [binding.request_id];
    if (cycle.observedFrom) { clauses.push("observed_at >= ?"); params.push(cycle.observedFrom); }
    if (cycle.observedTo) { clauses.push("observed_at < ?"); params.push(cycle.observedTo); }
    const samples = await db.prepare(
      `SELECT COUNT(*) AS c, COALESCE(SUM(upload_bytes),0) AS up,
              COALESCE(SUM(download_bytes),0) AS down
         FROM platform_usage_samples WHERE ${clauses.join(" AND ")}`)
      .bind(...params).first();
    if (samples && Number(samples.c) > 0) {
      const uploadBytes = Number(samples.up) || 0;
      const downloadBytes = Number(samples.down) || 0;
      return withSlopeExtra({
        uploadBytes,
        downloadBytes,
        usedBytes: uploadBytes + downloadBytes,
        totalBytes,
      });
    }
    if (binding.edge_credential_ref) {
      const rollup = await db.prepare(
        `SELECT upload_bytes, download_bytes, total_bytes, cycle_started_at,
                cycle_baseline_upload_bytes, cycle_baseline_download_bytes,
                cycle_baseline_total_bytes
           FROM platform_usage_rollups WHERE edge_credential_ref = ?`)
        .bind(binding.edge_credential_ref).first();
      if (rollup) {
        const cycle = displayCycleUsageFromRollup(rollup, {
          plan: binding.plan, validFrom: binding.valid_from,
          validUntil: binding.valid_until,
        }, new Date().toISOString());
        return withSlopeExtra({
          uploadBytes: cycle.uploadBytes,
          downloadBytes: cycle.downloadBytes,
          usedBytes: cycle.totalBytes,
          totalBytes,
        });
      }
    }
    return withSlopeExtra({ uploadBytes: 0, downloadBytes: 0, usedBytes: 0, totalBytes });
  } catch { return null; }
}

function yamlResponse(yaml, tenant, usage) {
  const headers = {
    "content-type": "application/x-yaml; charset=utf-8",
    "cache-control": "no-cache, no-store, must-revalidate",
    pragma: "no-cache",
    "profile-web-page-url": "https://flinkvpn.com/",
    "profile-title": "FLINK VPN",
    "profile-update-interval": "1",
    "content-disposition":
      "attachment; filename=\"FLINK VPN.yaml\"; filename*=UTF-8''FLINK%20VPN.yaml",
  };
  const expiry = Date.parse(tenant.expires_at);
  if (Number.isFinite(expiry)) {
    const u = usage || { uploadBytes: 0, downloadBytes: 0, totalBytes: 0 };
    headers["subscription-userinfo"] =
      `upload=${u.uploadBytes}; download=${u.downloadBytes}; total=${u.totalBytes}; expire=${Math.floor(expiry / 1000)}`;
    headers["x-subscription-expires-at"] = new Date(expiry).toISOString();
    headers["x-subscription-valid-until"] = new Date(expiry).toISOString();
  }
  return new Response(yaml, { status: 200, headers });
}

// Expired / quota notices must be HTTP 200, mirroring the BWH YAML
// routes: clients only replace their downloaded nodes on a successful
// refresh, so a 403 keeps the stale node list alive and cached
// third-party nodes (whose credentials cannot be revoked server-side)
// keep connecting after expiry. The 200 reject notice overwrites
// them on the next refresh.
function expiredResponse(providerOnly) {
  return new Response(generateSubscriptionExpiryNotice({ providerOnly }), {
    status: 200,
    headers: {
      "content-type": "application/x-yaml; charset=utf-8",
      "cache-control": "no-cache, no-store, must-revalidate",
      pragma: "no-cache",
      "profile-web-page-url": SUBSCRIPTION_RENEWAL_URL,
      "profile-title": "FLINK VPN",
    "profile-update-interval": "1",
      "content-disposition":
        "attachment; filename=\"FLINK VPN.yaml\"; filename*=UTF-8''FLINK%20VPN.yaml",
      "x-subscription-status": "expired",
    },
  });
}

// Quota exhausted mirrors the expired reject notice (no owned or
// third-party endpoints) but carries the real subscription-userinfo so
// clients show the exhausted quota instead of inventing zero usage.
function quotaExhaustedResponse(providerOnly, tenant, usage) {
  const headers = {
    "content-type": "application/x-yaml; charset=utf-8",
    "cache-control": "no-cache, no-store, must-revalidate",
    pragma: "no-cache",
    "profile-web-page-url": SUBSCRIPTION_RENEWAL_URL,
    "profile-title": "FLINK VPN",
    "profile-update-interval": "1",
    "content-disposition":
      "attachment; filename=\"FLINK VPN.yaml\"; filename*=UTF-8''FLINK%20VPN.yaml",
    "x-subscription-status": "quota_exhausted",
  };
  const expiry = Date.parse(tenant.expires_at);
  if (Number.isFinite(expiry)) {
    headers["subscription-userinfo"] =
      `upload=${usage.uploadBytes}; download=${usage.downloadBytes}; total=${usage.totalBytes}; expire=${Math.floor(expiry / 1000)}`;
    headers["x-subscription-expires-at"] = new Date(expiry).toISOString();
    headers["x-subscription-valid-until"] = new Date(expiry).toISOString();
  }
  return new Response(generateSubscriptionQuotaExhaustedNotice({ providerOnly }), {
    status: 200,
    headers,
  });
}

// Entitlement-window gate: tenant.expires_at alone is not the
// expiry truth. A queued plan extends the tenant vehicle past the
// bound entitlement's end, and Admin/giftcard vehicles can drift the
// other way, so a tenant that still looks active can sit on an
// entitlement that already ended (material sync and third-party
// selection already key off the entitlement window; rendering did
// not, so refresh kept handing out nodes). When the tenant has a
// bound entitlement (issued link or portal request) and none of them
// — nor any other in-window subscription entitlement on the account
// (queued renewal awaiting rebind) — is currently in window, the
// subscription is expired for distribution. Tenants with no binding
// at all (legacy) keep the tenant-expiry gate only; unreadable
// binding tables also fall back to it rather than false-stopping.
async function boundEntitlementExpired(db, tenant) {
  const id = String(tenant.id || "").trim();
  if (!id || id.length > 512 || !db) return false;
  const refs = [...new Set([id, safeTenantRef(id)])];
  const placeholders = refs.map(() => "?").join(", ");
  const atMs = Date.now();
  const inWindow = (row) => {
    const fromMs = Date.parse(row.valid_from);
    const untilMs = Date.parse(row.valid_until);
    return row.entitlement_status === "active"
      && Number.isFinite(fromMs) && Number.isFinite(untilMs)
      && fromMs <= atMs && atMs < untilMs;
  };
  let bound = [];
  try {
    const { results } = await db.prepare(
      `SELECT r.account_id, e.account_id AS entitlement_account_id,
              e.status AS entitlement_status, e.valid_from, e.valid_until,
              l.status AS link_status, r.status AS request_status,
              a.status AS account_status, p.status AS portal_status
         FROM platform_issued_subscription_links l
         LEFT JOIN platform_issuance_requests r ON r.id = l.request_id
         LEFT JOIN platform_entitlements e ON e.id = r.entitlement_id
         LEFT JOIN platform_accounts a ON a.id = r.account_id
         LEFT JOIN platform_portal_access_requests p ON p.id = r.id
        WHERE l.tenant_ref IN (${placeholders})`).bind(...refs).all();
    bound = results || [];
  } catch { bound = []; }
  let portalBound = [];
  try {
    const { results } = await db.prepare(
      `SELECT p.portal_user_ref AS account_id,
              e.account_id AS entitlement_account_id,
              e.status AS entitlement_status, e.valid_from, e.valid_until,
              p.status AS portal_status
         FROM platform_portal_access_requests p
         LEFT JOIN platform_entitlements e ON e.id = p.entitlement_ref
        WHERE p.tenant_id = ?`).bind(id).all();
    portalBound = results || [];
  } catch { portalBound = []; }
  if (!bound.length && !portalBound.length) return false;
  const live = bound.some((row) => row.link_status === "active"
      && row.request_status === "issued"
      && row.account_id === row.entitlement_account_id
      && row.account_status === "active"
      && (row.portal_status == null
        || ["delivered", "issued"].includes(row.portal_status))
      && inWindow(row))
    || portalBound.some((row) => ["delivered", "issued"].includes(row.portal_status)
      && row.account_id === row.entitlement_account_id
      && inWindow(row));
  if (live) return false;
  // Queued renewal already in window on the account but not yet
  // rebound by the scheduler: do not expired-notice a paying user.
  // Technical far-future entitlements (data packs) do not count.
  const accountIds = [...new Set(
    [...bound, ...portalBound].map((row) => row.account_id).filter(Boolean))];
  if (accountIds.length) {
    try {
      const marks = accountIds.map(() => "?").join(", ");
      const { results } = await db.prepare(
        `SELECT valid_from, valid_until, status AS entitlement_status
           FROM platform_entitlements
          WHERE account_id IN (${marks}) AND status = 'active'
            AND plan <> 'admin_generated_link'`).bind(...accountIds).all();
      if ((results || []).some((row) => inWindow(row)
          && Date.parse(row.valid_until) < Date.UTC(2100, 0, 1))) {
        return false;
      }
    } catch { /* fall through to expired */ }
  }
  return true;
}

async function renderForTenantInner(request, env, tenant, kind, rawArtifact) {
  const status = tenantStatus(tenant);
  if (status === "disabled") return jsonError(403, "subscription_disabled", "Subscription disabled");
  // First-pull activation (opt-in Admin links): a pending row inside
  // its 90-day window bypasses the placeholder-window expiry gates
  // below and activates once rendering is known to be possible
  // (owned servers resolved), before usage/quota/third-party reads
  // so they all see the shifted window. Past the deadline the link
  // voids here (same expired口径) even if no sweep has run yet.
  // Links without a row (all stock links) are untouched.
  let activation;
  try {
    activation = await activationForTenant(env.CONTROL_DB, tenant.id);
  } catch {
    // Non-missing-table D1 read failure: fail the render instead of
    // guessing "no activation row" (placeholder window / no void).
    return jsonError(503, "subscription_runtime_unavailable", "subscription runtime is unavailable");
  }
  let pendingActivation = null;
  if (activation?.state === "pending") {
    if (Date.parse(activation.activation_deadline_at) <= Date.now()) {
      try {
        await voidPendingLink(
          env.CONTROL_DB, activation, new Date().toISOString());
      } catch { /* expired notice below either way */ }
      return expiredResponse(kind === "provider");
    }
    pendingActivation = activation;
  } else if (activation?.state === "voided") {
    return expiredResponse(kind === "provider");
  }
  if (!pendingActivation && status === "expired") {
    return expiredResponse(kind === "provider");
  }
  if (!pendingActivation
      && await boundEntitlementExpired(env.CONTROL_DB, tenant)) {
    return expiredResponse(kind === "provider");
  }
  // Quota gate before any rendering: current-cycle usage in the same
  // caliber as the display / quotaView (displayCycleUsageFromRollup
  // aggregated over the entitlement; legacy rows without a cycle
  // baseline contribute zero known bytes and never false-stop).
  // Checking here, before owned scoping and third-party selection,
  // cuts third-party nodes too: their traffic is not metered, so the
  // distribution layer is the only place they can be stopped. A
  // missing binding / unreadable usage (null) keeps the established
  // rendering path; an unmetered limit (total 0) never blocks.
  // While pending, quota is judged after activation re-anchors the
  // cycle (pre-activation usage must not block the first pull).
  let usage = pendingActivation
    ? null : await usageForTenant(env.CONTROL_DB, tenant.id);
  if (usage && usage.totalBytes > 0 && usage.usedBytes >= usage.totalBytes) {
    return quotaExhaustedResponse(kind === "provider", tenant, usage);
  }
  let proxyConfig = proxyConfigFromEnv(env);
  // Node skeleton phase 1: with NODE_RENDER_FROM_D1_ENABLED=true the
  // owned-node list comes from D1 (platform_node_channels), merged
  // over any remaining secret entries by mergeOwnedServers --
  // receipt-gated (only ready nodes render), degraded/disabled
  // authoritative channels are removed even if a stale secret entry
  // remains, and an adopted legacy node keeps its secret entry until
  // first ready so JP cannot be interrupted by adoption; a disabled/
  // retired adopted node is removed unconditionally. An
  // undecryptable D1 channel fails the whole render only when it
  // should render from D1 (ready + authoritative, or ready with no
  // secret fallback); other undecryptable channels drop / keep
  // their secret entry per mergeOwnedServers. The secret
  // package may then shrink under the 5.1 kB limit or disappear
  // entirely (absent secret + D1 mode = D1 servers only). Default
  // off: rendering is byte-identical to the secret-only path.
  if (nodeRenderFromD1Enabled(env)) {
    const base = proxyConfig ?? { servers: [] };
    let resolved;
    try {
      resolved = await resolveOwnedServers({
        db: env.CONTROL_DB, env, secretServers: base.servers,
      });
    } catch {
      return jsonError(503, "subscription_runtime_unavailable", "subscription runtime is unavailable");
    }
    if (resolved.shouldFail.length > 0) {
      return jsonError(503, "subscription_runtime_unavailable", "subscription runtime is unavailable");
    }
    proxyConfig = { ...base, servers: resolved.servers };
    // An empty owned list (every owned channel removed by D1
    // state, or no secret package and no D1 channels yet) is not
    // by itself node-unavailable: third-party composition below
    // may still yield a renderable subscription (mixed and
    // third-party routes), and only the composed, supply-filtered
    // scoped check decides the 403 -- before any first-pull
    // activation is consumed, so an empty result never burns it.
    // Route=owned / no third-party nodes still ends at that 403.
  }
  if (!proxyConfig) return jsonError(503, "subscription_runtime_unavailable", "subscription runtime is unavailable");
  const owned = await scopedProxyConfig(env, proxyConfig, tenant);
  // Per-link supply selection (default all+all for stock links):
  // filter owned + third-party after composition, so only-own,
  // only-third-party and single-node selections all render exactly
  // what was chosen. An empty result fails like node-unavailable
  // before any activation is consumed.
  let supply;
  try {
    supply = await supplyForTenant(env.CONTROL_DB, tenant.id);
  } catch {
    // Same fail-closed口径: never widen to all+all on a read error.
    return jsonError(503, "subscription_runtime_unavailable", "subscription runtime is unavailable");
  }
  const composed = await applyThirdPartyServers(
    env, tenant, status, owned, Boolean(pendingActivation));
  if (!composed) {
    return jsonError(503, "subscription_runtime_unavailable", "subscription runtime is unavailable");
  }
  let scoped = {
    ...composed,
    servers: filterServersBySupply(composed.servers, supply),
  };
  // Batch 0 light linkage: a JP protocol whose collector heartbeat
  // is proven stale (>15 min, collector_stall caliber) is not
  // handed out in this render; a fresh heartbeat restores it on
  // the next pull (stateless read-time derivation, no persisted
  // removal state). Missing/unreadable heartbeat evidence never
  // removes anything (fail-open). The supply-zero guard inside the
  // filter keeps a link from being emptied by a removal. Trace is
  // the structured log lines below, keyed by the same
  // nodeRef+collectorKey as the collector_stall alert
  // (stall:<nodeRef>:<collectorKey>) so an alert and the render
  // removals it caused can be correlated after the fact.
  // Retirement: delete this block with node-protocol-health-filter
  // when D1 skeleton rendering goes live (see that module header).
  const health = await applyProtocolHealthFilter({
    db: env.CONTROL_DB, servers: scoped.servers,
  });
  if (!health.readOk) {
    log("warn", "subscription_render_protocol_health_read_failed", {
      subjectRef: "node-vultr-jp-01",
      errorShape: "heartbeat_read_failed_fail_open",
    });
  } else if (health.guarded) {
    log("warn", "subscription_render_protocol_removal_guarded", {
      subjectRef: "node-vultr-jp-01",
      errorShape: "supply_zero_guard",
      removedCount: health.removed.length,
      protocols: [...new Set(health.removed.map((t) => t.collectorKey))].join(","),
    });
  } else if (health.removed.length > 0) {
    scoped = { ...scoped, servers: health.servers };
    log("warn", "subscription_render_protocol_removed_stale", {
      subjectRef: "node-vultr-jp-01",
      removedCount: health.removed.length,
      protocols: [...new Set(health.removed.map((t) => t.collectorKey))].join(","),
      channels: health.removed.map((t) => t.server.name).join(","),
    });
  }
  // Ads-only (infoSlot) does not count as a node: fail before any
  // first-pull activation is consumed.
  if (!scoped.servers.some((server) => !server.infoSlot)) {
    return jsonError(403, "subscription_node_unavailable", "Subscription node unavailable");
  }
  let effectiveStatus = status;
  if (pendingActivation) {
    // Rendering is possible; this pull activates. A failed shift
    // fails closed (503) instead of handing out nodes on the
    // placeholder window. first_seen_at is stamped by the caller
    // on the same 200, next to this hook.
    try {
      const shifted = await activatePendingLink(
        env.CONTROL_DB, pendingActivation, new Date().toISOString());
      tenant.expires_at = shifted.validUntil;
    } catch {
      return jsonError(503, "subscription_runtime_unavailable", "subscription runtime is unavailable");
    }
    effectiveStatus = tenantStatus(tenant);
    usage = await usageForTenant(env.CONTROL_DB, tenant.id);
    if (usage && usage.totalBytes > 0 && usage.usedBytes >= usage.totalBytes) {
      return quotaExhaustedResponse(kind === "provider", tenant, usage);
    }
  }
  const lifecycle = { status: effectiveStatus, expiresAt: tenant.expires_at, validUntil: tenant.expires_at, usage };
  let yaml;
  try {
    if (kind === "provider") {
      yaml = generateClashProxyProvider(scoped, { lifecycle });
    } else if (kind === "profile") {
      // Configured public origin wins (https anywhere; http
      // loopback only in desktop isolated mode); otherwise the
      // request origin, as before.
      const origin = configuredPublicOrigin(env)
        ?? new URL(request.url).origin;
      const providerUrl = `${origin}/sub/a/${encodeURIComponent(rawArtifact)}/provider.yaml`;
      yaml = generateClashProviderSubscription(
        scoped, { providerUrl, lifecycle });
    } else {
      yaml = generateClashSubscription(scoped, { lifecycle });
    }
  } catch {
    return jsonError(503, "subscription_runtime_unavailable", "subscription runtime is unavailable");
  }
  // Render-success heartbeat for the Admin subscription light
  // (0046): only a real node yaml reaches here -- expired/quota
  // reject notices return earlier and must not count as proof
  // rendering works. Single-row, SQL-throttled to one update a
  // minute, fail-open, and records no token/user/tenant.
  // A batch: the write result is classified, never swallowed --
  // a failed stamp lands in the heartbeat_write_failure minute
  // bucket + classified log, so "zero heartbeat rows" can be
  // told apart from "no renders reached here".
  const heartbeat = await recordSubscriptionRenderHeartbeatDetailed(
    env.CONTROL_DB);
  if (!heartbeat.ok) {
    await recordRenderOutcome(env.CONTROL_DB, {
      kind, outcome: "heartbeat_write_failure",
    });
  }
  return yamlResponse(yaml, tenant, usage);
}

// Outcome classification for the minute buckets (A batch):
// rendered = real node yaml (200 without a reject marker);
// business_reject = expired/quota notice (also HTTP 200, marked
// x-subscription-status) or a 4xx refusal; system_failure =
// 5xx. Counts only -- no token/user/tenant is recorded. The
// buckets feed the reserved 15-minute success rate
// (rendered / (rendered + system_failure)); profile and
// provider stay separate kinds so one client refresh is never
// read as two users.
async function renderForTenant(request, env, tenant, kind, rawArtifact) {
  const response = await renderForTenantInner(
    request, env, tenant, kind, rawArtifact);
  const rejectMarker = response.headers.get("x-subscription-status");
  const outcome = response.status >= 500 ? "system_failure"
    : response.status === 200 && !rejectMarker ? "rendered"
      : "business_reject";
  await recordRenderOutcome(env.CONTROL_DB, { kind, outcome });
  return response;
}

async function touchTenant(db, tenantId) {
  try {
    await db.prepare("UPDATE subscription_tenants SET last_used_at=? WHERE id=?")
      .bind(new Date().toISOString(), tenantId).run();
  } catch { /* metadata write never breaks rendering */ }
}

export async function handleSubscriptionArtifact(request, env, rawArtifact, kind = "full") {
  if (request.method !== "GET") return jsonError(405, "method_not_allowed", "method not allowed");
  if (!subscriptionRuntimeEnabled(env) || !env?.CONTROL_DB) {
    return jsonError(503, "subscription_runtime_unavailable", "subscription runtime is unavailable");
  }
  const secret = String(rawArtifact || "").replace(/\.yaml$/i, "");
  if (!secret || secret.length > 512) return jsonError(404, "not_found", "Not found");
  let artifact;
  try {
    artifact = await env.CONTROL_DB.prepare(
      `SELECT a.id AS artifact_id, a.status AS artifact_status, t.*
         FROM subscription_artifacts a
         JOIN subscription_tenants t ON t.id = a.tenant_id
        WHERE a.artifact_hash = ?`).bind(sha256Hex(secret)).first();
  } catch {
    return jsonError(503, "subscription_runtime_unavailable", "subscription runtime is unavailable");
  }
  if (!artifact || artifact.artifact_status === "revoked"
      || artifact.artifact_status === "rotated") {
    await recordRenderOutcome(env.CONTROL_DB, {
      kind, outcome: "business_reject",
    });
    if (!artifact) return jsonError(404, "not_found", "Not found");
    return jsonError(410,
      artifact.artifact_status === "revoked"
        ? "subscription_artifact_revoked"
        : "subscription_artifact_rotated",
      artifact.artifact_status === "revoked"
        ? "Subscription artifact revoked"
        : "Subscription artifact rotated");
  }
  const response = await renderForTenant(request, env, artifact, kind, secret);
  if (response.status === 200) {
    try {
      const now = new Date().toISOString();
      await env.CONTROL_DB.prepare(
        `UPDATE subscription_artifacts
            SET last_seen_at=?, first_seen_at=COALESCE(first_seen_at,?),
                refresh_count=refresh_count+1, updated_at=?
          WHERE id=?`).bind(now, now, now, artifact.artifact_id).run();
    } catch { /* metadata only */ }
    await touchTenant(env.CONTROL_DB, artifact.id);
  }
  return response;
}

export async function handleSubscriptionToken(request, env) {
  if (request.method !== "GET") return jsonError(405, "method_not_allowed", "method not allowed");
  if (!subscriptionRuntimeEnabled(env) || !env?.CONTROL_DB) {
    return jsonError(503, "subscription_runtime_unavailable", "subscription runtime is unavailable");
  }
  const token = new URL(request.url).searchParams.get("token") || "";
  if (!token || token.length > 512) return jsonError(401, "unauthorized", "Unauthorized");
  const hash = sha256Hex(token);
  let tenant;
  try {
    tenant = await env.CONTROL_DB.prepare(
      "SELECT * FROM subscription_tenants WHERE token_hash=?").bind(hash).first();
    if (!tenant) {
      const temp = await env.CONTROL_DB.prepare(
        `SELECT l.expires_at AS temp_expires_at, t.*
           FROM subscription_temp_links l
           JOIN subscription_tenants t ON t.id = l.tenant_id
          WHERE l.token_hash = ?`).bind(hash).first();
      if (!temp) {
        await recordRenderOutcome(env.CONTROL_DB, {
          kind: "full", outcome: "business_reject",
        });
        return jsonError(401, "unauthorized", "Unauthorized");
      }
      if (Date.parse(temp.temp_expires_at) <= Date.now()) {
        await recordRenderOutcome(env.CONTROL_DB, {
          kind: "full", outcome: "business_reject",
        });
        return jsonError(403, "subscription_link_expired", "Subscription link expired");
      }
      tenant = temp;
    }
  } catch {
    return jsonError(503, "subscription_runtime_unavailable", "subscription runtime is unavailable");
  }
  const response = await renderForTenant(request, env, tenant, "full", "");
  if (response.status === 200) await touchTenant(env.CONTROL_DB, tenant.id);
  return response;
}

export async function handleSubscriptionStatus(request, env) {
  if (request.method !== "GET") return jsonError(405, "method_not_allowed", "method not allowed");
  if (!subscriptionRuntimeEnabled(env)) {
    return jsonError(503, "subscription_runtime_unavailable", "subscription runtime is unavailable");
  }
  const proxyConfig = proxyConfigFromEnv(env);
  if (!proxyConfig) return jsonError(503, "subscription_runtime_unavailable", "subscription runtime is unavailable");
  return new Response(JSON.stringify(subscriptionSummary({ proxyConfig })), {
    status: 200, headers: { "content-type": "application/json; charset=utf-8" },
  });
}
