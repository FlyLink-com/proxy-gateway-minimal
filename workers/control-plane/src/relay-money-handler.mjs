// Relay money handler (money batch remaining prep, not deployed).
// Framework-agnostic fetch handler implementing relay-money-entry.mjs
// verbatim for the Vercel relay deployment to adopt. Preparation only:
// importing this module deploys nothing and opens no business write;
// the Worker production gate and BFF proxy stay closed until Yi
// switches. The relay deployment supplies env + fetchImpl at deploy
// time with a separate go.
//
// Env (names only; values never logged or returned):
//   AGENT_FRONT_SECRET        ingress key checked on user writes
//                             only; the provider callback cannot
//                             carry it and is authenticated by the
//                             XSD signature verified in the Worker
//   CF_ACCESS_CLIENT_ID       Cloudflare Access service token id
//   CF_ACCESS_CLIENT_SECRET   Cloudflare Access service token secret
//   WORKER_ORIGIN             https origin of the production Worker
//
// Behaviour: exact whitelist + the route's own method only + no
// query string, anything else 404. Ingress key compared in
// constant time on user/Admin/touch routes. Only contract
// headers forwarded; Access credentials injected by the relay and
// never forwarded to the caller. Upstream failure is 502 with no
// detail. Response body/status pass through unchanged.

import { resolveRelayMoneyRoute, relayForwardHeaders } from "./relay-money-entry.mjs";

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  let diff = ab.length ^ bb.length;
  const len = Math.max(ab.length, bb.length);
  for (let i = 0; i < len; i++) diff |= (ab[i % ab.length] ?? 0) ^ (bb[i % bb.length] ?? 0);
  return diff === 0 && ab.length > 0;
}

// Routes whose caller cannot carry the ingress key; each carries
// its own authenticity check in the Worker (provider signature,
// subscription token, Telegram secret_token, aggregate-pay HMAC
// token). One set for both the config check and the ingress check
// so the two cannot drift apart when a public kind is added.
const NO_INGRESS_KEY_KINDS = new Set([
  "provider_callback", "subscription_public", "telegram_webhook",
  "aggregate_pay",
  // Desktop Grant: the desktop client has no BFF ingress key;
  // the Worker verifies the Cognito Bearer + device proof
  // (grant-keys is public halves only).
  "desktop_grant",
  // User notifications: desktop/Android clients call the relay
  // directly with their Cognito/fldt_ Bearer and release
  // automation with the internal secret header; the Worker
  // authenticates both itself. The Admin send entry
  // (notification_admin_write) is NOT here: it rides the Admin
  // BFF and keeps the ingress key, like giftcard_write.
  "notification_read", "notification_write",
  "notification_internal_write",
  // Certificate probe: the external probe carries only its
  // dedicated secret header; the Worker verifies it (and fails
  // closed 503 until OPS_CERT_PROBE_SECRET is configured).
  "cert_probe_write",
]);

const notFound = () => Response.json(
  { error: { code: "not_found", message: "not found" } },
  { status: 404, headers: { "cache-control": "no-store" } },
);

