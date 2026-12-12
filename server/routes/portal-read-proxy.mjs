// Same-origin BFF read proxy (identity sync-cut). Mounted by app.mjs
// only when PORTAL_READ_RELAY_INGRESS_KEY is configured.
//
// Browser -> /api/read/v1/* (Bearer Cognito access token only)
// Server  -> relay /api/read/v1/* (+ x-flylink-ingress-key from env)
// Relay injects Cloudflare Access credentials and forwards to Worker,
// which verifies the Cognito token and resolves the binding.
//
// The ingress key never reaches the browser. Fail-closed: without
// PORTAL_READ_RELAY_INGRESS_KEY configured, every request is 503.
// Only whitelisted GET read routes are proxied; no writes, ever.
//
// The whitelist mirrors the Worker read surface exactly
// (workers/control-plane/src/business-read-routes.mjs, #1003 + #1007):
// 16 fixed paths + 4 single-ref parameterized paths. List routes accept
// only the Worker's own `limit` query (1-100); any other query key is
// rejected here instead of being forwarded.

export const PORTAL_READ_PROXY_PATHS = Object.freeze([
  "/api/read/v1/me",
  "/api/read/v1/me/wallet",
  "/api/read/v1/me/entitlements",
  "/api/read/v1/me/wallet/ledger",
  "/api/read/v1/catalog/offers",
  "/api/read/v1/me/commerce/orders",
  "/api/read/v1/me/recharge/orders",
  "/api/read/v1/me/referral/profile",
  "/api/read/v1/me/referral/performance",
  "/api/read/v1/me/ads-consent",
  "/api/read/v1/me/plan-switches",
  "/api/read/v1/me/plan-switch/state",
  "/api/read/v1/me/deferred/transitions",
  "/api/read/v1/me/usage",
  "/api/read/v1/me/subscription/requests",
  "/api/read/v1/recharge/offers",
  // Support Center Admin reads (FL-SUPPORT-CENTER-002): the BWH
  // /api/admin/platform/support/* entry forwards here as
  // /api/read/v1/admin/support/tickets*; the relay maps them to
  // Worker /v1/admin/support/tickets/* (relay-money-entry.mjs).
  "/api/read/v1/admin/support/tickets",
  // Support Center user reads: my ticket list (status/category/q
  // filters + limit/cursor); detail is the pattern below.
  "/api/read/v1/me/support-requests",
]);

// Same ref charset the Worker handlers validate (REF_RE there).
const REF_PATTERN = "[A-Za-z0-9][A-Za-z0-9._:-]{0,127}";
export const PORTAL_READ_PROXY_PATTERNS = Object.freeze([
  new RegExp(`^/api/read/v1/catalog/offers/${REF_PATTERN}$`),
  new RegExp(`^/api/read/v1/me/commerce/orders/${REF_PATTERN}$`),
  new RegExp(`^/api/read/v1/me/recharge/orders/${REF_PATTERN}$`),
  new RegExp(`^/api/read/v1/me/deferred/transitions/${REF_PATTERN}$`),
  new RegExp(`^/api/read/v1/admin/support/tickets/${REF_PATTERN}$`),
  new RegExp(`^/api/read/v1/admin/support/tickets/${REF_PATTERN}/events$`),
  new RegExp(`^/api/read/v1/me/support-requests/${REF_PATTERN}$`),
]);

export function isPortalReadProxyPath(pathname) {
  return PORTAL_READ_PROXY_PATHS.includes(pathname)
    || PORTAL_READ_PROXY_PATTERNS.some((pattern) => pattern.test(pathname));
}

