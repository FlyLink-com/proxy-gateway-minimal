// Minimal Admin page hosted on Cloudflare (Yi ruling 2026-12-09):
// Cognito login + existing Admin API entries. The page itself no
// longer depends on BWH nginx; /api/* is proxied to the current
// Admin API origin until those interfaces move to the Worker.
import indexHtml from "./index.html";
import appJs from "./app.js";
const API_ORIGIN = "https://agent-control.flinkvpn.com";
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      const target = API_ORIGIN + url.pathname + url.search;
      return fetch(target, {
        method: request.method,
        headers: request.headers,
        body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
      });
    }
    if (url.pathname === "/app.js") {
      return new Response(appJs, { headers: { "content-type": "text/javascript; charset=utf-8" } });
    }
    return new Response(indexHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
  },
};
