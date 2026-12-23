// BE-GRANT-01 node ownership + config projection generation.
//
// The projection is generated server-side from the same node
// material the subscription renderer uses — never from a client
// supplied template or an injected builder:
//   owned nodes      SUBSCRIPTION_PROXY_CONFIG_JSON secret binding,
//                    subscription-eligible set from the node
//                    registry; per-order servers get the account's
//                    own edge credential material decrypted from D1
//                    (subscription_credential_materials), exactly
//                    like subscription rendering.
//   third-party      D1 protected blobs for the entitlement's
//                    distribution tier, honouring the stored
//                    distribution route (owned-only / routed
//                    subset), same selection as rendering.
// Ownership: the account must hold an active issued subscription
// binding for the current entitlement, and the requested node must
// be in the entitled set above. Unknown nodes and nodes outside
// the account's entitlement are refused identically
// (NODE_NOT_ENTITLED) so existence is not leaked. Material or
// secret failures fail closed as GRANT_CONFIG_UNAVAILABLE instead
// of inventing a config. Credentials appear only inside the
// returned projection bytes — never in logs, audit or errors.

import { generateClashProxyProvider } from "../../../server/services/clash-subscription.mjs";
import { createNodeRegistry } from "../../../server/services/subscriptions/node-registry.mjs";
import { createPortalTotpSecretProtector } from "../../../shared/domain/security/portal-totp-verifier.mjs";
import { resolveThirdPartyPlanIdFromBinding } from "../../../server/services/platform/third-party-subscription-tier.mjs";
import { proxyDisplayName } from "../../../shared/domain/subscription/proxy-display-name.mjs";
import { decorateThirdPartyServers } from "../../../server/services/platform/third-party-subscription-render.mjs";
import {
  applyMaterial, proxyConfigFromEnv, requiresTenantMaterial,
  serverRenderable, thirdPartyServersForPlan,
} from "./subscription-runtime-routes.mjs";

const enc = new TextEncoder();
const NOT_ENTITLED = { code: "NODE_NOT_ENTITLED", status: 403 };
const UNAVAILABLE = { code: "GRANT_CONFIG_UNAVAILABLE", status: 503 };

async function hasIssuedBinding(db, accountId, entitlementId) {
  const row = await db.prepare(
    `SELECT l.id FROM platform_issued_subscription_links l
       JOIN platform_issuance_requests r ON r.id = l.request_id
      WHERE l.status = 'active' AND r.status = 'issued'
        AND r.account_id = ? AND r.entitlement_id = ?
      LIMIT 1`,
  ).bind(accountId, entitlementId).first();
  return Boolean(row);
}

async function accountMaterials(env, accountId, entitlementId) {
  const materials = new Map();
  let protector;
  try {
    protector = createPortalTotpSecretProtector({
      key: env.THIRD_PARTY_SUBSCRIPTION_SECRET_KEY,
    });
  } catch { return materials; }
  try {
    const { results } = await env.CONTROL_DB.prepare(
      `SELECT c.edge_channel_ref AS channel, c.edge_credential_ref AS ref,
              m.protected_material AS protected
         FROM platform_portal_edge_credentials c
         JOIN subscription_credential_materials m
           ON m.credential_ref = c.edge_credential_ref
         JOIN platform_issuance_requests r ON r.id = c.request_id
        WHERE r.account_id = ? AND r.entitlement_id = ?
          AND r.status = 'issued'`,
    ).bind(accountId, entitlementId).all();
    for (const row of results || []) {
      try {
        const plain = protector.unprotect(row.protected);
        const material = typeof plain === "string" ? JSON.parse(plain) : null;
        if (material?.uuid && material?.password && row.channel) {
          materials.set(row.channel, { ...material, credentialRef: row.ref });
        }
      } catch { /* undecryptable row: node stays unavailable, fail closed */ }
    }
  } catch { /* material tables absent: fail closed like rendering */ }
  return materials;
}

async function distributionRoute(db, planId) {
  if (!planId) return null;
  try {
    return await db.prepare(
      "SELECT mode, node_ids_json FROM platform_subscription_distribution_routes WHERE plan_id=?",
    ).bind(planId).first();
  } catch { return null; }
}

// The subscription artifact renders proxyDisplayName(server)
// (subscriptionDisplayName alias for owned nodes, decorated
// "[3P] HK 1 | ..." label for third-party nodes) — that label is
// the only node identity the desktop client ever sees, so it sends
// it verbatim as node_id. Internal server.name / channel refs
// never reach the client. Match the rendered label exactly like
// rendering produces it, plus id/internal name for compatibility.
// (Yi 2026-12-23: owned US node refused NODE_NOT_ENTITLED because
// only the internal name was matched.)
function displayNameOf(server, index = 0) {
  try { return proxyDisplayName(server, index); }
  catch { return String(server?.name || ""); }
}
function nodeMatches(server, nodeId, index = 0) {
  return server.id === nodeId || server.name === nodeId
    || displayNameOf(server, index) === nodeId;
}