// Returns the query string to forward ("" or "?limit=N"), or null when
// the query carries anything the Worker read surface does not accept.
function forwardableQuery(url) {
  const keys = [...url.searchParams.keys()];
  if (keys.length === 0) return "";
  // Support Center reads: allowlisted filters for the Admin ticket
  // list (status/assignee/category/urgency/platform/q/limit/cursor)
  // and the user ticket list (status/category/q/limit/cursor), and
  // pagination-only for detail/events (limit/cursor). Anything else
  // is rejected here instead of being forwarded.
  const isAdminSupport = url.pathname === "/api/read/v1/admin/support/tickets"
    || url.pathname.startsWith("/api/read/v1/admin/support/tickets/");
  const isUserSupport = url.pathname === "/api/read/v1/me/support-requests"
    || url.pathname.startsWith("/api/read/v1/me/support-requests/");
  if (isAdminSupport || isUserSupport) {
    const allowed = url.pathname === "/api/read/v1/admin/support/tickets"
      ? ["status", "assignee", "category", "urgency", "platform", "q", "limit", "cursor"]
      : url.pathname === "/api/read/v1/me/support-requests"
        ? ["status", "category", "q", "limit", "cursor"]
        : ["limit", "cursor"];
    for (const key of keys) {
      if (!allowed.includes(key) || url.searchParams.getAll(key).length !== 1) return null;
    }
    const status = url.searchParams.get("status");
    if (status !== null && !["OPEN", "IN_PROGRESS", "WAITING_USER", "RESOLVED", "CLOSED"].includes(status)) return null;
    const assignee = url.searchParams.get("assignee");
    if (assignee !== null && (assignee.length < 1 || assignee.length > 128)) return null;
    const category = url.searchParams.get("category");
    if (category !== null && !["subscription", "client_import", "account_security", "other"].includes(category)) return null;
    const urgency = url.searchParams.get("urgency");
    if (urgency !== null && !["general", "urgent", "critical"].includes(urgency)) return null;
    const platform = url.searchParams.get("platform");
    if (platform !== null && !["windows", "macos", "android", "ios", "other"].includes(platform)) return null;
    const q = url.searchParams.get("q");
    if (q !== null && (q.trim().length < 1 || [...q.trim()].length > 100
        || /[\u0000-\u001f\u007f]/.test(q))) return null;
    const cursor = url.searchParams.get("cursor");
    if (cursor !== null && !/^[A-Za-z0-9_-]{1,512}$/.test(cursor)) return null;
    const out = new URLSearchParams();
    for (const key of ["status", "assignee", "category", "urgency", "platform", "q", "limit", "cursor"]) {
      const value = url.searchParams.get(key);
      if (value !== null) out.set(key, key === "q" ? value.trim() : value);
    }
    const rebuilt = out.toString();
    return rebuilt === "" ? "" : `?${rebuilt}`;
  }
  const raw = url.searchParams.get("limit");
  if (raw === null || !/^[1-9]\d{0,2}$/.test(raw) || Number(raw) > 100) return null;
  if (keys.length === 1 && keys[0] === "limit") return `?limit=${raw}`;
  // Cursor pages: wallet ledger (afterOccurredAt + afterEntryRef) and
  // commerce orders (afterCreatedAt + afterOrderRef).
  const cursor = url.pathname === "/api/read/v1/me/wallet/ledger"
    ? ["afterOccurredAt", "afterEntryRef"]
    : url.pathname === "/api/read/v1/me/commerce/orders"
      ? ["afterCreatedAt", "afterOrderRef"] : null;
  if (cursor && keys.length === 3
      && keys.includes(cursor[0]) && keys.includes(cursor[1])) {
    const afterAt = url.searchParams.get(cursor[0]);
    const afterRef = url.searchParams.get(cursor[1]);
    if (Number.isNaN(Date.parse(afterAt))
        || new Date(afterAt).toISOString() !== afterAt
        || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(afterRef)) return null;
    const query = new URLSearchParams({ limit: raw, [cursor[0]]: afterAt, [cursor[1]]: afterRef });
    return `?${query.toString()}`;
  }
  return null;
}

const DEFAULT_RELAY_ORIGIN = "https://agent-control.flinkvpn.com";

export function createPortalReadProxyHandler({
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  return async function portalReadProxyHandler(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const query = forwardableQuery(url);
    if (!isPortalReadProxyPath(url.pathname) || query === null) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }
    const ingressKey = env.PORTAL_READ_RELAY_INGRESS_KEY || "";
    if (!ingressKey) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "read_proxy_not_configured" }));
      return;
    }
    const authorization = req.headers?.authorization || "";
    if (!/^Bearer [A-Za-z0-9._-]+$/.test(authorization)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const relayOrigin = env.PORTAL_READ_RELAY_ORIGIN || DEFAULT_RELAY_ORIGIN;
    let upstream;
    try {
      upstream = await fetchImpl(`${relayOrigin}${url.pathname}${query}`, {
        method: "GET",
        headers: {
          authorization,
          "x-flylink-ingress-key": ingressKey,
        },
      });
    } catch {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "read_proxy_upstream_failed" }));
      return;
    }
    const body = await upstream.text();
    res.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") || "application/json",
      "cache-control": "no-store",
    });
    res.end(body);
  };
}
