// FlyLink control-plane Worker — G3 local vertical slice.
//
// Routes:
//   GET  /healthz                 open liveness probe
//   GET  /v1/accounts             protected, keyset-paginated directory
//   GET  /v1/accounts/:accountId  protected, single account projection
//   POST /v1/accounts/:accountId/second-factor-challenges
//                                 protected bounded write: issue one
//                                 second-factor challenge under a
//                                 required Idempotency-Key header
//   GET  /v1/me                   Cognito access token + D1 binding,
//                                 bound account projection
//   GET  /v1/me/wallet            Cognito + binding, wallet projection
//   GET  /v1/me/entitlements      Cognito + binding, entitlement list
//   GET  /v1/me/* + /v1/catalog/offers[/:ref]
//                                 identity-sync user read projections
//                                 (ledger, orders, recharge, referral,
//                                 ads-consent, plan-switches, deferred
//                                 transitions, usage); GET only
//   POST /v1/me/checkout/confirm  Cognito + binding, isolated money
//                                 write (synthetic_only gate; see
//                                 business-write-routes.mjs)
//   POST/GET /v1/me/support-requests[/:id][/messages]
//                                 Support Center user surface (support-routes.mjs)
//   GET/PATCH/POST /v1/admin/support/tickets/*
//                                 Support Center admin surface (+ /api/admin
//                                 alias); writes behind SUPPORT_WRITE_
//                                 PRODUCTION_ENABLED (default off) + epoch fence
//                                 + Cognito binding capability check
//
// Read routes require `Authorization: Bearer <token>` with the
// CONTROL_PLANE_READ_TOKEN secret/var; the write route requires the
// separate CONTROL_PLANE_WRITE_TOKEN. When the relevant token is not
// configured the Worker fails closed (every such request is 401).
// Responses only ever contain safe projections: reads return
// (id, status, createdAt, updatedAt); the write returns the challenge
// projection (id, accountId, status, allowedFactors, expiresAt,
// createdAt) and never the challenge hash or the one-time secret.
// All errors are JSON: { "error": { "code": "...", "message": "..." } }

import { isAuthorized, isWriteAuthorized } from "./auth.mjs";
import { InvalidCursorError, REF_PATTERN } from "./cursor.mjs";
import { randomBase64Url, sha256Hex } from "./digests.mjs";
import {
  AccountRepository,
  ACCOUNT_STATUSES,
} from "./repositories/account-repository.mjs";
import {
  ChallengeRepository,
  CHALLENGE_TTL_MS,
} from "./repositories/challenge-repository.mjs";
import { handleAgentDesiredState, handleAgentReceipt } from "./agent-protocol.mjs";
import {
  WriterAuthorityRepository, WriterAuthorityError, parseWriterEpoch,
  classifyAuthorityBatchFailure
} from "./writer-authority.mjs";
import { handleAuth0IdentityProof } from "./oidc-gateway.mjs";
import { createPortalSession, logoutPortalSession } from "./portal-auth.mjs";
import { AdminAuthState } from "./admin-auth-state.mjs";
import { PortalAuthState } from "./portal-auth-state.mjs";
import { getAdminSession, logoutAdminSession } from "./admin-auth.mjs";
import {
  handleMe, handleMyWallet, handleMyEntitlements, handleMyWalletLedger,
  handleCatalogOffers, handleCatalogOffer, handleMyCommerceOrders,
  handleMyCommerceOrder, handleMyRechargeOrders, handleMyRechargeOrder,
  handleMyReferralProfile, handleMyReferralPerformance, handleMyAdsConsent,
  handleMyPlanSwitches, handleMyPlanSwitchState, handleMyDeferredTransitions,
  handleMyDeferredTransition, handleMyUsage,
} from "./business-read-routes.mjs";
import { handleRechargeOffers } from "./recharge-offer-projection.mjs";
import { handleAggregatePay } from "./aggregate-pay.mjs";
import { handleAdminRewardClawback, handleAdminSettlementRate } from "./admin-money-routes.mjs";
import { handleAdminRechargeBonusPolicy } from "./admin-recharge-bonus-routes.mjs";
import { handleCreateReferralLink, handleReferralTouch } from "./referral-entry-routes.mjs";
import { handleRecordMyAdsConsent } from "./ads-consent-routes.mjs";
import { handleDesktopGrant, isDesktopGrantPath } from "./desktop-grant-routes.mjs";
import { handleDesktopLogin, isDesktopLoginPath } from "./desktop-login-routes.mjs";
import { handleCancelCheckout, handleConfirmCheckout, handleCreateRechargeOrder, handleIssueQuote, handleRechargeCallback, handleReferralStep, handleMeteringCumulative, handleMeteringDelta, handleRefundCheckout, handleSchedulerTick, handleXsdRechargeCallback, handleRechargeReconcile, handleSubscriptionDistribute, handleSubscriptionLease, handleSubscriptionReceipt } from "./business-write-routes.mjs";
import { handleSubscriptionArtifact, handleSubscriptionStatus, handleSubscriptionToken } from "./subscription-runtime-routes.mjs";
import { handleGenerateSubscriptionLink, handleMySubscriptionRequests, handleResetSubscriptionLink, handleRevealSubscriptionLink, handleCredentialMaterialSync } from "./portal-subscription-routes.mjs";
import { handleRegistrationProvision } from "./registration-routes.mjs";
import { handleAdminBackend } from "./admin-backend-routes.mjs";
import {
  WRITER_AUTHORITY_GLOBAL_TRANSITION_PATH,
  handleAdminWriterAuthorityGlobalTransition,
} from "./admin-writer-authority-routes.mjs";
import { handleSupportRequest, isSupportPath } from "./support-routes.mjs";
import {
  handleSupportAssistantRespond,
  isSupportAssistantPath,
} from "./support-assistant/routes.mjs";
import { handleGiftcardRequest, isGiftcardPath } from "./giftcard-routes.mjs";
import { handleTelegramRequest, isTelegramPath } from "./telegram-routes.mjs";
import { handleNodeCounters } from "./node-metering-routes.mjs";
import {
  handleNodeBackfillRun, handleNodeConfig, handleNodeEnroll,
  handleNodeRateDesired, handleNodeRateReceipt,
  handleNodeReceipt,
} from "./node-agent-routes.mjs";
import { handleNotificationRequest, isNotificationPath } from "./notification-routes.mjs";
import { CERT_PROBE_PATH, handleCertificateProbeWriteBack } from "./ops-cert-probe-routes.mjs";
import { notificationWritesEnabled } from "./notification-write-gate.mjs";
import { log, requestIdFrom } from "./structured-log.mjs";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_BODY_BYTES = 4096;
const IDEMPOTENCY_KEY_PATTERN = /^[!-~]{16,128}$/;
const ALLOWED_FACTORS = new Set(["totp", "webauthn", "sms", "email"]);

