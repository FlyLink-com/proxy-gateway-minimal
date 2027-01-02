// Relay single-function dispatcher (2026-12-31 slimming).
//
// Why: the Vercel team is on Hobby, which caps a deployment at 12
// serverless functions. The relay tree had grown to 171 api/*.mjs
// thin wrappers in production (173 with the pending subscription-
// links metrics/detail entries), so whole-tree deploys are rejected
// and new whitelist routes (admin user disable/enable, cost
// multiplier read, node rate policy) cannot reach production.
// Every wrapper only picked one of four handlers by path, applied a
// host check, and (for dynamic segments) rebuilt the pathname from
// the query params Vercel injects. This dispatcher reproduces that
// selection exactly behind one function (api/index.mjs, reached
// via the /api/:path* rewrite in vercel.json): same handlers,
// same host checks, same
// whitelist/auth behaviour inside lib/*, same 404 for paths that
// had no function file. Adding a route from now on is a whitelist
// entry in lib/* plus, for non-admin/sub domains, one row in
// ROUTES below -- no new function file.
//
// Equivalence notes vs the 173-wrapper tree:
// - /api/admin/<anything> and /api/sub/<anything> were already
//   catch-alls ([...all].mjs) delegating to the admin / money
//   handlers, whose own whitelists decide; kept as domain
//   delegation. /api/admin and /api/admin-auth with no trailing
//   segment had no function file and stay 404 here.
// - Dynamic-segment wrappers deleted the injected query param
//   (?id=, ?ref=, ...) after rebuilding the pathname; the table
//   rows carry those param names and the dispatcher deletes them
//   the same way. admin-auth/[action] did NOT delete ?action=, so
//   its row deletes nothing.
// - The first single-function deploy used api/[...all].mjs and
//   production probes proved Vercel's zero-config catch-all route
//   only matched ONE segment (^/api/([^/]+)$): every nested
//   /api/* path returned the platform 404 and the deploy was
//   rolled back (2026-12-31). The function is now api/index.mjs
//   and vercel.json rewrites /api/:path* (plus the agent/sub/pay
//   front doors, chained) to /api/index?__relay_path=<segments>.
//   The function receives the original pathname with that param
//   (plus a ?path= injection) merged into the query;
//   restoreRelayPath consumes both only when they match the
//   original pathname, so handlers see exactly the URL the old
//   wrappers saw.
//   Two production-probe lessons from the first index deploy
//   (rolled back, 2026-12-31): Vercel also injects the named
//   rewrite param as ?path=<segments>, which the handler
//   whitelists reject as unknown query (401 became 404/400), so
//   restoreRelayPath strips exactly that injection when it
//   matches the restored segments; and the agent/sub/pay front
//   doors must keep their original /api/... rewrite destinations
//   so the /api/:path* rewrite chains as the second hop --
//   pointing them straight at /api/index?__relay_path=... gets
//   matched by /api/:path* again and arrives with a duplicate
//   __relay_path (fail-closed 404).
// - support-assistant respond wrappers carried maxDuration: 60;
//   the single function carries it for all routes (a ceiling, not
//   a behaviour change for the other routes).
// - Unknown /api/* paths previously returned Vercel's platform
//   404; they now return the same JSON not_found shape the money
//   wrappers used. Status and no-store are unchanged.

const AGENT_ROUTES = new Set(["desired-state", "writer-readback", "receipts"]);
const SUB_HOSTS = ["agent-control.flinkvpn.com", "sub.gccwebos.com", "sub.flinkvpn.com"];
const MONEY_HOST = "agent-control.flinkvpn.com";

