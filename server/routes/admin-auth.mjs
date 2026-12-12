import { isIP } from "node:net";
import { Router } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { normalizeRateLimitSourceIp, resolveClientIp } from "../services/ip-address.mjs";
import { createAdminPrincipal } from "../services/platform/admin-auth.mjs";
import { verifyAdminCognitoBearer } from "../services/platform/admin-cognito-verifier.mjs";

const ADMIN_AUTH_ATTEMPT_WINDOW_MS = 60_000;
const ADMIN_AUTH_ATTEMPT_MAX = 10;
const ADMIN_AUTH_IPV6_SUBNET = 56;
const ADMIN_AUTH_SOURCE_IP = Symbol("adminAuthSourceIp");

function sendAdminAuthError(res, error) {
  if (error.code === "invalid_admin_login") {
    res.status(401).json({ error: "invalid_admin_login" });
    return;
  }
  if (error.code === "invalid_totp") {
    res.status(401).json({ error: "invalid_totp" });
    return;
  }
  if (error.code === "admin_operator_already_configured") {
    res.status(409).json({ error: "admin_operator_already_configured" });
    return;
  }
  if (error.code === "validation_error") {
    res.status(400).json({ error: "validation_error" });
    return;
  }
  res.status(500).json({ error: "internal_error" });
}

function sourceIpSafeRef(req) {
  return `ip:${req[ADMIN_AUTH_SOURCE_IP]}`;
}

export const ADMIN_AUTH_PUBLIC_PATHS = [
  "/api/admin-auth/session",
  "/api/admin-auth/bootstrap/start",
  "/api/admin-auth/totp/enrollment/confirm",
  "/api/admin-auth/login",
  "/api/admin-auth/totp/verify",
  "/api/admin-auth/logout"
];

export function adminAuthRoutes(state, options = {}) {
  const router = Router();
  const auth = options.adminAuth || state.platform?.adminAuth;
  const resolveClientIpFn = options.resolveClientIpFn || resolveClientIp;
  const requireSourceIp = (req, res, next) => {
    let sourceIp;
    try {
      sourceIp = normalizeRateLimitSourceIp(resolveClientIpFn(req));
    } catch {
      sourceIp = "";
    }
    if (!isIP(sourceIp)) {
      res.status(403).json({ error: "forbidden" });
      return;
    }
    req[ADMIN_AUTH_SOURCE_IP] = sourceIp;
    next();
  };
  const requirePrivateSetup = (_req, res, next) => {
    if (state.platform?.adminPublicLoginEnabled === true) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    next();
  };
  const createAttemptRateLimit = () => rateLimit({
    windowMs: ADMIN_AUTH_ATTEMPT_WINDOW_MS,
    limit: ADMIN_AUTH_ATTEMPT_MAX,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    // Only the validated application resolver establishes the source address.
    // Express trust-proxy settings and untrusted XFF never select this key.
    keyGenerator: (req) => ipKeyGenerator(req[ADMIN_AUTH_SOURCE_IP], ADMIN_AUTH_IPV6_SUBNET),
    message: { error: "Too Many Requests" }
  });
  const loginAttemptRateLimit = createAttemptRateLimit();
  const totpAttemptRateLimit = createAttemptRateLimit();
  const bootstrapAttemptRateLimit = createAttemptRateLimit();
  const enrollmentAttemptRateLimit = createAttemptRateLimit();
  const sessionProbeRateLimit = createAttemptRateLimit();

  // Admin login is AWS Cognito (SRP + forced TOTP in the browser);
  // the session probe only verifies the presented Admin access token.
  // The legacy BWH password/TOTP login endpoints below are closed.
  router.get("/api/admin-auth/session", requireSourceIp, sessionProbeRateLimit, async (req, res) => {
    const session = await verifyAdminCognitoBearer(req.get("authorization"), {
      env: options.adminCognitoEnv ?? process.env,
      fetchImpl: options.adminCognitoFetch,
    });
    if (session) {
      res.json({ authenticated: true, session });
      return;
    }
    // No new BWH cookie sessions can be minted (login endpoints are
    // closed); a pre-cutover cookie is reported until it expires.
    try {
      const status = auth.sessionStatus({ cookieHeader: req.get("cookie") });
      if (status?.authenticated === true) {
        res.json(status);
        return;
      }
    } catch { /* fall through to unauthenticated */ }
    res.json({ authenticated: false, mode: "cognito" });
  });

  router.post("/api/admin-auth/bootstrap/start", requirePrivateSetup, requireSourceIp, bootstrapAttemptRateLimit, async (req, res) => {
    try {
      res.status(201).json(await auth.startBootstrap({
        bootstrapToken: req.body?.bootstrapToken
      }));
    } catch (error) {
      sendAdminAuthError(res, error);
    }
  });

  router.post("/api/admin-auth/totp/enrollment/confirm", requirePrivateSetup, requireSourceIp, enrollmentAttemptRateLimit, async (req, res) => {
    try {
      const result = await auth.confirmTotpEnrollment({
        enrollmentRef: req.body?.enrollmentRef,
        code: req.body?.code,
        sourceIpSafeRef: sourceIpSafeRef(req)
      });
      res.set("Set-Cookie", result.sessionCookie);
      res.json({ session: result.session });
    } catch (error) {
      sendAdminAuthError(res, error);
    }
  });

  router.post("/api/admin-auth/login", (_req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  router.post("/api/admin-auth/totp/verify", (_req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  router.post("/api/admin-auth/logout", (req, res) => {
    try {
      const result = auth.logout({ cookieHeader: req.get("cookie") });
      res.set("Set-Cookie", result.clearCookie);
      res.json({ loggedOut: true });
    } catch (error) {
      sendAdminAuthError(res, error);
    }
  });

  return router;
}

export function createAdminSessionGatewayMiddleware({
  adminAuth, consoleToken, role = "admin", adminCognitoEnv, adminCognitoFetch,
}) {
  return async (req, _res, next) => {
    const authorization = req.get("authorization");
    delete req.headers.authorization;
    // Cognito Admin Bearer is the login path. A pre-cutover BWH
    // cookie session is still recognized until it expires, but no
    // new cookie session can be minted: the BWH login endpoints are
    // closed (404) above.
    const cognitoSession = await verifyAdminCognitoBearer(authorization, {
      env: adminCognitoEnv ?? process.env,
      fetchImpl: adminCognitoFetch,
    });
    const session = cognitoSession
      ?? adminAuth?.authenticateCookie({ cookieHeader: req.get("cookie") });
    if (session) {
      // The Cognito subject allowlist names the administrator(s);
      // a verified Admin-pool token is a super_admin principal.
      req.adminPrincipal = createAdminPrincipal({
        session,
        role: cognitoSession ? "super_admin" : role,
      });
      // Support Center relay (B-05): the Worker re-verifies the
      // original Cognito Admin Bearer against the Admin pool and the
      // cognito-admin binding, so the support relay must forward that
      // token — never the console token substituted below. Keep the
      // verified original on the request for that one consumer only;
      // it is never logged or returned, and a cookie-only session
      // leaves it unset so the relay fails closed.
      if (cognitoSession) req.adminCognitoAuthorization = authorization;
      req.headers.authorization = `Bearer ${consoleToken}`;
    }
    next();
  };
}
