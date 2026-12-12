// Support Center capability model (FL-SUPPORT-CENTER-002 ruling §三.4 / B-04).
//
// Capability naming decision (task-mandated, ruling outranks Phase 0):
// this module uses the ruling's six-item form
//   support.tickets.read / support.tickets.reply / support.tickets.status.write /
//   support.tickets.assign / support.internal_notes.read / support.internal_notes.write
// NOT the Phase 0 design docs' five-item form (support.read / support.reply /
// support.status / support.assign / support.internal). The mapping is
//   support.read            -> support.tickets.read
//   support.reply           -> support.tickets.reply
//   support.status          -> support.tickets.status.write
//   support.assign          -> support.tickets.assign
//   support.internal(.read) -> support.internal_notes.read
//   support.internal(.write)-> support.internal_notes.write
// The Worker Cognito Binding is the sole authorization source for客服 role
// + capability (ruling §三.4): BFF only forwards, Worker re-checks here.
// No capability is ever granted by this module — it only READS what an
// authorized operator wrote into the bound account's metadata_json.
// `wallet.write` is never inherited and never consulted: an actor carrying
// it but no Support capability still gets 403.
//
// Role source: the bound account's `metadata_json.support_role`
//   ("support_agent" | "super_admin" | "admin"; absent/unknown -> "admin",
//   i.e. read-only, fail-closed to least privilege).
// Independent grants: `metadata_json.support_capabilities` (array of the
// six names above). `support.tickets.assign`, `support.internal_notes.read`
// and `support.internal_notes.write` are granted ONLY via an explicit entry
// here (or via `super_admin`) — never default-on for `support_agent`.
// Issuance of these values (writing them into an account's metadata_json)
// requires the B-04 first-客服 list, submitted separately by the
// responsible person; this PR grants nothing to anyone and seeds no
// support_role / support_capabilities values outside tests.

export const SUPPORT_CAPABILITIES = Object.freeze([
  "support.tickets.read",
  "support.tickets.reply",
  "support.tickets.status.write",
  "support.tickets.assign",
  "support.internal_notes.read",
  "support.internal_notes.write",
]);

export const SUPPORT_TICKETS_READ = "support.tickets.read";
export const SUPPORT_TICKETS_REPLY = "support.tickets.reply";
export const SUPPORT_TICKETS_STATUS_WRITE = "support.tickets.status.write";
export const SUPPORT_TICKETS_ASSIGN = "support.tickets.assign";
export const SUPPORT_INTERNAL_NOTES_READ = "support.internal_notes.read";
export const SUPPORT_INTERNAL_NOTES_WRITE = "support.internal_notes.write";

// Base set for the support_agent role: read + reply + status write only.
// Assign and internal notes are deliberately NOT in this set.
export const SUPPORT_AGENT_BASE_CAPABILITIES = Object.freeze([
  SUPPORT_TICKETS_READ,
  SUPPORT_TICKETS_REPLY,
  SUPPORT_TICKETS_STATUS_WRITE,
]);

const SUPPORT_CAPABILITY_SET = new Set(SUPPORT_CAPABILITIES);

// Mask an account id for admin-facing projections. The contract (§5.1)
// forbids returning a raw account_id or Cognito sub in clear text; the
// masked form keeps the first 4 and last 4 characters so an operator can
// still correlate rows without seeing the full identifier.
export function maskAccountRef(accountId) {
  if (typeof accountId !== "string" || accountId.length === 0) return "****";
  if (accountId.length <= 8) return "****";
  return `${accountId.slice(0, 4)}****${accountId.slice(-4)}`;
}

function parseSupportGrants(metadataJson) {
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
  const role = typeof parsed.support_role === "string" ? parsed.support_role : "admin";
  const grants = Array.isArray(parsed.support_capabilities)
    ? parsed.support_capabilities.filter(
        (capability) => typeof capability === "string" && SUPPORT_CAPABILITY_SET.has(capability),
      )
    : [];
  return { role, grants };
}

// Resolve the effective Support capability set for a bound account.
// Reads ONLY metadata_json.support_role / support_capabilities; the rest
// of the account metadata is never read or returned. A DB error propagates
// (caller maps it to 503); malformed metadata fails closed to read-only.
export async function resolveSupportCapabilitiesAndRole(db, accountId) {
  let row = null;
  try {
    row = await db
      .prepare("SELECT metadata_json FROM platform_accounts WHERE id = ?")
      .bind(accountId)
      .first();
  } catch {
    // A metadata read failure is a source failure, not a grant: surface
    // it so the caller can fail closed with 503 instead of guessing.
    throw new Error("support_capability_source_unavailable");
  }
  if (!row) return { capabilities: [SUPPORT_TICKETS_READ], role: "admin" };
  const { role, grants } = parseSupportGrants(row.metadata_json);
  if (role === "super_admin") return { capabilities: [...SUPPORT_CAPABILITIES], role };
  if (role === "support_agent") {
    const out = new Set(SUPPORT_AGENT_BASE_CAPABILITIES);
    for (const capability of grants) out.add(capability);
    return { capabilities: [...out], role };
  }
  // "admin" and any unknown role: read-only.
  return { capabilities: [SUPPORT_TICKETS_READ], role: "admin" };
}

export async function resolveSupportCapabilities(db, accountId) {
  const { capabilities } = await resolveSupportCapabilitiesAndRole(db, accountId);
  return capabilities;
}

export function hasSupportCapability(capabilities, capability) {
  return Array.isArray(capabilities) && capabilities.includes(capability);
}

// Author role recorded on messages/events. Derived from the resolved
// capability role, never from the request body: an admin-role caller is
// recorded as "support_agent" only when their resolved role is
// support_agent; super_admin stays super_admin. The plain "admin" role
// can only read, so it never authors a message.
export function authorRoleForSupportRole(role) {
  if (role === "super_admin") return "super_admin";
  return "support_agent";
}

export function supportRoleFromMetadata(metadataJson) {
  return parseSupportGrants(metadataJson).role;
}
