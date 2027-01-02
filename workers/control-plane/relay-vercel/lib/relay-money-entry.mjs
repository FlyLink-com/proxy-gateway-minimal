// Relay money-entry contract (money batch remaining prep).
// The relay (Vercel project flylink-agent-control-relay) is the only
// public entry that may reach the Worker money surface: it checks
// x-flylink-ingress-key on user writes (the provider callback
// cannot carry it; the Worker verifies the XSD signature instead),
// injects Cloudflare Access credentials and
// forwards an exact whitelist. This module is the in-repo contract
// the relay deployment must implement verbatim; it is not itself
// deployed here and business writes stay closed until Yi switches.
//
// Metering cumulative (BWH collector -> Worker/D1) rides the same
// ingress-checked write entry: kind metering_write forwards only
// Authorization (Worker write token) + Idempotency-Key, like a
// user write; the Worker metering production gate still applies.
// Public subscription rendering also rides the relay after the
// /sub/* cutover: GET /sub/a/:artifact[/profile.yaml|/provider.yaml]
// and GET /sub/clash.yaml?token= forward to the Worker with no
// ingress key (the artifact/token hash lookup is the auth, exactly
// as on BWH); only user-agent/accept forward and only the YAML
// lifecycle response headers pass back.
// Rules: exact path whitelist only (the referral touch code is the
// one pattern segment, exactly 32 code characters), the route's
// own method only, no query string except the subscription token
// and the validated support/giftcard read queries,
// Authorization/Idempotency-Key forwarded on user writes and on
// Admin money writes (kind "admin_write": the Worker
// requireAdminMoneySession verifies the Cognito Bearer, fresh MFA
// and wallet.write scope; there is no cookie session, so no cookie
// or Origin forwards — same header rule as giftcard/support),
// callback carries no Authorization (provider signature instead),
// ingress/Access credentials never forwarded to the browser and
// never logged. Anything else is 404 at the relay.
//
// Giftcard (batch 2/3/4 follow-up): user redeem is a user_write
// (POST /api/write/v1/me/giftcard/redeem -> Worker
// /v1/me/giftcard/redeem), and gift-email is the same kind
// (POST /api/write/v1/me/giftcard/gift-email -> Worker
// /v1/me/giftcard/gift-email; body carries the held code + the
// recipient address, forwarded verbatim, never logged); the four Admin giftcard write/export
// entries are an independent kind "giftcard_write" (never
// "admin_write"): POST /api/write/v1/admin/giftcards[/:ref/publish|
// revoke] and GET /api/write/v1/admin/giftcards/:ref/export.csv,
// rewritten to Worker /v1/admin/giftcards*. Both forward only
// Authorization (+ Idempotency-Key when present; the Admin client
// sends none) — no session cookie, no Origin — because the Worker
// verifies the Cognito Bearer, giftcard capability, fresh MFA and
// the default-off giftcard write gate itself. No query string.
// Admin giftcard reads are an independent kind "giftcard_read"
// (2026-12-22 Admin migration phase 2; previously no in-repo relay
// mapping existed and reads depended on an unverified relay Admin
// handler): GET /api/read/v1/admin/giftcards[/nodes|/:ref] ->
// Worker /v1/admin/giftcards[/nodes|/:ref], forwarding only the
// Cognito Bearer (no Idempotency-Key, cookie or Origin). The list
// entry is the one giftcard route that may carry a query string:
// kind/audience/status/limit/offset only, validated here against
// the Worker allowlist and rebuilt in canonical order; detail and
// nodes carry no query. The Admin BFF translates the frontend
// /api/admin/giftcards* paths onto this entry; the frontend path
// itself never resolves at the relay.
// Face-value preview is kind "giftcard_preview"
// (POST /api/write/v1/giftcard/preview -> Worker
// /v1/giftcard/preview): unauthenticated at the browser, but the
// relay still requires the BFF ingress key, forwards only
// content-type + the BFF-set x-flylink-client-ip (for the Worker
// per-IP limiter), and the Worker applies its default-off
// giftcard gate + generic-failure surface itself.
//
// User notifications (2026-12-28): independent kinds
// "notification_read" / "notification_write" for the user surface
// (list + unread-count reads carry the allowlisted query
// limit/cursor/platform/appVersion/versionCode; read-marking
// writes carry platform/appVersion/versionCode only), kind
// "notification_admin_write" for POST /v1/admin/notifications
// (Admin BFF entry, ingress key required like giftcard_write),
// and kind "notification_internal_write" for the release
// automation version-update entry (forwards only content-type +
// x-flylink-notification-secret; the Worker verifies the secret
// and the default-off notification write gate itself). User
// read/write and the internal entry carry no BFF ingress key:
// desktop/Android clients and release automation call the relay
// directly and the Worker authenticates the Cognito/fldt_ Bearer
// (or the internal secret) itself, like desktop_grant.
//
// Support Center (FL-SUPPORT-CENTER-002, B-05): independent kind
// "support_write" (never "admin_write") for the three Admin write
// entries, and kind "support_read" for the Admin read entries
// (ticket list/detail/events plus the eligible-assignee list).
// Both forward only Authorization (+ Idempotency-Key on writes) —
// no Admin session cookie, no Origin — because the Worker verifies
// the Cognito Admin Bearer and re-checks the six support.*
// capabilities itself. Support reads are the ONLY routes that may
// carry a query string: allowlisted keys only (list: status,
// assignee, category, urgency, platform, q, limit, cursor;
// detail/events: limit, cursor),
// validated here and rebuilt in canonical order onto workerPath.
// The relay handler passes workerPath verbatim to new URL(), so the
// rebuilt query reaches the Worker unchanged. User support reads ride
// the same kind "support_read": /api/read/v1/me/support-requests[/:id]
// (BFF entry) and /api/me/support-requests[/:id] (portal proxy entry)
// both map to Worker /v1/me/support-requests[/:id]; the list allows
// status/category/q/limit/cursor, the detail limit/cursor only.

const SUPPORT_WRITE_PATH =
  /^\/api\/write\/v1\/admin\/support\/tickets\/([A-Za-z0-9._:-]{1,128})\/(messages|status|assignment)$/;
const SUPPORT_READ_LIST_PATH = /^\/api\/read\/v1\/admin\/support\/tickets$/;
const SUPPORT_READ_ASSIGNEES_PATH = /^\/api\/read\/v1\/admin\/support\/assignees$/;
const SUPPORT_READ_TICKET_PATH =
  /^\/api\/read\/v1\/admin\/support\/tickets\/([A-Za-z0-9._:-]{1,128})$/;
const SUPPORT_READ_EVENTS_PATH =
  /^\/api\/read\/v1\/admin\/support\/tickets\/([A-Za-z0-9._:-]{1,128})\/events$/;
const SUPPORT_USER_READ_LIST_PATH =
  /^\/(?:api\/read\/v1|api)\/me\/support-requests$/;