function jsonResponse(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

function safeDecodeRef(raw) {
  try { return decodeURIComponent(raw); } catch { return ""; }
}

function jsonError(status, code, message) {
  return jsonResponse(status, { error: { code, message } });
}

function writerAuthorityHttpError(error) {
  if (!(error instanceof WriterAuthorityError)) return null;
  const status = error.code === "writer_epoch_required" ? 400
    : error.code === "writer_epoch_stale" ? 409 : 503;
  return jsonError(status, error.code, "write authority does not permit this request");
}

function parseLimit(raw) {
  if (raw === null || raw === undefined) return DEFAULT_LIMIT;
  if (typeof raw === "string" && /^[1-9]\d{0,2}$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed <= MAX_LIMIT) return parsed;
  }
  throw new InvalidCursorError("limit is invalid");
}

async function handleListAccounts(request, env) {
  const url = new URL(request.url);
  const allowed = new Set(["status", "cursor", "limit"]);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key)) {
      return jsonError(400, "invalid_query", `unknown query parameter: ${key}`);
    }
  }
  const status = url.searchParams.get("status");
  if (status !== null && !ACCOUNT_STATUSES.has(status)) {
    return jsonError(400, "invalid_query", "status is invalid");
  }
  let limit;
  try {
    limit = parseLimit(url.searchParams.get("limit"));
  } catch {
    return jsonError(400, "invalid_query", "limit is invalid");
  }
  const repository = new AccountRepository(env.CONTROL_DB);
  try {
    const { items, nextCursor } = await repository.listDirectory({
      status,
      cursor: url.searchParams.get("cursor"),
      limit,
    });
    return jsonResponse(200, { items, nextCursor });
  } catch (error) {
    if (error instanceof InvalidCursorError) {
      return jsonError(400, "invalid_query", "cursor is invalid");
    }
    throw error;
  }
}

async function handleGetAccount(accountId, env) {
  if (!REF_PATTERN.test(accountId)) {
    return jsonError(400, "invalid_query", "accountId is invalid");
  }
  const repository = new AccountRepository(env.CONTROL_DB);
  const account = await repository.findById(accountId);
  if (!account) {
    return jsonError(404, "account_not_found", "account not found");
  }
  return jsonResponse(200, { account });
}

function replayOrConflict(record, fingerprint) {
  if (record.request_fingerprint !== fingerprint) {
    return jsonError(
      409,
      "idempotency_key_conflict",
      "Idempotency-Key was already used with a different request",
    );
  }
  return new Response(record.response_body_json, {
    status: record.response_status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "idempotency-replayed": "true",
    },
  });
}