// [path pattern, handler kind, injected params to delete]
// kind: "money" (host-checked here, as the wrappers did),
// "admin" / "read" (host check inside the handler, as before).
// Generated from the 173-file relay tree of 2026-12-30/31
// (production tree + subscription-links metrics/detail), minus the
// admin/sub/agent/pay domains handled explicitly below, plus the
// pending whitelist routes at the end.
const ROUTES = [
  [/^\/api\/admin\-auth\/identity$/, "admin", []], // api/admin-auth/identity.mjs
  [/^\/api\/callback\/v1\/recharge\/xsd$/, "money", []], // api/callback/v1/recharge/xsd.mjs
  [/^\/api\/desktop\/devices\/register$/, "money", []], // api/desktop/devices/register.mjs
  [/^\/api\/desktop\/devices\/unregister$/, "money", []], // api/desktop/devices/unregister.mjs
  [/^\/api\/desktop\/grant\-keys$/, "money", []], // api/desktop/grant-keys.mjs
  [/^\/api\/desktop\/grants$/, "money", []], // api/desktop/grants.mjs
  [/^\/api\/me\/notifications$/, "money", []], // api/me/notifications.mjs
  [/^\/api\/me\/notifications\/read\-all$/, "money", []], // api/me/notifications/read-all.mjs
  [/^\/api\/me\/notifications\/unread\-count$/, "money", []], // api/me/notifications/unread-count.mjs
  [/^\/api\/me\/support\-assistant\/respond$/, "money", []], // api/me/support-assistant/respond.mjs
  [/^\/api\/me\/support\-requests$/, "admin", []], // api/me/support-requests.mjs
  [/^\/api\/read\/healthz$/, "read", []], // api/read/healthz.mjs
  [/^\/api\/read\/v1\/accounts$/, "read", []], // api/read/v1/accounts.mjs
  [/^\/api\/read\/v1\/admin\/giftcards$/, "money", []], // api/read/v1/admin/giftcards.mjs
  [/^\/api\/read\/v1\/admin\/giftcards\/nodes$/, "money", []], // api/read/v1/admin/giftcards/nodes.mjs
  [/^\/api\/read\/v1\/admin\/platform\/nodes$/, "money", []], // api/read/v1/admin/platform/nodes.mjs
  [/^\/api\/read\/v1\/admin\/platform\/ops\-alerts$/, "money", []], // api/read/v1/admin/platform/ops-alerts.mjs
  [/^\/api\/read\/v1\/admin\/platform\/ops\-alerts\/banner$/, "money", []], // api/read/v1/admin/platform/ops-alerts/banner.mjs
  [/^\/api\/read\/v1\/admin\/platform\/ops\-alerts\/health$/, "money", []], // api/read/v1/admin/platform/ops-alerts/health.mjs
  [/^\/api\/read\/v1\/admin\/platform\/ops\-alerts\/payment\-health$/, "money", []], // api/read/v1/admin/platform/ops-alerts/payment-health.mjs
  [/^\/api\/read\/v1\/admin\/support\/assignees$/, "admin", []], // api/read/v1/admin/support/assignees.mjs
  [/^\/api\/read\/v1\/admin\/support\/tickets$/, "admin", []], // api/read/v1/admin/support/tickets.mjs
  [/^\/api\/read\/v1\/catalog\/offers$/, "read", []], // api/read/v1/catalog/offers.mjs
  [/^\/api\/read\/v1\/internal\/node\/config$/, "money", []], // api/read/v1/internal/node/config.mjs
  [/^\/api\/read\/v1\/me$/, "read", []], // api/read/v1/me.mjs
  [/^\/api\/read\/v1\/me\/ads\-consent$/, "read", []], // api/read/v1/me/ads-consent.mjs
  [/^\/api\/read\/v1\/me\/commerce\/orders$/, "read", []], // api/read/v1/me/commerce/orders.mjs
  [/^\/api\/read\/v1\/me\/deferred\/transitions$/, "read", []], // api/read/v1/me/deferred/transitions.mjs
  [/^\/api\/read\/v1\/me\/entitlements$/, "read", []], // api/read/v1/me/entitlements.mjs
  [/^\/api\/read\/v1\/me\/notifications$/, "money", []], // api/read/v1/me/notifications.mjs
  [/^\/api\/read\/v1\/me\/notifications\/unread\-count$/, "money", []], // api/read/v1/me/notifications/unread-count.mjs
  [/^\/api\/read\/v1\/me\/plan\-switch\/state$/, "read", []], // api/read/v1/me/plan-switch/state.mjs
  [/^\/api\/read\/v1\/me\/plan\-switches$/, "read", []], // api/read/v1/me/plan-switches.mjs
  [/^\/api\/read\/v1\/me\/recharge\/orders$/, "read", []], // api/read/v1/me/recharge/orders.mjs
  [/^\/api\/read\/v1\/me\/referral\/performance$/, "read", []], // api/read/v1/me/referral/performance.mjs
  [/^\/api\/read\/v1\/me\/referral\/profile$/, "read", []], // api/read/v1/me/referral/profile.mjs
  [/^\/api\/read\/v1\/me\/subscription\/requests$/, "read", []], // api/read/v1/me/subscription/requests.mjs
  [/^\/api\/read\/v1\/me\/support\-requests$/, "admin", []], // api/read/v1/me/support-requests.mjs
  [/^\/api\/read\/v1\/me\/usage$/, "read", []], // api/read/v1/me/usage.mjs
  [/^\/api\/read\/v1\/me\/wallet$/, "read", []], // api/read/v1/me/wallet.mjs
  [/^\/api\/read\/v1\/me\/wallet\/ledger$/, "read", []], // api/read/v1/me/wallet/ledger.mjs
  [/^\/api\/read\/v1\/recharge\/offers$/, "read", []], // api/read/v1/recharge/offers.mjs
  [/^\/api\/telegram\/webhook$/, "money", []], // api/telegram/webhook.mjs
  [/^\/api\/write\/v1\/admin\/giftcards$/, "admin", []], // api/write/v1/admin/giftcards.mjs
  [/^\/api\/write\/v1\/admin\/notifications$/, "money", []], // api/write/v1/admin/notifications.mjs
  [/^\/api\/write\/v1\/admin\/platform\/nodes$/, "money", []], // api/write/v1/admin/platform/nodes.mjs
  [/^\/api\/write\/v1\/admin\/user\-commerce\/reward\-clawbacks$/, "money", []], // api/write/v1/admin/user-commerce/reward-clawbacks.mjs
  [/^\/api\/write\/v1\/admin\/user\-commerce\/settlement\-rate$/, "money", []], // api/write/v1/admin/user-commerce/settlement-rate.mjs
  [/^\/api\/write\/v1\/admin\/user\-commerce\/recharge\-bonus\-policy$/, "money", []], // api/write/v1/admin/user-commerce/recharge-bonus-policy.mjs
  [/^\/api\/write\/v1\/desktop\-login\/confirm$/, "money", []], // api/write/v1/desktop-login/confirm.mjs
  [/^\/api\/write\/v1\/desktop\-login\/redeem$/, "money", []], // api/write/v1/desktop-login/redeem.mjs
  [/^\/api\/write\/v1\/desktop\-login\/refresh$/, "money", []], // api/write/v1/desktop-login/refresh.mjs
  [/^\/api\/write\/v1\/desktop\-login\/revoke$/, "money", []], // api/write/v1/desktop-login/revoke.mjs
  [/^\/api\/write\/v1\/giftcard\/preview$/, "money", []], // api/write/v1/giftcard/preview.mjs
  [/^\/api\/write\/v1\/internal\/metering\/cumulative$/, "money", []], // api/write/v1/internal/metering/cumulative.mjs
  [/^\/api\/write\/v1\/internal\/metering\/delta$/, "money", []], // api/write/v1/internal/metering/delta.mjs
  [/^\/api\/write\/v1\/internal\/metering\/node\-counters$/, "money", []], // api/write/v1/internal/metering/node-counters.mjs
  [/^\/api\/write\/v1\/internal\/node\/backfill\/run$/, "money", []], // api/write/v1/internal/node/backfill/run.mjs
  [/^\/api\/write\/v1\/internal\/node\/enroll$/, "money", []], // api/write/v1/internal/node/enroll.mjs
  [/^\/api\/write\/v1\/internal\/node\/receipts$/, "money", []], // api/write/v1/internal/node/receipts.mjs
  [/^\/api\/write\/v1\/internal\/notifications\/version\-update$/, "money", []], // api/write/v1/internal/notifications/version-update.mjs
  [/^\/api\/write\/v1\/internal\/subscription\/credential\-materials$/, "money", []], // api/write/v1/internal/subscription/credential-materials.mjs
  [/^\/api\/write\/v1\/me\/ads\-consent$/, "money", []], // api/write/v1/me/ads-consent.mjs
  [/^\/api\/write\/v1\/me\/checkout\/cancel$/, "money", []], // api/write/v1/me/checkout/cancel.mjs
  [/^\/api\/write\/v1\/me\/checkout\/confirm$/, "money", []], // api/write/v1/me/checkout/confirm.mjs
  [/^\/api\/write\/v1\/me\/checkout\/quote$/, "money", []], // api/write/v1/me/checkout/quote.mjs
  [/^\/api\/write\/v1\/me\/checkout\/refund$/, "money", []], // api/write/v1/me/checkout/refund.mjs
  [/^\/api\/write\/v1\/me\/giftcard\/gift\-email$/, "money", []], // api/write/v1/me/giftcard/gift-email.mjs
  [/^\/api\/write\/v1\/me\/giftcard\/my\-gifts$/, "money", []], // api/write/v1/me/giftcard/my-gifts/index.mjs (index file serves the directory path, not /index)
  [/^\/api\/write\/v1\/me\/giftcard\/purchase$/, "money", []], // api/write/v1/me/giftcard/purchase.mjs
  [/^\/api\/write\/v1\/me\/giftcard\/redeem$/, "money", []], // api/write/v1/me/giftcard/redeem.mjs
  [/^\/api\/write\/v1\/me\/notifications\/read\-all$/, "money", []], // api/write/v1/me/notifications/read-all.mjs
  [/^\/api\/write\/v1\/me\/recharge\/orders$/, "money", []], // api/write/v1/me/recharge/orders.mjs
  [/^\/api\/write\/v1\/me\/referral\/link$/, "money", []], // api/write/v1/me/referral/link.mjs
  [/^\/api\/write\/v1\/me\/registration\/provision$/, "money", []], // api/write/v1/me/registration/provision.mjs
  [/^\/api\/write\/v1\/me\/subscription\/generate$/, "money", []], // api/write/v1/me/subscription/generate.mjs
  [/^\/api\/write\/v1\/me\/subscription\/reset$/, "money", []], // api/write/v1/me/subscription/reset.mjs
  [/^\/api\/write\/v1\/me\/subscription\/reveal$/, "money", []], // api/write/v1/me/subscription/reveal.mjs
  [/^\/api\/write\/v1\/me\/support\-assistant\/respond$/, "money", []], // api/write/v1/me/support-assistant/respond.mjs
  [/^\/api\/admin\-auth\/[^\/]+$/, "admin", []], // api/admin-auth/[action].mjs
  [/^\/api\/me\/notifications\/[^\/]+\/read$/, "money", ["id"]], // api/me/notifications/[id]/read.mjs
  [/^\/api\/me\/support\-requests\/[^\/]+$/, "admin", ["id"]], // api/me/support-requests/[id].mjs
  [/^\/api\/me\/support\-requests\/[^\/]+\/messages$/, "admin", ["id"]], // api/me/support-requests/[id]/messages.mjs
  [/^\/api\/read\/v1\/accounts\/[^\/]+$/, "read", ["accountId"]], // api/read/v1/accounts/[accountId].mjs
  [/^\/api\/read\/v1\/admin\/giftcards\/[^\/]+$/, "money", ["ref"]], // api/read/v1/admin/giftcards/[ref].mjs
  [/^\/api\/read\/v1\/admin\/platform\/nodes\/[^\/]+$/, "money", ["ref"]], // api/read/v1/admin/platform/nodes/[ref].mjs
  [/^\/api\/read\/v1\/admin\/support\/tickets\/[^\/]+$/, "admin", ["id"]], // api/read/v1/admin/support/tickets/[id].mjs
  [/^\/api\/read\/v1\/admin\/support\/tickets\/[^\/]+\/events$/, "admin", ["id"]], // api/read/v1/admin/support/tickets/[id]/events.mjs
  [/^\/api\/read\/v1\/catalog\/offers\/[^\/]+$/, "read", ["offerRef"]], // api/read/v1/catalog/offers/[offerRef].mjs
  [/^\/api\/read\/v1\/me\/commerce\/orders\/[^\/]+$/, "read", ["orderRef"]], // api/read/v1/me/commerce/orders/[orderRef].mjs
  [/^\/api\/read\/v1\/me\/deferred\/transitions\/[^\/]+$/, "read", ["transitionRef"]], // api/read/v1/me/deferred/transitions/[transitionRef].mjs
  [/^\/api\/read\/v1\/me\/recharge\/orders\/[^\/]+$/, "read", ["orderRef"]], // api/read/v1/me/recharge/orders/[orderRef].mjs
  [/^\/api\/read\/v1\/me\/support\-requests\/[^\/]+$/, "admin", ["id"]], // api/read/v1/me/support-requests/[id].mjs
  [/^\/api\/write\/v1\/admin\/giftcards\/[^\/]+\/export\.csv$/, "admin", ["ref"]], // api/write/v1/admin/giftcards/[ref]/export.csv.mjs
  [/^\/api\/write\/v1\/admin\/giftcards\/[^\/]+\/publish$/, "admin", ["ref"]], // api/write/v1/admin/giftcards/[ref]/publish.mjs
  [/^\/api\/write\/v1\/admin\/giftcards\/[^\/]+\/revoke$/, "admin", ["ref"]], // api/write/v1/admin/giftcards/[ref]/revoke.mjs
  [/^\/api\/write\/v1\/admin\/platform\/node\-version\-targets\/[^\/]+$/, "money", ["component"]], // api/write/v1/admin/platform/node-version-targets/[component].mjs
  [/^\/api\/write\/v1\/admin\/platform\/nodes\/[^\/]+\/adopt$/, "money", ["ref"]], // api/write/v1/admin/platform/nodes/[ref]/adopt.mjs
  [/^\/api\/write\/v1\/admin\/platform\/nodes\/[^\/]+\/backfill$/, "money", ["ref"]], // api/write/v1/admin/platform/nodes/[ref]/backfill.mjs
  [/^\/api\/write\/v1\/admin\/platform\/nodes\/[^\/]+\/backfill\/run$/, "money", ["ref"]], // api/write/v1/admin/platform/nodes/[ref]/backfill/run.mjs
  [/^\/api\/write\/v1\/admin\/platform\/nodes\/[^\/]+\/disable$/, "money", ["ref"]], // api/write/v1/admin/platform/nodes/[ref]/disable.mjs
  [/^\/api\/write\/v1\/admin\/platform\/nodes\/[^\/]+\/enable$/, "money", ["ref"]], // api/write/v1/admin/platform/nodes/[ref]/enable.mjs
  [/^\/api\/write\/v1\/admin\/platform\/nodes\/[^\/]+\/install\-token$/, "money", ["ref"]], // api/write/v1/admin/platform/nodes/[ref]/install-token.mjs
  [/^\/api\/write\/v1\/admin\/platform\/nodes\/[^\/]+\/protector\/rotate$/, "money", ["ref"]], // api/write/v1/admin/platform/nodes/[ref]/protector/rotate.mjs
  [/^\/api\/write\/v1\/admin\/platform\/nodes\/[^\/]+\/retire$/, "money", ["ref"]], // api/write/v1/admin/platform/nodes/[ref]/retire.mjs
  [/^\/api\/write\/v1\/admin\/platform\/nodes\/[^\/]+\/token\/rotate$/, "money", ["ref"]], // api/write/v1/admin/platform/nodes/[ref]/token/rotate.mjs
  [/^\/api\/write\/v1\/admin\/platform\/ops\-alerts\/[^\/]+\/ack$/, "money", ["id"]], // api/write/v1/admin/platform/ops-alerts/[id]/ack.mjs
  [/^\/api\/write\/v1\/admin\/support\/tickets\/[^\/]+\/assignment$/, "admin", ["id"]], // api/write/v1/admin/support/tickets/[id]/assignment.mjs
  [/^\/api\/write\/v1\/admin\/support\/tickets\/[^\/]+\/messages$/, "admin", ["id"]], // api/write/v1/admin/support/tickets/[id]/messages.mjs
  [/^\/api\/write\/v1\/admin\/support\/tickets\/[^\/]+\/status$/, "admin", ["id"]], // api/write/v1/admin/support/tickets/[id]/status.mjs
  [/^\/api\/write\/v1\/me\/giftcard\/my\-gifts\/[^\/]+\/reissue$/, "money", ["purchaseRef"]], // api/write/v1/me/giftcard/my-gifts/[purchaseRef]/reissue.mjs
  [/^\/api\/write\/v1\/me\/notifications\/[^\/]+\/read$/, "money", ["id"]], // api/write/v1/me/notifications/[id]/read.mjs
  [/^\/api\/write\/v1\/referral\/touch\/[^\/]+$/, "money", ["code"]], // api/write/v1/referral/touch/[code].mjs
  [/^\/api\/write\/v1\/admin\/platform\/nodes\/[^\/]+\/token\/[^\/]+\/revoke$/, "money", ["ref", "tokenId"]], // api/write/v1/admin/platform/nodes/[ref]/token/[tokenId]/revoke.mjs
  // Pending whitelist routes already merged in the Worker and in
  // lib/relay-money-entry.mjs, blocked only by the function cap:
  // admin user soft-disable/enable (#1226), dynamic cost
  // multiplier read (#1228), node rate policy (phase A/B), cost
  // multiplier operator override writes (0053). The
  // Worker re-checks role, fresh MFA and its own gates; the relay
  // whitelist alone enables nothing.
  [/^\/api\/write\/v1\/admin\/platform\/user-monitor\/accounts\/(?:batch-disable|batch-enable)$/, "money", []],
  [/^\/api\/write\/v1\/admin\/platform\/user-monitor\/accounts\/[^\/]+\/(?:disable|enable)$/, "money", []],
  [/^\/api\/read\/v1\/admin\/platform\/metering\/cost-multiplier$/, "money", []],
  [/^\/api\/write\/v1\/admin\/platform\/metering\/cost-multiplier\/overrides$/, "money", []],
  [/^\/api\/write\/v1\/admin\/platform\/metering\/cost-multiplier\/overrides\/[^\/]+\/revoke$/, "money", ["id"]],
  [/^\/api\/read\/v1\/admin\/platform\/nodes\/[^\/]+\/rate-policy$/, "money", []],
  [/^\/api\/write\/v1\/admin\/platform\/nodes\/[^\/]+\/rate-policy$/, "money", []],
  [/^\/api\/read\/v1\/internal\/node\/rate-policy\/desired$/, "money", []],
  [/^\/api\/write\/v1\/internal\/node\/rate-policy\/receipt$/, "money", []],
];

