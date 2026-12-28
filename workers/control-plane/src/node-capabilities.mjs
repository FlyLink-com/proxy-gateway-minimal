// Admin node-skeleton capability model (phase 1, 2026-12-28).
//
// Mirrors the giftcard capability pattern (giftcard-capabilities.mjs)
// with node-owned metadata keys: the bound account's
// metadata_json.node_role ("super_admin" | anything else) and
// metadata_json.node_capabilities (explicit grant array).
// support_role / giftcard_role are deliberately NOT consulted: node
// registration issues install tokens and per-node keys, so its
// authorization must not couple to客服 or giftcard issuance.
// wallet.write is never inherited either.
//
// - super_admin: node.write + node.read.
// - explicit grants: exactly the listed capabilities (so a read-only
//   operator can hold node.read alone).
// - everyone else (including a plain admin with no grants): NO node
//   capability at all, not even read. Node detail exposes topology,
//   quota and key metadata and stays fail-closed.
//
// This module only READS what an authorized operator wrote into
// metadata_json; it grants nothing and seeds nothing. Writing
// node_role/node_capabilities values is a separate data action
// requiring its own approval (same rule as giftcard).

export const NODE_CAPABILITIES = Object.freeze([
  "node.write",
  "node.read",
]);

export const NODE_WRITE = "node.write";
export const NODE_READ = "node.read";

const NODE_CAPABILITY_SET = new Set(NODE_CAPABILITIES);

function parseNodeGrants(metadataJson) {
  if (typeof metadataJson !== "string" || metadataJson.length === 0) {
    return { role: "admin", grants: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(metadataJson);
  } catch {
    return { role: "admin", grants: [] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { role: "admin", grants: [] };
  }
  const role = typeof parsed.node_role === "string" ? parsed.node_role : "admin";
  const grants = Array.isArray(parsed.node_capabilities)
    ? parsed.node_capabilities.filter(
        (capability) => typeof capability === "string" && NODE_CAPABILITY_SET.has(capability),
      )
    : [];
  return { role, grants };
}

// Resolve the effective node capability set for a bound account.
// Malformed metadata fails closed to no capabilities; a DB read
// failure propagates as node_capability_source_unavailable so the
// caller fails closed with 503 instead of guessing.
export async function resolveNodeCapabilitiesAndRole(db, accountId) {
  let row = null;
  try {
    row = await db
      .prepare("SELECT metadata_json FROM platform_accounts WHERE id = ?")
      .bind(accountId)
      .first();
  } catch {
    throw new Error("node_capability_source_unavailable");
  }
  if (!row) return { capabilities: [], role: "admin" };
  const { role, grants } = parseNodeGrants(row.metadata_json);
  if (role === "super_admin") {
    return { capabilities: [...NODE_CAPABILITIES], role };
  }
  return { capabilities: [...new Set(grants)], role: "admin" };
}

export async function resolveNodeCapabilities(db, accountId) {
  const { capabilities } = await resolveNodeCapabilitiesAndRole(db, accountId);
  return capabilities;
}

export function hasNodeCapability(capabilities, capability) {
  return Array.isArray(capabilities) && capabilities.includes(capability);
}
