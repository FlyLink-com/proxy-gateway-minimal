// Same-origin BFF money-write proxy (money batch, Yi ruling
// 2026-12-08). Browser -> /api/write/v1/* (Bearer Cognito access
// token + Idempotency-Key); server -> relay /api/write/v1/*
// (+ x-flylink-ingress-key from env); relay injects Cloudflare
// Access credentials and forwards to the Worker money routes,
// which verify the Cognito token, resolve the D1 binding and run
// the production gate. The ingress key never reaches the browser.
//
// Referral batch adds three entry kinds on the same proxy:
// - POST /api/write/v1/me/referral/link: user write, empty body.
// - Admin money writes (settlement-rate PUT, reward-clawbacks
//   POST): the Cognito Admin access token (Bearer) + Origin are
//   forwarded; the Worker verifies the token against the Admin
//   pool, resolves the cognito-admin binding, and requires fresh
//   authentication and the wallet.write scope.
// - GET /api/write/v1/referral/touch/:code: touch capture; the
//   relay/Worker redirect and attribution Set-Cookie pass back
//   unchanged. Prefetch hints are forwarded so scanners create
//   no attribution state.
//
// Fail-closed, no BWH fallback, no dual write: unless
// PORTAL_MONEY_WRITE_ENABLED="true" AND
// PORTAL_WRITE_RELAY_INGRESS_KEY are configured, every request is
// 503. Only the whitelisted routes below are proxied; referral
// lifecycle steps and internal surfaces are not.
// Upstream failure is 502, never a BWH retry.

export const PORTAL_WRITE_PROXY_ROUTES = Object.freeze({
  "/api/write/v1/me/checkout/quote": Object.freeze({
    kind: "user_write", method: "POST", field: "offerRef",
  }),
  "/api/write/v1/me/checkout/confirm": Object.freeze({
    kind: "user_write", method: "POST", field: "quoteRef",
  }),
  "/api/write/v1/me/checkout/cancel": Object.freeze({
    kind: "user_write", method: "POST", field: "orderRef",
  }),
  "/api/write/v1/me/recharge/orders": Object.freeze({
    kind: "user_write", method: "POST", field: "offerRef",
  }),
  "/api/write/v1/me/checkout/refund": Object.freeze({
    kind: "user_write", method: "POST", field: "orderRef",
  }),
  "/api/write/v1/me/referral/link": Object.freeze({
    kind: "user_write", method: "POST", field: null,
  }),
  "/api/write/v1/me/registration/provision": Object.freeze({
    kind: "user_write", method: "POST", field: "email", maxLength: 254,
    referralCookie: true,
  }),
  "/api/write/v1/me/subscription/generate": Object.freeze({
    kind: "user_write", method: "POST", fields: ["planId", "clientTarget"],
  }),
  "/api/write/v1/me/subscription/reveal": Object.freeze({
    kind: "user_write", method: "POST", field: "requestRef",
  }),
  "/api/write/v1/me/subscription/reset": Object.freeze({
    kind: "user_write", method: "POST", field: "requestRef",
  }),
  "/api/write/v1/admin/user-commerce/settlement-rate": Object.freeze({
    kind: "admin_write", method: "PUT", fields: ["ratePercent", "effectiveAt"],
  }),
  "/api/write/v1/admin/user-commerce/reward-clawbacks": Object.freeze({
    kind: "admin_write", method: "POST",
    fields: ["accountId", "coins", "reason"],
    optionalFields: ["idempotencyKey"],
  }),
});

const REFERRAL_TOUCH_PATH = /^\/api\/write\/v1\/referral\/touch\/[A-Za-z0-9_-]{32}$/;
const PUBLIC_REFERRAL_PATH = /^\/r\/[A-Za-z0-9_-]{32}$/;

function resolveRoute(pathname) {
  if (Object.hasOwn(PORTAL_WRITE_PROXY_ROUTES, pathname)) {
    return PORTAL_WRITE_PROXY_ROUTES[pathname];
  }
  if (REFERRAL_TOUCH_PATH.test(pathname) || PUBLIC_REFERRAL_PATH.test(pathname)) {
    return { kind: "referral_touch", method: "GET" };
  }
  return null;
}

export function isPortalWriteProxyPath(pathname) {
  return resolveRoute(pathname) !== null;
}

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/;
const MAX_BODY_BYTES = 4096;
const DEFAULT_RELAY_ORIGIN = "https://agent-control.flinkvpn.com";

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function validAdminBody(route, parsed) {
  const keys = Object.keys(parsed).sort();
  const required = [...route.fields].sort();
  const optional = route.optionalFields ?? [];
  const allowed = [...required, ...optional].sort();
  if (!required.every((key) => keys.includes(key))
      || !keys.every((key) => allowed.includes(key))) return false;
  if (route.fields.includes("ratePercent")) {
    return typeof parsed.ratePercent === "number"
      && Number.isFinite(parsed.ratePercent)
      && typeof parsed.effectiveAt === "string"
      && /^\d{4}-\d{2}-\d{2}$/.test(parsed.effectiveAt);
  }
  return typeof parsed.accountId === "string"
    && /^[A-Za-z0-9_-]{1,64}$/.test(parsed.accountId)
    && typeof parsed.coins === "string"
    && /^[1-9]\d{0,11}$/.test(parsed.coins)
    && typeof parsed.reason === "string"
    && /^[^\u0000-\u001f\u007f]{1,32}$/.test(parsed.reason)
    && (parsed.idempotencyKey === undefined
      || (typeof parsed.idempotencyKey === "string"
        && /^[A-Za-z0-9._:-]{1,128}$/.test(parsed.idempotencyKey)));
}

