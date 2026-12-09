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
// Rules: exact path whitelist only, POST only, no query string,
// Authorization/Idempotency-Key forwarded only on user writes,
// callback carries no Authorization (provider signature instead),
// ingress/Access credentials never forwarded to the browser and
// never logged. Anything else is 404 at the relay.

export const RELAY_MONEY_ROUTES = Object.freeze({
  "/api/write/v1/me/checkout/quote": Object.freeze({
    workerPath: "/v1/me/checkout/quote", kind: "user_write",
  }),
  "/api/write/v1/me/checkout/confirm": Object.freeze({
    workerPath: "/v1/me/checkout/confirm", kind: "user_write",
  }),
  "/api/write/v1/me/checkout/cancel": Object.freeze({
    workerPath: "/v1/me/checkout/cancel", kind: "user_write",
  }),
  "/api/write/v1/me/recharge/orders": Object.freeze({
    workerPath: "/v1/me/recharge/orders", kind: "user_write",
  }),
  "/api/callback/v1/recharge/xsd": Object.freeze({
    workerPath: "/v1/internal/recharge/callback/xsd", kind: "provider_callback",
  }),
});

export function resolveRelayMoneyRoute(pathname, search = "") {
  if (search !== "") return null;
  return Object.hasOwn(RELAY_MONEY_ROUTES, pathname)
    ? RELAY_MONEY_ROUTES[pathname] : null;
}

// Headers the relay may forward to the Worker per route kind.
// Everything else (cookies, ingress key, Access secrets are added
// by the relay itself) is stripped.
export function relayForwardHeaders(kind, headers = {}) {
  const get = (name) => headers[name] ?? headers[name.toLowerCase()] ?? null;
  if (kind === "provider_callback") {
    return { "content-type": "application/x-www-form-urlencoded" };
  }
  const out = { "content-type": "application/json" };
  const authorization = get("authorization");
  const idempotencyKey = get("idempotency-key");
  if (typeof authorization === "string" && authorization) out.authorization = authorization;
  if (typeof idempotencyKey === "string" && idempotencyKey) out["idempotency-key"] = idempotencyKey;
  return out;
}
