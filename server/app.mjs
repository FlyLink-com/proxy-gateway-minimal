import { createPortalReferralRouter } from './routes/portal-referral.mjs';
import { createHash } from "node:crypto";
import express from "express";
import { join } from "node:path";
import { types as utilTypes } from "node:util";
import { createAdminAllowlistMiddleware } from "./middleware/admin-allowlist.mjs";
import { createAdminBrowserBoundary, handleAdminBodyParserError, validateAdminPublicLogin } from "./middleware/admin-public-login.mjs";
import { createAuthMiddleware } from "./middleware/auth.mjs";
import { createRateLimitMiddleware } from "./middleware/rate-limit.mjs";
import {
  localProxyControlRoutes,
  localProxyControlRoutesEnabled
} from "./routes/local-proxy-control.mjs";
import { statusRoutes } from "./routes/status.mjs";
import { diagnosticsRoutes } from "./routes/diagnostics.mjs";
import { systemProxyRoutes } from "./routes/system-proxy.mjs";
import { networkRoutes } from "./routes/network.mjs";
import { adminSubscriptionRoutes } from "./routes/admin-subscriptions.mjs";
import { adminPlatformRoutes } from "./routes/admin-platform.mjs";
import { adminUserMonitorRoutes } from "./routes/admin-user-monitor.mjs";
import { adminUserCommerceRoutes } from "./routes/admin-user-commerce.mjs";
import { adminOrderStatusSummaryRoutes } from "./routes/admin-order-status-summary.mjs";
import { adminD1FreezeRoutes } from "./routes/admin-d1-freeze.mjs";
import { adminD1FreezeLocalRoutes } from "./routes/admin-d1-freeze-local.mjs";
import { adminC1FreezeLocalRoutes } from "./routes/admin-c1-freeze-local.mjs";
import { adminRechargeConfirmationGrossRoutes } from "./routes/admin-recharge-confirmation-gross.mjs";
import { adminThirdPartySubscriptionRoutes } from "./routes/admin-third-party-subscriptions.mjs";
import { adminSubscriptionDistributionRoutes } from "./routes/admin-subscription-distribution.mjs";
import {
  ADMIN_AUTH_PUBLIC_PATHS,
  adminAuthRoutes,
  createAdminSessionGatewayMiddleware
} from "./routes/admin-auth.mjs";
import { subscriptionRoutes } from "./routes/subscription.mjs";
import { publicLeadRoutes } from "./routes/public-leads.mjs";
import { userPortalRoutes } from "./routes/user-portal.mjs";
import { createPortalReadProxyHandler, isPortalReadProxyPath } from "./routes/portal-read-proxy.mjs";
import { createPortalWriteProxyHandler, isPortalWriteProxyPath } from "./routes/portal-write-proxy.mjs";
import { createPortalBrowserSessionTransport } from "./services/platform/portal-browser-session-transport.mjs";
import { portalCoinCommerceRoutes } from "./routes/portal-coin-commerce.mjs";
import { createPortalCoinWalletRouter } from "./routes/portal-coin-wallet.mjs";
import { createPortalCoinRechargeRouter } from "./routes/portal-coin-recharge.mjs";
import { dataPlaneAgentRoutes } from "./routes/data-plane-agent.mjs";
import { resolveClientIp } from "./services/ip-address.mjs";