export function createPortalWriteProxyHandler({
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  return async function portalWriteProxyHandler(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const route = resolveRoute(url.pathname);
    if (!route || url.search !== "") {
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    if (req.method !== route.method) {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    const ingressKey = env.PORTAL_WRITE_RELAY_INGRESS_KEY || "";
    if (env.PORTAL_MONEY_WRITE_ENABLED !== "true" || !ingressKey) {
      sendJson(res, 503, { error: "write_proxy_not_configured" });
      return;
    }
    const relayOrigin = env.PORTAL_WRITE_RELAY_ORIGIN || DEFAULT_RELAY_ORIGIN;
    const upstreamHeaders = { "x-flylink-ingress-key": ingressKey };
    let upstreamBody;
    if (route.kind === "referral_touch") {
      for (const name of ["purpose", "sec-purpose"]) {
        const value = req.headers?.[name];
        if (typeof value === "string" && value) upstreamHeaders[name] = value;
      }
    } else {
      if (route.kind === "admin_write") {
        const authorization = req.headers?.authorization || "";
        if (!/^Bearer [A-Za-z0-9._-]+$/.test(authorization)) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        upstreamHeaders.authorization = authorization;
        const origin = req.headers?.origin;
        if (typeof origin === "string" && origin) upstreamHeaders.origin = origin;
      } else {
        const authorization = req.headers?.authorization || "";
        if (!/^Bearer [A-Za-z0-9._-]+$/.test(authorization)) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        const idempotencyKey = req.headers?.["idempotency-key"] || "";
        if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
          sendJson(res, 400, { error: "invalid_idempotency_key" });
          return;
        }
        upstreamHeaders.authorization = authorization;
        upstreamHeaders["idempotency-key"] = idempotencyKey;
        if (route.referralCookie) {
          const cookie = req.headers?.cookie || "";
          const match = /(?:^|;\s*)__Host-PortalReferral=([A-Za-z0-9_-]{32})(?:;|$)/.exec(cookie);
          if (match) upstreamHeaders["x-referral-token"] = match[1];
        }
      }
      // app.mjs runs express.json() before mounting; direct unit
      // calls may still present a raw stream.
      let parsed = req.body;
      if (parsed === undefined || parsed === null) {
        let rawBody = "";
        for await (const chunk of req) {
          rawBody += chunk;
          if (rawBody.length > MAX_BODY_BYTES) {
            sendJson(res, 400, { error: "invalid_body" });
            return;
          }
        }
        try { parsed = JSON.parse(rawBody); } catch { parsed = null; }
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        sendJson(res, 400, { error: "invalid_body" });
        return;
      }
      if (route.kind === "admin_write") {
        if (!validAdminBody(route, parsed)) {
          sendJson(res, 400, { error: "invalid_body" });
          return;
        }
        upstreamBody = {};
        for (const key of [...route.fields, ...(route.optionalFields ?? [])]) {
          if (parsed[key] !== undefined) upstreamBody[key] = parsed[key];
        }
      } else if (Array.isArray(route.fields)) {
        const keys = Object.keys(parsed).sort();
        if (keys.join(",") !== [...route.fields].sort().join(",")
            || route.fields.some((field) => typeof parsed[field] !== "string"
              || parsed[field].length < 1 || parsed[field].length > 128)) {
          sendJson(res, 400, { error: "invalid_body" });
          return;
        }
        upstreamBody = Object.fromEntries(
          route.fields.map((field) => [field, parsed[field]]));
      } else if (route.field === null) {
        if (Object.keys(parsed).length !== 0) {
          sendJson(res, 400, { error: "invalid_body" });
          return;
        }
        upstreamBody = {};
      } else {
        if (Object.keys(parsed).length !== 1
            || typeof parsed[route.field] !== "string"
            || parsed[route.field].length < 1
            || parsed[route.field].length > (route.maxLength ?? 128)) {
          sendJson(res, 400, { error: "invalid_body" });
          return;
        }
        upstreamBody = { [route.field]: parsed[route.field] };
      }
      upstreamHeaders["content-type"] = "application/json";
    }
    const upstreamPath = PUBLIC_REFERRAL_PATH.test(url.pathname)
      ? `/api/write/v1/referral/touch/${url.pathname.slice(3)}`
      : url.pathname;
    let upstream;
    try {
      upstream = await fetchImpl(`${relayOrigin}${upstreamPath}`, {
        method: route.method,
        headers: upstreamHeaders,
        ...(route.method === "GET" ? {} : { body: JSON.stringify(upstreamBody) }),
        redirect: "manual",
      });
    } catch {
      sendJson(res, 502, { error: "write_proxy_upstream_failed" });
      return;
    }
    if (route.kind === "referral_touch") {
      const headers = { "cache-control": "no-store" };
      const location = upstream.headers.get("location");
      const setCookie = upstream.headers.get("set-cookie");
      if (location) headers.location = location;
      if (setCookie) headers["set-cookie"] = setCookie;
      res.writeHead(upstream.status, headers);
      res.end("");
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