const notFound = () => Response.json(
  { error: { code: "not_found", message: "not found" } },
  { status: 404, headers: { "cache-control": "no-store" } },
);

// Vercel rewrite shape (debug-preview proven 2026-12-31): the
// function receives the ORIGINAL pathname, with the rewrite
// destination query merged in: /api/read/v1/me/wallet arrives as
// pathname /api/read/v1/me/wallet plus
// ?__relay_path=read%2Fv1%2Fme%2Fwallet&path=read%2Fv1%2Fme%2Fwallet;
// the agent front door arrives as pathname /v1/agent/desired-state
// plus ?__relay_path=desired-state&path=desired-state (the
// /api/desired-state destination chained through /api/:path*).
// So: consume __relay_path only when it exactly matches the
// original pathname (or the agent/sub/pay front-door mapping),
// strip it and the matching ?path= injection, and rebuild the
// /api/... pathname for front doors. A mismatched or duplicate
// caller-supplied __relay_path is left in place so the handler
// whitelists reject it as unknown query, as before; only a direct
// /api/index hit with a malformed/duplicate value fails closed
// here. A direct /api/index?__relay_path=<segments> is equivalent
// to requesting /api/<segments> directly (same host/whitelist
// checks downstream).
function restoreRelayPath(url) {
  const values = url.searchParams.getAll("__relay_path");
  if (values.length === 0) return true;
  if (values.length !== 1) return url.pathname !== "/api/index";
  const raw = values[0];
  const malformed = !raw || raw.length > 512 || raw.includes("\\") ||
    raw.split("/").some((segment) =>
      !segment || segment === "." || segment === ".." ||
      !/^[A-Za-z0-9._~!$&'()*+,;=:@%-]+$/.test(segment));
  if (malformed) return url.pathname !== "/api/index";
  const segments = raw.split("/");
  const frontDoor = AGENT_ROUTES.has(raw)
    ? "/v1/agent/" + raw
    : raw.startsWith("sub/") || raw.startsWith("pay/")
      ? "/" + raw
      : null;
  if (url.pathname === "/api/index") {
    url.pathname = "/api/" + raw;
  } else if (url.pathname === "/api/" + raw) {
    // Original /api/* pathname already correct; strip params only.
  } else if (frontDoor && url.pathname === frontDoor) {
    url.pathname = "/api/" + raw;
  } else {
    return true; // caller-supplied mismatch: whitelist rejects it
  }
  url.searchParams.delete("__relay_path");
  // Strip the ?path= injection of the :path* rewrite param, only
  // when it exactly matches the restored segments.
  const pathValues = url.searchParams.getAll("path");
  const pathInjected = pathValues.length === segments.length
    ? pathValues.every((v, i) => v === segments[i])
    : pathValues.length === 1 &&
      (pathValues[0] === raw || pathValues[0] === segments.join(","));
  if (pathInjected) url.searchParams.delete("path");
  return true;
}

// handlers: { money(req), admin(req), read(req), agent(route) -> req handler }
export function createRelayDispatcher(handlers) {
  return async function relayDispatch(request) {
    const url = new URL(request.url);
    if (!restoreRelayPath(url)) return notFound();
    const { pathname } = url;
    if (!pathname.startsWith("/api/")) return notFound();
    const rebuild = () => new Request(url, request);

    // Agent front door: /api/desired-state|writer-readback|receipts
    // (also the destination of the /v1/agent/* rewrites).
    const agentRoute = pathname.slice("/api/".length);
    if (AGENT_ROUTES.has(agentRoute)) return handlers.agent(agentRoute)(rebuild());

    // Subscription surface: /api/sub exact (no transform) and
    // /api/sub/<subpath> (rewritten to /api/sub?__subpath=...),
    // reachable on the two sub hosts as well as agent-control.
    if (pathname === "/api/sub" || pathname.startsWith("/api/sub/")) {
      if (!SUB_HOSTS.includes(url.host)) return notFound();
      if (pathname === "/api/sub") return handlers.money(rebuild());
      const subpath = pathname.replace(/^\/(?:api\/)?sub\//, "");
      // The four concrete sub files deleted ?artifact=; the
      // [...all] fallback did not. Preserve that split.
      if (/^\/api\/sub\/(?:clash\.yaml|a\/[^\/]+(?:\/(?:profile|provider)\.yaml)?)$/.test(pathname)) {
        url.searchParams.delete("artifact");
      }
      url.pathname = "/api/sub";
      url.searchParams.set("__subpath", subpath);
      return handlers.money(rebuild());
    }

    // Aggregate-pay recharge page: /api/pay/recharge/<ref> was
    // rewritten to /pay/recharge/<ref> for the money handler.
    const pay = /^\/api\/pay\/recharge\/([^\/]+)$/.exec(pathname);
    if (pay) {
      if (url.host !== MONEY_HOST) return notFound();
      url.pathname = "/pay/recharge/" + pay[1];
      url.searchParams.delete("ref");
      return handlers.money(rebuild());
    }

    // Admin domain catch-all (was api/admin/[...all].mjs): the
    // admin handler's own route whitelist decides, including its
    // 404 shape for unknown admin paths.
    if (pathname.startsWith("/api/admin/")) return handlers.admin(rebuild());

    for (const [pattern, kind, params] of ROUTES) {
      if (!pattern.test(pathname)) continue;
      if (kind === "money" && url.host !== MONEY_HOST) return notFound();
      for (const name of params) url.searchParams.delete(name);
      return handlers[kind](rebuild());
    }
    return notFound();
  };
}
