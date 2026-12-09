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
// own method only, no query string except the subscription token,
// Authorization/Idempotency-Key
// forwarded only on user writes, the Admin session cookie + Origin
// forwarded only on Admin money writes (the Worker verifies the
// session, fresh MFA and wallet.write scope), callback carries no
// Authorization (provider signature instead), ingress/Access
// credentials never forwarded to the browser and never logged.
// Anything else is 404 at the relay.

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
  "/api/write/v1/admin/user-commerce/settlement-rate": Object.freeze({
    workerPath: "/v1/admin/user-commerce/settlement-rate",
    kind: "admin_write", method: "PUT",
  }),
  "/api/write/v1/admin/user-commerce/reward-clawbacks": Object.freeze({
    workerPath: "/v1/admin/user-commerce/reward-clawbacks",
    kind: "admin_write", method: "POST",
  }),
  "/api/write/v1/internal/metering/cumulative": Object.freeze({
    workerPath: "/v1/internal/metering/cumulative",
    kind: "metering_write", method: "POST",
  }),
  "/api/write/v1/internal/metering/delta": Object.freeze({
    workerPath: "/v1/internal/metering/delta",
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
});

const REFERRAL_TOUCH_PATH = /^\/api\/write\/v1\/referral\/touch\/([A-Za-z0-9_-]{32})$/;
const SUB_ARTIFACT_PATH =
  /^\/sub\/a\/([A-Za-z0-9_-]{1,512}(?:\.yaml)?)(\/(?:profile|provider)\.yaml)?$/;

export function resolveRelayMoneyRoute(pathname, search = "") {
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
  if (search !== "") return null;
  if (Object.hasOwn(RELAY_MONEY_ROUTES, pathname)) {
    return RELAY_MONEY_ROUTES[pathname];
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
// Everything else (cookies on user writes, ingress key, Access
// secrets are added by the relay itself) is stripped. Admin money
// writes forward only the session cookie and Origin the Worker
// session check requires; referral touch forwards only the
// prefetch hints so scanners create no attribution state.
export function relayForwardHeaders(kind, headers = {}) {
  const get = (name) => headers[name] ?? headers[name.toLowerCase()] ?? null;
  if (kind === "provider_callback") {
    return { "content-type": "application/x-www-form-urlencoded" };
  }
  if (kind === "subscription_public") {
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
  if (kind === "admin_write") {
    const cookie = get("cookie");
    const origin = get("origin");
    if (typeof cookie === "string" && cookie) out.cookie = cookie;
    if (typeof origin === "string" && origin) out.origin = origin;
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