const SUPPORT_USER_READ_TICKET_PATH =
  /^\/(?:api\/read\/v1|api)\/me\/support-requests\/([A-Za-z0-9._:-]{1,128})$/;
// AI support assistant (2026-12-14): independent kind "assistant_chat"
// (never a payment/support write). Exact POST path only, no query,
// forwards only Authorization — no Idempotency-Key (chat is not a
// business write), no cookie, no Origin. The Worker verifies the
// Cognito Bearer + binding and its own default-off assistant switch.
// The response is an SSE stream: the relay deployment must pass the
// body through unbuffered with content-type text/event-stream.
const ASSISTANT_CHAT_PATH =
  /^\/(?:api\/write\/v1|api)\/me\/support-assistant\/respond$/;

export function resolveRelayAssistantRoute(pathname, search = "") {
  if (search === "" && pathname.includes("?")) {
    const qIndex = pathname.indexOf("?");
    search = pathname.slice(qIndex);
    pathname = pathname.slice(0, qIndex);
  }
  if (search !== "") return null;
  if (!ASSISTANT_CHAT_PATH.test(pathname)) return null;
  return Object.freeze({
    workerPath: "/v1/me/support-assistant/respond",
    kind: "assistant_chat",
    method: "POST",
  });
}
const SUPPORT_STATUSES = new Set(["OPEN", "IN_PROGRESS", "WAITING_USER", "RESOLVED", "CLOSED"]);
const SUPPORT_CATEGORIES = new Set(["subscription", "client_import", "account_security", "other"]);
const SUPPORT_PLATFORMS = new Set(["windows", "macos", "android", "ios", "other"]);
const SUPPORT_URGENCIES = new Set(["general", "urgent", "critical"]);

// Validate a support_read query string and rebuild it in canonical
// order; returns the rebuilt "?..." string, "" for no query, or null
// when any key/value is outside the allowlist.
function supportReadQuery(pathname, search) {
  if (search === "") return "";
  const params = new URLSearchParams(search);
  const keys = [...params.keys()];
  const allowed = SUPPORT_READ_LIST_PATH.test(pathname)
    ? ["status", "assignee", "category", "urgency", "platform", "q", "limit", "cursor"]
    : SUPPORT_USER_READ_LIST_PATH.test(pathname)
      ? ["status", "category", "q", "limit", "cursor"]
      : ["limit", "cursor"];
  if (keys.length === 0) return null;
  for (const key of keys) {
    if (!allowed.includes(key) || params.getAll(key).length !== 1) return null;
  }
  const out = new URLSearchParams();
  const status = params.get("status");
  if (status !== null && !SUPPORT_STATUSES.has(status)) return null;
  if (status !== null) out.set("status", status);
  const assignee = params.get("assignee");
  if (assignee !== null && (assignee.length < 1 || assignee.length > 128)) return null;
  if (assignee !== null) out.set("assignee", assignee);
  const category = params.get("category");
  if (category !== null && !SUPPORT_CATEGORIES.has(category)) return null;
  if (category !== null) out.set("category", category);
  const urgency = params.get("urgency");
  if (urgency !== null && !SUPPORT_URGENCIES.has(urgency)) return null;
  if (urgency !== null) out.set("urgency", urgency);
  const platform = params.get("platform");
  if (platform !== null && !SUPPORT_PLATFORMS.has(platform)) return null;
  if (platform !== null) out.set("platform", platform);
  const q = params.get("q");
  if (q !== null && (q.trim().length < 1 || [...q.trim()].length > 100
      || /[\u0000-\u001f\u007f]/.test(q))) return null;
  if (q !== null) out.set("q", q.trim());
  const limit = params.get("limit");
  if (limit !== null && !/^[1-9][0-9]{0,2}$/.test(limit)) return null;
  if (limit !== null && Number(limit) > 100) return null;
  if (limit !== null) out.set("limit", limit);
  const cursor = params.get("cursor");
  if (cursor !== null && !/^[A-Za-z0-9_-]{1,512}$/.test(cursor)) return null;
  if (cursor !== null) out.set("cursor", cursor);
  const rebuilt = out.toString();
  return rebuilt === "" ? "" : `?${rebuilt}`;
}

export function resolveRelaySupportRoute(pathname, search = "") {
  // Callers may pass the query string embedded in the first argument
  // ("/api/read/...?status=OPEN&limit=20"); the handler passes it
  // split (pathname, search). Accept both, split here only, so no other
  // route's behaviour changes.
  if (search === "" && pathname.includes("?")) {
    const qIndex = pathname.indexOf("?");
    search = pathname.slice(qIndex);
    pathname = pathname.slice(0, qIndex);
  }
  const write = SUPPORT_WRITE_PATH.exec(pathname);
  if (write) {
    if (search !== "") return null;
    const segment = write[2];
    return Object.freeze({
      workerPath: `/v1/admin/support/tickets/${write[1]}/${segment}`,
      kind: "support_write",
      method: segment === "assignment" ? "PATCH" : "POST",
    });
  }
  if (SUPPORT_READ_ASSIGNEES_PATH.test(pathname)) {
    if (search !== "") return null;
    return Object.freeze({
      workerPath: "/v1/admin/support/assignees",
      kind: "support_read",
      method: "GET",
    });
  }
  if (SUPPORT_READ_LIST_PATH.test(pathname)) {
    const query = supportReadQuery(pathname, search);
    if (query === null) return null;
    return Object.freeze({
      workerPath: `/v1/admin/support/tickets${query}`,
      kind: "support_read",
      method: "GET",
    });
  }
  const ticket = SUPPORT_READ_TICKET_PATH.exec(pathname);
  if (ticket) {
    const query = supportReadQuery(pathname, search);
    if (query === null) return null;
    return Object.freeze({
      workerPath: `/v1/admin/support/tickets/${ticket[1]}${query}`,
      kind: "support_read",
      method: "GET",
    });
  }
  const events = SUPPORT_READ_EVENTS_PATH.exec(pathname);
  if (events) {
    const query = supportReadQuery(pathname, search);
    if (query === null) return null;
    return Object.freeze({
      workerPath: `/v1/admin/support/tickets/${events[1]}/events${query}`,
      kind: "support_read",
      method: "GET",
    });
  }
  if (SUPPORT_USER_READ_LIST_PATH.test(pathname)) {
    const query = supportReadQuery(pathname, search);
    if (query === null) return null;
    return Object.freeze({
      workerPath: `/v1/me/support-requests${query}`,
      kind: "support_read",
      method: "GET",
    });
  }
  const userTicket = SUPPORT_USER_READ_TICKET_PATH.exec(pathname);
  if (userTicket) {
    const query = supportReadQuery(pathname, search);
    if (query === null) return null;
    return Object.freeze({
      workerPath: `/v1/me/support-requests/${userTicket[1]}${query}`,
      kind: "support_read",
      method: "GET",
    });
  }
  return null;
}

