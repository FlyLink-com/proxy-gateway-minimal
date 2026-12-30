// Admin ops-alert capability model (2026-12-29).
//
// Mirrors the giftcard/node/notification capability pattern with
// ops-owned metadata keys: the bound account's
// metadata_json.ops_role ("super_admin" | anything else) and
// metadata_json.ops_capabilities (explicit grant array).
// support_role / giftcard_role / node_role / notification_role are
// deliberately NOT consulted: reading and acking ops alerts is its
// own authorization and must not couple to客服, issuance, node
// registration (which issues install tokens and per-node keys) or
// broadcast roles. wallet.write is never inherited either.
//
// Why a separate domain: alarm phase 1 originally reused
// node.read/node.write, but no production account was ever seeded
// with node_role/node_capabilities, so nobody -- including the
// operator -- could read the alert center; and seeding node.write
// just to ack an alert would also grant node registration/token
// issuance. ops_role=super_admin grants only the alert surface.
//
// - super_admin (ops_role): ops.write + ops.read.
// - explicit grants: exactly the listed capabilities (so a
//   read-only operator can hold ops.read alone).
// - everyone else (including a plain admin, a support_agent, or a
//   giftcard super_admin with no ops grant): NO ops capability at
//   all, not even read, fail-closed.
//
// Backward compatibility lives in the caller
// (admin-ops-alert-routes.mjs): an existing node.read still reads
// and node.write still acks, so no previously granted authorization
// is revoked by introducing this domain.
//
// This module only READS what an authorized operator wrote into
// metadata_json; it grants nothing and seeds nothing. Writing
// ops_role/ops_capabilities values is a separate data action
// requiring its own approval (same rule as giftcard/node).

export const OPS_CAPABILITIES = Object.freeze([
  "ops.write",
  "ops.read",
]);

export const OPS_WRITE = "ops.write";
export const OPS_READ = "ops.read";

const OPS_CAPABILITY_SET = new Set(OPS_CAPABILITIES);

function parseOpsGrants(metadataJson) {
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
  const role = typeof parsed.ops_role === "string" ? parsed.ops_role : "admin";
  const grants = Array.isArray(parsed.ops_capabilities)
    ? parsed.ops_capabilities.filter(
        (capability) => typeof capability === "string" && OPS_CAPABILITY_SET.has(capability),
      )
    : [];
  return { role, grants };
}

// Resolve the effective ops capability set for a bound account.
// Malformed metadata fails closed to no capabilities; a DB read
// failure propagates as ops_capability_source_unavailable so the
// caller fails closed with 503 instead of guessing.
export async function resolveOpsCapabilitiesAndRole(db, accountId) {
  let row = null;
  try {
    row = await db
      .prepare("SELECT metadata_json FROM platform_accounts WHERE id = ?")
      .bind(accountId)
      .first();
  } catch {
    throw new Error("ops_capability_source_unavailable");
  }
  if (!row) return { capabilities: [], role: "admin" };
  const { role, grants } = parseOpsGrants(row.metadata_json);
  if (role === "super_admin") {
    return { capabilities: [...OPS_CAPABILITIES], role };
  }
  return { capabilities: [...new Set(grants)], role: "admin" };
}

export async function resolveOpsCapabilities(db, accountId) {
  const { capabilities } = await resolveOpsCapabilitiesAndRole(db, accountId);
  return capabilities;
}

export function hasOpsCapability(capabilities, capability) {
  return Array.isArray(capabilities) && capabilities.includes(capability);
}