export function createRelayMoneyHandler({ env, fetchImpl = fetch } = {}) {
  return async function relayMoneyHandler(request) {
    const url = new URL(request.url);
    // Vercel rewrite entry for the public subscription surface:
    // /sub/:path* -> /api/sub?__subpath=:path* (token query kept).
    // Reconstruct the original public path before whitelist checks;
    // the marker itself never forwards.
    let pathname = url.pathname;
    let search = url.search;
    if (pathname === "/api/sub" && url.searchParams.has("__subpath")) {
      const subpath = url.searchParams.get("__subpath") || "";
      url.searchParams.delete("__subpath");
      pathname = `/sub/${subpath}`;
      search = url.searchParams.toString() ? `?${url.searchParams.toString()}` : "";
    }
    const route = resolveRelayMoneyRoute(pathname, search);
    if (!route || request.method !== route.method) return notFound();
    if (!env?.CF_ACCESS_CLIENT_ID ||
        !env?.CF_ACCESS_CLIENT_SECRET || !env?.WORKER_ORIGIN ||
        (!NO_INGRESS_KEY_KINDS.has(route.kind)
          && !env?.AGENT_FRONT_SECRET)) {
      return Response.json(
        { error: { code: "relay_unavailable", message: "relay is not configured" } },
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    }
    // Provider callbacks carry no ingress key (the provider cannot
    // send one); authenticity is the XSD signature the Worker
    // verifies, and the production gate still fails closed.
    if (!NO_INGRESS_KEY_KINDS.has(route.kind) &&
        !timingSafeEqual(request.headers.get("x-flylink-ingress-key"), env.AGENT_FRONT_SECRET)) {
      return Response.json(
        { error: { code: "unauthorized", message: "unauthorized" } },
        { status: 401, headers: { "cache-control": "no-store" } },
      );
    }
    let origin;
    try { origin = new URL(env.WORKER_ORIGIN); } catch { return notFound(); }
    if (origin.protocol !== "https:") return notFound();
    const headers = {
      ...relayForwardHeaders(route.kind, Object.fromEntries(request.headers), route),
      "cf-access-client-id": env.CF_ACCESS_CLIENT_ID,
      "cf-access-client-secret": env.CF_ACCESS_CLIENT_SECRET,
    };
    let upstream;
    try {
      upstream = await fetchImpl(new URL(route.workerPath, origin), {
        method: route.method,
        headers,
        ...(route.method === "GET" ? {} : { body: await request.text() }),
        redirect: "manual",
      });
    } catch {
      return Response.json(
        { error: { code: "relay_upstream_unavailable", message: "upstream unavailable" } },
        { status: 502, headers: { "cache-control": "no-store" } },
      );
    }
    const responseHeaders = { "cache-control": "no-store" };
    // Referral touch is a redirect that sets the attribution
    // cookie; both headers are part of its contract and pass
    // through unchanged. No other upstream header is forwarded.
    if (route.kind === "subscription_public") {
      for (const name of ["content-type", "subscription-userinfo",
        "x-subscription-expires-at", "x-subscription-valid-until",
        "x-subscription-status", "profile-web-page-url", "profile-title",
        "profile-update-interval",
        "content-disposition", "pragma"]) {
        const value = upstream.headers.get(name);
        if (value) responseHeaders[name] = value;
      }
      const cacheControl = upstream.headers.get("cache-control");
      if (cacheControl) responseHeaders["cache-control"] = cacheControl;
    }
    if (route.kind === "giftcard_write"
        || route.kind === "giftcard_preview"
        || route.kind === "desktop_login"
        || route.kind === "desktop_grant"
        || route.workerPath === "/v1/me/giftcard/redeem"
        || route.workerPath.startsWith("/v1/me/giftcard/")) {
      // Export is CSV with a filename; redeem rate-limit carries
      // retry-after. Those three headers are part of the giftcard
      // contracts; nothing else passes back.
      for (const name of ["content-type", "content-disposition", "retry-after"]) {
        const value = upstream.headers.get(name);
        if (value) responseHeaders[name] = value;
      }
    }
    if (route.kind === "assistant_chat") {
      // SSE stream: content-type must pass through and the body is
      // returned unbuffered below (upstream.body), never read whole.
      const contentType = upstream.headers.get("content-type");
      if (contentType) responseHeaders["content-type"] = contentType;
      responseHeaders["x-accel-buffering"] = "no";
    }
    if (route.kind === "aggregate_pay") {
      // QR landing page (text/html) and the 302 to the payment
      // provider are the contract; referrer-policy keeps the
      // token URL out of the provider's referrer. Nothing else.
      for (const name of ["content-type", "location", "referrer-policy"]) {
        const value = upstream.headers.get(name);
        if (value) responseHeaders[name] = value;
      }
    }
    if (route.kind === "referral_touch") {
      const location = upstream.headers.get("location");
      const setCookie = upstream.headers.get("set-cookie");
      if (location) responseHeaders.location = location;
      if (setCookie) responseHeaders["set-cookie"] = setCookie;
    }
    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  };
}
