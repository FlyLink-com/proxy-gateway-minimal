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
//
// Giftcard (batch 2/3/4 follow-up): user redeem rides this proxy
// as a user_write (POST /api/write/v1/me/giftcard/redeem, body
// { code, channel? }), as does gift-email (POST
// /api/write/v1/me/giftcard/gift-email, body { code, email,
// message? } -- email is an optional delivery channel for the
// claim link, never a claim restriction; the address and code are
// forwarded verbatim and never logged here); the four Admin giftcard write/export entries
// ride it as an independent kind "giftcard_write" (never
// "admin_write"): POST /api/write/v1/admin/giftcards[/:ref/publish|
// revoke] and GET /api/write/v1/admin/giftcards/:ref/export.csv.
// The BFF forwards only the Cognito Bearer (+ Idempotency-Key when
// the caller sent a valid one; the Admin client sends none) and
// strips cookies; the Worker re-checks giftcard capability, fresh
// MFA and the default-off GIFT_CARD_WRITE_PRODUCTION_ENABLED gate.
// Admin reads (list/detail) do not ride this proxy: the Admin
// frontend calls relay /api/admin/giftcards[/:ref], which the relay
// Admin handler rewrites to Worker /v1/admin/giftcards[/:ref].
// Face-value preview (POST /api/write/v1/giftcard/preview, body
// { code }) is the one unauthenticated entry: kind
// "giftcard_preview", no Bearer/idempotency/cookie forwarded, the
// BFF-resolved client IP rides as x-flylink-client-ip (set here
// from trusted-proxy resolution, never copied from a browser
// header) so the Worker's per-IP preview limiter keys on the
// real client. It shares the money flag + ingress key with
// redeem, so it stays absent while the domain is closed; the
// Worker additionally applies its default-off giftcard gate.
//
// Support Center (FL-SUPPORT-CENTER-002, B-05): the three Admin
// Support writes ride this proxy as an independent kind
// "support_write" (never "admin_write", never the money-write
// permission system). They are gated by their own flag
// PORTAL_SUPPORT_WRITE_ENABLED="true" (default off, independent of
// the money flag). The BFF forwards only the Cognito Admin Bearer +
// Idempotency-Key + ingress key; the Worker re-checks the six
// support.* capabilities itself. The relay maps these origin paths
// to Worker /v1/admin/support/tickets/* (relay-money-entry.mjs).
//
// Desktop web-login callback (2026-12-22): four entries ride this
// proxy as an independent kind "desktop_login", gated by their
// own flag DESKTOP_WEB_LOGIN_ENABLED="true" (default off,
// independent of the money flag; the Worker carries the
// same-named flag). Confirm forwards the portal's Cognito Bearer
// + Idempotency-Key; redeem/refresh/revoke authenticate by the
// code/refresh in the body, so no Bearer or cookie forwards on
// those three even if the caller sent one. The relay maps these
// origin paths to Worker /v1/desktop-login/*
// (relay-money-entry.mjs).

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
  // Ads consent decision write (2026-12-14 audit P1-2): the only
  // body field is the decision enum; the account is resolved by the
  // Worker from the Cognito binding, never sent by the browser.
  "/api/write/v1/me/ads-consent": Object.freeze({
    kind: "user_write", method: "POST", fields: ["decision"],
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
  "/api/write/v1/me/giftcard/redeem": Object.freeze({
    kind: "user_write", method: "POST", fields: ["code"],
    optionalFields: ["channel"],
  }),
  "/api/write/v1/me/giftcard/gift-email": Object.freeze({
    kind: "user_write", method: "POST", fields: ["code", "email"],
    optionalFields: ["message"], action: "gift_email",
  }),
  "/api/write/v1/me/giftcard/purchase": Object.freeze({
    kind: "user_write", method: "POST", fields: ["offerRef"],
    optionalFields: ["themeId"],
  }),
  "/api/write/v1/me/giftcard/my-gifts": Object.freeze({
    kind: "user_write", method: "GET", fields: [],
  }),
  "/api/write/v1/giftcard/preview": Object.freeze({
    kind: "giftcard_preview", method: "POST", fields: ["code"],
  }),
  "/api/write/v1/admin/user-commerce/settlement-rate": Object.freeze({
    kind: "admin_write", method: "PUT", fields: ["ratePercent", "effectiveAt"],
  }),
  "/api/write/v1/admin/user-commerce/reward-clawbacks": Object.freeze({
    kind: "admin_write", method: "POST",
    fields: ["accountId", "coins", "reason"],
    optionalFields: ["idempotencyKey"],
  }),
  // Desktop web-login callback: `action` selects the body
  // validator + header rule below. Confirm is the only entry a
  // browser (portal BFF) may call; the other three are the
  // desktop client's, credential in body.
  "/api/write/v1/desktop-login/confirm": Object.freeze({
    kind: "desktop_login", method: "POST", action: "confirm",
    fields: ["state", "codeChallenge", "redirectPort", "email"],
  }),
  "/api/write/v1/desktop-login/redeem": Object.freeze({
    kind: "desktop_login", method: "POST", action: "redeem",
    fields: ["code", "codeVerifier", "state"],
  }),
  "/api/write/v1/desktop-login/refresh": Object.freeze({
    kind: "desktop_login", method: "POST", action: "refresh",
    fields: ["refreshToken"],
  }),
  "/api/write/v1/desktop-login/revoke": Object.freeze({
    kind: "desktop_login", method: "POST", action: "revoke",
    fields: ["refreshToken"],
  }),
});

