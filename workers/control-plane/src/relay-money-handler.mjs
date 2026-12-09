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

const notFound = () => Response.json(
  { error: { code: "not_found", message: "not found" } },
  { status: 404, headers: { "cache-control": "no-store" } },
);

export function createRelayMoneyHandler({ env, fetchImpl = fetch } = {}) {
  return async function relayMoneyHandler(request) {
    const url = new URL(request.url);
    const route = resolveRelayMoneyRoute(url.pathname, url.search);
    if (!route || request.method !== route.method) return notFound();
    if (!env?.CF_ACCESS_CLIENT_ID ||
        !env?.CF_ACCESS_CLIENT_SECRET || !env?.WORKER_ORIGIN ||
        (route.kind !== "provider_callback" && !env?.AGENT_FRONT_SECRET)) {
      return Response.json(
        { error: { code: "relay_unavailable", message: "relay is not configured" } },
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    }
    // Provider callbacks carry no ingress key (the provider cannot
    // send one); authenticity is the XSD signature the Worker
    // verifies, and the production gate still fails closed.
    if (route.kind !== "provider_callback" &&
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
      ...relayForwardHeaders(route.kind, Object.fromEntries(request.headers)),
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