const PUBLIC_PATHS = ["/api/health", "/api/public/leads", "/proxy.pac", "/sub/clash.yaml"];
const PUBLIC_PATH_PREFIXES = ["/sub/a/"];
const PAYMENT_CALLBACK_PATHS = Object.freeze([
  "/api/platform/payments/paypal/callback",
  "/api/platform/payments/xsd/callback",
  "/api/platform/payments/chaojipay/callback",
]);
const ADMIN_CAPABILITY_PROTECTED_PATHS = [
  "/api/admin/overview",
  "/api/admin/operations/overview",
  "/api/admin/operations/dashboard-summary",
  "/api/admin/operations/order-status-summary",
  "/api/admin/operations/recharge-confirmation-gross",
  // Loopback + local-key freeze entry (C1 cutover): authorized by
  // the route's own guard (freeze-local-auth.mjs), not by a console
  // token. These paths must be public to the console-token gate, or
  // a session-less loopback request is 401 before it reaches the
  // router.
  "/api/admin/platform/d1-freeze-local",
  "/api/admin/platform/d1-freeze-local/status",
  // Loopback + local-key C1 freeze entry (C1 cutover supplement):
  // same authorization as d1-freeze-local, freezing the Agent row
  // instead of the global row.
  "/api/admin/platform/c1-freeze-local",
  "/api/admin/platform/c1-freeze-local/status"
];
const PORTAL_SUBSCRIPTION_LINK_RESET_PATH = "/api/portal/access-requests/reset-link";
const PORTAL_CURRENT_RESOURCE_LINK_RESET_PATH = "/api/portal/resources/current/reset-link";
const USER_PORTAL_PUBLIC_PATHS = [
  "/api/portal/browser-session",
  "/api/portal/browser-session/logout",
  "/api/portal/ads-consent",
  "/api/portal/human-challenges",
  "/api/portal/registration",
  "/api/portal/registration/email-verification",
  "/api/portal/password/session",
  "/api/portal/password/second-factor",
  "/api/portal/authority/session",
  "/api/portal/entry/enroll",
  "/api/portal/session",
  "/api/portal/access-requests",
  "/api/portal/access-requests/current",
  "/api/portal/resources/current",
  "/api/portal/resources/current/overview",
  "/api/portal/resources/current/setup",
  "/api/portal/resources/current/setup/ack",
  PORTAL_CURRENT_RESOURCE_LINK_RESET_PATH,
  "/api/portal/access-requests/reveal",
  "/api/portal/access-requests/refresh",
  PORTAL_SUBSCRIPTION_LINK_RESET_PATH,
  "/api/portal/access-requests/disable",
  "/api/portal/security/current",
  "/api/portal/security/totp/enrollment",
  "/api/portal/security/totp/enrollment/confirm",
  "/api/portal/support-requests"
];

function hashRateLimitValue(value) {
  return createHash("sha256")
    .update(String(value || ""))
    .digest("hex")
    .slice(0, 24);
}

function trimYamlSuffix(value) {
  return String(value || "").replace(/\.ya?ml$/i, "");
}

function subscriptionCredentialRateLimitKey(req, fallbackKeyFn) {
  const fallbackKey = () => `ip:${hashRateLimitValue(
    fallbackKeyFn(req) || req.ip || req.socket?.remoteAddress || "unknown"
  )}`;
  let url;
  try {
    url = new URL(req.originalUrl || req.url || "", "http://127.0.0.1");
  } catch {
    return fallbackKey();
  }

  const artifactPrefix = "/sub/a/";
  if (url.pathname.startsWith(artifactPrefix)) {
    const [artifactSegment] = url.pathname.slice(artifactPrefix.length).split("/");
    const artifact = trimYamlSuffix(artifactSegment);
    if (artifact) {
      return `artifact:${hashRateLimitValue(artifact)}`;
    }
  }

  if (url.pathname === "/sub/clash.yaml") {
    const token = url.searchParams.get("token") || "";
    if (token) {
      return `token:${hashRateLimitValue(token)}`;
    }
  }

  return fallbackKey();
}

function matchesProtectedPortalCoinNamespace(pathname) {
  return (
    pathname === "/api/portal/catalog"
    || pathname.startsWith("/api/portal/catalog/")
    || pathname === "/api/portal/commerce"
    || pathname.startsWith("/api/portal/commerce/")
    || pathname === "/api/portal/coins/wallet"
    || pathname.startsWith("/api/portal/coins/wallet/")
  );
}

function decodeAsciiPercentLayer(value) {
  return value.replace(
    /%([0-7][0-9a-f])/gi,
    (_match, hex) => String.fromCharCode(Number.parseInt(hex, 16))
  );
}

function isProtectedPortalCoinNamespace(req) {
  const target = typeof req.originalUrl === "string"
    ? req.originalUrl
    : req.url;
  if (typeof target !== "string") return false;
  const queryIndex = target.indexOf("?");
  let candidate = queryIndex === -1 ? target : target.slice(0, queryIndex);
  for (let layer = 0; layer <= 3; layer += 1) {
    if (matchesProtectedPortalCoinNamespace(candidate.toLowerCase())) return true;
    if (layer === 3) break;
    const decoded = decodeAsciiPercentLayer(candidate);
    if (decoded === candidate) break;
    candidate = decoded;
  }
  return false;
}