// Bounded write: issue exactly one second-factor challenge for the
// account. The Idempotency-Key header is required; the challenge row
// and the idempotency record are written in one atomic D1 batch, so a
// retry with the same key and the same request returns the original
// response instead of creating a second challenge, and a retry with
// the same key but a different request is a 409 conflict.
async function handleCreateChallenge(accountId, request, env) {
  if (!REF_PATTERN.test(accountId)) {
    return jsonError(400, "invalid_query", "accountId is invalid");
  }
  const idempotencyKey = request.headers.get("idempotency-key");
  if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return jsonError(
      400,
      "invalid_idempotency_key",
      "Idempotency-Key header is required (16-128 visible ASCII characters)",
    );
  }
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return jsonError(400, "invalid_body", "request body is too large");
  }
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return jsonError(400, "invalid_body", "request body must be a JSON object");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return jsonError(400, "invalid_body", "request body must be a JSON object");
  }
  const bodyKeys = Object.keys(parsed);
  if (bodyKeys.length !== 1 || bodyKeys[0] !== "allowedFactors") {
    return jsonError(400, "invalid_body", "request body must contain exactly: allowedFactors");
  }
  const factors = parsed.allowedFactors;
  if (
    !Array.isArray(factors)
    || factors.length < 1
    || factors.length > ALLOWED_FACTORS.size
    || factors.some((factor) => typeof factor !== "string" || !ALLOWED_FACTORS.has(factor))
    || new Set(factors).size !== factors.length
  ) {
    return jsonError(
      400,
      "invalid_body",
      "allowedFactors must be a non-empty array of unique values from: email, sms, totp, webauthn",
    );
  }
  // Fail closed on missing, stale, frozen, or BWH-owned writer authority.
  // This is the early read check; the same epoch is checked AGAIN inside
  // the D1 write transaction to close the race against a phase change.
  let epoch;
  try {
    epoch = parseWriterEpoch(request.headers.get("x-writer-epoch"));
    await new WriterAuthorityRepository(env.CONTROL_DB).assertWritable(epoch);
  } catch (error) {
    const denied = writerAuthorityHttpError(error);
    if (denied) return denied;
    throw error;
  }

  // Canonical form: sorted, so semantically identical requests always
  // produce the same fingerprint and the same stored factor list.
  const canonicalFactors = [...factors].sort();
  const scope = `POST:/v1/accounts/${accountId}/second-factor-challenges`;
  const fingerprint = await sha256Hex(
    `${scope}
${JSON.stringify({ allowedFactors: canonicalFactors })}`,
  );

  const challenges = new ChallengeRepository(env.CONTROL_DB);
  const existing = await challenges.findIdempotencyRecord(scope, idempotencyKey);
  if (existing) {
    return replayOrConflict(existing, fingerprint);
  }

  const accounts = new AccountRepository(env.CONTROL_DB);
  const account = await accounts.findById(accountId);
  if (!account) {
    return jsonError(404, "account_not_found", "account not found");
  }

  const now = new Date();
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString();
  const challengeId = crypto.randomUUID();
  const secret = randomBase64Url(32);
  const challengeHash = await sha256Hex(secret);
  const body = {
    challenge: {
      id: challengeId,
      accountId,
      status: "active",
      allowedFactors: canonicalFactors,
      expiresAt,
      createdAt,
    },
  };
  try {
    await challenges.issueChallengeAtomically({
      epoch,
      challenge: {
        id: challengeId,
        accountId,
        challengeHash,
        allowedFactorsJson: JSON.stringify(canonicalFactors),
        expiresAt,
        createdAt,
      },
      idempotency: {
        scope,
        key: idempotencyKey,
        fingerprint,
        responseStatus: 201,
        responseBodyJson: JSON.stringify(body),
        createdAt,
      },
    });
  } catch (error) {
    // The in-transaction guard wins over stale preflight reads; never
    // reinterpret authority/epoch rejection as an idempotent replay.
    const denied = writerAuthorityHttpError(classifyAuthorityBatchFailure(error));
    if (denied) return denied;
    // A concurrent duplicate may have committed between the pre-check
    // and the batch; if so, answer from its record instead of failing.
    const committed = await challenges.findIdempotencyRecord(scope, idempotencyKey);
    if (committed) {
      return replayOrConflict(committed, fingerprint);
    }
    throw new Error("challenge issuance failed");
  }
  return jsonResponse(201, body);
}