const GIFTCARD_WRITE_PATH =
  /^\/api\/write\/v1\/admin\/giftcards(?:\/(gft_[a-f0-9]{32})\/(publish|revoke|export\.csv))?$/;
const GIFTCARD_READ_LIST_PATH = /^\/api\/read\/v1\/admin\/giftcards$/;
const GIFTCARD_READ_NODES_PATH = /^\/api\/read\/v1\/admin\/giftcards\/nodes$/;
const GIFTCARD_READ_DETAIL_PATH =
  /^\/api\/read\/v1\/admin\/giftcards\/(gft_[a-f0-9]{32})$/;

// Validate a giftcard_read list query string against the Worker
// allowlist (giftcard-routes.mjs handleListGiftcards) and rebuild
// it in canonical order; returns the rebuilt "?..." string, ""
// for no query, or null when any key/value is outside the
// allowlist. Values are stricter than the Worker's Number()
// parsing (plain decimal integers only) — fail closed at the relay.
function giftcardReadListQuery(search) {
  if (search === "") return "";
  const params = new URLSearchParams(search);
  const allowed = ["kind", "audience", "status", "limit", "offset"];
  const keys = [...params.keys()];
  if (keys.length === 0) return null;
  for (const key of keys) {
    if (!allowed.includes(key) || params.getAll(key).length !== 1) return null;
  }
  const out = new URLSearchParams();
  const kind = params.get("kind");
  if (kind !== null && !["coins", "subscription"].includes(kind)) return null;
  if (kind !== null) out.set("kind", kind);
  const audience = params.get("audience");
  if (audience !== null
      && !["registered", "unregistered", "all"].includes(audience)) return null;
  if (audience !== null) out.set("audience", audience);
  const status = params.get("status");
  if (status !== null
      && !["draft", "active", "expired", "exhausted", "revoked"].includes(status)) {
    return null;
  }
  if (status !== null) out.set("status", status);
  const limit = params.get("limit");
  if (limit !== null && (!/^[1-9][0-9]{0,2}$/.test(limit)
      || Number(limit) > 200)) return null;
  if (limit !== null) out.set("limit", limit);
  const offset = params.get("offset");
  if (offset !== null && (!/^(0|[1-9][0-9]{0,14})$/.test(offset)
      || !Number.isSafeInteger(Number(offset)))) return null;
  if (offset !== null) out.set("offset", offset);
  const rebuilt = out.toString();
  return rebuilt === "" ? "" : `?${rebuilt}`;
}

export function resolveRelayGiftcardRoute(pathname, search = "") {
  if (search === "" && pathname.includes("?")) {
    const qIndex = pathname.indexOf("?");
    search = pathname.slice(qIndex);
    pathname = pathname.slice(0, qIndex);
  }
  if (GIFTCARD_READ_LIST_PATH.test(pathname)) {
    const query = giftcardReadListQuery(search);
    if (query === null) return null;
    return Object.freeze({
      workerPath: `/v1/admin/giftcards${query}`,
      kind: "giftcard_read", method: "GET",
    });
  }
  if (search !== "") return null;
  if (GIFTCARD_READ_NODES_PATH.test(pathname)) {
    return Object.freeze({
      workerPath: "/v1/admin/giftcards/nodes",
      kind: "giftcard_read", method: "GET",
    });
  }
  const detail = GIFTCARD_READ_DETAIL_PATH.exec(pathname);
  if (detail) {
    return Object.freeze({
      workerPath: `/v1/admin/giftcards/${detail[1]}`,
      kind: "giftcard_read", method: "GET",
    });
  }
  const match = GIFTCARD_WRITE_PATH.exec(pathname);
  if (!match) return null;
  if (match[2] === undefined) {
    return Object.freeze({
      workerPath: "/v1/admin/giftcards", kind: "giftcard_write", method: "POST",
    });
  }
  return Object.freeze({
    workerPath: `/v1/admin/giftcards/${match[1]}/${match[2]}`,
    kind: "giftcard_write",
    method: match[2] === "export.csv" ? "GET" : "POST",
  });
}

// Child-node skeleton (phase 1, 2026-12-28): independent kinds
// "node_admin_write" / "node_admin_read" (Admin register/adopt/
// enable/disable/retire/token/backfill + list/detail) and
// "node_write" / "node_read" (agent enroll/receipts/backfill-run/
// config). Admin entries rewrite /api/{write,read}/v1/admin/platform
// /nodes* onto the Worker /api/admin/platform/nodes* surface; agent
// entries map /api/{write,read}/v1/internal/node/* onto
// /v1/internal/node/*. Only Authorization forwards (Cognito Admin
// Bearer or per-node API token; enroll carries its one-time token in
// the body) -- no cookie, no Origin, no query string. The Worker
// re-checks capability, fresh MFA, token scope and the default-off
// skeleton gates itself; the whitelist alone enables nothing.
const NODE_ADMIN_WRITE_PATH =
  /^\/api\/write\/v1\/admin\/platform\/nodes(?:\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/(adopt|enable|disable|retire|install-token|token\/rotate|protector\/rotate|backfill|backfill\/run))?$/;
const NODE_ADMIN_REVOKE_PATH =
  /^\/api\/write\/v1\/admin\/platform\/nodes\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/token\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/revoke$/;
const NODE_ADMIN_TARGET_PATH =
  /^\/api\/write\/v1\/admin\/platform\/node-version-targets\/(agent|protocol|sync|metering)$/;
const NODE_ADMIN_READ_PATH =
  /^\/api\/read\/v1\/admin\/platform\/nodes(?:\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127}))?$/;
const NODE_AGENT_WRITE_PATH =
  /^\/api\/write\/v1\/internal\/node\/(enroll|receipts|backfill\/run)$/;
const NODE_AGENT_READ_PATH = /^\/api\/read\/v1\/internal\/node\/config$/;
// Node rate policy (phase A + follow-up): exact four entries, no
// prefix widening. Admin GET/PUT detail rate-policy, agent
// desired GET + receipt POST.
const NODE_ADMIN_RATE_READ_PATH =
  /^\/api\/read\/v1\/admin\/platform\/nodes\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/rate-policy$/;
const NODE_ADMIN_RATE_WRITE_PATH =
  /^\/api\/write\/v1\/admin\/platform\/nodes\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/rate-policy$/;
const NODE_AGENT_RATE_READ_PATH =
  /^\/api\/read\/v1\/internal\/node\/rate-policy\/desired$/;
const NODE_AGENT_RATE_WRITE_PATH =
  /^\/api\/write\/v1\/internal\/node\/rate-policy\/receipt$/;

