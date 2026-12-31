// relay-read-core.mjs — DRAFT, not deployed. Prepared 2026-12-08.
//
// Read-only relay core: front-door key check -> path/query whitelist ->
// inject Cloudflare Access service-token headers -> forward the caller's
// Authorization header verbatim to the control-plane Worker -> pass the
// Worker response back. Nothing else is forwarded in either direction.
//
// Framework-agnostic on purpose: takes a Web Request, an env object and a
// fetch implementation, returns a Web Response. The Vercel adapter in
// api/read/[...path].js is a thin wrapper; if the existing relay files use
// a different export style, keep this core and change only the adapter.
//
// Secrets come only from env (AGENT_FRONT_SECRET, CF_ACCESS_CLIENT_ID,
// CF_ACCESS_CLIENT_SECRET). They are never logged or returned.

import { timingSafeEqual } from "node:crypto";

export const ALLOWED_HOST = "agent-control.flinkvpn.com";
export const UPSTREAM_ORIGIN =
  "https://flylink-control-plane.gccltd-co2026.workers.dev";
export const FRONT_PREFIX = "/api/read";

// Exact-path whitelist. `query` lists the only query parameters allowed on
// that route; anything else is rejected before any upstream call.
// auth: "bearer" = caller must present an Authorization: Bearer header
// (CONTROL_PLANE_READ_TOKEN on /v1/accounts*, Cognito access token on
// /v1/me* — the Worker decides, the relay never inspects the token).
// auth: "none" = front-door key only (liveness, carries no data).
const ROUTES = [
  { pattern: /^\/healthz$/, query: [], auth: "none" },
  { pattern: /^\/v1\/accounts$/, query: ["status", "cursor", "limit"], auth: "bearer" },
  // accountId charset mirrors the Worker's REF_PATTERN.
  { pattern: /^\/v1\/accounts\/[A-Za-z0-9._:-]{1,128}$/, query: [], auth: "bearer" },
  { pattern: /^\/v1\/me$/, query: [], auth: "bearer" },
  { pattern: /^\/v1\/me\/wallet$/, query: [], auth: "bearer" },
  { pattern: /^\/v1\/me\/entitlements$/, query: [], auth: "bearer" },
  { pattern: /^\/v1\/me\/wallet\/ledger$/, query: ["limit", "afterOccurredAt", "afterEntryRef"], auth: "bearer" },
  { pattern: /^\/v1\/recharge\/offers$/, query: [], auth: "bearer" },
  { pattern: /^\/v1\/catalog\/offers$/, query: [], auth: "bearer" },
  { pattern: /^\/v1\/catalog\/offers\/[A-Za-z0-9._:-]{1,128}$/, query: [], auth: "bearer" },
  { pattern: /^\/v1\/me\/commerce\/orders$/, query: ["limit", "afterCreatedAt", "afterOrderRef"], auth: "bearer" },
  { pattern: /^\/v1\/me\/commerce\/orders\/[A-Za-z0-9._:-]{1,128}$/, query: [], auth: "bearer" },
  { pattern: /^\/v1\/me\/recharge\/orders$/, query: ["limit"], auth: "bearer" },
  { pattern: /^\/v1\/me\/recharge\/orders\/[A-Za-z0-9._:-]{1,128}$/, query: [], auth: "bearer" },
  { pattern: /^\/v1\/me\/referral\/profile$/, query: [], auth: "bearer" },
  { pattern: /^\/v1\/me\/referral\/performance$/, query: [], auth: "bearer" },
  { pattern: /^\/v1\/me\/ads-consent$/, query: [], auth: "bearer" },
  { pattern: /^\/v1\/me\/plan-switches$/, query: ["limit"], auth: "bearer" },
  { pattern: /^\/v1\/me\/plan-switch\/state$/, query: [], auth: "bearer" },
  { pattern: /^\/v1\/me\/deferred\/transitions$/, query: ["limit"], auth: "bearer" },
  { pattern: /^\/v1\/me\/deferred\/transitions\/[A-Za-z0-9._:-]{1,128}$/, query: [], auth: "bearer" },
  { pattern: /^\/v1\/me\/usage$/, query: [], auth: "bearer" },
  { pattern: /^\/v1\/me\/subscription\/requests$/, query: [], auth: "bearer" },
];

const MAX_QUERY_VALUE_BYTES = 512;
const MAX_AUTHORIZATION_BYTES = 8192; // Cognito JWTs are ~1-2 KB
const MAX_RESPONSE_BYTES = 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 10_000;