async function handleFetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    try {
      if (pathname === "/healthz") {
        if (request.method !== "GET") {
          return jsonError(405, "method_not_allowed", "method not allowed");
        }
        return jsonResponse(200, { ok: true, service: "flylink-control-plane" });
      }
      // C1: Portal identity proof is separate from its opaque application-session exchange.
      // The session's business-side resolver is internal; no public account route is added here.
      if (pathname === "/v1/auth/portal/identity") {
        return await handleAuth0IdentityProof(request, env, "portal");
      }
      if (pathname === "/v1/auth/portal/session") return await createPortalSession(request, env);
      if (pathname === "/v1/auth/portal/logout") return await logoutPortalSession(request, env);
      // Admin login is AWS Cognito SRP + forced TOTP in the browser;
      // the Worker only verifies the presented Admin access token.
      if (pathname === "/v1/auth/admin/identity") return await getAdminSession(request, env);
      if (pathname === "/v1/auth/admin/session") return await getAdminSession(request, env);
      if (pathname === "/v1/auth/admin/logout") return await logoutAdminSession(request, env);
      // Support Center (FL-SUPPORT-CENTER-002): user routes
      // /v1/me/support-requests* and admin routes
      // /v1/admin/support/tickets/* (+ /api/admin/support/tickets/* alias).
      // Dispatched BEFORE the generic /api/admin* branch so Support keeps
      // the unified {error:{code,message}} format instead of the admin
      // backend's bareError envelope (see support-routes.mjs header).
      // The v1 attachments endpoint is deliberately NOT routed here:
      // it falls through to the default 404 not_found below.
      if (isSupportPath(pathname)) {
        const handled = await handleSupportRequest(request, env);
        if (handled) return handled;
      }
      // AI support assistant (2026-12-14): POST
      // /v1/me/support-assistant/respond, SSE stream. Independent
      // default-off switch PORTAL_SUPPORT_ASSISTANT_ENABLED inside
      // the handler; no provider configured fails closed. Mounting
      // the route enables nothing by itself.
      if (isSupportAssistantPath(pathname)) {
        return await handleSupportAssistantRespond(request, env);
      }
      // Admin giftcard (batch 2): /v1/admin/giftcards/* +
      // /v1/me/giftcard/redeem + /v1/me/giftcard/gift-email
      // (optional email delivery of a held card's claim link;
      // 503 email_not_configured until a provider is configured).
      // Writes (incl. redeem) sit behind
      // GIFT_CARD_WRITE_PRODUCTION_ENABLED (default off) + the
      // money gate inside the handlers; mounting deploys nothing.
      if (isGiftcardPath(pathname)) {
        return await handleGiftcardRequest(request, env, undefined);
      }
      // Telegram Admin chat (2026-12-14): webhook ingest behind the
      // secret-token header + Admin read-only conversation/message
      // lists behind support.tickets.read. No send path is mounted.
      if (isTelegramPath(pathname)) {
        const handled = await handleTelegramRequest(request, env, undefined);
        if (handled) return handled;
      }
      // User notifications (2026-12-28): /v1/me/notifications*
      // read + read-marking, POST /v1/admin/notifications,
      // POST /v1/internal/notifications/version-update. Writes sit
      // behind NOTIFICATION_WRITE_PRODUCTION_ENABLED (default off)
      // + the money gate inside the handlers; reads fail closed
      // 503 until migration 0038 lands. Mounting deploys nothing.
      if (isNotificationPath(pathname)) {
        return await handleNotificationRequest(request, env, undefined);
      }
      // Worker fencing (batch 3): the global authority transition
      // route. Admin face only, behind fresh-MFA Admin auth + the
      // default-off WRITER_AUTHORITY_WRITE_ENABLED gate inside the
      // handler. Dispatched before the generic /api/admin/* branch,
      // which is GET-only reads and would otherwise 405 this POST.
      if (pathname === WRITER_AUTHORITY_GLOBAL_TRANSITION_PATH) {
        return await handleAdminWriterAuthorityGlobalTransition(request, env);
      }
      // Admin backend surface the Admin frontend calls (/api/admin/*,
      // /api/admin-auth/*), served from D1 behind authenticateAdmin.
      // Writes stay behind the business write gate + per-domain switch
      // (default closed); mounting the routes deploys nothing by itself.
      if (pathname === "/api/admin" || pathname.startsWith("/api/admin/")
          || pathname === "/api/admin-auth/session"
          || pathname === "/api/admin-auth/logout") {
        return await handleAdminBackend(request, env, undefined);
      }
      // Worker business takeover (read skeleton): Cognito serves the
      // Worker directly; no BWH identity route. Read-only projections
      // for the bound account; no business write path is mounted here.
      if (pathname === "/v1/me") return await handleMe(request, env);
      if (pathname === "/v1/me/wallet") return await handleMyWallet(request, env);
      if (pathname === "/v1/me/entitlements") return await handleMyEntitlements(request, env);
      // Identity-sync user read surface: GET-only D1 projections behind
      // the same Cognito + binding gate; no business write is mounted.
      if (pathname === "/v1/me/wallet/ledger") return await handleMyWalletLedger(request, env);
      if (pathname === "/v1/catalog/offers") return await handleCatalogOffers(request, env);
      if (pathname === "/v1/me/commerce/orders") return await handleMyCommerceOrders(request, env);
      if (pathname === "/v1/me/recharge/orders") {
        // Same path serves the read list (GET) and order creation
        // (POST); dispatch by method so the read route never
        // shadows creation with a 405.
        return request.method === "POST"
          ? await handleCreateRechargeOrder(request, env)
          : await handleMyRechargeOrders(request, env);
      }
      if (pathname === "/v1/me/referral/profile") return await handleMyReferralProfile(request, env);
      if (pathname === "/v1/me/referral/performance") return await handleMyReferralPerformance(request, env);
      if (pathname === "/v1/me/ads-consent") {
        // Same path serves the consent read (GET) and the decision
        // write (POST); dispatch by method so the read route never
        // shadows the write with a 405. Both resolve the account
        // from the Cognito binding, never from the request.
        return request.method === "POST"
          ? await handleRecordMyAdsConsent(request, env)
          : await handleMyAdsConsent(request, env);
      }
      if (pathname === "/v1/me/plan-switches") return await handleMyPlanSwitches(request, env);
      if (pathname === "/v1/me/plan-switch/state") return await handleMyPlanSwitchState(request, env);
      if (pathname === "/v1/me/deferred/transitions") return await handleMyDeferredTransitions(request, env);
      if (pathname === "/v1/me/usage") return await handleMyUsage(request, env);
      // BE-GRANT-01 desktop Grant (isolated slice): handlers fail
      // closed 503 unless DESKTOP_GRANT_MODE=isolated and a signing
      // key set is injected; mounting changes no production path.
      if (isDesktopGrantPath(pathname)) return await handleDesktopGrant(request, env);
      // Desktop web-login callback (2026-12-22): confirm/redeem/
      // refresh/revoke fail closed 503 unless
      // DESKTOP_WEB_LOGIN_ENABLED=true; mounting changes no
      // production path and fldt_ bearers are rejected while off.
      if (isDesktopLoginPath(pathname)) return await handleDesktopLogin(request, env);
      const catalogOfferMatch = /^\/v1\/catalog\/offers\/([^/]+)$/.exec(pathname);
      if (catalogOfferMatch) return await handleCatalogOffer(request, env, undefined, safeDecodeRef(catalogOfferMatch[1]));
      const commerceOrderMatch = /^\/v1\/me\/commerce\/orders\/([^/]+)$/.exec(pathname);
      if (commerceOrderMatch) return await handleMyCommerceOrder(request, env, undefined, safeDecodeRef(commerceOrderMatch[1]));
      const rechargeOrderMatch = /^\/v1\/me\/recharge\/orders\/([^/]+)$/.exec(pathname);
      if (rechargeOrderMatch) return await handleMyRechargeOrder(request, env, undefined, safeDecodeRef(rechargeOrderMatch[1]));
      const transitionMatch = /^\/v1\/me\/deferred\/transitions\/([^/]+)$/.exec(pathname);
      if (transitionMatch) return await handleMyDeferredTransition(request, env, undefined, safeDecodeRef(transitionMatch[1]));
      // Isolated money write: fails closed unless the deployment sets
      // BUSINESS_WRITE_ISOLATION_MODE=synthetic_only and the D1 carries
      // the synthetic marker. Not a production write takeover.
      if (pathname === "/v1/me/checkout/quote") return await handleIssueQuote(request, env);
      if (pathname === "/v1/me/checkout/confirm") return await handleConfirmCheckout(request, env);
      if (pathname === "/v1/me/checkout/cancel") return await handleCancelCheckout(request, env);
      if (pathname === "/v1/internal/checkout/scheduler/tick") return await handleSchedulerTick(request, env);
      if (pathname === CERT_PROBE_PATH) return await handleCertificateProbeWriteBack(request, env);
      if (pathname === "/v1/recharge/offers") return await handleRechargeOffers(request, env);
      const aggregatePayMatch = /^\/pay\/recharge\/([^/]+)$/.exec(pathname);
      if (aggregatePayMatch) return await handleAggregatePay(request, env, safeDecodeRef(aggregatePayMatch[1]));
      if (pathname === "/v1/me/checkout/refund") return await handleRefundCheckout(request, env);
      if (pathname === "/v1/internal/recharge/callback") return await handleRechargeCallback(request, env);
      if (pathname === "/v1/internal/recharge/callback/xsd") return await handleXsdRechargeCallback(request, env);
      if (pathname === "/v1/internal/recharge/reconcile") return await handleRechargeReconcile(request, env);
      if (pathname === "/v1/internal/referral/accrue") return await handleReferralStep(request, env, "accrue");
      if (pathname === "/v1/internal/referral/settle") return await handleReferralStep(request, env, "settle");
      if (pathname === "/v1/internal/referral/reverse") return await handleReferralStep(request, env, "reverse");
      if (pathname === "/v1/me/referral/link") return await handleCreateReferralLink(request, env);
      if (pathname === "/v1/me/registration/provision") return await handleRegistrationProvision(request, env);
      if (pathname === "/v1/me/subscription/requests") return await handleMySubscriptionRequests(request, env);
      if (pathname === "/v1/me/subscription/generate") return await handleGenerateSubscriptionLink(request, env);
      if (pathname === "/v1/me/subscription/reveal") return await handleRevealSubscriptionLink(request, env);
      if (pathname === "/v1/me/subscription/reset") return await handleResetSubscriptionLink(request, env);
      if (pathname === "/v1/internal/subscription/credential-materials") return await handleCredentialMaterialSync(request, env);
      const referralTouchMatch = /^\/r\/([^/]+)$/.exec(pathname);
      if (referralTouchMatch) return await handleReferralTouch(request, env, safeDecodeRef(referralTouchMatch[1]));
      if (pathname === "/v1/admin/user-commerce/settlement-rate") return await handleAdminSettlementRate(request, env);
      if (pathname === "/v1/admin/user-commerce/reward-clawbacks") return await handleAdminRewardClawback(request, env);
      if (pathname === "/v1/admin/user-commerce/recharge-bonus-policy") return await handleAdminRechargeBonusPolicy(request, env);
      if (pathname === "/v1/internal/subscription/distribute") return await handleSubscriptionDistribute(request, env);
      if (pathname === "/v1/internal/subscription/lease") return await handleSubscriptionLease(request, env);
      if (pathname === "/v1/internal/subscription/receipt") return await handleSubscriptionReceipt(request, env);
      if (pathname === "/v1/internal/metering/cumulative") return await handleMeteringCumulative(request, env);
      if (pathname === "/v1/internal/metering/delta") return await handleMeteringDelta(request, env);
      if (pathname === "/v1/internal/metering/node-counters") return await handleNodeCounters(request, env);
      // Child-node skeleton (phase 1): enroll by one-time install
      // token; receipts/config/backfill by scoped per-node D1 token.
      // Production gate NODE_SKELETON_WRITE_PRODUCTION_ENABLED
      // (default off) inside the handlers.
      if (pathname === "/v1/internal/node/enroll") return await handleNodeEnroll(request, env);
      if (pathname === "/v1/internal/node/receipts") return await handleNodeReceipt(request, env);
      if (pathname === "/v1/internal/node/config") return await handleNodeConfig(request, env);
      if (pathname === "/v1/internal/node/backfill/run") return await handleNodeBackfillRun(request, env);
      if (pathname === "/v1/internal/node/rate-policy/desired") return await handleNodeRateDesired(request, env);
      if (pathname === "/v1/internal/node/rate-policy/receipt") return await handleNodeRateReceipt(request, env);
      // Subscription runtime rendering (takeover batch): hash-auth
      // artifact/token routes mirroring BWH /sub/*; domain switch +
      // proxy-config secret gate inside the handler, fail closed.
      if (pathname === "/sub/clash.yaml") return await handleSubscriptionToken(request, env);
      if (pathname === "/api/subscription/status") return await handleSubscriptionStatus(request, env);
      const subProfileMatch = /^\/sub\/a\/([^/]+)\/profile\.yaml$/.exec(pathname);
      if (subProfileMatch) return await handleSubscriptionArtifact(request, env, safeDecodeRef(subProfileMatch[1]), "profile");
      const subProviderMatch = /^\/sub\/a\/([^/]+)\/provider\.yaml$/.exec(pathname);
      if (subProviderMatch) return await handleSubscriptionArtifact(request, env, safeDecodeRef(subProviderMatch[1]), "provider");
      const subArtifactMatch = /^\/sub\/a\/([^/]+)$/.exec(pathname);
      if (subArtifactMatch) return await handleSubscriptionArtifact(request, env, safeDecodeRef(subArtifactMatch[1]), "full");
      if (pathname === "/v1/agent/desired-state") {
        if (request.method !== "GET") {
          return jsonError(405, "method_not_allowed", "method not allowed");
        }
        return await handleAgentDesiredState(request, env);
      }
      if (pathname === "/v1/agent/receipts") {
        if (request.method !== "POST") {
          return jsonError(405, "method_not_allowed", "method not allowed");
        }
        return await handleAgentReceipt(request, env);
      }
      const challengeMatch = /^\/v1\/accounts\/([^/]+)\/second-factor-challenges$/.exec(pathname);
      if (challengeMatch) {
        if (request.method !== "POST") {
          return jsonError(405, "method_not_allowed", "method not allowed");
        }
        if (!(await isWriteAuthorized(request, env))) {
          return jsonError(401, "unauthorized", "a valid bearer token is required");
        }
        if (!env || !env.CONTROL_DB) {
          return jsonError(503, "source_unavailable", "control database binding is not configured");
        }
        return await handleCreateChallenge(decodeURIComponent(challengeMatch[1]), request, env);
      }
      const accountMatch = /^\/v1\/accounts\/([^/]+)$/.exec(pathname);
      if (pathname === "/v1/accounts" || accountMatch) {
        if (request.method !== "GET") {
          return jsonError(405, "method_not_allowed", "method not allowed");
        }
        if (!(await isAuthorized(request, env))) {
          return jsonError(401, "unauthorized", "a valid bearer token is required");
        }
        if (!env || !env.CONTROL_DB) {
          return jsonError(503, "source_unavailable", "control database binding is not configured");
        }
        return accountMatch
          ? await handleGetAccount(decodeURIComponent(accountMatch[1]), env)
          : await handleListAccounts(request, env);
      }
      return jsonError(404, "not_found", "route not found");
    } catch (error) {
      // Transactional G4/G3 fences report authority denial explicitly.
      // Do not turn a stale-epoch rejection into a retryable 500.
      const denied = writerAuthorityHttpError(error);
      if (denied) return denied;
      return jsonError(500, "internal_error", "internal error");
    }
}