export function resolveRelayNodeRoute(pathname, search = "") {
  if (search === "" && pathname.includes("?")) {
    const qIndex = pathname.indexOf("?");
    search = pathname.slice(qIndex);
    pathname = pathname.slice(0, qIndex);
  }
  if (search !== "") return null;
  const revoke = NODE_ADMIN_REVOKE_PATH.exec(pathname);
  if (revoke) {
    return Object.freeze({
      workerPath:
        `/api/admin/platform/nodes/${revoke[1]}/token/${revoke[2]}/revoke`,
      kind: "node_admin_write", method: "POST",
    });
  }
  const target = NODE_ADMIN_TARGET_PATH.exec(pathname);
  if (target) {
    return Object.freeze({
      workerPath: `/api/admin/platform/node-version-targets/${target[1]}`,
      kind: "node_admin_write", method: "PUT",
    });
  }
  const adminWrite = NODE_ADMIN_WRITE_PATH.exec(pathname);
  if (adminWrite) {
    return Object.freeze({
      workerPath: adminWrite[1]
        ? `/api/admin/platform/nodes/${adminWrite[1]}/${adminWrite[2]}`
        : "/api/admin/platform/nodes",
      kind: "node_admin_write", method: "POST",
    });
  }
  const adminRead = NODE_ADMIN_READ_PATH.exec(pathname);
  if (adminRead) {
    return Object.freeze({
      workerPath: adminRead[1]
        ? `/api/admin/platform/nodes/${adminRead[1]}`
        : "/api/admin/platform/nodes",
      kind: "node_admin_read", method: "GET",
    });
  }
  const agentWrite = NODE_AGENT_WRITE_PATH.exec(pathname);
  if (agentWrite) {
    return Object.freeze({
      workerPath: `/v1/internal/node/${agentWrite[1]}`,
      kind: "node_write", method: "POST",
    });
  }
  if (NODE_AGENT_READ_PATH.test(pathname)) {
    return Object.freeze({
      workerPath: "/v1/internal/node/config",
      kind: "node_read", method: "GET",
    });
  }
  const rateRead = NODE_ADMIN_RATE_READ_PATH.exec(pathname);
  if (rateRead) {
    return Object.freeze({
      workerPath: `/api/admin/platform/nodes/${rateRead[1]}/rate-policy`,
      kind: "node_admin_read", method: "GET",
    });
  }
  const rateWrite = NODE_ADMIN_RATE_WRITE_PATH.exec(pathname);
  if (rateWrite) {
    return Object.freeze({
      workerPath: `/api/admin/platform/nodes/${rateWrite[1]}/rate-policy`,
      kind: "node_admin_write", method: "PUT",
    });
  }
  if (NODE_AGENT_RATE_READ_PATH.test(pathname)) {
    return Object.freeze({
      workerPath: "/v1/internal/node/rate-policy/desired",
      kind: "node_read", method: "GET",
    });
  }
  if (NODE_AGENT_RATE_WRITE_PATH.test(pathname)) {
    return Object.freeze({
      workerPath: "/v1/internal/node/rate-policy/receipt",
      kind: "node_write", method: "POST",
    });
  }
  return null;
}

// Ops alerts (alarm phase 1, 2026-12-29): independent kinds
// "ops_alert_read" / "ops_alert_write". Admin entries rewrite
// /api/{read,write}/v1/admin/platform/ops-alerts* onto the Worker
// /api/admin/platform/ops-alerts* surface. Only Authorization
// forwards; the list entry may carry state/kind/subject/limit,
// validated here and rebuilt in canonical order. The Worker
// re-checks ops.read/ops.write (node.read/node.write still
// accepted for backward compatibility), fresh MFA (ack) and the write
// gate itself; the whitelist alone enables nothing.
const OPS_ALERT_READ_PATH =
  /^\/api\/read\/v1\/admin\/platform\/ops-alerts(?:\/(banner|health|payment-health))?$/;
const OPS_ALERT_WRITE_PATH =
  /^\/api\/write\/v1\/admin\/platform\/ops-alerts\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/ack$/;
const OPS_ALERT_KINDS = new Set([
  "collector_stall", "node_quota", "node_degraded",
  "payment_gateway", "certificate_expiry", "evaluator_stall",
  "node_rate_policy", "metering_sample_stale", "metering_gap",
  "metering_reconciliation",
]);

export function resolveRelayOpsAlertRoute(pathname, search = "") {
  if (search === "" && pathname.includes("?")) {
    const qIndex = pathname.indexOf("?");
    search = pathname.slice(qIndex);
    pathname = pathname.slice(0, qIndex);
  }
  const write = OPS_ALERT_WRITE_PATH.exec(pathname);
  if (write) {
    if (search !== "") return null;
    return Object.freeze({
      workerPath: `/api/admin/platform/ops-alerts/${write[1]}/ack`,
      kind: "ops_alert_write", method: "POST",
    });
  }
  const read = OPS_ALERT_READ_PATH.exec(pathname);
  if (!read) return null;
  if (read[1]) {
    if (search !== "") return null;
    return Object.freeze({
      workerPath: `/api/admin/platform/ops-alerts/${read[1]}`,
      kind: "ops_alert_read", method: "GET",
    });
  }
  let query = "";
  if (search !== "") {
    const params = new URLSearchParams(search);
    const keys = [...params.keys()];
    if (!keys.every((k) => ["state", "kind", "subject", "limit"].includes(k))
        || keys.some((k) => params.getAll(k).length !== 1)) return null;
    const out = new URLSearchParams();
    const state = params.get("state");
    if (state !== null) {
      if (!["open", "firing", "acked", "resolved", "all"].includes(state)) {
        return null;
      }
      out.set("state", state);
    }
    const kind = params.get("kind");
    if (kind !== null) {
      if (!OPS_ALERT_KINDS.has(kind)) return null;
      out.set("kind", kind);
    }
    const subject = params.get("subject");
    if (subject !== null) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(subject)) return null;
      out.set("subject", subject);
    }
    const limit = params.get("limit");
    if (limit !== null) {
      if (!/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > 200) return null;
      out.set("limit", limit);
    }
    const rebuilt = out.toString();
    query = rebuilt === "" ? "" : `?${rebuilt}`;
  }
  return Object.freeze({
    workerPath: `/api/admin/platform/ops-alerts${query}`,
    kind: "ops_alert_read", method: "GET",
  });
}

// Dynamic cost multiplier read (2026-12-31): one exact entry,
// no query, same kind as the ops-alert reads so only the
// Authorization header forwards and the BFF ops_read switch
// covers it. The Worker re-checks ops.read/node.read itself;
// the whitelist alone enables nothing. Internal cost accounting
// only -- this surface never touches user deduction.
const COST_MULTIPLIER_READ_PATH =
  /^\/api\/read\/v1\/admin\/platform\/metering\/cost-multiplier$/;