function jsonError(status, code, message, extraHeaders = {}) {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function secretEquals(presented, expected) {
  if (typeof presented !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

function envReady(env) {
  return (
    typeof env?.AGENT_FRONT_SECRET === "string" &&
    env.AGENT_FRONT_SECRET.length >= 32 &&
    typeof env?.CF_ACCESS_CLIENT_ID === "string" &&
    env.CF_ACCESS_CLIENT_ID.length > 0 &&
    typeof env?.CF_ACCESS_CLIENT_SECRET === "string" &&
    env.CF_ACCESS_CLIENT_SECRET.length > 0
  );
}

// Returns { route, upstreamPath, upstreamQuery } or null when not whitelisted.
function matchWhitelist(url) {
  if (!url.pathname.startsWith(FRONT_PREFIX + "/")) return null;
  const upstreamPath = url.pathname.slice(FRONT_PREFIX.length);
  // Reject anything that could smuggle a different upstream path:
  // percent-encoding, backslashes, empty/dot segments, trailing slash.
  if (
    upstreamPath.includes("%") ||
    upstreamPath.includes("\\") ||
    upstreamPath.includes("//") ||
    upstreamPath.endsWith("/") ||
    upstreamPath.split("/").some((seg) => seg === "." || seg === "..")
  ) {
    return null;
  }
  const route = ROUTES.find((r) => r.pattern.test(upstreamPath));
  if (!route) return null;

  const seen = new Set();
  const upstreamQuery = new URLSearchParams();
  for (const [key, value] of url.searchParams) {
    if (!route.query.includes(key) || seen.has(key)) return null;
    if (Buffer.byteLength(value, "utf8") > MAX_QUERY_VALUE_BYTES) return null;
    seen.add(key);
    upstreamQuery.set(key, value);
  }
  return { route, upstreamPath, upstreamQuery };
}

export async function handleRead(request, env, fetchImpl = fetch) {
  const url = new URL(request.url);

  // Same host pinning as the existing routes: only the front-door domain
  // serves; vercel.app aliases get the same 404 as an unknown route.
  if (url.host !== ALLOWED_HOST) {
    return jsonError(404, "not_found", "route not found");
  }
  if (request.method !== "GET") {
    return jsonError(405, "method_not_allowed", "method not allowed", {
      allow: "GET",
    });
  }
  // Fail closed when configuration is missing; never call upstream.
  if (!envReady(env)) {
    return jsonError(503, "service_unavailable", "relay is not configured");
  }
  if (!secretEquals(request.headers.get("x-flylink-ingress-key"), env.AGENT_FRONT_SECRET)) {
    return jsonError(401, "unauthorized", "unauthorized");
  }

  const matched = matchWhitelist(url);
  if (!matched) {
    return jsonError(404, "not_found", "route not found");
  }

  // Authorization is passed through verbatim and never inspected, stored
  // or logged. Only its presence/shape is checked so a missing credential
  // fails at the relay instead of spending an upstream call.
  let authorization = null;
  if (matched.route.auth === "bearer") {
    authorization = request.headers.get("authorization");
    if (
      typeof authorization !== "string" ||
      !/^Bearer [^\s]+$/.test(authorization) ||
      Buffer.byteLength(authorization, "utf8") > MAX_AUTHORIZATION_BYTES
    ) {
      return jsonError(401, "unauthorized", "a valid bearer token is required");
    }
  }

  // Build the upstream request from scratch: fixed origin, whitelisted
  // path/query, and exactly these headers. The ingress key, cookies and
  // every caller-supplied cf-access-*/x-agent-*/idempotency header are
  // dropped by construction.
  const upstreamUrl = new URL(matched.upstreamPath, UPSTREAM_ORIGIN);
  upstreamUrl.search = matched.upstreamQuery.toString();
  const headers = {
    accept: "application/json",
    "cf-access-client-id": env.CF_ACCESS_CLIENT_ID,
    "cf-access-client-secret": env.CF_ACCESS_CLIENT_SECRET,
  };
  if (authorization) headers.authorization = authorization;

  let upstream;
  try {
    upstream = await fetchImpl(upstreamUrl, {
      method: "GET",
      headers,
      redirect: "manual", // never follow: a 3xx means Access rejected us
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    return jsonError(502, "upstream_unavailable", "upstream request failed");
  }
  if (upstream.status >= 300 && upstream.status < 400) {
    return jsonError(502, "upstream_redirect", "upstream redirected the request");
  }

  const body = await upstream.arrayBuffer();
  if (body.byteLength > MAX_RESPONSE_BYTES) {
    return jsonError(502, "upstream_too_large", "upstream response too large");
  }
  // Pass status and body through; forward no upstream headers except a
  // JSON content type, and force no-store (responses carry account data).
  return new Response(body, {
    status: upstream.status,
    headers: {
      "content-type":
        upstream.headers.get("content-type") ?? "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