// Deterministic projection bytes (helper JSON v1 shape). The
// engine config is a single-proxy Mihomo document rendered by the
// same Clash generator as subscriptions; TUN is helper-owned
// (auto-route false), matching the helper session contract.
// Mode must be "rule": in "global" mode Mihomo routes via the
// GLOBAL group (default DIRECT) and ignores the MATCH rule, so
// traffic silently egresses direct despite a connected TUN
// (lucky true-machine finding, 2026-12-20).
export function projectionBytesForServer(server, mode) {
  const endpoint = String(server.host || server.server || "").trim();
  if (!endpoint) return null;
  const proxies = generateClashProxyProvider({ servers: [server] });
  if (!proxies.includes("- name:")) return null;
  const engineConfig = [
    "tun:",
    "  enable: true",
    "  device: FlyLinkTun",
    "  auto-route: false",
    "mode: rule",
    proxies.trimEnd(),
    "proxy-groups:",
    "  - name: FlyLink",
    "    type: select",
    `    proxies: [${JSON.stringify(displayNameOf(server))}]`,
    "rules:",
    "  - MATCH,FlyLink",
    "",
  ].join("\n");
  return enc.encode(JSON.stringify({
    version: 1,
    endpoint,
    dns: ["1.1.1.1"],
    tun: { name: "FlyLinkTun", mode: "engine", address4: "172.19.0.1/30", mtu: 1400 },
    killSwitch: mode === "kill-switch",
    allowLan: true,
    engineConfig,
  }));
}

// Returns { projection: Uint8Array } or { code, status } refusal.
// Refusals happen before Challenge claim, so a refused application
// does not burn the Challenge.
export async function resolveEntitledNodeProjection(
  env, { accountId, entitlement, nodeId, mode },
) {
  const db = env.CONTROL_DB;
  let bound;
  try {
    bound = await hasIssuedBinding(db, accountId, entitlement.id);
  } catch { return UNAVAILABLE; }
  if (!bound) return NOT_ENTITLED;

  const planId = resolveThirdPartyPlanIdFromBinding(
    { plan: entitlement.plan, trafficLimitBytes: entitlement.traffic_limit_bytes },
    "active");
  const route = await distributionRoute(db, planId);

  // Owned nodes (skipped when the distribution route is
  // third-party-only, mirroring subscription rendering).
  let ownedServers = [];
  if (route?.mode !== "third-party") {
    const proxyConfig = proxyConfigFromEnv(env);
    if (proxyConfig) {
      const registry = createNodeRegistry({ proxyConfig });
      ownedServers = registry.subscriptionEligibleServers()
        .filter(serverRenderable);
      const server = ownedServers.find((s, i) => nodeMatches(s, nodeId, i));
      if (server) {
        let resolved = server;
        if (requiresTenantMaterial(server)) {
          const materials = await accountMaterials(env, accountId, entitlement.id);
          const material = materials.get(server.name) || materials.get(server.id);
          if (!material) return UNAVAILABLE;
          resolved = applyMaterial(server, material);
        }
        const projection = projectionBytesForServer(resolved, mode);
        return projection ? { projection } : UNAVAILABLE;
      }
    }
  }

  // Third-party nodes for the entitlement's distribution tier.
  if (planId && route?.mode !== "owned") {
    let nodes;
    try { nodes = await thirdPartyServersForPlan(env, planId); }
    catch { return UNAVAILABLE; }
    if (nodes === null) return UNAVAILABLE;
    if (route?.mode === "third-party") {
      let selected;
      try { selected = new Set(JSON.parse(route.node_ids_json)); }
      catch { return UNAVAILABLE; }
      nodes = nodes.filter((n) => selected.has(n.id));
    }
    // Decorate exactly like subscription rendering so the
    // "[3P] HK 1 | Hong Kong 03" label the client sends matches.
    const decorated = decorateThirdPartyServers(
      nodes, route?.mode === "third-party" ? [] : ownedServers);
    const server = decorated.find((s, i) => nodeMatches(s, nodeId, i));
    if (server) {
      const projection = projectionBytesForServer(server, mode);
      return projection ? { projection } : UNAVAILABLE;
    }
  }

  return NOT_ENTITLED;
}