export function resolveRelayCostMultiplierRoute(pathname, search = "") {
  if (search === "" && pathname.includes("?")) {
    const qIndex = pathname.indexOf("?");
    search = pathname.slice(qIndex);
    pathname = pathname.slice(0, qIndex);
  }
  if (search !== "" || !COST_MULTIPLIER_READ_PATH.test(pathname)) {
    return null;
  }
  return Object.freeze({
    workerPath: "/api/admin/platform/metering/cost-multiplier",
    kind: "ops_alert_read", method: "GET",
  });
}

// Cost multiplier operator override writes (2027-01-01, 0053):
// create + revoke, kind "ops_alert_write" so only the
// Authorization header forwards, exactly like the ops-alert ack
// these writes mirror. No query string. The Worker re-checks
// ops.write/node.write, fresh MFA and the ADMIN write gate
// itself; the whitelist alone enables nothing.
const COST_MULTIPLIER_OVERRIDE_CREATE_PATH =
  /^\/api\/write\/v1\/admin\/platform\/metering\/cost-multiplier\/overrides$/;
const COST_MULTIPLIER_OVERRIDE_REVOKE_PATH =
  /^\/api\/write\/v1\/admin\/platform\/metering\/cost-multiplier\/overrides\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/revoke$/;

export function resolveRelayCostMultiplierOverrideRoute(
  pathname, search = "",
) {
  if (search === "" && pathname.includes("?")) {
    const qIndex = pathname.indexOf("?");
    search = pathname.slice(qIndex);
    pathname = pathname.slice(0, qIndex);
  }
  if (search !== "") return null;
  if (COST_MULTIPLIER_OVERRIDE_CREATE_PATH.test(pathname)) {
    return Object.freeze({
      workerPath:
        "/api/admin/platform/metering/cost-multiplier/overrides",
      kind: "ops_alert_write", method: "POST",
    });
  }
  const revoke = COST_MULTIPLIER_OVERRIDE_REVOKE_PATH.exec(pathname);
  if (!revoke) return null;
  return Object.freeze({
    workerPath: `/api/admin/platform/metering/cost-multiplier/overrides/${revoke[1]}/revoke`,
    kind: "ops_alert_write", method: "POST",
  });
}

// Admin user soft-disable/enable (2026-12-30) and coin grants
// (2027-01-02): independent kind "user_admin_write". Admin entries
// rewrite /api/write/v1/admin/platform/user-monitor/accounts/...
// onto the Worker /api/admin/platform/user-monitor/accounts/...
// surface. Only Authorization forwards, no query string. The
// Worker re-checks role (never support_agent), fresh MFA, the
// ADMIN write gate and the protected-account rules itself; the
// whitelist alone enables nothing.
const USER_ADMIN_WRITE_SINGLE_PATH =
  /^\/api\/write\/v1\/admin\/platform\/user-monitor\/accounts\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/(disable|enable|grant-coins)$/;
const USER_ADMIN_WRITE_BATCH_PATH =
  /^\/api\/write\/v1\/admin\/platform\/user-monitor\/accounts\/(batch-disable|batch-enable)$/;

export function resolveRelayUserAdminRoute(pathname, search = "") {
  if (search !== "") return null;
  const batch = USER_ADMIN_WRITE_BATCH_PATH.exec(pathname);
  if (batch) {
    return Object.freeze({
      workerPath: `/api/admin/platform/user-monitor/accounts/${batch[1]}`,
      kind: "user_admin_write", method: "POST",
    });
  }
  const single = USER_ADMIN_WRITE_SINGLE_PATH.exec(pathname);
  if (!single) return null;
  return Object.freeze({
    workerPath:
      `/api/admin/platform/user-monitor/accounts/${single[1]}/${single[2]}`,
    kind: "user_admin_write", method: "POST",
  });
}

const NOTIFICATION_READ_LIST_PATH =
  /^\/(?:api\/read\/v1|api)\/me\/notifications$/;
const NOTIFICATION_READ_UNREAD_PATH =
  /^\/(?:api\/read\/v1|api)\/me\/notifications\/unread-count$/;
const NOTIFICATION_WRITE_READ_ALL_PATH =
  /^\/(?:api\/write\/v1|api)\/me\/notifications\/read-all$/;
const NOTIFICATION_WRITE_READ_ONE_PATH =
  /^\/(?:api\/write\/v1|api)\/me\/notifications\/(ntf_[A-Za-z0-9_-]{1,160})\/read$/;
const NOTIFICATION_ADMIN_WRITE_PATH =
  /^\/api\/write\/v1\/admin\/notifications$/;
const NOTIFICATION_INTERNAL_WRITE_PATH =
  /^\/api\/write\/v1\/internal\/notifications\/version-update$/;
const NOTIFICATION_PLATFORMS = new Set(["windows", "macos", "android", "web"]);

// Validate a notification view query against the Worker allowlist
// (notification-routes.mjs parseClientView) and rebuild it in
// canonical order; returns the rebuilt "?...", "" for no query,
// or null when any key/value is outside the allowlist. The list
// entry additionally allows limit/cursor.
function notificationViewQuery(search, { list = false } = {}) {
  if (search === "") return "";
  const params = new URLSearchParams(search);
  const allowed = list
    ? ["limit", "cursor", "platform", "appVersion", "versionCode"]
    : ["platform", "appVersion", "versionCode"];
  const keys = [...params.keys()];
  if (keys.length === 0) return null;
  for (const key of keys) {
    if (!allowed.includes(key) || params.getAll(key).length !== 1) return null;
  }
  const out = new URLSearchParams();
  const limit = params.get("limit");
  if (limit !== null && (!/^[1-9][0-9]{0,2}$/.test(limit)
      || Number(limit) > 100)) return null;
  if (limit !== null) out.set("limit", limit);
  const cursor = params.get("cursor");
  if (cursor !== null && !/^[A-Za-z0-9_-]{1,512}$/.test(cursor)) return null;
  if (cursor !== null) out.set("cursor", cursor);
  const platform = params.get("platform");
  if (platform !== null && !NOTIFICATION_PLATFORMS.has(platform)) return null;
  if (platform !== null) out.set("platform", platform);
  const appVersion = params.get("appVersion");
  if (appVersion !== null
      && !/^[0-9]{1,3}\.[0-9]{1,3}(\.[0-9]{1,3})?$/.test(appVersion)) return null;
  if (appVersion !== null) out.set("appVersion", appVersion);
  const versionCode = params.get("versionCode");
  if (versionCode !== null && !/^[1-9][0-9]{0,9}$/.test(versionCode)) return null;
  if (versionCode !== null) out.set("versionCode", versionCode);
  const rebuilt = out.toString();
  return rebuilt === "" ? "" : `?${rebuilt}`;
}