function resemblesKnownPaymentCallback(pathname) {
  const withoutTrailingSlash = pathname.endsWith("/")
    ? pathname.slice(0, -1)
    : pathname;
  const normalized = withoutTrailingSlash.toLowerCase();
  return PAYMENT_CALLBACK_PATHS.includes(normalized);
}

function ownEnumerableDataValue(value, field) {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    if (
      !descriptor
      || !descriptor.enumerable
      || !("value" in descriptor)
    ) {
      return undefined;
    }
    return descriptor.value;
  } catch {
    return undefined;
  }
}

function hasCallableOwnSurface(value, fields) {
  if (!value || (typeof value !== "object" && typeof value !== "function")) {
    return false;
  }
  return fields.every(
    (field) => typeof ownEnumerableDataValue(value, field) === "function"
  );
}

function hasCallableSafeDescriptorChain(value, fields) {
  try {
    if (
      !value
      || (typeof value !== "object" && typeof value !== "function")
      || Array.isArray(value)
      || utilTypes.isProxy(value)
    ) {
      return false;
    }
    return fields.every((field) => {
      const seen = new Set();
      let current = value;
      for (let depth = 0; current !== null && depth < 32; depth += 1) {
        if (seen.has(current) || utilTypes.isProxy(current)) return false;
        seen.add(current);
        const descriptor = Object.getOwnPropertyDescriptor(current, field);
        if (descriptor) {
          return (
            "value" in descriptor
            && typeof descriptor.value === "function"
            && !utilTypes.isProxy(descriptor.value)
          );
        }
        current = Object.getPrototypeOf(current);
      }
      return false;
    });
  } catch {
    return false;
  }
}

function portalCoinCommerceRoutesEnabled(state) {
  const platform = state.platform;
  if (!platform || typeof platform !== "object") return false;
  if (
    ownEnumerableDataValue(platform, "coinsCommerceEnabled") !== true
    || ownEnumerableDataValue(platform, "userPortalRoutesEnabled") !== true
  ) {
    return false;
  }
  const store = ownEnumerableDataValue(platform, "coinCommerceStore");
  const auth = ownEnumerableDataValue(platform, "userPortalAuth");
  const coordinator = ownEnumerableDataValue(
    platform,
    "coinCommerceCoordinator"
  );
  return (
    hasCallableOwnSurface(store, [
      "listPublishedOffers",
      "getPublishedOffer",
      "createCheckoutQuote",
      "confirmOrder",
      "cancelOrder",
      "getOrder",
      "listOrders"
    ])
    && hasCallableSafeDescriptorChain(auth, ["requireSession"])
    && hasCallableOwnSurface(coordinator, ["start", "stop"])
  );
}

function portalCoinWalletRoutesEnabled(state) {
  const platform = state.platform;
  if (!platform || typeof platform !== "object") return false;
  if (
    ownEnumerableDataValue(platform, "coinsWalletEnabled") !== true
    || ownEnumerableDataValue(platform, "userPortalRoutesEnabled") !== true
  ) {
    return false;
  }
  const store = ownEnumerableDataValue(platform, "coinsWalletStore");
  const auth = ownEnumerableDataValue(platform, "userPortalAuth");
  return (
    hasCallableOwnSurface(store, [
      "getWalletProjection",
      "listLedgerEntries"
    ])
    && hasCallableSafeDescriptorChain(auth, ["requireSession"])
  );
}

function portalCoinRechargeRoutesEnabled(state) {
  const platform = state.platform;
  if (!platform || typeof platform !== "object") return false;
  if (
    ownEnumerableDataValue(platform, "coinRechargeEnabled") !== true
    || ownEnumerableDataValue(platform, "userPortalRoutesEnabled") !== true
  ) return false;
  const provider = ownEnumerableDataValue(platform, "paymentRechargeProvider");
  if (!["paypal_sandbox", "xsd", "chaojipay"].includes(provider)) return false;
  const coordinator = ownEnumerableDataValue(platform, "paymentRechargeCoordinator");
  const auth = ownEnumerableDataValue(platform, "userPortalAuth");
  return hasCallableOwnSurface(coordinator, [
    "acceptProviderCallback",
    "captureRechargeOrder",
    "createRechargeOrder",
    "getRechargeOrder",
    "listOffers",
    "listRechargeOrders",
  ]) && hasCallableSafeDescriptorChain(auth, ["requireSession"]);
}

