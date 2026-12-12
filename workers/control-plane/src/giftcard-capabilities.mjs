// Admin giftcard capability model (design v2 D8, precheck §4).
//
// Mirrors the Support capability pattern (support-capabilities.mjs)
// with giftcard-owned metadata keys: the bound account's
// metadata_json.giftcard_role ("super_admin" | anything else) and
// metadata_json.giftcard_capabilities (explicit grant array).
// support_role is deliberately NOT consulted:客服 authorization and
// money/traffic issuance authorization must not couple. wallet.write
// is never inherited either.
//
// - super_admin: giftcard.write + giftcard.read.
// - explicit grants: exactly the listed capabilities (so a read-only
//   operator can hold giftcard.read alone).
// - everyone else (including a plain admin with no grants): NO
//   giftcard capability at all, not even read. This differs from
//   Support, where a plain admin keeps tickets.read; giftcard detail
//   exposes issuance/claim data and stays fail-closed.
//
// This module only READS what an authorized operator wrote into
// metadata_json; it grants nothing and seeds nothing. Writing
// giftcard_role/giftcard_capabilities values is a separate data
// action requiring its own approval.

export const GIFTCARD_CAPABILITIES = Object.freeze([
  "giftcard.write",
  "giftcard.read",
]);

export const GIFTCARD_WRITE = "giftcard.write";
export const GIFTCARD_READ = "giftcard.read";

const GIFTCARD_CAPABILITY_SET = new Set(GIFTCARD_CAPABILITIES);

function parseGiftcardGrants(metadataJson) {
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
  const role = typeof parsed.giftcard_role === "string" ? parsed.giftcard_role : "admin";
  const grants = Array.isArray(parsed.giftcard_capabilities)
    ? parsed.giftcard_capabilities.filter(
        (capability) => typeof capability === "string" && GIFTCARD_CAPABILITY_SET.has(capability),
      )
    : [];
  return { role, grants };
}

// Resolve the effective giftcard capability set for a bound account.
// Malformed metadata fails closed to no capabilities; a DB read
// failure propagates as giftcard_capability_source_unavailable so
// the caller fails closed with 503 instead of guessing.
export async function resolveGiftcardCapabilitiesAndRole(db, accountId) {
  let row = null;
  try {
    row = await db
      .prepare("SELECT metadata_json FROM platform_accounts WHERE id = ?")
      .bind(accountId)
      .first();
  } catch {
    throw new Error("giftcard_capability_source_unavailable");
  }
  if (!row) return { capabilities: [], role: "admin" };
  const { role, grants } = parseGiftcardGrants(row.metadata_json);
  if (role === "super_admin") {
    return { capabilities: [...GIFTCARD_CAPABILITIES], role };
  }
  return { capabilities: [...new Set(grants)], role: "admin" };
}

export async function resolveGiftcardCapabilities(db, accountId) {
  const { capabilities } = await resolveGiftcardCapabilitiesAndRole(db, accountId);
  return capabilities;
}

export function hasGiftcardCapability(capabilities, capability) {
  return Array.isArray(capabilities) && capabilities.includes(capability);
}