export function resolveRelayNotificationRoute(pathname, search = "") {
  if (search === "" && pathname.includes("?")) {
    const qIndex = pathname.indexOf("?");
    search = pathname.slice(qIndex);
    pathname = pathname.slice(0, qIndex);
  }
  if (NOTIFICATION_READ_LIST_PATH.test(pathname)) {
    const query = notificationViewQuery(search, { list: true });
    if (query === null) return null;
    return Object.freeze({
      workerPath: `/v1/me/notifications${query}`,
      kind: "notification_read", method: "GET",
    });
  }
  if (NOTIFICATION_READ_UNREAD_PATH.test(pathname)) {
    const query = notificationViewQuery(search);
    if (query === null) return null;
    return Object.freeze({
      workerPath: `/v1/me/notifications/unread-count${query}`,
      kind: "notification_read", method: "GET",
    });
  }
  if (NOTIFICATION_WRITE_READ_ALL_PATH.test(pathname)) {
    const query = notificationViewQuery(search);
    if (query === null) return null;
    return Object.freeze({
      workerPath: `/v1/me/notifications/read-all${query}`,
      kind: "notification_write", method: "POST",
    });
  }
  const readOne = NOTIFICATION_WRITE_READ_ONE_PATH.exec(pathname);
  if (readOne) {
    const query = notificationViewQuery(search);
    if (query === null) return null;
    return Object.freeze({
      workerPath: `/v1/me/notifications/${readOne[1]}/read${query}`,
      kind: "notification_write", method: "POST",
    });
  }
  if (search !== "") return null;
  if (NOTIFICATION_ADMIN_WRITE_PATH.test(pathname)) {
    return Object.freeze({
      workerPath: "/v1/admin/notifications",
      kind: "notification_admin_write", method: "POST",
    });
  }
  if (NOTIFICATION_INTERNAL_WRITE_PATH.test(pathname)) {
    return Object.freeze({
      workerPath: "/v1/internal/notifications/version-update",
      kind: "notification_internal_write", method: "POST",
    });
  }
  return null;
}

export const RELAY_MONEY_ROUTES = Object.freeze({
  "/api/write/v1/me/checkout/quote": Object.freeze({
    workerPath: "/v1/me/checkout/quote", kind: "user_write", method: "POST",
  }),
  "/api/write/v1/me/checkout/confirm": Object.freeze({
    workerPath: "/v1/me/checkout/confirm", kind: "user_write", method: "POST",
  }),
  "/api/write/v1/me/checkout/cancel": Object.freeze({
    workerPath: "/v1/me/checkout/cancel", kind: "user_write", method: "POST",
  }),
  "/api/write/v1/me/recharge/orders": Object.freeze({
    workerPath: "/v1/me/recharge/orders", kind: "user_write", method: "POST",
  }),
  "/api/write/v1/me/checkout/refund": Object.freeze({
    workerPath: "/v1/me/checkout/refund", kind: "user_write", method: "POST",
  }),
  "/api/write/v1/me/referral/link": Object.freeze({
    workerPath: "/v1/me/referral/link", kind: "user_write", method: "POST",
  }),
  // Ads consent decision write (2026-12-14 audit P1-2): body is
  // exactly { decision }; the Worker resolves the account from the
  // Cognito binding and re-validates the enum.
  "/api/write/v1/me/ads-consent": Object.freeze({
    workerPath: "/v1/me/ads-consent", kind: "user_write", method: "POST",
  }),
  "/api/write/v1/me/registration/provision": Object.freeze({
    workerPath: "/v1/me/registration/provision", kind: "user_write", method: "POST",
  }),
  "/api/write/v1/me/subscription/generate": Object.freeze({
    workerPath: "/v1/me/subscription/generate", kind: "user_write", method: "POST",
  }),
  "/api/write/v1/me/subscription/reveal": Object.freeze({
    workerPath: "/v1/me/subscription/reveal", kind: "user_write", method: "POST",
  }),
  "/api/write/v1/me/subscription/reset": Object.freeze({
    workerPath: "/v1/me/subscription/reset", kind: "user_write", method: "POST",
  }),
  "/api/write/v1/me/giftcard/redeem": Object.freeze({
    workerPath: "/v1/me/giftcard/redeem", kind: "user_write", method: "POST",
  }),
  "/api/write/v1/me/giftcard/gift-email": Object.freeze({
    workerPath: "/v1/me/giftcard/gift-email", kind: "user_write", method: "POST",
  }),
  "/api/write/v1/me/giftcard/purchase": Object.freeze({
    workerPath: "/v1/me/giftcard/purchase", kind: "user_write", method: "POST",
  }),
  "/api/write/v1/me/giftcard/my-gifts": Object.freeze({
    workerPath: "/v1/me/giftcard/my-gifts", kind: "user_write", method: "GET",
  }),
  "/api/write/v1/giftcard/preview": Object.freeze({
    workerPath: "/v1/giftcard/preview", kind: "giftcard_preview", method: "POST",
  }),
  "/api/write/v1/admin/user-commerce/settlement-rate": Object.freeze({
    workerPath: "/v1/admin/user-commerce/settlement-rate",
    kind: "admin_write", method: "PUT",
  }),
  "/api/write/v1/admin/user-commerce/reward-clawbacks": Object.freeze({
    workerPath: "/v1/admin/user-commerce/reward-clawbacks",
    kind: "admin_write", method: "POST",
  }),
  "/api/write/v1/admin/user-commerce/recharge-bonus-policy": Object.freeze({
    workerPath: "/v1/admin/user-commerce/recharge-bonus-policy",
    kind: "admin_write", method: "PUT",
  }),
  "/api/write/v1/internal/metering/cumulative": Object.freeze({
    workerPath: "/v1/internal/metering/cumulative",
    kind: "metering_write", method: "POST",
  }),
  "/api/write/v1/internal/metering/delta": Object.freeze({
    workerPath: "/v1/internal/metering/delta",
    kind: "metering_write", method: "POST",
  }),
  // Node-level counters + heartbeats (2026-12-28, #1189): the node
  // agent reports through the same relay origin as user metering;
  // without this entry the relay 404s and stall detection is blind.
  "/api/write/v1/internal/metering/node-counters": Object.freeze({
    workerPath: "/v1/internal/metering/node-counters",
    kind: "metering_write", method: "POST",
  }),
  "/api/write/v1/internal/subscription/credential-materials": Object.freeze({
    workerPath: "/v1/internal/subscription/credential-materials",
    kind: "metering_write", method: "POST",
  }),
  "/api/callback/v1/recharge/xsd": Object.freeze({
    workerPath: "/v1/internal/recharge/callback/xsd",
    kind: "provider_callback", method: "POST",
  }),
  // Telegram webhook (2026-12-14): Telegram cannot carry the BFF
  // ingress key; authenticity is the secret_token header the
  // Worker verifies against TELEGRAM_WEBHOOK_SECRET. Relay
  // forwards only content-type + that header, nothing else.
  "/api/telegram/webhook": Object.freeze({
    workerPath: "/v1/internal/telegram/webhook",
    kind: "telegram_webhook", method: "POST",
  }),
  // Desktop web-login callback (2026-12-22): independent kind
  // "desktop_login" (never "user_write"). Confirm carries the
  // portal's Cognito Bearer + Idempotency-Key; redeem/refresh/
  // revoke authenticate by the code/refresh in the body, so no
  // Authorization or cookie forwards on those three (see
  // relayForwardHeaders). The Worker + BWH proxy flags
  // (DESKTOP_WEB_LOGIN_ENABLED, default off) gate the surface;
  // the relay whitelist alone enables nothing.
  "/api/write/v1/desktop-login/confirm": Object.freeze({
    workerPath: "/v1/desktop-login/confirm",
    kind: "desktop_login", method: "POST",
  }),
  "/api/write/v1/desktop-login/redeem": Object.freeze({
    workerPath: "/v1/desktop-login/redeem",
    kind: "desktop_login", method: "POST",
  }),
  "/api/write/v1/desktop-login/refresh": Object.freeze({
    workerPath: "/v1/desktop-login/refresh",
    kind: "desktop_login", method: "POST",
  }),
  "/api/write/v1/desktop-login/revoke": Object.freeze({
    workerPath: "/v1/desktop-login/revoke",
    kind: "desktop_login", method: "POST",
  }),
  // Desktop Grant (2026-12-23, Yi approved production opening):
  // independent kind "desktop_grant". The desktop client calls
  // these public paths directly (no BFF, so no ingress key — see
  // relay-money-handler NO_INGRESS_KEY_KINDS); authenticity is the
  // portal Cognito Bearer plus the device proof the Worker
  // verifies, and grant-keys publishes public halves only. Worker
  // paths are identical to the public paths. iso-login is NOT
  // whitelisted: it stays isolated-only and 404s at the relay.
  "/api/desktop/devices/register": Object.freeze({
    workerPath: "/api/desktop/devices/register",
    kind: "desktop_grant", method: "POST",
  }),
  "/api/desktop/devices/unregister": Object.freeze({
    workerPath: "/api/desktop/devices/unregister",
    kind: "desktop_grant", method: "POST",
  }),
  "/api/desktop/grants": Object.freeze({
    workerPath: "/api/desktop/grants",
    kind: "desktop_grant", method: "POST",
  }),
  "/api/desktop/grant-keys": Object.freeze({
    workerPath: "/api/desktop/grant-keys",
    kind: "desktop_grant", method: "GET",
  }),
});

