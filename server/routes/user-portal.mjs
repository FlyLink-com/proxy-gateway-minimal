import { readReferralCookie } from './portal-referral.mjs';
import { Router } from "express";
import { isIP } from "node:net";
import { types as utilTypes } from "node:util";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { normalizeRateLimitSourceIp, resolveClientIp } from "../services/ip-address.mjs";
import { createPortalBrowserSessionTransport } from "../services/platform/portal-browser-session-transport.mjs";
import { snapshotPortalCurrentResourceService } from "../services/platform/portal-current-resource.mjs";
import {
  snapshotWalletFirstCurrentResourceProjection
} from "../services/platform/wallet-first-current-resource-projection.mjs";
import {
  snapshotWalletFirstCurrentResourceSetupDelivery
} from "../services/platform/wallet-first-current-resource-setup-delivery.mjs";

// B2-b P2: attempt limiting for the authority session entry. Thresholds reuse
// the established admin-auth values (ADMIN_AUTH_ATTEMPT_* in
// server/routes/admin-auth.mjs) — the admin-auth established values, not
// numbers invented for this route.
const PORTAL_AUTHORITY_ATTEMPT_WINDOW_MS = 60_000;
const PORTAL_AUTHORITY_ATTEMPT_MAX = 10;
const PORTAL_AUTHORITY_IPV6_SUBNET = 56;
const PORTAL_AUTHORITY_SOURCE_IP = Symbol("portalAuthoritySourceIp");

function sendPortalError(res, error) {
  if (["subscription_link_reset_conflict", "subscription_link_reset_state_changed"].includes(error.code)) {
    res.status(409).json({ error: error.code });
    return;
  }
  if (["subscription_link_reset_unavailable", "subscription_link_reset_reconciliation_required"].includes(error.code)) {
    res.status(503).json({ error: error.code });
    return;
  }
  if (error.code === "subscription_link_reset_rate_limited") {
    if (Number.isSafeInteger(error.retryAfterSeconds) && error.retryAfterSeconds >= 1 && error.retryAfterSeconds <= 86400) {
      res.set("Retry-After", String(error.retryAfterSeconds));
    }
    res.status(429).json({ error: error.code });
    return;
  }
  if (error.code === "portal_current_resource_unavailable" || error.code === "portal_current_resource_reconciliation_required") {
    res.status(error.code === "portal_current_resource_unavailable" ? 503 : 409).json({ error: error.code });
    return;
  }
  if (["portal_browser_request_invalid", "portal_browser_unavailable"].includes(error.code)) {
    res.status(error.status || 503).json({ error: error.code });
    return;
  }
  if (error.code === "human_verification_failed") {
    res.status(400).json({ error: "human_verification_failed" });
    return;
  }
  if (error.code === "email_verification_required") {
    res.status(400).json({ error: "email_verification_required" });
    return;
  }
  if (error.code === "email_verification_failed") {
    res.status(400).json({ error: "email_verification_failed" });
    return;
  }
  if (error.code === "email_verification_unavailable") {
    res.status(503).json({ error: "email_verification_unavailable" });
    return;
  }
  if (error.code === "identity_authority_unavailable") {
    res.status(503).json({ error: "identity_authority_unavailable" });
    return;
  }
  if (error.code === "email_verification_rate_limited") {
    res.status(429).json({ error: "email_verification_rate_limited" });
    return;
  }
  if (error.code === "registration_disabled") {
    res.status(403).json({ error: "registration_disabled" });
    return;
  }
  if (error.code === "registration_rate_limited") {
    res.status(429).json({ error: "registration_rate_limited" });
    return;
  }
  if (error.code === "subscription_refresh_rate_limited") {
    res.status(429).json({ error: "subscription_refresh_rate_limited" });
    return;
  }
  if (error.code === "legal_agreement_required") {
    res.status(400).json({ error: "legal_agreement_required" });
    return;
  }
  if (error.code === "account_already_exists") {
    res.status(409).json({ error: "account_already_exists" });
    return;
  }
  if (error.code === "wallet_first_deferred_required") {
    res.status(409).json({ error: "wallet_first_deferred_required" });
    return;
  }
  if (error.code === "wallet_first_access_request_unavailable") {
    res.status(503).json({ error: "wallet_first_access_request_unavailable" });
    return;
  }
  if (error.code === "wallet_first_current_resource_unavailable") {
    res.status(503).json({ error: "wallet_first_current_resource_unavailable" });
    return;
  }
  if (error.code === "wallet_first_setup_delivery_unavailable") {
    res.status(503).json({ error: "wallet_first_setup_delivery_unavailable" });
    return;
  }
  if (error.code === "wallet_first_setup_delivery_reconciliation_required") {
    res.status(409).json({ error: "wallet_first_setup_delivery_reconciliation_required" });
    return;
  }
  if (error.code === "invalid_session") {
    res.status(401).json({ error: "invalid_session" });
    return;
  }
  if (error.code === "invalid_login") {
    res.status(401).json({ error: "invalid_login" });
    return;
  }
  if (error.code === "validation_error") {
    res.status(400).json({ error: "validation_error" });
    return;
  }
  if (error.code === "ads_consent_invalid") {
    // Preserve the established Portal response contract rather than
    // returning an internal consent-store validation code to clients.
    res.status(400).json({ error: "validation_error" });
    return;
  }
  if (error.code === "ads_consent_unavailable") {
    res.status(503).json({ error: "ads_consent_unavailable" });
    return;
  }
  if (error.code === "not_found") {
    res.status(404).json({ error: "not_found" });
    return;
  }
  res.status(500).json({ error: "internal_error" });
}

