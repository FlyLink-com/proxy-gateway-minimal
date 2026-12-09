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
// node decryption/rendering stays out of this module: protected blobs
// are backfilled to D1, but no secret protector is composed here, so
// rendered output carries owned servers only.

import { createHash } from "node:crypto";
import {
  generateClashProviderSubscription,
  generateClashProxyProvider,
  generateClashSubscription,
  subscriptionSummary,
} from "../../../server/services/clash-subscription.mjs";
import { createNodeRegistry } from "../../../server/services/subscriptions/node-registry.mjs";
import {
  generateSubscriptionExpiryNotice,
  SUBSCRIPTION_RENEWAL_URL,
} from "../../../server/services/subscription-expiry-notice.mjs";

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

function proxyConfigFromEnv(env) {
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

function requiresTenantMaterial(server) {
  const mode = String(server.credentialMode || server.dataPlaneCredentialMode || "")
    .trim().toLowerCase().replace(/[\s_]+/g, "-");
  return ["per-order", "per-order-credential", "per-user",
    "per-user-credential", "dedicated"].includes(mode);
}

function scopedProxyConfig(proxyConfig, tenant) {
  const registry = createNodeRegistry({ proxyConfig });
  const scoped = registry.cloneProxyConfigForSubscriptionOutput(tenant.node_id);
  return {
    ...scoped,
    servers: (scoped.servers || []).filter((server) => !requiresTenantMaterial(server)),
  };
}

async function usageForTenant(db, tenantId) {
  try {
    const row = await db.prepare(
      `SELECT COALESCE(SUM(r.upload_bytes),0) AS up,
              COALESCE(SUM(r.download_bytes),0) AS down,
              COALESCE(MAX(e.traffic_limit_bytes),0) AS total
         FROM platform_issued_subscription_links l
         JOIN platform_issuance_requests q ON q.id = l.request_id
         LEFT JOIN platform_entitlements e ON e.id = q.entitlement_id
         LEFT JOIN platform_usage_rollups r ON r.request_id = q.id
        WHERE l.tenant_ref = ?`).bind(tenantId).first();
    if (!row) return null;
    return {
      uploadBytes: Number(row.up) || 0,
      downloadBytes: Number(row.down) || 0,
      totalBytes: Number(row.total) || 0,
    };
  } catch { return null; }
}

function yamlResponse(yaml, tenant, usage) {
  const headers = {
    "content-type": "application/x-yaml; charset=utf-8",
    "cache-control": "no-cache, no-store, must-revalidate",
    pragma: "no-cache",
    "profile-web-page-url": "https://www.gccwebos.com/",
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

function expiredResponse(providerOnly) {
  return new Response(generateSubscriptionExpiryNotice({ providerOnly }), {
    status: 403,
    headers: {
      "content-type": "application/x-yaml; charset=utf-8",
      "cache-control": "no-cache, no-store, must-revalidate",
      pragma: "no-cache",
      "profile-web-page-url": SUBSCRIPTION_RENEWAL_URL,
      "x-subscription-status": "expired",
    },
  });
}

async function renderForTenant(request, env, tenant, kind, rawArtifact) {
  const status = tenantStatus(tenant);
  if (status === "disabled") return jsonError(403, "subscription_disabled", "Subscription disabled");
  if (status === "expired") return expiredResponse(kind === "provider");
  const proxyConfig = proxyConfigFromEnv(env);
  if (!proxyConfig) return jsonError(503, "subscription_runtime_unavailable", "subscription runtime is unavailable");
  const scoped = scopedProxyConfig(proxyConfig, tenant);
  if (!scoped.servers.length) return jsonError(403, "subscription_node_unavailable", "Subscription node unavailable");
  const usage = await usageForTenant(env.CONTROL_DB, tenant.id);
  const lifecycle = { status, expiresAt: tenant.expires_at, validUntil: tenant.expires_at, usage };
  try {
    if (kind === "provider") {
      return yamlResponse(generateClashProxyProvider(scoped, { lifecycle }), tenant, usage);
    }
    if (kind === "profile") {
      const origin = new URL(request.url).origin;
      const providerUrl = `${origin}/sub/a/${encodeURIComponent(rawArtifact)}/provider.yaml`;
      return yamlResponse(
        generateClashProviderSubscription(scoped, { providerUrl, lifecycle }), tenant, usage);
    }
    return yamlResponse(generateClashSubscription(scoped, { lifecycle }), tenant, usage);
  } catch {
    return jsonError(503, "subscription_runtime_unavailable", "subscription runtime is unavailable");
  }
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
  if (!artifact) return jsonError(404, "not_found", "Not found");
  if (artifact.artifact_status === "revoked") {
    return jsonError(410, "subscription_artifact_revoked", "Subscription artifact revoked");
  }
  if (artifact.artifact_status === "rotated") {
    return jsonError(410, "subscription_artifact_rotated", "Subscription artifact rotated");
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
      if (!temp) return jsonError(401, "unauthorized", "Unauthorized");
      if (Date.parse(temp.temp_expires_at) <= Date.now()) {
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