function isThirdPartySubscriptionNamespace(req) {
  const pathname = req && typeof req.path === "string" ? req.path : "";
  return /^\/api\/admin\/third-party-subscriptions(?:\/|$)/i.test(pathname);
}

function isThirdPartyNodeListSave(req) {
  if (req.method !== "PUT") return false;
  // The system-owned source uses the same complete 256-label save contract.
  if (/^\/api\/admin\/third-party-subscriptions\/distribution\/owned\/?$/i.test(req.path)) return true;
  // Match Express' case-insensitive path segments and optional trailing slash,
  // but retain the handler's exact lowercase source-id validation.
  const match = /^\/api\/admin\/third-party-subscriptions\/sources\/([^/]+)\/nodes\/?$/i.exec(req.path);
  return Boolean(match && /^tpsrc_[0-9a-f]{32}$/.test(match[1]));
}

function thirdPartySubscriptionBodyParserStatus(error) {
  if (!error || (typeof error !== "object" && typeof error !== "function")) {
    return 0;
  }
  const type = error.type;
  if (type === "entity.too.large") return 413;
  if (
    type === "entity.parse.failed"
    || type === "entity.verify.failed"
    || type === "encoding.unsupported"
    || type === "charset.unsupported"
    || type === "request.aborted"
    || type === "request.size.invalid"
    || type === "stream.encoding.set"
  ) {
    return 400;
  }
  return 0;
}

function setThirdPartySubscriptionNoStore(req, res, next) {
  if (isThirdPartySubscriptionNamespace(req)) {
    res.set("Cache-Control", "no-store");
  }
  next();
}

function handleThirdPartySubscriptionBodyParserError(error, req, res, next) {
  const status = isThirdPartySubscriptionNamespace(req)
    ? thirdPartySubscriptionBodyParserStatus(error)
    : 0;
  if (status !== 400 && status !== 413) {
    next(error);
    return;
  }
  if (res.headersSent) {
    return;
  }
  res.set("Cache-Control", "no-store");
  res.status(status).json({
    error: status === 413 ? "input_too_large" : "invalid_input"
  });
}