// Attempt limits for the Portal authorization routes, copied from the
// established Admin values in server/routes/admin-auth.mjs (60_000 ms window,
// 10 attempts, IPv6 /56). The numbers are owned by the Issue #854 owner
// decision; do not tune them here.
const PORTAL_AUTH_ATTEMPT_WINDOW_MS = 60_000;
const PORTAL_AUTH_ATTEMPT_MAX = 10;
const PORTAL_AUTH_IPV6_SUBNET = 56;
const PORTAL_AUTH_SOURCE_IP = Symbol("portalAuthSourceIp");

// Source-IP canonicalization for the limiters uses the shared helper
// normalizeRateLimitSourceIp (server/services/ip-address.mjs); its logic is
// identical to the local copy #885 carried here, so the copy is removed and
// both the Portal and authority limiters share one helper.
export function userPortalRoutes(state, options = {}) {
  const router = Router();
  const auth = options.userPortalAuth || state.platform?.userPortalAuth;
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
    req[PORTAL_AUTH_SOURCE_IP] = sourceIp;
    req[PORTAL_AUTHORITY_SOURCE_IP] = sourceIp;
    next();
  };
  const createAttemptRateLimit = () => rateLimit({
    windowMs: PORTAL_AUTH_ATTEMPT_WINDOW_MS,
    limit: PORTAL_AUTH_ATTEMPT_MAX,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    // Only the validated application resolver establishes the source address.
    // Express trust-proxy settings and untrusted XFF never select this key.
    keyGenerator: (req) => ipKeyGenerator(req[PORTAL_AUTH_SOURCE_IP], PORTAL_AUTH_IPV6_SUBNET),
    message: { error: "Too Many Requests" }
  });
  const secondFactorAttemptRateLimit = createAttemptRateLimit();
  const totpEnrollmentAttemptRateLimit = createAttemptRateLimit();
  const totpEnrollmentConfirmAttemptRateLimit = createAttemptRateLimit();
  const entryEnrollAttemptRateLimit = createAttemptRateLimit();
  const sessionAttemptRateLimit = createAttemptRateLimit();
  const adsConsentStore = options.adsConsentStore || state.platform?.adsConsentStore;
  const browserSessions = options.browserSessions || createPortalBrowserSessionTransport({auth});
  router.use(browserSessions.middleware);
  const accessRequests = options.portalAccessRequests || state.platform?.portalAccessRequests;
  const registrations = options.portalRegistrations || state.platform?.portalRegistrations;
  const portalRegistrationDisabled = options.portalRegistrationDisabled
    ?? (state.platform?.portalRegistrationDisabled === true);
  const registrationEmailVerifications = options.portalRegistrationEmailVerifications
    || state.platform?.portalRegistrationEmailVerifications;
  const supportRequests = options.portalSupportRequests || state.platform?.portalSupportRequests;
  const humanChallenges = options.portalHumanChallenges || state.platform?.portalHumanChallenges;
  const currentResourceProjection = options.walletFirstCurrentResourceProjection
    || state.platform?.walletFirstCurrentResourceProjection;
  const currentResourceSetupDelivery = options.walletFirstCurrentResourceSetupDelivery
    || state.platform?.walletFirstCurrentResourceSetupDelivery;
  const currentResourceService = options.portalCurrentResourceService || state.platform?.portalCurrentResourceService;
  const createAuthorityAttemptRateLimit = () => rateLimit({
    windowMs: PORTAL_AUTHORITY_ATTEMPT_WINDOW_MS,
    limit: PORTAL_AUTHORITY_ATTEMPT_MAX,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    // Only the validated application resolver establishes the source address.
    // Express trust-proxy settings and untrusted XFF never select this key.
    keyGenerator: (req) => ipKeyGenerator(req[PORTAL_AUTHORITY_SOURCE_IP], PORTAL_AUTHORITY_IPV6_SUBNET),
    message: { error: "Too Many Requests" }
  });
  const authorityAttemptRateLimit = createAuthorityAttemptRateLimit();
  const resourceReader = () => currentResourceService
    ? snapshotPortalCurrentResourceService(currentResourceService)
    : snapshotWalletFirstCurrentResourceProjection(currentResourceProjection);
  const resourceDelivery = () => currentResourceService
    ? snapshotPortalCurrentResourceService(currentResourceService)
    : snapshotWalletFirstCurrentResourceSetupDelivery(currentResourceSetupDelivery);

  function requestContext(req) {
    return {
      sourceIp: req.ip,
      userAgent: req.get("user-agent") || ""
    };
  }

  function requireAuthService() {
    if (!auth) {
      const error = new Error("user portal auth service is not configured");
      error.code = "validation_error";
      throw error;
    }
  }

  function verifyHumanChallenge(req, scope = "portal_login", options = {}) {
    if (!humanChallenges) {
      if (options.required) {
        const error = new Error("portal human challenge service is not configured");
        error.code = "validation_error";
        throw error;
      }
      return;
    }
    const humanVerification = req.body?.humanVerification ?? {};
    humanChallenges.verifyChallenge({
      challengeRef: humanVerification.challengeRef ?? humanVerification.challengeId,
      answer: humanVerification.answer ?? humanVerification.challengeAnswer,
      scope,
      requestContext: requestContext(req)
    });
  }

  function portalSessionRef(req) {
    const browser = browserSessions?.session(req);
    if (browser) return browser.sessionRef;
    return req.get("x-portal-session") || req.body?.sessionRef || req.query?.sessionRef;
  }

  function requirePortalSession(req) {
    requireAuthService();
    const browser = browserSessions?.session(req);
    if (browser) return browser;
    if (typeof auth.requireSession !== "function") {
      const error = new Error("portal session service is not configured");
      error.code = "validation_error";
      throw error;
    }
    return auth.requireSession({ sessionRef: portalSessionRef(req) });
  }

  function requirePortalHeaderSession(req) {
    requireAuthService();
    const browser = browserSessions?.session(req);
    if (browser) return browser;
    if (typeof auth.requireSession !== "function") {
      const error = new Error("portal session service is not configured");
      error.code = "validation_error";
      throw error;
    }
    return auth.requireSession({ sessionRef: req.get("x-portal-session") });
  }

  function requireNoQuery(req) {
    const requestUrl = String(req.originalUrl || req.url || "");
    if (requestUrl.includes("?")) {
      const error = new Error("current resource route does not accept query parameters");
      error.code = "validation_error";
      throw error;
    }
  }

  function requireExactBody(req, fields) {
    try {
      const body = req.body;
      if (
        !body
        || typeof body !== "object"
        || Array.isArray(body)
        || utilTypes.isProxy(body)
        || Object.getPrototypeOf(body) !== Object.prototype
      ) {
        throw new Error("invalid request body");
      }
      const expected = new Set(fields);
      const keys = Reflect.ownKeys(body);
      if (keys.length !== fields.length) throw new Error("invalid request body");
      const snapshot = {};
      for (const key of keys) {
        if (typeof key !== "string" || !expected.has(key)) {
          throw new Error("invalid request body");
        }
        const descriptor = Object.getOwnPropertyDescriptor(body, key);
        if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
          throw new Error("invalid request body");
        }
        snapshot[key] = descriptor.value;
      }
      for (const field of fields) {
        if (!Object.hasOwn(snapshot, field)) throw new Error("invalid request body");
      }
      return snapshot;
    } catch {
      const error = new Error("setup delivery body must be exact");
      error.code = "validation_error";
      throw error;
    }
  }

  function setSetupDeliveryResponseHeaders(res) {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
  }

  function sessionScopedBody(req) {
    const session = requirePortalSession(req);
    return {
      ...(req.body ?? {}),
      portalUserRef: session.accountId
    };
  }

  // Like requirePortalSession, but returns null instead of throwing when
  // no portal session can be resolved. Only for routes that do not
  // require a session (see POST /api/portal/support-requests below).
  // Only session-resolution failures (invalid_session) degrade to
  // anonymous; configuration and programming errors (e.g. validation_error
  // when the auth service is not configured) still throw, so a missing
  // auth service is never silently treated as an anonymous submission.
  function optionalPortalSession(req) {
    try {
      return requirePortalSession(req);
    } catch (error) {
      if (error?.code === "invalid_session") return null;
      throw error;
    }
  }

  router.get("/api/portal/browser-session", (req, res) => {
    try {
      if (!browserSessions) { res.status(503).json({error:"portal_browser_unavailable"}); return; }
      browserSessions.bootstrap(req, res);
    } catch (error) { sendPortalError(res, error); }
  });
  router.post("/api/portal/browser-session/logout", (req, res) => {
    try {
      if (!browserSessions) { res.status(503).json({error:"portal_browser_unavailable"}); return; }
      browserSessions.logout(req, res);
    } catch (error) { sendPortalError(res, error); }
  });

  function completedSession(req, res, session, rememberMe = false) {
    return browserSessions ? browserSessions.completeLogin(req, res, session, rememberMe) : session;
  }

  router.post("/api/portal/human-challenges", (req, res) => {
    try {
      if (!humanChallenges) {
        const error = new Error("portal human challenge service is not configured");
        error.code = "validation_error";
        throw error;
      }
      const issued = humanChallenges.issueChallenge({
        scope: req.body?.scope,
        requestContext: requestContext(req)
      });
      res.status(201).json({ challenge: issued.challenge });
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.post("/api/portal/password/session", (req, res) => {
    try {
      requireAuthService();
      verifyHumanChallenge(req, "portal_login", { required: true });
      const result = auth.verifyPasswordAndMaybeChallenge({
        accountId: req.body?.accountId,
        plainPassword: req.body?.plainPassword ?? req.body?.password,
        rememberMe: req.body?.rememberMe ?? false,
        requestContext: requestContext(req)
      });
      if (result.session) {
        res.json({ session: completedSession(req, res, result.session, result.rememberMe === true) });
        return;
      }
      if (result.result?.status === "second_factor_required") {
        res.status(202).json({ challenge: result.result });
        return;
      }
      res.json(result);
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  // B2-b (path A, B-A2): authority-first login. Accepts an authority
  // Access Token only — never a plain password. Additive and config-gated:
  // without an authority verifier the service answers
  // identity_authority_unavailable (503); the password entry above is
  // untouched until the Q4 transition decision. The full Authorization
  // Code + PKCE browser flow (redirect/callback) is a separate step that
  // needs a tenant; this route accepts a token the caller already holds.
  // Attempt-limited like the admin-auth login entries (P2, CodeQL #100):
  // every call does RS256 verification, so the entry is throttled per
  // verified source IP before any token work happens.
  router.post("/api/portal/authority/session", requireSourceIp, authorityAttemptRateLimit, async (req, res) => {
    try {
      requireAuthService();
      verifyHumanChallenge(req, "portal_login", { required: true });
      if (typeof auth.verifyAuthorityLoginAndMaybeChallenge !== "function") {
        const error = new Error("identity authority login is not configured");
        error.code = "validation_error";
        throw error;
      }
      const result = await auth.verifyAuthorityLoginAndMaybeChallenge({
        accessToken: req.body?.accessToken,
        rememberMe: req.body?.rememberMe ?? false,
        requestContext: requestContext(req)
      });
      if (result.session) {
        res.json({ session: completedSession(req, res, result.session, result.rememberMe === true) });
        return;
      }
      if (result.result?.status === "second_factor_required") {
        res.status(202).json({ challenge: result.result });
        return;
      }
      res.json(result);
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.post("/api/portal/password/second-factor", requireSourceIp, secondFactorAttemptRateLimit, async (req, res) => {
    try {
      requireAuthService();
      const factor = req.body?.factor === "authenticator" ? "totp" : req.body?.factor;
      const result = await auth.completeSecondFactor({
        challengeRef: req.body?.challengeRef,
        factor,
        code: req.body?.code ?? req.body?.totpCode,
        passkeyProof: req.body?.passkeyProof
      });
      res.json({ session: completedSession(req, res, result.session, result.rememberMe === true) });
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.get("/api/portal/ads-consent", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    try {
      const session = requirePortalSession(req);
      requireNoQuery(req);
      if (!adsConsentStore || typeof adsConsentStore.getConsent !== "function") {
        res.status(503).json({ error: "ads_consent_unavailable" });
        return;
      }
      res.json({
        consent: adsConsentStore.getConsent({ accountRef: session.accountId })
      });
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.post("/api/portal/ads-consent", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    try {
      const session = requirePortalSession(req);
      requireNoQuery(req);
      const body = requireExactBody(req, ["adUserData"]);
      if (typeof body.adUserData !== "boolean") {
        const error = new Error("adUserData must be a boolean");
        error.code = "ads_consent_invalid";
        throw error;
      }
      if (!adsConsentStore || typeof adsConsentStore.recordConsent !== "function") {
        res.status(503).json({ error: "ads_consent_unavailable" });
        return;
      }
      const consent = adsConsentStore.recordConsent({
        accountRef: session.accountId,
        adUserData: body.adUserData
      });
      if (!consent) {
        res.status(503).json({ error: "ads_consent_unavailable" });
        return;
      }
      res.json({ consent });
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.get("/api/portal/security/current", (req, res) => {
    try {
      requireAuthService();
      res.json(auth.getSecurityState({
        sessionRef: requirePortalSession(req).sessionRef
      }));
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.post("/api/portal/security/totp/enrollment", requireSourceIp, totpEnrollmentAttemptRateLimit, async (req, res) => {
    try {
      requireAuthService();
      res.status(201).json(await auth.startTotpEnrollment({
        sessionRef: requirePortalSession(req).sessionRef
      }));
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.post("/api/portal/security/totp/enrollment/confirm", requireSourceIp, totpEnrollmentConfirmAttemptRateLimit, async (req, res) => {
    try {
      requireAuthService();
      res.json(await auth.confirmTotpEnrollment({
        sessionRef: requirePortalSession(req).sessionRef,
        enrollmentRef: req.body?.enrollmentRef,
        code: req.body?.code
      }));
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.post("/api/portal/entry/enroll", requireSourceIp, entryEnrollAttemptRateLimit, async (req, res) => {
    try {
      requireAuthService();
      verifyHumanChallenge(req);
      const enrollment = await auth.enrollTotpCredential({
        entryToken: req.body?.entryToken,
        encryptedTotpSecret: req.body?.encryptedTotpSecret
      });
      res.json({ enrollment: enrollment.summary });
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.post("/api/portal/registration/email-verification", async (req, res) => {
    try {
      if (portalRegistrationDisabled) {
        const error = new Error("registration is disabled");
        error.code = "registration_disabled";
        throw error;
      }
      if (
        !registrationEmailVerifications
        || typeof registrationEmailVerifications.issueVerification !== "function"
      ) {
        const error = new Error("portal registration email verification service is not configured");
        error.code = "email_verification_unavailable";
        throw error;
      }
      const issued = await registrationEmailVerifications.issueVerification({
        email: req.body?.email,
        purpose: "portal_registration",
        requestContext: requestContext(req)
      });
      res.status(201).json(issued);
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.post("/api/portal/registration", (req, res) => {
    try {
      if (portalRegistrationDisabled) {
        const error = new Error("registration is disabled");
        error.code = "registration_disabled";
        throw error;
      }
      if (!registrations || typeof registrations.submitRegistration !== "function") {
        const error = new Error("portal registration service is not configured");
        error.code = "validation_error";
        throw error;
      }
      if (
        !registrationEmailVerifications
        || typeof registrationEmailVerifications.verifyVerification !== "function"
      ) {
        const error = new Error("portal registration email verification service is not configured");
        error.code = "email_verification_unavailable";
        throw error;
      }
      registrationEmailVerifications.verifyVerification({
        email: req.body?.email,
        purpose: "portal_registration",
        emailVerification: req.body?.emailVerification,
        requestContext: requestContext(req)
      });
      const result = registrations.submitRegistration({
        ...(req.body ?? {}),
        requestContext: requestContext(req)
      }, { referralToken: readReferralCookie(req) });
      res.status(201).json({ ...result,
        ...(result.session ? {session:completedSession(req, res, result.session)} : {})
      });
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.post("/api/portal/session", requireSourceIp, sessionAttemptRateLimit, async (req, res) => {
    try {
      requireAuthService();
      verifyHumanChallenge(req);
      const session = await auth.verifyTotpAndCreateSession({
        accountId: req.body?.accountId,
        code: req.body?.code
      });
      res.json({ session: completedSession(req, res, session.session) });
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.post("/api/portal/access-requests", (req, res) => {
    try {
      if (!accessRequests) {
        const error = new Error("portal access request service is not configured");
        error.code = "validation_error";
        throw error;
      }
      res.status(201).json({
        request: accessRequests.submitRequest(sessionScopedBody(req))
      });
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.get("/api/portal/access-requests/current", (req, res) => {
    try {
      if (!accessRequests) {
        const error = new Error("portal access request service is not configured");
        error.code = "validation_error";
        throw error;
      }
      const session = requirePortalSession(req);
      const portalUserRef = session.accountId;
      const items = accessRequests.listRequests({ portalUserRef }).sort((a, b) =>
        String(a.submittedAt || a.updatedAt || "").localeCompare(String(b.submittedAt || b.updatedAt || ""))
        || String(a.id || "").localeCompare(String(b.id || ""))
      );
      res.json({ items });
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.get("/api/portal/resources/current", (req, res) => {
    try {
      requireNoQuery(req);
      const session = requirePortalHeaderSession(req);
      const projection = resourceReader();
      const resource = projection.getCurrentResource({ accountId: session.accountId });
      res.set("Cache-Control", "no-store");
      res.json({ resource });
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.get("/api/portal/resources/current/overview", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    try {
      requireNoQuery(req);
      const session = requirePortalHeaderSession(req);
      const projection = resourceReader();
      res.json({ resource: projection.getCurrentOverview({ accountId: session.accountId }) });
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.post("/api/portal/resources/current/setup", (req, res) => {
    try {
      setSetupDeliveryResponseHeaders(res);
      requireNoQuery(req);
      const session = requirePortalHeaderSession(req);
      const body = requireExactBody(req, ["idempotencyKey"]);
      const delivery = resourceDelivery();
      const result = delivery.deliverSetup({
        accountId: session.accountId,
        sessionRef: session.sessionRef,
        idempotencyKey: body.idempotencyKey
      });
      res.status(200).json(result);
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.post("/api/portal/resources/current/reset-link", async (req, res) => {
    setSetupDeliveryResponseHeaders(res);
    try {
      requireNoQuery(req);
      const session = requirePortalHeaderSession(req);
      const body = requireExactBody(req, ["resourceRef", "idempotencyKey", "confirmed"]);
      if (
        body.confirmed !== true
        || typeof body.resourceRef !== "string"
        || !/^resource_[a-f0-9]{64}$/.test(body.resourceRef)
        || typeof body.idempotencyKey !== "string"
        || body.idempotencyKey !== body.idempotencyKey.trim()
        || !/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/.test(body.idempotencyKey)
      ) {
        const error = new Error("current resource link reset requires exact confirmed input");
        error.code = "validation_error";
        throw error;
      }
      const service = resourceReader();
      if (typeof service.resetCurrentResourceLink !== "function") {
        const error = new Error("current resource link reset is unavailable");
        error.code = "subscription_link_reset_unavailable";
        throw error;
      }
      const result = await service.resetCurrentResourceLink({
        accountId: session.accountId,
        resourceRef: body.resourceRef,
        idempotencyKey: body.idempotencyKey,
        confirmed: true
      });
      res.status(200).json(result);
    } catch (error) {
      sendPortalError(res, error && typeof error === "object" ? error : {});
    }
  });

  router.post("/api/portal/resources/current/setup/ack", (req, res) => {
    try {
      setSetupDeliveryResponseHeaders(res);
      requireNoQuery(req);
      const session = requirePortalHeaderSession(req);
      const body = requireExactBody(req, ["handoffRef"]);
      const delivery = resourceDelivery();
      delivery.acknowledgeSetup({
        accountId: session.accountId,
        sessionRef: session.sessionRef,
        handoffRef: body.handoffRef
      });
      res.status(204).end();
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.post("/api/portal/access-requests/reveal", (req, res) => {
    try {
      if (!accessRequests || typeof accessRequests.revealSubscription !== "function") {
        const error = new Error("portal order reveal service is not configured");
        error.code = "validation_error";
        throw error;
      }
      res.json({
        request: accessRequests.revealSubscription(sessionScopedBody(req))
      });
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.post("/api/portal/access-requests/refresh", (req, res) => {
    setSetupDeliveryResponseHeaders(res);
    try {
      requirePortalSession(req);
      // Legacy refresh rotates runtime material without a metering handoff.
      // Do not invoke it or silently reset a link without explicit consent.
      res.status(410).json({ error: "subscription_refresh_retired" });
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.post("/api/portal/access-requests/reset-link", async (req, res) => {
    setSetupDeliveryResponseHeaders(res);
    try {
      requireNoQuery(req);
      const session = requirePortalHeaderSession(req);
      const body = requireExactBody(req, ["requestRef", "idempotencyKey", "confirmed"]);
      if (
        body.confirmed !== true
        || typeof body.requestRef !== "string"
        || body.requestRef !== body.requestRef.trim()
        || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(body.requestRef)
        || typeof body.idempotencyKey !== "string"
        || body.idempotencyKey !== body.idempotencyKey.trim()
        || !/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/.test(body.idempotencyKey)
      ) {
        const error = new Error("subscription link reset requires exact confirmed input");
        error.code = "validation_error";
        throw error;
      }
      if (typeof accessRequests?.resetSubscriptionLink !== "function") {
        const error = new Error("portal subscription link reset service is unavailable");
        error.code = "subscription_link_reset_unavailable";
        throw error;
      }
      const request = await accessRequests.resetSubscriptionLink({
        portalUserRef: session.accountId,
        requestRef: body.requestRef,
        idempotencyKey: body.idempotencyKey,
        confirmed: true
      });
      res.json({ request });
    } catch (error) {
      sendPortalError(res, error && typeof error === "object" ? error : {});
    }
  });

  router.post("/api/portal/access-requests/disable", (req, res) => {
    try {
      if (!accessRequests || typeof accessRequests.disableSubscription !== "function") {
        const error = new Error("portal order lifecycle service is not configured");
        error.code = "validation_error";
        throw error;
      }
      res.json({
        request: accessRequests.disableSubscription(sessionScopedBody(req))
      });
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  router.post("/api/portal/support-requests", (req, res) => {
    try {
      if (!supportRequests) {
        const error = new Error("portal support request service is not configured");
        error.code = "validation_error";
        throw error;
      }
      // B2-6 P2-2: when a portal session exists, bind the request to the
      // session account id, so a masked display value sent back by the
      // client can never become the persisted owner ref (same rule as
      // sessionScopedBody). This route does not require a session, so
      // without one the submitted portalUserRef is kept as-is; that
      // residual is a client-supplied display label, not an account link.
      const session = optionalPortalSession(req);
      const body = session
        ? { ...(req.body ?? {}), portalUserRef: session.accountId }
        : (req.body ?? {});
      res.status(201).json({
        request: supportRequests.submitRequest(body)
      });
    } catch (error) {
      sendPortalError(res, error);
    }
  });

  return router;
}
