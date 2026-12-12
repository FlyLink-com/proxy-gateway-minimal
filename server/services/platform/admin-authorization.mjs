const ADMIN_READ_CAPABILITIES = Object.freeze([
  "operations.read",
  "users.read",
  "commerce.read",
  "payments.read",
  "wallet.read",
  "catalog.read",
  "runtime.read"
]);

const SUPER_ADMIN_READ_CAPABILITIES = Object.freeze([
  ...ADMIN_READ_CAPABILITIES,
  "audit.read"
]);

// The only mutation capability in the admin model. Financial writes must
// never ride on a read capability: an ordinary admin session holds the
// read set above and nothing else, so it cannot execute a clawback (or
// any future wallet write gated on this capability). The capability is
// minted by role here, exactly like audit.read — no per-operator grants.
const SUPER_ADMIN_WRITE_CAPABILITIES = Object.freeze([
  "wallet.write"
]);

// Support Center capabilities (FL-SUPPORT-CENTER-002, ruling §三.4 /
// B-04): the ruling's six-item form. This is the BWH-side mint only;
// the Worker is the sole authorization source and re-checks every
// capability against the Cognito binding, so a BWH grant never
// authorizes a Worker call by itself. `support.tickets.assign` and the
// two internal-notes capabilities are NOT in the support_agent base
// set: BWH mints by role only (no per-operator grants), so those two
// grants exist only as explicit Worker-side metadata grants
// (support_capabilities) or via super_admin. No Support capability
// ever implies wallet.write, and wallet.write never implies any
// Support capability.
const SUPPORT_CAPABILITIES = Object.freeze([
  "support.tickets.read",
  "support.tickets.reply",
  "support.tickets.status.write",
  "support.tickets.assign",
  "support.internal_notes.read",
  "support.internal_notes.write"
]);

const SUPPORT_AGENT_CAPABILITIES = Object.freeze([
  "support.tickets.read",
  "support.tickets.reply",
  "support.tickets.status.write"
]);

export function createAdminPrincipal(input = {}) {
  const context = input && typeof input === "object" ? input : {};
  const session = context.session;
  const role = String(context.role || "").trim();

  if (
    !session ||
    session.status !== "active" ||
    !["admin", "super_admin", "support_agent"].includes(role)
  ) {
    return null;
  }

  const operatorRef = String(session.operatorRef || "").trim();
  const sessionRef = String(session.sessionRef || "").trim();
  const authenticatedAt = String(session.issuedAt || "").trim();
  const expiresAt = String(session.expiresAt || "").trim();

  if (!operatorRef || !sessionRef || !authenticatedAt || !expiresAt) {
    return null;
  }

  return {
    operatorRef,
    sessionRef,
    role,
    capabilities:
      role === "super_admin"
        ? [...SUPER_ADMIN_READ_CAPABILITIES, ...SUPER_ADMIN_WRITE_CAPABILITIES, ...SUPPORT_CAPABILITIES]
        : role === "support_agent"
          ? [...SUPPORT_AGENT_CAPABILITIES]
          : [...ADMIN_READ_CAPABILITIES, "support.tickets.read"],
    authenticatedAt,
    expiresAt,
    authStrength: "session"
  };
}

export function authorizeAdmin(input = {}) {
  const context = input && typeof input === "object" ? input : {};
  const capability = String(context.capability || "").trim();
  if (!context.principal) {
    return {
      allowed: false,
      capability,
      reasonCode: "principal_missing"
    };
  }

  const capabilities = Array.isArray(context.principal.capabilities)
    ? context.principal.capabilities
    : [];

  if (capability && capabilities.includes(capability)) {
    return {
      allowed: true,
      capability,
      reasonCode: "allowed"
    };
  }

  return {
    allowed: false,
    capability,
    reasonCode: "capability_missing"
  };
}
