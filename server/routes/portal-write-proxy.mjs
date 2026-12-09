// Same-origin BFF money-write proxy (money batch, Yi ruling
// 2026-12-08). Browser -> /api/write/v1/* (Bearer Cognito access
// token + Idempotency-Key); server -> relay /api/write/v1/*
// (+ x-flylink-ingress-key from env); relay injects Cloudflare
// Access credentials and forwards to the Worker money routes,
// which verify the Cognito token, resolve the D1 binding and run
// the production gate. The ingress key never reaches the browser.
//
// Fail-closed, no BWH fallback, no dual write: unless
// PORTAL_MONEY_WRITE_ENABLED="true" AND
// PORTAL_WRITE_RELAY_INGRESS_KEY are configured, every request is
// 503. Only the four user money writes are whitelisted; Admin
// money writes, refund, referral steps and internal surfaces are
// not proxied. Upstream failure is 502, never a BWH retry.

export const PORTAL_WRITE_PROXY_ROUTES = Object.freeze({
  "/api/write/v1/me/checkout/quote": "offerRef",
  "/api/write/v1/me/checkout/confirm": "quoteRef",
  "/api/write/v1/me/checkout/cancel": "orderRef",
  "/api/write/v1/me/recharge/orders": "offerRef",
});

export function isPortalWriteProxyPath(pathname) {
  return Object.hasOwn(PORTAL_WRITE_PROXY_ROUTES, pathname);
}

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/;
const MAX_BODY_BYTES = 4096;
const DEFAULT_RELAY_ORIGIN = "https://agent-control.flinkvpn.com";

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

export function createPortalWriteProxyHandler({
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  return async function portalWriteProxyHandler(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const field = PORTAL_WRITE_PROXY_ROUTES[url.pathname];
    if (!field || url.search !== "") {
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    const ingressKey = env.PORTAL_WRITE_RELAY_INGRESS_KEY || "";
    if (env.PORTAL_MONEY_WRITE_ENABLED !== "true" || !ingressKey) {
      sendJson(res, 503, { error: "write_proxy_not_configured" });
      return;
    }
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
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
        || Object.keys(parsed).length !== 1
        || typeof parsed[field] !== "string"
        || parsed[field].length < 1 || parsed[field].length > 128) {
      sendJson(res, 400, { error: "invalid_body" });
      return;
    }
    const relayOrigin = env.PORTAL_WRITE_RELAY_ORIGIN || DEFAULT_RELAY_ORIGIN;
    let upstream;
    try {
      upstream = await fetchImpl(`${relayOrigin}${url.pathname}`, {
        method: "POST",
        headers: {
          authorization,
          "content-type": "application/json",
          "idempotency-key": idempotencyKey,
          "x-flylink-ingress-key": ingressKey,
        },
        body: JSON.stringify({ [field]: parsed[field] }),
      });
    } catch {
      sendJson(res, 502, { error: "write_proxy_upstream_failed" });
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