export function createApp(state, options = {}) {
  const app = express();
  const adminPublicLoginEnabled = state.platform?.adminPublicLoginEnabled === true;
  validateAdminPublicLogin({
    enabled: adminPublicLoginEnabled,
    authEnabled: Boolean(state.platform?.adminAuthRoutesEnabled && state.platform?.adminAuth),
    origin: state.platform?.adminBrowserOrigin
  });
  app.use(["/api/admin", "/api/admin-auth"], createAdminBrowserBoundary({
    publicEnabled: adminPublicLoginEnabled, origin: state.platform?.adminBrowserOrigin
  }));
  // Subscription Worker takeover (2026-12-09): when enabled, BWH no
  // longer renders public /sub/* nor accepts Admin subscription /
  // third-party / distribution writes; the Worker/D1 is the single
  // writer and renderer (public traffic reaches it via relay +
  // nginx). Admin reads stay available for inspection. Default off
  // keeps every existing deployment byte-identical in behaviour.
  const subscriptionWorkerTakeover = options.subscriptionWorkerTakeoverEnabled
    ?? process.env.SUBSCRIPTION_WORKER_TAKEOVER_ENABLED === "true";
  if (subscriptionWorkerTakeover) {
    app.use((req, res, next) => {
      const path = req.path.toLowerCase();
      const isPublicSubscription = path === "/sub" || path.startsWith("/sub/")
        || path === "/api/subscription/status";
      const isAdminSubscriptionWrite = !["GET", "HEAD", "OPTIONS"].includes(req.method)
        && /^\/api\/admin\/(subscriptions|subscription-artifacts|third-party-subscriptions)(\/|$)/.test(path);
      if (isPublicSubscription || isAdminSubscriptionWrite) {
        res.set("Cache-Control", "no-store");
        res.status(410).json({ error: {
          code: "subscription_moved_to_worker",
          message: "subscription rendering and Admin writes moved to the Worker",
        } });
        return;
      }
      next();
    });
  }
  // These sensitive routes can be rejected before their handlers by cookie/CSRF
  // or JSON parsing middleware. Those failures retain their privacy headers.
  const isSubscriptionLinkMutation = req => [
    PORTAL_SUBSCRIPTION_LINK_RESET_PATH, PORTAL_CURRENT_RESOURCE_LINK_RESET_PATH, "/api/portal/access-requests/refresh"
  ].includes(req.path.toLowerCase().replace(/\/$/, ""));
  app.use((req, res, next) => {
    if (isSubscriptionLinkMutation(req)) {
      res.set("Cache-Control", "no-store");
      res.set("Referrer-Policy", "no-referrer");
    }
    next();
  });
  app.use("/api/admin/platform/user-monitor", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  const browserSessions = createPortalBrowserSessionTransport({
    auth: state.platform?.userPortalAuth,
    origin: options.portalBrowserOrigin ?? state.platform?.portalBrowserOrigin,
    allowInsecureLoopback: options.allowInsecureLoopbackPortalCookie === true,
  });
  // Must precede the early recharge/wallet/commerce routers. Provider callbacks
  // are outside /api/portal and retain their own authentication.
  app.use(browserSessions.middleware);
  if (state.platform?.portalReferralsEnabled === true) {
    app.use(createPortalReferralRouter({service:state.platform.portalReferrals,
      auth:state.platform.userPortalAuth,browserSessions,origin:state.platform.portalBrowserOrigin}));
  }
  app.use((req, res, next) => {
    const path = req.path.toLowerCase();
    const writeProxyEnv = options.portalWriteProxyEnv ?? process.env;
    const publicTouchProxied = writeProxyEnv.PORTAL_MONEY_WRITE_ENABLED === "true"
      && Boolean(writeProxyEnv.PORTAL_WRITE_RELAY_INGRESS_KEY);
    if (state.platform?.portalReferralsEnabled !== true
      && ((path.startsWith('/r/') && !publicTouchProxied) || path === '/api/portal/referral' || path.startsWith('/api/portal/referral/'))) {
      res.status(404).end(); return;
    }
    next();
  });
  const rechargeRoutesEnabled = portalCoinRechargeRoutesEnabled(state);
  if (rechargeRoutesEnabled) {
    app.use(createPortalCoinRechargeRouter({
      coordinator: ownEnumerableDataValue(state.platform, "paymentRechargeCoordinator"),
      auth: ownEnumerableDataValue(state.platform, "userPortalAuth"),
      paymentRechargeProvider: ownEnumerableDataValue(
        state.platform,
        "paymentRechargeProvider"
      ),
      nowFn: options.paymentNowFn,
      browserSessions,
    }));
  }
  app.use((req, res, next) => {
    const pathname = (req.originalUrl || req.url || "").split("?", 1)[0];
    if (
      resemblesKnownPaymentCallback(pathname)
      || (
        !rechargeRoutesEnabled
        && (
          pathname === "/api/portal/coins/recharge"
          || pathname.startsWith("/api/portal/coins/recharge/")
        )
      )
    ) {
      res.status(404).end();
      return;
    }
    next();
  });
  if (portalCoinCommerceRoutesEnabled(state)) {
    app.use(portalCoinCommerceRoutes(state, {
      nowFn: options.rateLimitNowFn,
      browserSessions,
    }));
  }
  if (portalCoinWalletRoutesEnabled(state)) {
    app.use(createPortalCoinWalletRouter({
      store: ownEnumerableDataValue(state.platform, "coinsWalletStore"),
      auth: ownEnumerableDataValue(state.platform, "userPortalAuth"),
      browserSessions,
    }));
  }
  const protectedPortalCoinConsoleAuth = createAuthMiddleware({
    token: state.consoleToken,
    publicPaths: [],
    publicPathPrefixes: []
  });
  app.use((req, res, next) => {
    if (isProtectedPortalCoinNamespace(req)) {
      protectedPortalCoinConsoleAuth(req, res, next);
      return;
    }
    next();
  });
  // Parser runs before the third-party router; keep failures fixed and uncached.
  app.use(setThirdPartySubscriptionNoStore);
  const defaultJsonParser = express.json();
  // A full list of 256 names, each 128 UTF-16 units, can exceed 100KiB
  // (including JSON Unicode escapes). All other routes retain the old limit.
  const nodeListJsonParser = express.json({ limit: "256kb" });
  app.use((req, res, next) => {
    const parser = isThirdPartyNodeListSave(req) ? nodeListJsonParser : defaultJsonParser;
    parser(req, res, next);
  });
  app.use(handleThirdPartySubscriptionBodyParserError);
  app.use(handleAdminBodyParserError);
  app.use((error, req, res, next) => {
    if (!isSubscriptionLinkMutation(req)) return next(error);
    // Do not return parser errors (which may contain submitted credentials or
    // server paths) through Express' default development error renderer.
    const status = error?.type === "entity.too.large" ? 413
      : ["entity.parse.failed", "request.size.invalid", "request.aborted",
        "encoding.unsupported", "charset.unsupported"].includes(error?.type) ? 400 : 500;
    res.status(status).json({ error: status === 500 ? "internal_error" : "validation_error" });
  });
  // Repeat credential-conflict checking now that legacy request bodies exist.
  app.use(browserSessions.middleware);

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, ts: Date.now(), authRequired: true });
  });
  app.use(express.static(join(state.rootDir, "public")));
  const security = state.security || {};
  const userPortalRoutesEnabled = Boolean(
    state.platform?.userPortalRoutesEnabled
    && (
      state.platform?.userPortalAuth
      || state.platform?.portalAccessRequests
      || state.platform?.portalRegistrations
      || state.platform?.portalRegistrationEmailVerifications
      || state.platform?.portalSupportRequests
    )
  );
  const dataPlaneAgentRoutesEnabled = Boolean(
    state.platform?.dataPlaneAgentRoutesEnabled
    && state.platform?.dataPlaneAgentService
  );
  const adminAuthRoutesEnabled = Boolean(
    state.platform?.adminAuthRoutesEnabled
    && state.platform?.adminAuth
  );
  const authPublicPaths = [
    ...PUBLIC_PATHS,
    ...(userPortalRoutesEnabled ? USER_PORTAL_PUBLIC_PATHS : []),
    ...(adminAuthRoutesEnabled ? ADMIN_AUTH_PUBLIC_PATHS : []),
    ...(
      adminAuthRoutesEnabled
      && state.platform?.adminAuthorizationEnabled === true
        ? ADMIN_CAPABILITY_PROTECTED_PATHS
        : []
    )
  ];
  const clientIpResolver = options.clientIpResolver || ((req) => resolveClientIp(req, {
    trustedProxyCidrs: security.trustedProxyCidrs
  }));
  if (!adminPublicLoginEnabled) {
    app.use("/api/admin", createAdminAllowlistMiddleware({
      allowedCidrs: security.adminAllowedCidrs,
      resolveClientIpFn: clientIpResolver
    }));
  }
  if (adminAuthRoutesEnabled) {
    if (!adminPublicLoginEnabled) {
      app.use("/api/admin-auth", createAdminAllowlistMiddleware({
        allowedCidrs: security.adminAllowedCidrs,
        resolveClientIpFn: clientIpResolver
      }));
    }
    app.use(adminAuthRoutes(state, { resolveClientIpFn: clientIpResolver }));
    app.use("/api/admin", createAdminSessionGatewayMiddleware({
      adminAuth: state.platform.adminAuth,
      consoleToken: state.consoleToken,
      role: state.platform.adminRole || "admin"
    }));
  }
  if (dataPlaneAgentRoutesEnabled) {
    app.use(dataPlaneAgentRoutes(state, {
      resolveClientIpFn: clientIpResolver
    }));
  }
  // Identity sync-cut BFF read proxy: mounted only when the relay
  // ingress key is configured (switch-time server env). Unconfigured =
  // routes absent, existing behavior unchanged. The handler enforces
  // its own Bearer + GET whitelist; Worker verifies the Cognito token.
  const portalReadProxyEnv = options.portalReadProxyEnv ?? process.env;
  if (portalReadProxyEnv.PORTAL_READ_RELAY_INGRESS_KEY) {
    const portalReadProxy = createPortalReadProxyHandler({
      env: portalReadProxyEnv,
      fetchImpl: options.portalReadProxyFetch,
    });
    app.use((req, res, next) => {
      if (isPortalReadProxyPath(req.path)) {
        void portalReadProxy(req, res);
        return;
      }
      next();
    });
  }
  // Money-batch BFF write proxy: mounted only when explicitly
  // enabled with its relay ingress key. Unconfigured = routes
  // absent and flag-on writes fail closed in the client; there is
  // no BWH fallback and no dual write. The Support Center write
  // relay rides the same proxy behind its own flag
  // PORTAL_SUPPORT_WRITE_ENABLED (independent of the money flag):
  // the proxy handler gates each kind on its own flag.
  const portalWriteProxyEnv = options.portalWriteProxyEnv ?? process.env;
  if ((portalWriteProxyEnv.PORTAL_MONEY_WRITE_ENABLED === "true"
      || portalWriteProxyEnv.PORTAL_SUPPORT_WRITE_ENABLED === "true")
      && portalWriteProxyEnv.PORTAL_WRITE_RELAY_INGRESS_KEY) {
    const portalWriteProxy = createPortalWriteProxyHandler({
      env: portalWriteProxyEnv,
      fetchImpl: options.portalWriteProxyFetch,
      resolveClientIpFn: clientIpResolver,
    });
    app.use((req, res, next) => {
      if (isPortalWriteProxyPath(req.path)) {
        void portalWriteProxy(req, res);
        return;
      }
      next();
    });
  }
  app.use(createAuthMiddleware({
    token: state.consoleToken,
    publicPaths: authPublicPaths,
    publicPathPrefixes: PUBLIC_PATH_PREFIXES
  }));
  app.use(publicLeadRoutes(state));
  if (userPortalRoutesEnabled) {
    app.use(userPortalRoutes(state, { browserSessions, resolveClientIpFn: clientIpResolver }));
  }
  app.get("/api/status", statusRoutes(state));
  if (localProxyControlRoutesEnabled(state)) {
    app.use(localProxyControlRoutes(state));
  }
  app.use(systemProxyRoutes(state));
  app.use(networkRoutes(state));
  if (state.subscriptions?.core || state.subscriptions?.service) {
    app.use(adminSubscriptionRoutes(state));
  }
  if (
    state.platform?.leadQueue
    || state.platform?.accountShell
    || state.platform?.accessShell
    || state.platform?.portalAccessRequests
    || state.platform?.controlStore
    || state.platform?.edgeUsageAccounting
    || state.platform?.trafficCollectorStatusStore
    || state.platform?.dataPlaneHandoffQueue
    || state.platform?.partnerAttributionStore
    || state.platform?.partnerAttributionEventLedger
    || state.platform?.partnerSettlementCandidateEngine
  ) {
    app.use(adminPlatformRoutes(state));
  }
  app.use(adminUserMonitorRoutes(state));
  app.use(adminUserCommerceRoutes(state));
  if (state.platform?.adminAuthorizationEnabled === true) {
    app.use(adminOrderStatusSummaryRoutes(state));
    app.use(adminRechargeConfirmationGrossRoutes(state));
    app.use(adminD1FreezeRoutes(state));
    app.use(adminD1FreezeLocalRoutes(state));
    app.use(adminC1FreezeLocalRoutes(state));
  }
  app.use(adminSubscriptionDistributionRoutes(state));
  app.use(adminThirdPartySubscriptionRoutes(state));
  app.use("/sub", createRateLimitMiddleware({
    windowMs: security.subRateLimit?.windowMs,
    max: security.subRateLimit?.max,
    nowFn: options.rateLimitNowFn,
    keyFn: clientIpResolver
  }));
  if (security.subCredentialRateLimit) {
    app.use("/sub", createRateLimitMiddleware({
      windowMs: security.subCredentialRateLimit.windowMs,
      max: security.subCredentialRateLimit.max,
      nowFn: options.rateLimitNowFn,
      keyFn: (req) => subscriptionCredentialRateLimitKey(req, clientIpResolver)
    }));
  }
  app.use(subscriptionRoutes(state, {
    d1UsageRead: options.d1SubscriptionUsageRead === true,
    resolveClientIpFn: clientIpResolver
  }));
  app.use(diagnosticsRoutes(state));

  return app;
}
