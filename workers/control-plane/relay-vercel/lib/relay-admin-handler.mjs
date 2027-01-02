// Relay Admin handler: Admin frontend -> relay -> control-plane Worker.
// No ingress key: the browser cannot carry one. Authorization is the
// Cognito Admin access token, verified by the Worker
// (authenticateAdmin + D1 binding); the relay only whitelists the
// exact Admin backend routes/methods, injects Cloudflare Access
// service-token headers, and forwards Authorization verbatim.
// Giftcard (batch 2/3/4 follow-up): the six Admin giftcard routes
// ride this handler under /api/admin/giftcards* (list/detail reads)
// and /api/write/v1/admin/giftcards* (create/publish/revoke/export,
// the Admin client's write surface), rewritten to Worker
// /v1/admin/giftcards*. No ingress key (browser cannot carry one,
// same as the existing Admin writes below); only Authorization
// (+ Idempotency-Key when present) forwards, cookies are stripped,
// and the Worker re-checks giftcard capability, fresh MFA and the
// default-off GIFT_CARD_WRITE_PRODUCTION_ENABLED gate.
const UPSTREAM = "https://flylink-control-plane.gccltd-co2026.workers.dev";
const HOST = "agent-control.flinkvpn.com";
const SEG = "[A-Za-z0-9._:-]{1,128}";
const GIFT_REF = "gft_[a-f0-9]{32}";
const ROUTES = [
  [/^\/api\/admin-auth\/session$/, ["GET", "POST"]],
  [/^\/api\/admin-auth\/logout$/, ["POST"]],
  [/^\/api\/admin\/overview$/, ["GET"]],
  [/^\/api\/admin\/operations\/dashboard-summary$/, ["GET"]],
  [/^\/api\/admin\/platform\/accounts$/, ["GET"]],
  [/^\/api\/admin\/platform\/entitlements$/, ["GET"]],
  [/^\/api\/admin\/platform\/subscription-usage-monitor$/, ["GET"]],
  [/^\/api\/admin\/platform\/traffic-collector-status$/, ["GET"]],
  [/^\/api\/admin\/platform\/user-monitor\/growth$/, ["GET"]],
  [/^\/api\/admin\/platform\/user-monitor\/accounts$/, ["GET"]],
  [/^\/api\/admin\/platform\/user-monitor\/stats$/, ["GET"]],
  [new RegExp(`^/api/admin/platform/user-monitor/accounts/${SEG}/coins$`), ["GET"]],
  [new RegExp(`^/api/admin/platform/user-monitor/accounts/${SEG}/traffic$`), ["GET"]],
  [new RegExp(`^/api/admin/platform/user-monitor/accounts/${SEG}/detail$`), ["GET"]],
  [/^\/api\/admin\/platform\/user-monitor\/usage-ledger-summary$/, ["GET"]],
  [/^\/api\/admin\/platform\/user-monitor\/registrations$/, ["GET"]],
  [/^\/api\/admin\/user-commerce\/orders$/, ["GET"]],
  [/^\/api\/admin\/user-commerce\/ledger$/, ["GET"]],
  [/^\/api\/admin\/user-commerce\/share-users$/, ["GET"]],
  [/^\/api\/admin\/user-commerce\/settlement$/, ["GET"]],
  // Recharge bonus policy (0055, #1291/#88): the Admin policy page
  // reads the ladder through this handler; the Worker route lives
  // under /v1 (admin-recharge-bonus-routes.mjs), so rewrite like
  // the giftcard reads below. GET only; the PUT rides the money
  // dispatch (/api/write/v1/admin/user-commerce/recharge-bonus-policy).
  [/^\/api\/admin\/user-commerce\/recharge-bonus-policy$/, ["GET"], "/v1/admin/user-commerce/recharge-bonus-policy"],
  // Recharge ledger (2026-12-29, #1186/#53): site-wide recharge
  // orders read-only list + CSV export, forwarded verbatim; Worker
  // verifies Admin session/capability, masks email for all actors,
  // and forbids export for support_agent. GET only.
  [/^\/api\/admin\/recharge-ledger\/orders$/, ["GET"]],
  [/^\/api\/admin\/recharge-ledger\/orders\/export\.csv$/, ["GET"]],
  [/^\/api\/admin\/third-party-subscriptions\/distribution$/, ["GET", "PUT"]],
  [/^\/api\/admin\/third-party-subscriptions\/distribution\/owned$/, ["PUT"]],
  [/^\/api\/admin\/third-party-subscriptions\/distribution\/supply$/, ["PUT"]],
  [/^\/api\/admin\/third-party-subscriptions\/sources$/, ["GET", "POST"]],
  [new RegExp(`^/api/admin/third-party-subscriptions/sources/${SEG}/nodes$`), ["GET", "PUT"]],
  [new RegExp(`^/api/admin/third-party-subscriptions/sources/${SEG}/nodes/${SEG}$`), ["PATCH", "DELETE"]],
  [new RegExp(`^/api/admin/third-party-subscriptions/sources/${SEG}/enable$`), ["POST"]],
  [new RegExp(`^/api/admin/third-party-subscriptions/sources/${SEG}$`), ["PATCH"]],
  // Giftcard: third element rewrites to the Worker path (capture
  // groups substitute $1.. in order). List is the only giftcard
  // route that may carry a query string (allowlisted below).
  [/^\/api\/admin\/giftcards$/, ["GET", "POST"], "/v1/admin/giftcards"],
  [/^\/api\/admin\/giftcards\/nodes$/, ["GET"], "/v1/admin/giftcards/nodes"],
  [new RegExp(`^/api/admin/giftcards/(${GIFT_REF})$`), ["GET"], "/v1/admin/giftcards/$1"],
  [new RegExp(`^/api/admin/giftcards/(${GIFT_REF})/(publish|revoke)$`), ["POST"], "/v1/admin/giftcards/$1/$2"],
  [new RegExp(`^/api/admin/giftcards/(${GIFT_REF})/export\\.csv$`), ["GET"], "/v1/admin/giftcards/$1/export.csv"],
  [/^\/api\/write\/v1\/admin\/giftcards$/, ["POST"], "/v1/admin/giftcards"],
  [new RegExp(`^/api/write/v1/admin/giftcards/(${GIFT_REF})/(publish|revoke)$`), ["POST"], "/v1/admin/giftcards/$1/$2"],
  [new RegExp(`^/api/write/v1/admin/giftcards/(${GIFT_REF})/export\\.csv$`), ["GET"], "/v1/admin/giftcards/$1/export.csv"],
  // Support Center (2026-12-12 launch): Admin browser surface +
  // BFF write/read surfaces + user surface, all rewritten to the
  // Worker canonical paths. Bearer only (Admin or Portal Cognito),
  // cookies stripped by construction (never forwarded); Worker
  // verifies token, binding, six support.* capabilities / ticket
  // ownership and the SUPPORT_WRITE gate itself.
  [/^\/api\/admin\/support\/assignees$/, ["GET"], "/v1/admin/support/assignees"],
  [/^\/api\/admin\/support\/tickets$/, ["GET"], "/v1/admin/support/tickets"],
  [new RegExp(`^/api/admin/support/tickets/(${SEG})$`), ["GET"], "/v1/admin/support/tickets/$1"],
  [new RegExp(`^/api/admin/support/tickets/(${SEG})/events$`), ["GET"], "/v1/admin/support/tickets/$1/events"],
  [new RegExp(`^/api/admin/support/tickets/(${SEG})/(messages|status)$`), ["POST"], "/v1/admin/support/tickets/$1/$2"],
  [new RegExp(`^/api/admin/support/tickets/(${SEG})/assignment$`), ["PATCH"], "/v1/admin/support/tickets/$1/assignment"],
  [new RegExp(`^/api/write/v1/admin/support/tickets/(${SEG})/(messages|status)$`), ["POST"], "/v1/admin/support/tickets/$1/$2"],
  [new RegExp(`^/api/write/v1/admin/support/tickets/(${SEG})/assignment$`), ["PATCH"], "/v1/admin/support/tickets/$1/assignment"],
  [/^\/api\/read\/v1\/admin\/support\/assignees$/, ["GET"], "/v1/admin/support/assignees"],
  [/^\/api\/read\/v1\/admin\/support\/tickets$/, ["GET"], "/v1/admin/support/tickets"],
  [new RegExp(`^/api/read/v1/admin/support/tickets/(${SEG})$`), ["GET"], "/v1/admin/support/tickets/$1"],
  [new RegExp(`^/api/read/v1/admin/support/tickets/(${SEG})/events$`), ["GET"], "/v1/admin/support/tickets/$1/events"],
  [/^\/api\/admin-auth\/identity$/, ["GET"], "/v1/auth/admin/identity"],
  [/^\/api\/me\/support-requests$/, ["GET", "POST"], "/v1/me/support-requests"],
  [new RegExp(`^/api/me/support-requests/(${SEG})$`), ["GET"], "/v1/me/support-requests/$1"],
  [new RegExp(`^/api/me/support-requests/(${SEG})/messages$`), ["POST"], "/v1/me/support-requests/$1/messages"],
  [/^\/api\/read\/v1\/me\/support-requests$/, ["GET"], "/v1/me/support-requests"],
  // Telegram chat (2026-12-14): Admin read-only conversation/message
  // lists, rewritten to Worker /v1/admin/telegram/*; Bearer only,
  // Worker re-checks support.tickets.read. No send route exists.
  [/^\/api\/admin\/telegram\/conversations$/, ["GET"], "/v1/admin/telegram/conversations"],
  // Admin generated subscription links (2026-12-17): list/create +
  // disable, forwarded verbatim; Worker verifies Admin session +
  // ADMIN_WRITE_PRODUCTION_ENABLED gate. Secret shown once by Worker.
  [/^\/api\/admin\/subscription-links$/, ["GET", "POST"]],
  // On-demand loading (2026-12-30, #1225/#69): platform metrics
  // aggregate + detail single-fetch, GET only; metrics exact route
  // must precede the detail segment route.
  [/^\/api\/admin\/subscription-links\/metrics$/, ["GET"]],
  [new RegExp(`^/api/admin/subscription-links/${SEG}$`), ["GET"]],
  [new RegExp(`^/api/admin/subscription-links/${SEG}/(disable|enable|terms)$`), ["POST"]],
  // Collection self-test (2026-12-19): read-only diagnosis, GET only.
  [new RegExp(`^/api/admin/subscription-links/${SEG}/collection-self-test$`), ["GET"]],
  [new RegExp(`^/api/admin/telegram/conversations/(-?[0-9]{1,20})/messages$`), ["GET"], "/v1/admin/telegram/conversations/$1/messages"],
  [new RegExp(`^/api/read/v1/me/support-requests/(${SEG})$`), ["GET"], "/v1/me/support-requests/$1"],
];
const err = (status, code) => Response.json({ error: code }, {
  status, headers: { "cache-control": "no-store" },
});
export function createRelayAdminHandler({ env = process.env, fetchImpl = fetch } = {}) {
  return async function relayAdminHandler(request) {
    const url = new URL(request.url);
    if (url.host !== HOST) return err(404, "not_found");
    const { pathname } = url;
    if (pathname.includes("%") || pathname.includes("\\") || pathname.includes("//")
        || pathname.split("/").some((s) => s === "." || s === "..")) {
      return err(404, "not_found");
    }
    let route = null;
    let workerPath = pathname;
    for (const entry of ROUTES) {
      const match = entry[0].exec(pathname);
      if (!match) continue;
      route = entry;
      if (entry[2]) {
        workerPath = entry[2].replace(/\$(\d)/g, (_, n) => match[Number(n)] ?? "");
      }
      break;
    }
    if (!route || !route[1].includes(request.method)) return err(404, "not_found");
    const isSupport = workerPath.startsWith("/v1/admin/support/") || workerPath.startsWith("/v1/me/support-requests");
    if (isSupport && request.method !== "GET" && url.search !== "") {
      return err(400, "invalid_query");
    }
    if (isSupport && request.method === "GET") {
      const allowed = workerPath === "/v1/admin/support/assignees"
        ? []
        : workerPath === "/v1/admin/support/tickets"
        ? ["status", "assignee", "category", "urgency", "platform", "q", "limit", "cursor"]
        : workerPath === "/v1/me/support-requests"
          ? ["status", "category", "q", "limit", "cursor"]
          : ["limit", "cursor"];
      for (const key of url.searchParams.keys()) {
        if (!allowed.includes(key)
            || url.searchParams.getAll(key).length !== 1) {
          return err(400, "invalid_query");
        }
      }
    }
    const isTelegram = workerPath.startsWith("/v1/admin/telegram/");
    if (isTelegram) {
      const allowed = workerPath === "/v1/admin/telegram/conversations"
        ? ["q", "limit"] : ["limit", "before"];
      for (const key of url.searchParams.keys()) {
        if (!allowed.includes(key)
            || url.searchParams.getAll(key).length !== 1) {
          return err(400, "invalid_query");
        }
      }
    }
    const isGiftcard = workerPath.startsWith("/v1/admin/giftcards");
    const isGiftcardList = isGiftcard && workerPath === "/v1/admin/giftcards"
      && request.method === "GET";
    if (isGiftcard && !isGiftcardList && url.search !== "") {
      return err(400, "invalid_query");
    }
    if (isGiftcardList) {
      const allowed = ["kind", "audience", "status", "limit", "offset"];
      for (const key of url.searchParams.keys()) {
        if (!allowed.includes(key)
            || url.searchParams.getAll(key).length !== 1) {
          return err(400, "invalid_query");
        }
      }
    }
    const isRechargeLedger = pathname.startsWith("/api/admin/recharge-ledger/");
    if (isRechargeLedger) {
      const allowed = pathname.endsWith("/export.csv")
        ? ["from", "to", "allTime", "status", "paymentMethod", "q",
          "amountMinCny", "amountMaxCny"]
        : ["from", "to", "allTime", "status", "paymentMethod", "q",
          "amountMinCny", "amountMaxCny", "limit", "cursor"];
      for (const key of url.searchParams.keys()) {
        if (!allowed.includes(key)
            || url.searchParams.getAll(key).length !== 1) {
          return err(400, "invalid_query");
        }
      }
    }
    if (!env?.CF_ACCESS_CLIENT_ID || !env?.CF_ACCESS_CLIENT_SECRET) {
      return err(503, "relay_unavailable");
    }
    const authorization = request.headers.get("authorization");
    if (pathname !== "/api/admin-auth/logout"
        && (typeof authorization !== "string"
          || !/^Bearer [^\s]+$/.test(authorization)
          || Buffer.byteLength(authorization, "utf8") > 8192)) {
      return err(401, "unauthorized");
    }
    for (const [key, value] of url.searchParams) {
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(key)
          || Buffer.byteLength(value, "utf8") > 512) return err(400, "invalid_query");
    }
    let body;
    if (request.method !== "GET") {
      body = await request.text();
      if (Buffer.byteLength(body, "utf8") > 131072) return err(413, "body_too_large");
    }
    const headers = {
      accept: workerPath.endsWith("/export.csv") ? "text/csv" : "application/json",
      "cf-access-client-id": env.CF_ACCESS_CLIENT_ID,
      "cf-access-client-secret": env.CF_ACCESS_CLIENT_SECRET,
    };
    if (authorization) headers.authorization = authorization;
    const contentType = request.headers.get("content-type");
    if (body && contentType) headers["content-type"] = contentType;
    const idempotency = request.headers.get("idempotency-key");
    if (idempotency && idempotency.length <= 256) headers["idempotency-key"] = idempotency;
    let upstream;
    try {
      upstream = await fetchImpl(new URL(workerPath + url.search, UPSTREAM), {
        method: request.method, headers,
        ...(body ? { body } : {}),
        redirect: "manual", signal: AbortSignal.timeout(15000),
      });
    } catch { return err(502, "relay_upstream_unavailable"); }
    if (upstream.status >= 300 && upstream.status < 400) {
      return err(502, "relay_upstream_redirect");
    }
    const buf = await upstream.arrayBuffer();
    if (buf.byteLength > 2 * 1024 * 1024) return err(502, "relay_upstream_too_large");
    const responseHeaders = {
      "content-type": upstream.headers.get("content-type") ?? "application/json; charset=utf-8",
      "cache-control": "no-store",
    };
    if (isGiftcard || isRechargeLedger) {
      for (const name of ["content-disposition", "retry-after"]) {
        const value = upstream.headers.get(name);
        if (value) responseHeaders[name] = value;
      }
    }
    return new Response(buf, { status: upstream.status, headers: responseHeaders });
  };
}
