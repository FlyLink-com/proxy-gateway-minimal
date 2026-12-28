// Admin notification capability model (2026-12-28 notifications
// engineering).
//
// Mirrors the giftcard capability pattern
// (giftcard-capabilities.mjs) with notification-owned metadata
// keys: the bound account's metadata_json.notification_role
// ("super_admin" | anything else) and
// metadata_json.notification_capabilities (explicit grant array).
// support_role / giftcard_role are deliberately NOT consulted:
// sending a broadcast announcement to every user is its own
// authorization and must not couple to客服 or issuance roles.
// wallet.write is never inherited either.
//
// - super_admin (notification_role): notifications.write.
// - explicit grants: exactly the listed capabilities.
// - everyone else (including a plain admin with no grants): NO
//   notification capability at all, fail-closed.
//
// This module only READS what an authorized operator wrote into
// metadata_json; it grants nothing and seeds nothing. Writing
// notification_role/notification_capabilities values is a separate
// data action requiring its own approval.

export const NOTIFICATION_CAPABILITIES = Object.freeze([
  "notifications.write",
]);

export const NOTIFICATIONS_WRITE = "notifications.write";

const NOTIFICATION_CAPABILITY_SET = new Set(NOTIFICATION_CAPABILITIES);

function parseNotificationGrants(metadataJson) {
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
  const role = typeof parsed.notification_role === "string"
    ? parsed.notification_role : "admin";
  const grants = Array.isArray(parsed.notification_capabilities)
    ? parsed.notification_capabilities.filter(
        (capability) => typeof capability === "string"
          && NOTIFICATION_CAPABILITY_SET.has(capability),
      )
    : [];
  return { role, grants };
}

// Resolve the effective notification capability set for a bound
// account. Malformed metadata fails closed to no capabilities; a
// DB read failure propagates as
// notification_capability_source_unavailable so the caller fails
// closed with 503 instead of guessing.
export async function resolveNotificationCapabilitiesAndRole(db, accountId) {
  let row = null;
  try {
    row = await db
      .prepare("SELECT metadata_json FROM platform_accounts WHERE id = ?")
      .bind(accountId)
      .first();
  } catch {
    throw new Error("notification_capability_source_unavailable");
  }
  if (!row) return { capabilities: [], role: "admin" };
  const { role, grants } = parseNotificationGrants(row.metadata_json);
  if (role === "super_admin") {
    return { capabilities: [...NOTIFICATION_CAPABILITIES], role };
  }
  return { capabilities: [...new Set(grants)], role: "admin" };
}

export async function resolveNotificationCapabilities(db, accountId) {
  const { capabilities } = await resolveNotificationCapabilitiesAndRole(db, accountId);
  return capabilities;
}

export function hasNotificationCapability(capabilities, capability) {
  return Array.isArray(capabilities) && capabilities.includes(capability);
}