// Aggregate recharge QR landing (2026-12-16): public GET, the
// per-order HMAC token in the query is the auth (Worker verifies).
// Query is exactly t=<40 hex> plus optional m=alipay|wechat_pay,
// rebuilt canonical; anything else is relay 404.
const AGGREGATE_PAY_PATH = /^\/pay\/recharge\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$/;
const REFERRAL_TOUCH_PATH = /^\/api\/write\/v1\/referral\/touch\/([A-Za-z0-9_-]{32})$/;
const SUB_ARTIFACT_PATH =
  /^\/sub\/a\/([A-Za-z0-9_-]{1,512}(?:\.yaml)?)(\/(?:profile|provider)\.yaml)?$/;

export function resolveRelayMoneyRoute(pathname, search = "") {
  const aggregate = AGGREGATE_PAY_PATH.exec(pathname);
  if (aggregate) {
    const params = new URLSearchParams(search);
    const tokens = params.getAll("t");
    const methods = params.getAll("m");
    if (![...params.keys()].every((k) => k === "t" || k === "m")
        || tokens.length !== 1 || !/^[a-f0-9]{40}$/.test(tokens[0])
        || methods.length > 1
        || (methods.length === 1 && !["alipay", "wechat_pay"].includes(methods[0]))) {
      return null;
    }
    const query = methods.length === 1
      ? `?t=${tokens[0]}&m=${methods[0]}` : `?t=${tokens[0]}`;
    return Object.freeze({
      workerPath: `/pay/recharge/${aggregate[1]}${query}`,
      kind: "aggregate_pay", method: "GET",
    });
  }
  const subArtifact = SUB_ARTIFACT_PATH.exec(pathname);
  if (subArtifact) {
    if (search !== "") return null;
    return Object.freeze({
      workerPath: pathname, kind: "subscription_public", method: "GET",
    });
  }
  if (pathname === "/sub/clash.yaml") {
    const params = new URLSearchParams(search);
    const tokens = params.getAll("token");
    if ([...params.keys()].length !== 1 || tokens.length !== 1
        || !/^[A-Za-z0-9_-]{1,512}$/.test(tokens[0])) return null;
    return Object.freeze({
      workerPath: `/sub/clash.yaml?token=${encodeURIComponent(tokens[0])}`,
      kind: "subscription_public", method: "GET",
    });
  }
  // Support Center reads and the giftcard read list are the only
  // routes that may carry a query string (allowlisted keys,
  // validated in their resolvers), so they are resolved before the
  // no-query guard below.
  const support = resolveRelaySupportRoute(pathname, search);
  if (support) return support;
  const assistant = resolveRelayAssistantRoute(pathname, search);
  if (assistant) return assistant;
  const giftcard = resolveRelayGiftcardRoute(pathname, search);
  if (giftcard) return giftcard;
  const node = resolveRelayNodeRoute(pathname, search);
  if (node) return node;
  const opsAlert = resolveRelayOpsAlertRoute(pathname, search);
  if (opsAlert) return opsAlert;
  const costMultiplier = resolveRelayCostMultiplierRoute(pathname, search);
  if (costMultiplier) return costMultiplier;
  const costMultiplierOverride =
    resolveRelayCostMultiplierOverrideRoute(pathname, search);
  if (costMultiplierOverride) return costMultiplierOverride;
  const userAdmin = resolveRelayUserAdminRoute(pathname, search);
  if (userAdmin) return userAdmin;
  const notification = resolveRelayNotificationRoute(pathname, search);
  if (notification) return notification;
  if (search !== "") return null;
  if (Object.hasOwn(RELAY_MONEY_ROUTES, pathname)) {
    return RELAY_MONEY_ROUTES[pathname];
  }
  const reissue = /^\/api\/write\/v1\/me\/giftcard\/my-gifts\/(gfp_[a-f0-9]{32})\/reissue$/.exec(pathname);
  if (reissue) {
    return Object.freeze({
      workerPath: `/v1/me/giftcard/my-gifts/${reissue[1]}/reissue`,
      kind: "user_write", method: "POST",
    });
  }
  const touch = REFERRAL_TOUCH_PATH.exec(pathname);
  if (touch) {
    return Object.freeze({
      workerPath: `/r/${touch[1]}`, kind: "referral_touch", method: "GET",
    });
  }
  return null;
}