const REFERRAL_TOUCH_PATH = /^\/api\/write\/v1\/referral\/touch\/[A-Za-z0-9_-]{32}$/;
const PUBLIC_REFERRAL_PATH = /^\/r\/[A-Za-z0-9_-]{32}$/;

// Support Center Admin writes (B-05): parameterized ticket-id paths,
// resolved like the referral touch pattern. `action` selects the
// per-endpoint field whitelist + body validator below.
const SUPPORT_WRITE_PATH =
  /^\/api\/write\/v1\/admin\/support\/tickets\/([A-Za-z0-9._:-]{1,128})\/(messages|status|assignment)$/;

export const PORTAL_SUPPORT_WRITE_ROUTES = Object.freeze({
  messages: Object.freeze({
    kind: "support_write", method: "POST", action: "messages",
    fields: ["message"], optionalFields: ["visibility", "version"],
  }),
  status: Object.freeze({
    kind: "support_write", method: "POST", action: "status",
    fields: ["status", "version"], optionalFields: ["reason", "reasonDetail"],
  }),
  assignment: Object.freeze({
    kind: "support_write", method: "PATCH", action: "assignment",
    fields: ["assignee", "version"],
  }),
});

// Registry template forms (contracts/portal-contract-registry.json
// writePatterns; {ref} is the ticket-id placeholder).
export const PORTAL_SUPPORT_WRITE_TEMPLATES = Object.freeze([
  "/api/write/v1/admin/support/tickets/{ref}/messages",
  "/api/write/v1/admin/support/tickets/{ref}/status",
  "/api/write/v1/admin/support/tickets/{ref}/assignment",
]);

// Giftcard Admin writes/export (independent kind "giftcard_write").
// `action` selects the per-endpoint body validator below. The ref
// shape mirrors the Worker REF_PATTERN (gft_ + 32 hex).
const GIFTCARD_WRITE_PATH =
  /^\/api\/write\/v1\/admin\/giftcards(?:\/(gft_[a-f0-9]{32})\/(publish|revoke|export\.csv))?$/;

export const PORTAL_GIFTCARD_WRITE_ROUTES = Object.freeze({
  create: Object.freeze({
    kind: "giftcard_write", method: "POST", action: "create",
    fields: ["kind", "title", "totalCodes"],
    optionalFields: ["audience", "note", "amountUnits", "plan",
      "nodeId", "claimStartAt", "claimWindowDays"],
  }),
  publish: Object.freeze({
    kind: "giftcard_write", method: "POST", action: "publish", fields: [],
  }),
  revoke: Object.freeze({
    kind: "giftcard_write", method: "POST", action: "revoke",
    fields: ["reason"],
  }),
  "export.csv": Object.freeze({
    kind: "giftcard_write", method: "GET", action: "export", fields: [],
  }),
});

