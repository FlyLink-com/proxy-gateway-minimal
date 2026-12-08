// Same-origin BFF read proxy (identity sync-cut). Mounted by app.mjs
// only when PORTAL_READ_RELAY_INGRESS_KEY is configured.
//
// Browser -> /api/read/v1/* (Bearer access token only)
// Server  -> relay /api/read/v1/* (+ x-flylink-ingress-key from env)
// Relay injects Cloudflare Access credentials and forwards to Worker,
// which verifies the Cognito token and resolves the binding.
//
// The ingress key never reaches the browser. Fail-closed: without
// PORTAL_READ_RELAY_INGRESS_KEY configured, every request is 503.
// Only whitelisted GET read routes are proxied; no writes, ever.

export const PORTAL_READ_PROXY_PATHS = Object.freeze([
  "/api/read/v1/me",
  "/api/read/v1/me/wallet",
  "/api/read/v1/me/entitlements",
]);

const DEFAULT_RELAY_ORIGIN = "https://agent-control.flinkvpn.com";

export function createPortalReadProxyHandler({
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  return async function portalReadProxyHandler(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (!PORTAL_READ_PROXY_PATHS.includes(url.pathname)) {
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
      upstream = await fetchImpl(`${relayOrigin}${url.pathname}`, {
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