// Headers the relay may forward to the Worker per route kind.
// Everything else (cookies, ingress key; Access secrets are added
// by the relay itself) is stripped. Admin money writes forward
// only the Cognito Bearer (+ Idempotency-Key when present), like
// giftcard/support — the Worker has no cookie session. Referral
// touch forwards only the prefetch hints so scanners create no
// attribution state.
export function relayForwardHeaders(kind, headers = {}, route = null) {
  const get = (name) => headers[name] ?? headers[name.toLowerCase()] ?? null;
  if (kind === "provider_callback") {
    return { "content-type": "application/x-www-form-urlencoded" };
  }
  if (kind === "telegram_webhook") {
    const out = { "content-type": "application/json" };
    const secret = get("x-telegram-bot-api-secret-token");
    if (typeof secret === "string" && secret) {
      out["x-telegram-bot-api-secret-token"] = secret;
    }
    return out;
  }
  if (kind === "subscription_public" || kind === "aggregate_pay") {
    const out = {};
    const userAgent = get("user-agent");
    const accept = get("accept");
    if (typeof userAgent === "string" && userAgent) out["user-agent"] = userAgent.slice(0, 512);
    if (typeof accept === "string" && accept) out.accept = accept.slice(0, 256);
    return out;
  }
  if (kind === "referral_touch") {
    const out = {};
    const purpose = get("purpose");
    const secPurpose = get("sec-purpose");
    if (typeof purpose === "string" && purpose) out.purpose = purpose;
    if (typeof secPurpose === "string" && secPurpose) out["sec-purpose"] = secPurpose;
    return out;
  }
  const out = { "content-type": "application/json" };
  if (kind === "giftcard_preview") {
    const clientIp = get("x-flylink-client-ip");
    if (typeof clientIp === "string" && clientIp.length > 0
        && clientIp.length <= 45 && !/\s/.test(clientIp)) {
      out["x-flylink-client-ip"] = clientIp;
    }
    return out;
  }
  if (kind === "admin_write" || kind === "giftcard_write") {
    // Admin money writes and giftcard Admin writes: only the
    // Cognito Admin Bearer (+ Idempotency-Key when the caller sent
    // one). No session cookie, no Origin, no referral token — the
    // Worker re-checks capability/scope, fresh MFA and the domain
    // write gate itself (requireAdminMoneySession reads Bearer
    // only; there is no cookie session to forward).
    const authorization = get("authorization");
    const idempotencyKey = get("idempotency-key");
    if (typeof authorization === "string" && authorization) out.authorization = authorization;
    if (typeof idempotencyKey === "string" && idempotencyKey) {
      out["idempotency-key"] = idempotencyKey;
    }
    return out;
  }
  if (kind === "node_admin_write" || kind === "node_admin_read"
      || kind === "node_write" || kind === "node_read"
      || kind === "ops_alert_read" || kind === "ops_alert_write"
      || kind === "user_admin_write") {
    // Node skeleton: only the Bearer (Cognito Admin or per-node API
    // token). Enroll normally carries no Authorization (one-time
    // token in body); a stray cookie/Origin must not reach Worker.
    const authorization = get("authorization");
    if (typeof authorization === "string" && authorization) out.authorization = authorization;
    return out;
  }
  if (kind === "giftcard_read") {
    // Giftcard Admin reads: only the Cognito Admin Bearer. No
    // Idempotency-Key (reads are not business writes), no session
    // cookie, no Origin — the Worker re-checks giftcard.read
    // itself.
    const authorization = get("authorization");
    if (typeof authorization === "string" && authorization) out.authorization = authorization;
    return out;
  }
  if (kind === "notification_internal_write") {
    // Release automation: only the dedicated secret header. No
    // Authorization, cookie or ingress key forwards; the Worker
    // verifies the secret and the write gate itself.
    const secret = get("x-flylink-notification-secret");
    if (typeof secret === "string" && secret) {
      out["x-flylink-notification-secret"] = secret;
    }
    return out;
  }
  if (kind === "notification_read" || kind === "notification_write"
      || kind === "notification_admin_write") {
    // Only the portal/Admin Cognito Bearer (or fldt_ desktop
    // session on the user surface). No cookie, no Origin; the
    // Worker resolves the account from the token and re-checks
    // capability/gate itself.
    const authorization = get("authorization");
    if (typeof authorization === "string" && authorization) {
      out.authorization = authorization;
    }
    return out;
  }
  if (kind === "desktop_login") {
    // Only confirm forwards Authorization + Idempotency-Key (the
    // portal's Cognito session). Redeem/refresh/revoke carry
    // their credential in the body, so they forward content-type
    // only — a stray Bearer/cookie from the desktop must not
    // reach the Worker. Without route context, fail closed to
    // content-type only.
    if (route?.workerPath === "/v1/desktop-login/confirm") {
      const authorization = get("authorization");
      const idempotencyKey = get("idempotency-key");
      if (typeof authorization === "string" && authorization) out.authorization = authorization;
      if (typeof idempotencyKey === "string" && idempotencyKey) {
        out["idempotency-key"] = idempotencyKey;
      }
    }
    return out;
  }
  if (kind === "desktop_grant") {
    // Desktop Grant: only the portal Cognito Bearer (+ the
    // Idempotency-Key grants require). No cookie, no Origin, no
    // referral token — the Worker verifies Bearer, device proof
    // and entitlement itself. grant-keys is a public GET and
    // normally carries neither header.
    const authorization = get("authorization");
    const idempotencyKey = get("idempotency-key");
    if (typeof authorization === "string" && authorization) out.authorization = authorization;
    if (typeof idempotencyKey === "string" && idempotencyKey) {
      out["idempotency-key"] = idempotencyKey;
    }
    return out;
  }
  if (kind === "assistant_chat") {
    // AI assistant chat: only the Cognito Bearer. No Idempotency-Key
    // (not a business write), no session cookie, no Origin — the
    // Worker re-checks identity, binding and its assistant switch.
    const authorization = get("authorization");
    if (typeof authorization === "string" && authorization) out.authorization = authorization;
    return out;
  }
  if (kind === "support_write" || kind === "support_read") {
    // Support Admin traffic: only the Cognito Admin Bearer (+ the
    // Idempotency-Key on writes). No session cookie, no Origin, no
    // referral token — the Worker re-checks capabilities itself.
    const authorization = get("authorization");
    const idempotencyKey = get("idempotency-key");
    if (typeof authorization === "string" && authorization) out.authorization = authorization;
    if (kind === "support_write"
        && typeof idempotencyKey === "string" && idempotencyKey) {
      out["idempotency-key"] = idempotencyKey;
    }
    return out;
  }
  const authorization = get("authorization");
  const idempotencyKey = get("idempotency-key");
  if (typeof authorization === "string" && authorization) out.authorization = authorization;
  if (typeof idempotencyKey === "string" && idempotencyKey) out["idempotency-key"] = idempotencyKey;
  const referralToken = get("x-referral-token");
  if (typeof referralToken === "string" && /^[A-Za-z0-9_-]{32}$/.test(referralToken)) {
    out["x-referral-token"] = referralToken;
  }
  return out;
}