// Registry template forms (contracts/portal-contract-registry.json
// writePatterns; {ref} is the giftcard-ref placeholder).
export const PORTAL_GIFTCARD_WRITE_TEMPLATES = Object.freeze([
  "/api/write/v1/admin/giftcards",
  "/api/write/v1/admin/giftcards/{ref}/publish",
  "/api/write/v1/admin/giftcards/{ref}/revoke",
  "/api/write/v1/admin/giftcards/{ref}/export.csv",
  "/api/write/v1/me/giftcard/my-gifts/{ref}/reissue",
]);

export function resolveGiftcardWriteRoute(pathname) {
  const match = GIFTCARD_WRITE_PATH.exec(pathname);
  if (!match) return null;
  if (match[2] === undefined) return PORTAL_GIFTCARD_WRITE_ROUTES.create;
  return PORTAL_GIFTCARD_WRITE_ROUTES[match[2]];
}

export function resolveSupportWriteRoute(pathname) {
  const match = SUPPORT_WRITE_PATH.exec(pathname);
  if (!match) return null;
  return PORTAL_SUPPORT_WRITE_ROUTES[match[2]];
}

function resolveRoute(pathname) {
  if (Object.hasOwn(PORTAL_WRITE_PROXY_ROUTES, pathname)) {
    return PORTAL_WRITE_PROXY_ROUTES[pathname];
  }
  if (REFERRAL_TOUCH_PATH.test(pathname) || PUBLIC_REFERRAL_PATH.test(pathname)) {
    return { kind: "referral_touch", method: "GET" };
  }
  if (/^\/api\/write\/v1\/me\/giftcard\/my-gifts\/gfp_[a-f0-9]{32}\/reissue$/.test(pathname)) {
    return { kind: "user_write", method: "POST", fields: [] };
  }
  return resolveSupportWriteRoute(pathname)
    ?? resolveGiftcardWriteRoute(pathname);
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

// Support body validator (BFF-side whitelist, mirroring the Worker
// contract in workers/control-plane/src/support-routes.mjs). The Worker
// re-validates everything; this layer rejects stray keys at the BFF so
// they never reach the relay. Money validation above is untouched.
const SUPPORT_STATUSES = ["OPEN", "IN_PROGRESS", "WAITING_USER", "RESOLVED", "CLOSED"];
const SUPPORT_CLOSE_REASONS = ["resolved", "duplicate", "invalid", "out_of_scope", "user_requested", "other"];

function validSupportBody(route, parsed) {
  const keys = Object.keys(parsed).sort();
  const required = [...route.fields].sort();
  const optional = route.optionalFields ?? [];
  const allowed = [...required, ...optional].sort();
  if (!required.every((key) => keys.includes(key))
      || !keys.every((key) => allowed.includes(key))) return false;
  const isPositiveInt = (value) => Number.isSafeInteger(value) && value >= 1;
  const foldedLength = (value) =>
    typeof value === "string" ? [...value.replace(/\s+/g, " ").trim()].length : -1;
  if (route.action === "messages") {
    const length = foldedLength(parsed.message);
    if (length < 6 || length > 1200) return false;
    if (parsed.visibility !== undefined && !["user", "internal"].includes(parsed.visibility)) return false;
    if (parsed.version !== undefined && !isPositiveInt(parsed.version)) return false;
    return true;
  }
  if (route.action === "assignment") {
    if (parsed.assignee !== null
        && (typeof parsed.assignee !== "string"
          || parsed.assignee.trim().length < 1
          || parsed.assignee.length > 128)) return false;
    return isPositiveInt(parsed.version);
  }
  // status
  if (typeof parsed.status !== "string" || !SUPPORT_STATUSES.includes(parsed.status)) return false;
  if (!isPositiveInt(parsed.version)) return false;
  if (parsed.status === "CLOSED") {
    if (typeof parsed.reason !== "string" || !SUPPORT_CLOSE_REASONS.includes(parsed.reason)) return false;
    if (parsed.reason === "other") {
      return typeof parsed.reasonDetail === "string"
        && parsed.reasonDetail.trim().length >= 1
        && [...parsed.reasonDetail.trim()].length <= 500;
    }
    return parsed.reasonDetail === undefined || parsed.reasonDetail === null;
  }
  if (parsed.reason !== undefined && parsed.reason !== null) {
    if (typeof parsed.reason !== "string"
        || parsed.reason.trim().length < 1
        || [...parsed.reason.trim()].length > 500) return false;
  }
  return parsed.reasonDetail === undefined || parsed.reasonDetail === null;
}

// Giftcard body validator (BFF-side whitelist, mirroring the Worker
// contract in workers/control-plane/src/giftcard-routes.mjs). The
// Worker re-validates everything (caps, node, plan, gate,
// capability, fresh MFA); this layer rejects stray keys and gross
// shape errors at the BFF so they never reach the relay.
function validGiftcardBody(route, parsed) {
  const keys = Object.keys(parsed);
  const required = route.fields;
  const allowed = [...required, ...(route.optionalFields ?? [])];
  if (!required.every((key) => keys.includes(key))
      || !keys.every((key) => allowed.includes(key))) return false;
  const text = (value, max) => typeof value === "string"
    && value.length >= 1 && value.length <= max
    && !/[\u0000-\u001f\u007f]/.test(value);
  if (route.action === "publish") return keys.length === 0;
  if (route.action === "revoke") return text(parsed.reason, 200);
  if (route.action !== "create") return false;
  if (!["coins", "subscription"].includes(parsed.kind)) return false;
  if (!text(parsed.title, 120)) return false;
  if (parsed.note !== undefined
      && !(typeof parsed.note === "string" && parsed.note.length <= 500
        && !/[\u0000-\u001f\u007f]/.test(parsed.note))) return false;
  if (!Number.isSafeInteger(parsed.totalCodes)
      || parsed.totalCodes < 1 || parsed.totalCodes > 1000) return false;
  if (parsed.claimWindowDays !== undefined
      && (!Number.isSafeInteger(parsed.claimWindowDays)
        || parsed.claimWindowDays < 1 || parsed.claimWindowDays > 90)) return false;
  if (parsed.claimStartAt !== undefined
      && (typeof parsed.claimStartAt !== "string"
        || !Number.isFinite(Date.parse(parsed.claimStartAt)))) return false;
  // Audience domain unified for both kinds (migration 0022).
  if (parsed.audience !== undefined
      && !["registered", "unregistered", "all"].includes(parsed.audience)) return false;
  if (parsed.kind === "coins") {
    if (parsed.plan !== undefined || parsed.nodeId !== undefined) return false;
    return Number.isSafeInteger(parsed.amountUnits) && parsed.amountUnits > 0;
  }
  if (parsed.amountUnits !== undefined) return false;
  return text(parsed.plan, 128)
    && typeof parsed.nodeId === "string"
    && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(parsed.nodeId);
}

// Linear-time plausible-email shape (one @, dotted domain, no
// whitespace); the Worker owns the authoritative validation.
function plausibleEmail(value) {
  if (typeof value !== "string" || /\s/.test(value)) return false;
  const at = value.indexOf("@");
  if (at < 1 || at !== value.lastIndexOf("@")) return false;
  const domain = value.slice(at + 1);
  const dot = domain.indexOf(".");
  return dot > 0 && dot < domain.length - 1 && !domain.startsWith("-");
}

// Desktop-login body validator (BFF-side whitelist, mirroring
// the Worker contract in
// workers/control-plane/src/desktop-login-routes.mjs). The Worker
// re-validates everything; this layer rejects stray keys and
// gross shape errors so they never reach the relay. Codes,
// verifiers and refresh tokens are forwarded verbatim, never
// logged here.
const B64URL_43 = /^[A-Za-z0-9_-]{43}$/;
function validDesktopLoginBody(route, parsed) {
  const keys = Object.keys(parsed);
  if (keys.length !== route.fields.length
      || !route.fields.every((field) => keys.includes(field))) return false;
  if (route.action === "confirm") {
    return B64URL_43.test(parsed.state ?? "")
      && B64URL_43.test(parsed.codeChallenge ?? "")
      && Number.isSafeInteger(parsed.redirectPort)
      && parsed.redirectPort >= 1024 && parsed.redirectPort <= 65535
      && typeof parsed.email === "string"
      && parsed.email.trim().length >= 3
      && parsed.email.trim().length <= 254
      && plausibleEmail(parsed.email.trim());
  }
  if (route.action === "redeem") {
    return B64URL_43.test(parsed.code ?? "")
      && typeof parsed.codeVerifier === "string"
      && /^[A-Za-z0-9\-._~]{43,128}$/.test(parsed.codeVerifier)
      && B64URL_43.test(parsed.state ?? "");
  }
  // refresh / revoke
  return typeof parsed.refreshToken === "string"
    && /^fldtr_[A-Za-z0-9_-]{43}$/.test(parsed.refreshToken);
}

export function createPortalWriteProxyHandler({
  env = process.env,
  fetchImpl = fetch,
  resolveClientIpFn = null,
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
    // Support writes and desktop-login have their own flags,
    // independent of the money flag.
    const supportWrite = route.kind === "support_write";
    const desktopLogin = route.kind === "desktop_login";
    const enabled = supportWrite
      ? env.PORTAL_SUPPORT_WRITE_ENABLED === "true"
      : desktopLogin
        ? env.DESKTOP_WEB_LOGIN_ENABLED === "true"
        : env.PORTAL_MONEY_WRITE_ENABLED === "true";
    if (!enabled || !ingressKey) {
      sendJson(res, 503, {
        error: supportWrite ? "support_write_proxy_not_configured"
          : desktopLogin ? "desktop_login_proxy_not_configured"
            : "write_proxy_not_configured",
      });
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
      if (route.kind === "giftcard_write") {
        // Giftcard Admin write/export: Cognito Admin Bearer only
        // (+ Idempotency-Key when the caller sent a valid one; the
        // Admin client sends none). No Origin, no session cookie —
        // the Worker verifies the Bearer, giftcard capability and
        // fresh MFA itself.
        const authorization = req.headers?.authorization || "";
        if (!/^Bearer [A-Za-z0-9._-]+$/.test(authorization)) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        upstreamHeaders.authorization = authorization;
        const idempotencyKey = req.headers?.["idempotency-key"] || "";
        if (idempotencyKey) {
          if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
            sendJson(res, 400, { error: "invalid_idempotency_key" });
            return;
          }
          upstreamHeaders["idempotency-key"] = idempotencyKey;
        }
        if (route.action === "export") {
          upstreamHeaders.accept = "text/csv";
        }
      } else if (route.kind === "support_write") {
        // Support Admin write: Cognito Admin Bearer + Idempotency-Key
        // only. No Origin, no session cookie — the Worker verifies the
        // Bearer against the Admin pool and re-checks capabilities.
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
      } else if (route.kind === "desktop_login") {
        // Confirm: portal Cognito Bearer + Idempotency-Key only.
        // Redeem/refresh/revoke: credential is in the body, so
        // no Bearer, cookie or idempotency key forwards even if
        // the desktop sent one.
        if (route.action === "confirm") {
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
        }
      } else if (route.kind === "giftcard_preview") {
        // Unauthenticated preview: forward no Bearer, cookie or
        // idempotency key. Only the BFF-resolved client IP rides
        // along (for the Worker per-IP limiter); a browser-sent
        // x-flylink-client-ip is never copied.
        const clientIp = typeof resolveClientIpFn === "function"
          ? resolveClientIpFn(req) : "";
        if (typeof clientIp === "string" && clientIp.length > 0
            && clientIp.length <= 45 && !/\s/.test(clientIp)) {
          upstreamHeaders["x-flylink-client-ip"] = clientIp;
        }
      } else if (route.kind === "admin_write") {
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
      if (route.kind === "giftcard_write" && route.method === "GET") {
        // Audited export: no request body, nothing to validate.
        upstreamBody = undefined;
      } else {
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
      if (route.kind === "admin_write" || route.kind === "support_write"
          || route.kind === "giftcard_write") {
        const valid = route.kind === "support_write"
          ? validSupportBody(route, parsed)
          : route.kind === "giftcard_write"
            ? validGiftcardBody(route, parsed)
            : validAdminBody(route, parsed);
        if (!valid) {
          sendJson(res, 400, { error: "invalid_body" });
          return;
        }
        upstreamBody = {};
        for (const key of [...route.fields, ...(route.optionalFields ?? [])]) {
          if (parsed[key] !== undefined) upstreamBody[key] = parsed[key];
        }
      } else if (route.action === "gift_email") {
        // Shape mirrors the Worker: 32-char code, plausible email,
        // optional message <= 200 chars. The Worker re-validates
        // everything and owns the generic code failure surface.
        const keys = Object.keys(parsed);
        if (!["code", "email"].every((field) => keys.includes(field))
            || !keys.every((key) => ["code", "email", "message"].includes(key))
            || typeof parsed.code !== "string"
            || !/^[A-Za-z0-9_-]{32}$/.test(parsed.code.trim())
            || typeof parsed.email !== "string"
            || parsed.email.trim().length < 3 || parsed.email.trim().length > 254
            || !plausibleEmail(parsed.email.trim())
            || (parsed.message !== undefined
              && (typeof parsed.message !== "string"
                || parsed.message.length > 200
                || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(parsed.message)))) {
          sendJson(res, 400, { error: "invalid_body" });
          return;
        }
        upstreamBody = {
          code: parsed.code.trim(),
          email: parsed.email.trim(),
          ...(parsed.message !== undefined ? { message: parsed.message } : {}),
        };
      } else if (route.kind === "desktop_login") {
        if (!validDesktopLoginBody(route, parsed)) {
          sendJson(res, 400, { error: "invalid_body" });
          return;
        }
        upstreamBody = Object.fromEntries(
          route.fields.map((field) => [field,
            field === "email" ? parsed[field].trim() : parsed[field]]));
      } else if (route.kind === "giftcard_preview") {
        // Same generic surface as the Worker: malformed shape is
        // indistinguishable from an unknown/ineligible code.
        if (Object.keys(parsed).length !== 1
            || typeof parsed.code !== "string"
            || !/^[A-Za-z0-9_-]{32}$/.test(parsed.code.trim())) {
          sendJson(res, 400, {
            error: { code: "giftcard_code_invalid", message: "code is invalid or expired" },
          });
          return;
        }
        upstreamBody = { code: parsed.code.trim() };
      } else if (Array.isArray(route.fields)) {
        const keys = Object.keys(parsed);
        const optional = route.optionalFields ?? [];
        const allowed = [...route.fields, ...optional];
        if (!route.fields.every((field) => keys.includes(field))
            || !keys.every((key) => allowed.includes(key))
            || allowed.some((field) => parsed[field] !== undefined
              && (typeof parsed[field] !== "string"
                || parsed[field].length < 1 || parsed[field].length > 128))
            // Redeem shape mirrors the Worker: 32-char code, known
            // channel when present. Generic failure upstream stays
            // generic; a malformed shape never leaves the BFF.
            || (route.optionalFields?.includes("channel")
              && (!/^[A-Za-z0-9_-]{32}$/.test(parsed.code ?? "")
                || (parsed.channel !== undefined
                  && !["web", "mobile", "app"].includes(parsed.channel))))) {
          sendJson(res, 400, { error: "invalid_body" });
          return;
        }
        upstreamBody = Object.fromEntries(
          allowed.filter((field) => parsed[field] !== undefined)
            .map((field) => [field, parsed[field]]));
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
      }
      if (upstreamBody !== undefined) {
        upstreamHeaders["content-type"] = "application/json";
      }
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
    const responseHeaders = {
      "content-type": upstream.headers.get("content-type") || "application/json",
      "cache-control": "no-store",
    };
    // Export filename + redeem rate-limit hint are part of those
    // contracts; no other upstream header passes back.
    const disposition = upstream.headers.get("content-disposition");
    if (disposition) responseHeaders["content-disposition"] = disposition;
    const retryAfter = upstream.headers.get("retry-after");
    if (retryAfter) responseHeaders["retry-after"] = retryAfter;
    res.writeHead(upstream.status, responseHeaders);
    res.end(body);
  };
}