export default {
  // request_id: generated (or accepted in bounded shape) at the
  // entry, threaded via the x-request-id header into handlers and
  // structured logs, and echoed on every response.
  async fetch(request, env) {
    const reqId = requestIdFrom(request);
    const started = Date.now();
    const headers = new Headers(request.headers);
    headers.set("x-request-id", reqId);
    const threaded = new Request(request, { headers });
    const response = await handleFetch(threaded, env);
    const out = new Response(response.body, response);
    out.headers.set("x-request-id", reqId);
    const pathname = new URL(request.url).pathname;
    // Shared redaction for EVERY log branch: subscription artifact
    // and referral code path segments are credentials and must
    // never reach logs, including on 5xx.
    const safePath = pathname
      .replace(/\/sub\/a\/[^/]+/, "/sub/a/[artifact]")
      .replace(/^\/r\/[^/]+/, "/r/[code]");
    if (response.status >= 500) {
      log("error", "http_request_failed", {
        reqId, durationMs: Date.now() - started,
        path: safePath, status: response.status,
      });
    } else if (pathname.startsWith("/sub/")
        || pathname.startsWith("/v1/auth/")
        || pathname.startsWith("/api/subscription/")) {
      // Key-path milestone log (subscription pull / login): path
      // shape only, never the token/artifact in the URL.
      log(response.status >= 400 ? "warn" : "info", "key_path_request", {
        reqId, durationMs: Date.now() - started,
        path: safePath,
        status: response.status,
      });
    }
    return out;
  },
  // Isolated scheduler tick (expired-hold recovery, due claim/capture,
  // fulfillment delivery). Fail-closed no-op unless the deployment
  // explicitly sets the synthetic isolation mode and a scheduler
  // epoch; no cron trigger is configured in any Wrangler config, and
  // with no desired-state notifier composed, fulfillment commands
  // stay pending. Not a production scheduler takeover.
  async scheduled(event, env, ctx) {
    // Metering prune tick: production mode + metering domain switch
    // open -> prune usage samples past retention (45d default).
    // Independent of the referral tick; gate fails closed.
    // Cron fires every minute; prune at most hourly (minute 0).
    if (env?.BUSINESS_WRITE_ISOLATION_MODE === "production"
        && env.METERING_WRITE_PRODUCTION_ENABLED === "true"
        && env.CONTROL_DB
        && new Date(event?.scheduledTime ?? Date.now()).getUTCMinutes() === 0) {
      try {
        const { resolveMoneyWriteGate } = await import("./business-write-gate.mjs");
        const gate = await resolveMoneyWriteGate(env, {
          allowProduction: true,
          productionFlag: "METERING_WRITE_PRODUCTION_ENABLED",
        });
        const { pruneUsageSamplesIsolated } = await import(
          "./commerce/subscription-metering-isolated.mjs");
        ctx.waitUntil(pruneUsageSamplesIsolated({
          db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.mode,
          retentionDays: env.USAGE_SAMPLE_RETENTION_DAYS,
        }));
      } catch { /* fail closed: no prune on gate mismatch */ }
    }
    // Node-traffic evaluation tick (phase 1): stall + provider-quota
    // alert evaluation into the ops outbox, at most every 5 minutes
    // (self-throttled on the scheduled minute; evaluation itself is
    // idempotent). Independent switch NODE_METERING_WRITE_PRODUCTION_
    // ENABLED, default off. Alert DELIVERY defaults to no channel
    // (OPS_ALERT_CHANNEL unset = outbox rows only, nothing sent).
    // NOTE: production cron trigger period is not in this repo and
    // must be verified at deploy time; if no trigger fires, this
    // tick simply never runs and no alert is evaluated.
    if (env?.BUSINESS_WRITE_ISOLATION_MODE === "production"
        && env.NODE_METERING_WRITE_PRODUCTION_ENABLED === "true"
        && env.CONTROL_DB
        && new Date(event?.scheduledTime ?? Date.now()).getUTCMinutes() % 5 === 0) {
      try {
        const { resolveMoneyWriteGate } = await import("./business-write-gate.mjs");
        const gate = await resolveMoneyWriteGate(env, {
          allowProduction: true,
          productionFlag: "NODE_METERING_WRITE_PRODUCTION_ENABLED",
        });
        const {
          evaluateNodeTrafficAlertsIsolated,
          pruneNodeTrafficSamplesIsolated,
        } = await import("./commerce/node-traffic-metering-isolated.mjs");
        const now = new Date(event?.scheduledTime ?? Date.now());
        ctx.waitUntil((async () => {
          await evaluateNodeTrafficAlertsIsolated({
            db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.mode,
            env, now,
          });
          if (now.getUTCMinutes() === 0) {
            await pruneNodeTrafficSamplesIsolated({
              db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.mode,
              retentionDays: env.NODE_TRAFFIC_SAMPLE_RETENTION_DAYS, now,
            });
          }
        })());
      } catch { /* fail closed: no evaluation on gate mismatch */ }
    }
    // Node-skeleton degraded evaluator (phase 1): ready nodes with
    // heartbeat stale > 15 min flip to degraded (rendering drops
    // them) + ops-outbox alert. Every 5 minutes, own default-off
    // switch; rendering also derives degraded on read, so a missed
    // tick never keeps a silent node in subscriptions.
    if (env?.BUSINESS_WRITE_ISOLATION_MODE === "production"
        && env.NODE_SKELETON_WRITE_PRODUCTION_ENABLED === "true"
        && env.CONTROL_DB
        && new Date(event?.scheduledTime ?? Date.now()).getUTCMinutes() % 5 === 0) {
      try {
        const { resolveMoneyWriteGate } = await import("./business-write-gate.mjs");
        const gate = await resolveMoneyWriteGate(env, {
          allowProduction: true,
          productionFlag: "NODE_SKELETON_WRITE_PRODUCTION_ENABLED",
        });
        const { createEpochFencedD1Global } = await import("./epoch-fenced-d1.mjs");
        const { evaluateDegradedNodes } = await import("./node-skeleton.mjs");
        ctx.waitUntil(evaluateDegradedNodes({
          db: createEpochFencedD1Global(env.CONTROL_DB, gate.epoch),
          now: event?.scheduledTime ?? Date.now(), env,
        }));
      } catch { /* fail closed: no evaluation on gate mismatch */ }
    }
    // Unified ops-alert tick (alarm phase 1): payment dual-channel,
    // node-degraded delivery sync, P2 daily digest, evaluator
    // heartbeat/self-monitoring. Every 5 minutes, own default-off
    // switch OPS_ALERTS_WRITE_PRODUCTION_ENABLED; try-isolated per
    // rule inside, fail-closed gate outside. Requires migration
    // 0040 applied before this switch is opened.
    if (env?.BUSINESS_WRITE_ISOLATION_MODE === "production"
        && env.OPS_ALERTS_WRITE_PRODUCTION_ENABLED === "true"
        && env.CONTROL_DB
        && new Date(event?.scheduledTime ?? Date.now()).getUTCMinutes() % 5 === 0) {
      try {
        const { resolveMoneyWriteGate } = await import("./business-write-gate.mjs");
        const gate = await resolveMoneyWriteGate(env, {
          allowProduction: true,
          productionFlag: "OPS_ALERTS_WRITE_PRODUCTION_ENABLED",
        });
        const { createEpochFencedD1Global } = await import("./epoch-fenced-d1.mjs");
        const { evaluateOpsAlertsTick } = await import(
          "./ops-alert-evaluators.mjs");
        ctx.waitUntil(evaluateOpsAlertsTick({
          db: createEpochFencedD1Global(env.CONTROL_DB, gate.epoch),
          env, now: event?.scheduledTime ?? Date.now(),
        }).catch((error) => {
          log("error", "ops_alert_tick_failed", { errorShape: error });
        }));
      } catch { /* fail closed: no evaluation on gate mismatch */ }
    }
    // Payment probe tick: backend XSD entry-creation probe for
    // WeChat/Alipay (create-entry only, never pays; probe rows
    // isolated in platform_payment_probes, never orders/revenue).
    // Invoked on the 5-minute slot, self-throttled per channel
    // (default 30 min, PAYMENT_PROBE_INTERVAL_MINUTES 15..360).
    // Own default-off switch PAYMENT_PROBE_WRITE_PRODUCTION_
    // ENABLED; requires migration 0049. Failures alert through
    // the existing ops reconcile engine (kind payment_probe).
    if (env?.BUSINESS_WRITE_ISOLATION_MODE === "production"
        && env.PAYMENT_PROBE_WRITE_PRODUCTION_ENABLED === "true"
        && env.CONTROL_DB
        && new Date(event?.scheduledTime ?? Date.now()).getUTCMinutes() % 5 === 0) {
      try {
        const { resolveMoneyWriteGate } = await import("./business-write-gate.mjs");
        const gate = await resolveMoneyWriteGate(env, {
          allowProduction: true,
          productionFlag: "PAYMENT_PROBE_WRITE_PRODUCTION_ENABLED",
        });
        const { createEpochFencedD1Global } = await import("./epoch-fenced-d1.mjs");
        const { xsdCreateEntryFromEnv } = await import("./xsd-create-client.mjs");
        const { runPaymentProbeTick } = await import("./payment-probe.mjs");
        ctx.waitUntil(runPaymentProbeTick({
          db: createEpochFencedD1Global(env.CONTROL_DB, gate.epoch),
          env, now: event?.scheduledTime ?? Date.now(),
          createEntry: xsdCreateEntryFromEnv(env, fetch),
        }).catch((error) => {
          log("error", "payment_probe_tick_failed", { errorShape: error });
        }));
      } catch { /* fail closed: no probe on gate mismatch */ }
    }
    // First-pull activation void sweep: pending Admin links past
    // their 90-day activation deadline void to plain expiry (the
    // pull path also voids lazily; this keeps material回收 timely
    // for links nobody ever pulls). Hourly, subscription domain
    // switch, epoch-fenced like the other ticks; fail closed.
    if (env?.BUSINESS_WRITE_ISOLATION_MODE === "production"
        && env.SUBSCRIPTION_WRITE_PRODUCTION_ENABLED === "true"
        && env.CONTROL_DB
        && new Date(event?.scheduledTime ?? Date.now()).getUTCMinutes() === 0) {
      try {
        const { resolveMoneyWriteGate } = await import("./business-write-gate.mjs");
        const gate = await resolveMoneyWriteGate(env, {
          allowProduction: true,
          productionFlag: "SUBSCRIPTION_WRITE_PRODUCTION_ENABLED",
        });
        const { createEpochFencedD1Global } = await import("./epoch-fenced-d1.mjs");
        const { sweepVoidExpiredActivations } = await import(
          "./subscription-activation.mjs");
        ctx.waitUntil(sweepVoidExpiredActivations(
          createEpochFencedD1Global(env.CONTROL_DB, gate.epoch),
          event?.scheduledTime ?? Date.now()));
      } catch { /* fail closed: no sweep on gate mismatch */ }
    }
    // Referral batch tick: production mode + referral domain switch
    // open -> accrue missed first recharges and settle due rewards.
    // Gate resolution fails closed; no cron trigger is configured
    // until the batch switch is separately approved.
    if (env?.BUSINESS_WRITE_ISOLATION_MODE === "production" && env.CONTROL_DB) {
      const { resolveMoneyWriteGate } = await import("./business-write-gate.mjs");
      if (env.REFERRAL_WRITE_PRODUCTION_ENABLED === "true") {
        try {
          const gate = await resolveMoneyWriteGate(env, {
            allowProduction: true,
            productionFlag: "REFERRAL_WRITE_PRODUCTION_ENABLED",
          });
          const { runReferralTickIsolated } = await import(
            "./commerce/recharge-referral-refund-isolated.mjs");
          ctx.waitUntil(runReferralTickIsolated({
            db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.mode,
            notificationWriteEnabled: notificationWritesEnabled(env),
          }));
        } catch { /* fail closed: no tick on gate mismatch */ }
      }
      if (env.GIFT_CARD_WRITE_PRODUCTION_ENABLED === "true") {
        try {
          const gate = await resolveMoneyWriteGate(env, {
            allowProduction: true,
            productionFlag: "GIFT_CARD_WRITE_PRODUCTION_ENABLED",
          });
          const { runGiftcardTickIsolated } = await import(
            "./giftcard-fulfillment.mjs");
          ctx.waitUntil(runGiftcardTickIsolated({
            db: env.CONTROL_DB, gate, env,
            nowMs: event?.scheduledTime ?? Date.now(),
          }));
        } catch { /* fail closed: no tick on gate mismatch */ }
      }
      if (env.CHECKOUT_WRITE_PRODUCTION_ENABLED === "true") {
        try {
          const gate = await resolveMoneyWriteGate(env, {
            allowProduction: true,
            productionFlag: "CHECKOUT_WRITE_PRODUCTION_ENABLED",
          });
          const { runSchedulerTickIsolated, entitlementEffectNotifier } = await import(
            "./commerce/checkout-entitlement-scheduler-isolated.mjs");
          // Fulfillment delivery: the scheduler claims captured
          // plan/data-pack commands, generates the entitlement row
          // (the effect subscription rendering reads) and records
          // the delivered receipt.
          ctx.waitUntil(runSchedulerTickIsolated({
            db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.mode,
            notifier: entitlementEffectNotifier,
          }));
        } catch { /* fail closed: no tick on gate mismatch */ }
      }
      // Recharge reconcile tick: query-verify recent entry_ready
      // orders whose XSD callback never arrived; crediting reuses
      // the callback dedupe key (idempotent). Every minute, bounded.
      {
        try {
          const gate = await resolveMoneyWriteGate(env, { allowProduction: true });
          const { xsdQueryOrderFromEnv } = await import("./xsd-query-client.mjs");
          const queryOrder = xsdQueryOrderFromEnv(env, fetch);
          if (queryOrder) {
            const { runRechargeReconcileTick } = await import("./recharge-reconcile.mjs");
            const { moneyReceiptCodecFromEnv } = await import("./money-digest-construction.mjs");
            ctx.waitUntil(runRechargeReconcileTick({
              db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.mode,
              notificationWriteEnabled: notificationWritesEnabled(env),
              queryOrder, receiptCodec: moneyReceiptCodecFromEnv(env),
              paymentConfig: env.XSD_PAYMENT_METHOD
                ? { adapterKey: "xsd_v1", paymentMethod: env.XSD_PAYMENT_METHOD,
                    merchantBindingRef: "xsd_production_primary" } : null,
            }));
          }
        } catch (error) {
          console.error("recharge_reconcile_gate_failed",
            typeof error?.code === "string" ? error.code : "unknown");
        }
      }
      return;
    }
    if (!env || env.BUSINESS_WRITE_ISOLATION_MODE !== "synthetic_only"
        || !env.CONTROL_DB) return;
    // Giftcard synthetic tick: epoch from the global authority row
    // via the money gate (synthetic marker required), independent
    // of the checkout scheduler epoch below.
    try {
      const { resolveMoneyWriteGate } = await import("./business-write-gate.mjs");
      const gate = await resolveMoneyWriteGate(env, {
        allowProduction: true,
        productionFlag: "GIFT_CARD_WRITE_PRODUCTION_ENABLED",
      });
      const { runGiftcardTickIsolated } = await import("./giftcard-fulfillment.mjs");
      ctx.waitUntil(runGiftcardTickIsolated({
        db: env.CONTROL_DB, gate, env, nowMs: event?.scheduledTime ?? Date.now(),
      }));
    } catch { /* fail closed: no tick on gate mismatch */ }
    let epoch;
    try {
      epoch = parseWriterEpoch(env.BUSINESS_SCHEDULER_EPOCH);
    } catch {
      return;
    }
    const { runSchedulerTickIsolated } = await import(
      "./commerce/checkout-entitlement-scheduler-isolated.mjs");
    ctx.waitUntil(runSchedulerTickIsolated({ db: env.CONTROL_DB, epoch }));
  },
};


// Wrangler Durable Object class export; local-only binding until separately authorized.
export { AdminAuthState, PortalAuthState };
