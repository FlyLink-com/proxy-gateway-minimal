import type {
  HttpUserPortalClientOptions,
  PortalAuthMode,
  PortalCurrentResource,
  PortalCurrentResourceSetupDelivery,
  PortalHumanVerificationInput,
  PortalAdsConsentClient,
  PortalAdsConsentState,
  PortalSecondFactorKind,
  PortalSession,
  PortalUserSecurityState,
  UserPortalClient
} from "./user-portal-types";
import { createPortalBrowserFetch, readCookieSession, withPortalAuthLock } from "./portal-browser-session";
import {
  clearPortalCognitoSession,
  isPortalCognitoLoginEnabled,
  portalCognitoConfirmSignUp,
  portalCognitoLogin,
  portalCognitoResendCode,
  portalCognitoSignUp,
  portalReadFetch,
  portalWriteFetch,
  readStoredPortalCognitoEmail,
  refreshPortalSession,
} from "./portal-cognito-auth";
import { createPortalReferralClient, type PortalReferralClient } from "./referrals/referral-client";
import {
  backendFactor,
  backendHumanVerification,
  createQrDataUri,
  historySummaryForRequests,
  legalAgreementProof,
  mapAccessRequest,
  mapAccountEntitlement,
  mapBackendHumanChallenge,
  mapPaymentOrder,
  mapRegistrationEmailVerification,
  mapRegistrationResult,
  mapSupportRequest,
  normalizePaymentPlan,
  normalizeSupportMessage,
  parsePortalCurrentResource,
  parsePortalCurrentResourceSetupDelivery,
  portalError,
  portalFactor,
  rechargeTrustedActionOrigins,
  registrationEmailVerificationProof,
  requiredEmail,
  requiredText,
  verifiedHuman
} from "./user-portal-parsers";
import {
  createPortalCommerceModelClient,
  createPortalCoinCommerceClient,
  createPortalWalletFirstCommerceClient,
  type PortalCoinCommerceClient,
  type PortalCommerceModelClient,
  type PortalWalletFirstCommerceClient
} from "./commerce";
import {
  createPortalWalletClient,
  type PortalWalletClient
} from "./wallet";
import {
  createPortalRechargeClient,
  type PortalRechargeClient
} from "./recharge";

function endpoint(baseUrl: string, path: string) {
  const normalized = baseUrl.trim().replace(/\/$/, "");
  return `${normalized}${path}`;
}

async function jsonRequest(fetchFn: typeof fetch, url: string, init: RequestInit = {}) {
  const path = new URL(url, typeof window === "undefined" ? "http://localhost" : window.location.origin).pathname;
  const bounded = new Set([
    "/api/portal/session", "/api/portal/password/session", "/api/portal/password/second-factor",
    "/api/portal/registration", "/api/portal/browser-session", "/api/portal/browser-session/logout",
    "/api/portal/access-requests/reset-link"
  ]).has(path);
  const controller = bounded ? new AbortController() : null;
  const forwardAbort = () => controller?.abort(init.signal?.reason);
  if (init.signal?.aborted) forwardAbort();
  else init.signal?.addEventListener("abort", forwardAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const request = async () => {
    const response = await fetchFn(url, {
      ...init,
      signal: controller?.signal ?? init.signal,
      headers: { "Content-Type": "application/json", ...(init.headers ?? {}) }
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw portalError(typeof body?.error === "string" ? body.error : "portal request failed");
    }
    return body;
  };
  try {
    if (!controller) return await request();
    // Abort the actual fetch and bound the complete headers/body read. A lost
    // authentication response is surfaced, never retried automatically.
    return await Promise.race([
      request(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new Error("Portal request timed out.");
          controller.abort(error);
          reject(error);
        }, init.method === "GET" ? 15_000 : 30_000);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    init.signal?.removeEventListener("abort", forwardAbort);
  }
}

async function noContentRequest(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit = {},
  unexpectedNoContentResponseError: string
) {
  const response = await fetchFn(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers ?? {})
    }
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw portalError(typeof body?.error === "string" ? body.error : "portal request failed");
  }
  if (response.status !== 204) {
    throw portalError(unexpectedNoContentResponseError);
  }
  if ((await response.text()).trim()) {
    throw portalError(unexpectedNoContentResponseError);
  }
}

function portalSessionHeaders(sessionRef: string | undefined) {
  return {
    "X-Portal-Session": requiredText(sessionRef, "用户会话无效。")
  };
}

function fallbackHttpSecurityState(): PortalUserSecurityState {
  return {
    authenticatorBound: false,
    initialAccount: false,
    passkeyEnabled: false,
    passkeyExported: false,
    setupRequired: false
  };
}

function mapSecurityState(raw: Record<string, unknown> | undefined): PortalUserSecurityState {
  return {
    authenticatorBound: raw?.authenticatorBound === true,
    initialAccount: raw?.initialAccount === true,
    passkeyEnabled: raw?.passkeyEnabled === true,
    passkeyExported: raw?.passkeyExported === true,
    setupRequired: raw?.setupRequired === true
  };
}

function mapPortalAdsConsent(raw: unknown): PortalAdsConsentState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw portalError("广告衡量授权状态无效。");
  }
  const value = raw as Record<string, unknown>;
  const decision = value.decision;
  if (decision !== "unknown" && decision !== "granted" && decision !== "denied") {
    throw portalError("广告衡量授权状态无效。");
  }
  const expectedAdUserData = decision === "unknown" ? null : decision === "granted";
  const updatedAt = value.updatedAt;
  if (
    value.adUserData !== expectedAdUserData
    || value.adPersonalization !== false
    || !(updatedAt === null || (typeof updatedAt === "number" && Number.isSafeInteger(updatedAt) && updatedAt >= 0))
    || ((decision === "unknown") !== (updatedAt === null))
  ) {
    throw portalError("广告衡量授权状态无效。");
  }
  return {
    decision,
    adUserData: expectedAdUserData,
    adPersonalization: false,
    updatedAt: updatedAt as number | null
  };
}

// Flag-on (Cognito) business read routing. BWH /api/portal/* GETs that
// have a Worker read-surface equivalent are translated to the same-origin
// BFF (/api/read/v1/*); everything else (all writes, credential delivery,
// config-derived offers) fails closed locally with no network call, so a
// Cognito session never depends on a BWH cookie/session (no dual
// recognition) and no business write is opened by the identity switch.
function mapCognitoReadPath(path: string, params: URLSearchParams): string | null {
  // Worker list routes accept only `limit` (wallet ledger and commerce
  // orders also accept their cursor pair); anything else fails closed
  // instead of silently repeating page one.
  const keys = [...params.keys()];
  const limit = params.get("limit");
  const limitOk = limit !== null && /^[1-9]\d{0,2}$/.test(limit) && Number(limit) <= 100;
  const suffix = limitOk ? `?limit=${limit}` : "";
  if (path === "/api/portal/coins/wallet/ledger") {
    if (keys.length === 1 && keys[0] === "limit" && limitOk) {
      return `/api/read/v1/me/wallet/ledger${suffix}`;
    }
    const afterOccurredAt = params.get("afterOccurredAt");
    const afterEntryRef = params.get("afterEntryRef");
    if (keys.length === 3 && limitOk && afterOccurredAt && afterEntryRef
        && !Number.isNaN(Date.parse(afterOccurredAt))
        && new Date(afterOccurredAt).toISOString() === afterOccurredAt
        && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(afterEntryRef)) {
      const query = new URLSearchParams({ limit: limit!, afterOccurredAt, afterEntryRef });
      return `/api/read/v1/me/wallet/ledger?${query.toString()}`;
    }
    return null;
  }
  if (path === "/api/portal/commerce/orders") {
    if (keys.length === 1 && keys[0] === "limit" && limitOk) {
      return `/api/read/v1/me/commerce/orders${suffix}`;
    }
    const afterCreatedAt = params.get("afterCreatedAt");
    const afterOrderRef = params.get("afterOrderRef");
    if (keys.length === 3 && limitOk && afterCreatedAt && afterOrderRef
        && !Number.isNaN(Date.parse(afterCreatedAt))
        && new Date(afterCreatedAt).toISOString() === afterCreatedAt
        && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(afterOrderRef)) {
      const query = new URLSearchParams({ limit: limit!, afterCreatedAt, afterOrderRef });
      return `/api/read/v1/me/commerce/orders?${query.toString()}`;
    }
    return null;
  }
  if (keys.some((key) => key !== "limit")) return null;
  switch (path) {
    case "/api/portal/coins/wallet": return "/api/read/v1/me/wallet";
    case "/api/portal/coins/recharge/offers": return "/api/read/v1/recharge/offers";
    case "/api/portal/catalog/offers":
    case "/api/portal/commerce/deferred/offers": return "/api/read/v1/catalog/offers";
    case "/api/portal/commerce/deferred/transitions": return `/api/read/v1/me/deferred/transitions${suffix}`;
    case "/api/portal/coins/recharge/orders": return `/api/read/v1/me/recharge/orders${suffix}`;
    case "/api/portal/referral/profile": return "/api/read/v1/me/referral/profile";
    case "/api/portal/referral/performance": return "/api/read/v1/me/referral/performance";
    default: break;
  }
  let match: RegExpExecArray | null;
  if ((match = /^\/api\/portal\/(?:catalog|commerce\/deferred)\/offers\/([^/]+)$/.exec(path))) {
    return `/api/read/v1/catalog/offers/${match[1]}`;
  }
  if ((match = /^\/api\/portal\/commerce\/orders\/([^/]+)$/.exec(path))) {
    return `/api/read/v1/me/commerce/orders/${match[1]}`;
  }
  if ((match = /^\/api\/portal\/commerce\/deferred\/transitions\/([^/]+)$/.exec(path))) {
    return `/api/read/v1/me/deferred/transitions/${match[1]}`;
  }
  if ((match = /^\/api\/portal\/coins\/recharge\/orders\/([^/]+)$/.exec(path))) {
    return `/api/read/v1/me/recharge/orders/${match[1]}`;
  }
  return null;
}

// Adapt only where the Worker projection is lossless for the existing
// client contract. Other routed reads pass through and the strict client
// parsers fail closed on shape gaps (documented degradation, never BWH).
function adaptCognitoReadBody(path: string, body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  if (path === "/api/portal/coins/wallet") {
    const wallet = record.wallet as Record<string, unknown> | null;
    const balances = { paidCoins: 0, bonusCoins: 0, rewardCoins: 0 };
    let spendableUnits = 0;
    let heldUnits = 0;
    for (const row of Array.isArray(record.balances) ? record.balances : []) {
      const entry = row as Record<string, unknown>;
      const available = Number(entry.availableUnits ?? 0);
      const held = Number(entry.heldUnits ?? 0);
      if (entry.coinType === "paid_coins") balances.paidCoins = available;
      else if (entry.coinType === "bonus_coins") balances.bonusCoins = available;
      else if (entry.coinType === "reward_coins") balances.rewardCoins = available;
      else continue;
      spendableUnits += available;
      heldUnits += held;
    }
    return {
      wallet: wallet
        ? {
            status: wallet.status,
            version: Number(wallet.version ?? 0),
            balances,
            spendableUnits,
            heldUnits,
            // Worker wallet projection does not expose pending units.
            pendingUnits: 0,
          }
        : {
            status: "not_created", version: 0, balances,
            spendableUnits: 0, heldUnits: 0, pendingUnits: 0,
          },
    };
  }
  if (path === "/api/portal/coins/recharge/offers") {
    // Worker catalog projection carries the client contract fields;
    // strip provider/internal fields so the strict parser sees exactly
    // the offer shape. Missing fields stay missing (fail closed).
    const offers = Array.isArray(record.offers) ? record.offers : [];
    return {
      offers: offers.map((row) => {
        const offer = (row ?? {}) as Record<string, unknown>;
        return {
          offerRef: offer.offerRef,
          quoteVersion: offer.quoteVersion,
          paidCoinUnits: offer.paidCoinUnits,
          amountMinor: offer.amountMinor,
          currency: offer.currency,
          currencyExponent: offer.currencyExponent,
          paymentMethods: offer.paymentMethods,
        };
      }),
    };
  }
  if (path === "/api/portal/coins/wallet/ledger") {
    // Worker ledger projection -> wallet client contract. Deltas are
    // derived from the operation exactly as the BWH projection did;
    // unknown operations pass through and the strict parser fails closed.
    const deltas = (operation: unknown, amount: number) => {
      switch (operation) {
        case "credit": return [null, null, null, amount];
        case "pending_to_reversed": return [0, -amount, 0, -amount];
        case "available_to_reversed":
        case "available_to_expired": return [-amount, 0, 0, -amount];
        case "pending_to_available": return [amount, -amount, 0, 0];
        case "available_to_held": return [-amount, 0, amount, 0];
        case "held_to_available": return [amount, 0, -amount, 0];
        case "held_to_consumed":
        case "held_to_expired": return [0, 0, -amount, -amount];
        default: return [null, null, null, null];
      }
    };
    const entries = Array.isArray(record.entries) ? record.entries : [];
    return {
      entries: entries.map((row) => {
        const entry = (row ?? {}) as Record<string, unknown>;
        const amount = Number(entry.amountUnits);
        const [availableDeltaUnits, pendingDeltaUnits, heldDeltaUnits, totalDeltaUnits] =
          deltas(entry.operation, amount);
        return {
          entryRef: entry.entryRef,
          category: entry.operation,
          coinType: entry.coinType,
          amountUnits: entry.amountUnits,
          availableDeltaUnits,
          pendingDeltaUnits,
          heldDeltaUnits,
          totalDeltaUnits,
          relatedOrderRef: entry.orderRef ?? null,
          occurredAt: entry.occurredAt,
        };
      }),
      nextCursor: record.nextCursor ?? null,
    };
  }
  if (path === "/api/portal/referral/profile") {
    const profile = (record.profile ?? {}) as Record<string, unknown>;
    // Policy/attribution config is not D1-projected in the Worker batch;
    // null is the contract's explicit "unavailable", not a fabricated link.
    return { profile: { ...profile, policy: null, attributionDays: null } };
  }
  return body;
}

// Flag-on money-write routing (money batch): exactly four user
// writes map to the BFF write proxy. Anything else (Admin money
// writes, refund, subscription delivery, malformed body/key) returns null and fails closed locally.
function mapCognitoMoneyWrite(
  path: string,
  init: RequestInit,
): { path: string; idempotencyKey: string; body: Record<string, string> } | null {
  let body: unknown;
  try { body = JSON.parse(typeof init.body === "string" ? init.body : ""); }
  catch { return null; }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const headers = (init.headers ?? {}) as Record<string, string>;
  const headerKey = headers["Idempotency-Key"] ?? headers["idempotency-key"] ?? "";
  const keyOk = (key: unknown): key is string =>
    typeof key === "string" && /^[A-Za-z0-9._:-]{16,128}$/.test(key);
  const refOk = (value: unknown): value is string =>
    typeof value === "string" && value.length >= 1 && value.length <= 128;
  const keys = Object.keys(record).sort().join(",");
  if (path === "/api/portal/commerce/checkout-preview" && keys === "offerRef"
      && refOk(record.offerRef)) {
    // Preview has no caller key; each preview mints a fresh quote.
    return {
      path: "/api/write/v1/me/checkout/quote",
      idempotencyKey: `quote-${crypto.randomUUID()}`,
      body: { offerRef: record.offerRef },
    };
  }
  if (path === "/api/portal/commerce/orders"
      && (keys === "quoteRef" || keys === "adsClick,quoteRef")
      && refOk(record.quoteRef) && keyOk(headerKey)) {
    // adsClick attribution has no Worker surface (server-side switch
    // off); it must not block the purchase itself.
    return {
      path: "/api/write/v1/me/checkout/confirm",
      idempotencyKey: headerKey,
      body: { quoteRef: record.quoteRef },
    };
  }
  const cancel = /^\/api\/portal\/commerce\/orders\/([^/]+)\/cancel$/.exec(path);
  if (cancel && keys === "" && refOk(cancel[1]) && keyOk(headerKey)) {
    return {
      path: "/api/write/v1/me/checkout/cancel",
      idempotencyKey: headerKey,
      body: { orderRef: cancel[1] },
    };
  }
  if (path === "/api/portal/referral/link" && keys === "") {
    return {
      path: "/api/write/v1/me/referral/link",
      idempotencyKey: `referral-${crypto.randomUUID()}`,
      body: {},
    };
  }
  if (path === "/api/portal/coins/recharge/orders"
      && keys === "idempotencyKey,offerRef"
      && refOk(record.offerRef) && keyOk(record.idempotencyKey)) {
    return {
      path: "/api/write/v1/me/recharge/orders",
      idempotencyKey: record.idempotencyKey,
      body: { offerRef: record.offerRef },
    };
  }
  return null;
}

// Worker checkout writes answer 201 (new quote/order) or 200
// (idempotent replay) with {error:{code,message}} failures; the
// commerce client contract expects preview 200, confirm 201 and
// {error:{code,retryable}}. Normalize at this gate so a created
// quote/order is an explicit success and a domain rejection is an
// explicit failure, never the generic "result unconfirmed".
const CHECKOUT_ERROR_CODE_MAP: Record<string, string> = {
  business_write_unavailable: "commerce_unavailable",
  business_write_not_enabled: "commerce_unavailable",
  business_write_gate_mismatch: "commerce_unavailable",
  checkout_isolation_required: "commerce_unavailable",
  write_proxy_not_configured: "commerce_unavailable",
  write_proxy_upstream_failed: "commerce_unavailable",
  business_unavailable: "commerce_unavailable",
  invalid_idempotency_key: "idempotency_key_required",
  order_not_found: "commerce_not_found",
  checkout_reconciliation_required: "reconciliation_required",
  checkout_not_confirmed: "reconciliation_required",
  wallet_unavailable: "wallet_not_active",
  invalid_body: "commerce_request_invalid",
  invalid_ref: "commerce_request_invalid",
  unauthorized: "commerce_session_invalid",
  checkout_identity_required: "commerce_session_invalid",
  checkout_identity_changed: "commerce_session_invalid",
  checkout_actor_denied: "commerce_session_invalid",
};
const CHECKOUT_KNOWN_ERROR_CODES = new Set([
  "cancel_window_closed", "capture_in_progress", "commerce_not_found",
  "commerce_rate_limited", "commerce_request_invalid",
  "commerce_session_invalid", "commerce_unavailable",
  "idempotency_key_required", "idempotency_key_reused",
  "insufficient_coins", "offer_unavailable",
  "plan_switch_already_scheduled", "plan_switch_application_pending",
  "plan_switch_authority_mode_unsupported",
  "plan_switch_authority_row_present",
  "plan_switch_commerce_model_unsupported",
  "plan_switch_credit_exceeds_price", "plan_switch_precheck_unavailable",
  "plan_switch_state_changed", "plan_switch_upgrade_window_closed",
  "plan_switch_cycle_misaligned", "quote_expired", "quote_stale",
  "reconciliation_required", "deferred_transition_conflict",
  "wallet_first_deferred_required", "wallet_not_active",
]);
const CHECKOUT_RETRYABLE_CODES = new Set([
  "capture_in_progress", "commerce_rate_limited", "commerce_unavailable",
]);

async function normalizeCheckoutWriteResponse(
  writePath: string,
  response: Response,
): Promise<Response> {
  const text = await response.text().catch(() => "");
  const jsonHeaders = { "content-type": "application/json" };
  if (response.ok) {
    const status = writePath.endsWith("/checkout/quote") ? 200
      : writePath.endsWith("/checkout/confirm") ? 201
      : response.status;
    return new Response(text, { status, headers: jsonHeaders });
  }
  let rawCode: unknown = null;
  try {
    const body = JSON.parse(text) as { error?: unknown };
    rawCode = typeof body.error === "string" ? body.error
      : (body.error as { code?: unknown } | null)?.code;
  } catch { /* non-JSON upstream failure maps by status below */ }
  const mapped = typeof rawCode === "string"
    ? CHECKOUT_ERROR_CODE_MAP[rawCode]
      ?? (CHECKOUT_KNOWN_ERROR_CODES.has(rawCode) ? rawCode : null)
    : null;
  const code = mapped
    ?? (response.status >= 500 ? "commerce_unavailable" : "commerce_request_invalid");
  return new Response(
    JSON.stringify({ error: { code, retryable: CHECKOUT_RETRYABLE_CODES.has(code) } }),
    { status: response.status, headers: jsonHeaders },
  );
}

export function createHttpUserPortalClient(
  options: HttpUserPortalClientOptions = {}
): UserPortalClient & {
  commerce: PortalCoinCommerceClient;
  commerceModel: PortalCommerceModelClient;
  fetchCurrentResource: (input: { sessionRef: string }) => Promise<PortalCurrentResource>;
  createCurrentResourceSetup: (input: {
    sessionRef: string;
    idempotencyKey: string;
  }) => Promise<PortalCurrentResourceSetupDelivery>;
  acknowledgeCurrentResourceSetup: (input: {
    sessionRef: string;
    handoffRef: string;
  }) => Promise<void>;
  walletFirstCommerce: PortalWalletFirstCommerceClient;
  wallet: PortalWalletClient;
  referral: PortalReferralClient;
  recharge: PortalRechargeClient;
  adsConsent: PortalAdsConsentClient;
} {
  const baseUrl = options.baseUrl ?? "";
  const fetchFn = createPortalBrowserFetch(options.fetchFn ?? fetch);
  const now = options.now ?? (() => new Date());
  const rechargeActionOrigins = rechargeTrustedActionOrigins(options);

  // Identity sync-cut: flag on = Cognito is login authority and reads
  // go through the same-origin BFF; no BWH session is created (no dual
  // recognition). Flag off (default) = existing BWH paths untouched.
  const cognitoEnabled = options.cognitoLoginEnabled ?? isPortalCognitoLoginEnabled();
  const cognitoLogin = options.cognitoLogin
    ?? ((email: string, password: string) => portalCognitoLogin(email, password, options.fetchFn ?? fetch));
  const cognitoRefresh = options.cognitoRefresh ?? refreshPortalSession;
  const cognitoRead = options.cognitoReadFetch
    ?? ((path: string, accessToken: string) => portalReadFetch(path, accessToken, options.fetchFn ?? fetch));
  const cognitoWrite = options.cognitoWriteFetch
    ?? ((path: string, accessToken: string, idempotencyKey: string, body: Record<string, string>) =>
      portalWriteFetch(path, accessToken, idempotencyKey, body, options.fetchFn ?? fetch));
  const cognitoSignUp = options.cognitoSignUp
    ?? ((email: string, password: string) => portalCognitoSignUp(email, password, options.fetchFn ?? fetch));
  const cognitoConfirmSignUp = options.cognitoConfirmSignUp
    ?? ((email: string, code: string) => portalCognitoConfirmSignUp(email, code, options.fetchFn ?? fetch));
  const cognitoResendCode = options.cognitoResendCode
    ?? ((email: string) => portalCognitoResendCode(email, options.fetchFn ?? fetch));
  const cognitoStoredEmail = options.cognitoStoredEmail ?? readStoredPortalCognitoEmail;
  const cognitoClear = options.cognitoClearSession ?? clearPortalCognitoSession;

  // Non-credential local marker so existing panels can address the
  // sub-clients; it is never sent anywhere (the gate fetch below strips
  // the session header by construction and main-client methods are
  // gated before any BWH call). No BWH session exists in flag-on mode.
  const COGNITO_SESSION_REF = "cognito_read_only";
  let cognitoToken: { accessToken: string; expiresAtMs: number } | null = null;
  let cognitoEmail: string | null = null;

  function cognitoUnavailable(): never {
    throw portalError("该功能在新登录方式下暂不可用。");
  }

  async function cognitoAccessToken(): Promise<string> {
    if (cognitoToken && cognitoToken.expiresAtMs > now().getTime() + 30_000) {
      return cognitoToken.accessToken;
    }
    const email = cognitoEmail ?? cognitoStoredEmail();
    if (!email) throw portalError("登录状态已失效，请重新登录。");
    cognitoToken = await cognitoRefresh(email);
    cognitoEmail = email;
    return cognitoToken.accessToken;
  }

  async function cognitoReadJson(path: string): Promise<Record<string, unknown>> {
    const response = await cognitoRead(path, await cognitoAccessToken());
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw portalError("数据读取失败，请稍后重试。");
    return (body && typeof body === "object" && !Array.isArray(body)
      ? body : {}) as Record<string, unknown>;
  }

  async function cognitoSubscriptionWrite(
    path: string,
    idempotencyKey: string,
    body: Record<string, string>,
  ) {
    const response = await cognitoWrite(
      path, await cognitoAccessToken(), idempotencyKey, body);
    const payload = await response.json().catch(() => ({})) as {
      request?: Record<string, unknown>; error?: unknown;
    };
    if (!response.ok || !payload.request) {
      throw portalError(payload.error === "subscription_not_active"
        ? "当前套餐未开通或已到期，无法生成订阅链接。"
        : "订阅链接生成失败，请稍后重试。");
    }
    return mapAccessRequest(payload.request as never);
  }

  // Fetch handed to the commerce/wallet/referral/recharge sub-clients in
  // flag-on mode. Mapped GETs go to the BFF read proxy; the four user
  // money writes go to the BFF write proxy (Worker production gate);
  // every other write/read gets a local 503 and never reaches the
  // network. No BWH fallback, no dual write. Worker write responses
  // pass through; strict client parsers fail closed where the Worker
  // projection does not yet cover the BWH shape.
  const cognitoGateFetch: typeof fetch = async (input, init = {}) => {
    const unavailable = () => new Response(
      JSON.stringify({ error: "business_unavailable" }),
      { status: 503, headers: { "content-type": "application/json" } },
    );
    const method = (init.method ?? "GET").toUpperCase();
    const url = new URL(String(input), "http://localhost");
    if (method === "POST") {
      const mappedWrite = mapCognitoMoneyWrite(url.pathname, init);
      if (!mappedWrite) return unavailable();
      const writeResponse = await cognitoWrite(
        mappedWrite.path, await cognitoAccessToken(),
        mappedWrite.idempotencyKey, mappedWrite.body);
      return mappedWrite.path.startsWith("/api/write/v1/me/checkout/")
        ? normalizeCheckoutWriteResponse(mappedWrite.path, writeResponse)
        : writeResponse;
    }
    if (method !== "GET") return unavailable();
    // Commerce model is config-derived and deliberately not on the Worker
    // read surface; legacy is the read-only degradation that lets the
    // authenticated shell hydrate. Writes remain closed either way.
    if (url.pathname === "/api/portal/commerce/model") {
      return new Response(JSON.stringify({ commerceModel: "legacy" }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }
    // Plan-switch state has no Worker equivalent shape; the client's own
    // contract reads 404 as "no pending switch state".
    if (url.pathname === "/api/portal/commerce/plan-switch/state") {
      return new Response("", { status: 404 });
    }
    const mapped = mapCognitoReadPath(url.pathname, url.searchParams);
    if (!mapped) return unavailable();
    const response = await cognitoRead(mapped, await cognitoAccessToken());
    if (!response.ok) return response;
    const body = await response.json().catch(() => null);
    return new Response(JSON.stringify(adaptCognitoReadBody(url.pathname, body)), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };
  const subClientFetch = cognitoEnabled ? cognitoGateFetch : fetchFn;

  async function cognitoProvisionRegistration(
    email: string,
    token: { accessToken: string; expiresAtMs: number },
  ): Promise<void> {
    const idempotencyKey = `registration-provision-${crypto.randomUUID()}`;
    const response = await cognitoWrite(
      "/api/write/v1/me/registration/provision",
      token.accessToken,
      idempotencyKey,
      { email },
    );
    if (!response.ok) throw portalError("注册建档失败，请稍后登录重试。");
  }

  async function cognitoSessionFromToken(
    email: string,
    token: { accessToken: string; expiresAtMs: number },
  ): Promise<PortalSession> {
    const response = await cognitoRead("/api/read/v1/me", token.accessToken);
    if (!response.ok) throw portalError("登录状态确认失败，请重新登录。");
    const body = (await response.json().catch(() => ({}))) as {
      account?: { id?: unknown; status?: unknown };
    };
    const accountId = typeof body.account?.id === "string" ? body.account.id : "";
    if (!accountId || body.account?.status !== "active") {
      throw portalError("登录状态确认失败，请重新登录。");
    }
    cognitoToken = token;
    cognitoEmail = email;
    return {
      status: "authenticated_preview",
      sessionRef: COGNITO_SESSION_REF,
      expiresAt: new Date(token.expiresAtMs).toISOString(),
      userRef: accountId,
      displayName: email,
      authMode: "password",
      registeredAt: now().toISOString(),
      safety: { noAdminApi: true, noPublicAuthActivated: true, noRawPasswordReturned: true },
    };
  }

  async function createSession(
    accountId: string,
    code: string,
    mode: PortalAuthMode,
    humanVerification: PortalHumanVerificationInput
  ): Promise<PortalSession> {
    const sessionBody = await withPortalAuthLock(() => jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/session"), {
      method: "POST",
      body: JSON.stringify({ accountId, code, humanVerification })
    }));
    const session = sessionBody.session ?? {};
    return { ...readCookieSession(session), authMode: mode };
  }

  return {
    async restoreSession() {
      if (cognitoEnabled) {
        const email = cognitoStoredEmail();
        if (!email) return null;
        try {
          return await cognitoSessionFromToken(email, await cognitoRefresh(email));
        } catch {
          cognitoClear();
          return null;
        }
      }
      const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/browser-session"), { method: "GET" });
      if (!Object.hasOwn(body, "session")) throw portalError("Portal session is invalid.");
      return body.session === null ? null : readCookieSession(body.session);
    },
    async logout(input) {
      if (cognitoEnabled) {
        cognitoToken = null;
        cognitoEmail = null;
        cognitoClear();
        return;
      }
      await withPortalAuthLock(async () => {
        const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/browser-session/logout"), {
          method: "POST", headers: portalSessionHeaders(input.sessionRef), body: "{}",
        });
        if (body.loggedOut !== true) throw portalError("Logout was not confirmed.");
      });
    },
    commerce: createPortalCoinCommerceClient({ fetchFn: subClientFetch }),
    commerceModel: createPortalCommerceModelClient({ fetchFn: subClientFetch }),
    walletFirstCommerce: createPortalWalletFirstCommerceClient({ fetchFn: subClientFetch }),
    wallet: createPortalWalletClient({ fetchFn: subClientFetch }),
    referral: createPortalReferralClient({ fetchFn: subClientFetch }),
    recharge: createPortalRechargeClient({
      baseUrl,
      fetchFn: subClientFetch,
      trustedActionOriginsByAdapter: rechargeActionOrigins,
    }),
    adsConsent: {
      async getConsent(input) {
        if (cognitoEnabled) {
          const body = await cognitoReadJson("/api/read/v1/me/ads-consent");
          const consent = body.consent as Record<string, unknown> | null;
          return mapPortalAdsConsent(consent ?? {
            decision: "unknown", adUserData: null,
            adPersonalization: false, updatedAt: null,
          });
        }
        const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/ads-consent"), {
          method: "GET",
          headers: portalSessionHeaders(input.sessionRef)
        });
        return mapPortalAdsConsent(body.consent);
      },
      async setConsent(input) {
        if (cognitoEnabled) cognitoUnavailable();
        const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/ads-consent"), {
          method: "POST",
          headers: portalSessionHeaders(input.sessionRef),
          body: JSON.stringify({ adUserData: input.adUserData })
        });
        return mapPortalAdsConsent(body.consent);
      }
    },
    async issueHumanChallenge(input = {}) {
      if (cognitoEnabled) {
        // Cognito SRP is the login authority; the BWH challenge endpoint
        // is not called. Local math keeps the existing UI check shape.
        const left = 2 + Math.floor(Math.random() * 8);
        const right = 2 + Math.floor(Math.random() * 8);
        return {
          challengeId: `local-math-v1:${left}+${right}`,
          prompt: `${left} + ${right} = ?`,
          answer: String(left + right),
          expiresInSeconds: 300,
          issuedAt: now().toISOString(),
          safety: { noAdminApi: true, noPublicAdmin: true, noRawAnswerReturned: true },
        };
      }
      const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/human-challenges"), {
        method: "POST",
        body: JSON.stringify({ scope: input.scope ?? "portal_login" })
      });
      return mapBackendHumanChallenge(body.challenge ?? {}, now);
    },

    async requestEmailCode(input) {
      verifiedHuman(input.humanVerification);
      requiredEmail(input.email);
      if (input.purpose !== "login") {
        throw portalError("邮箱验证码用途无效。");
      }
      throw portalError("邮箱验证码登录尚未启用。");
    },

    async requestRegistrationEmailVerification(input) {
      if (cognitoEnabled) {
        const email = requiredEmail(input.email);
        const password = requiredText(input.password, "请输入密码。");
        try {
          await cognitoSignUp(email, password);
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          if (message.includes("UsernameExistsException")) {
            await cognitoResendCode(email);
          } else if (message.includes("InvalidPasswordException")) {
            throw portalError("密码不符合要求，请按规则重新设置。");
          } else if (message.includes("InvalidParameterException")) {
            throw portalError("邮箱或密码格式无效。");
          } else {
            throw portalError("验证码发送失败，请稍后重试。");
          }
        }
        return {
          status: "requested" as const,
          verificationRef: email,
          expiresInSeconds: 86400,
          safety: {
            noAdminApi: true as const,
            noAccountCreated: true as const,
            noPublicAuthActivated: true as const,
            noRawCodeReturned: true as const,
            noRawEmailReturned: true as const
          }
        };
      }
      const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/registration/email-verification"), {
        method: "POST",
        body: JSON.stringify({
          email: requiredEmail(input.email)
        })
      });
      return mapRegistrationEmailVerification(body);
    },

    async registerTrialAccount(input) {
      if (cognitoEnabled) {
        const email = requiredEmail(input.email);
        const password = requiredText(input.password, "请输入密码。");
        legalAgreementProof(input.legalAgreement);
        const proof = registrationEmailVerificationProof(input.emailVerification);
        try {
          await cognitoConfirmSignUp(email, proof.code.trim());
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          if (message.includes("CodeMismatchException")) {
            throw portalError("验证码不正确，请重新输入。");
          }
          if (message.includes("ExpiredCodeException")) {
            throw portalError("验证码已过期，请重新发送。");
          }
          if (!message.includes("NotAuthorizedException")) {
            throw portalError("邮箱验证失败，请稍后重试。");
          }
          // Already confirmed: fall through to login + provision.
        }
        const token = await withPortalAuthLock(() => cognitoLogin(email, password));
        await cognitoProvisionRegistration(email, token);
        const session = await cognitoSessionFromToken(email, token);
        return {
          status: "registered" as const,
          userRef: session.userRef,
          session,
          commercialModel: "legacy" as const,
          trial: {
            durationDays: 0,
            validUntil: now().toISOString(),
            accessRequestStatus: "not_required"
          },
          safety: {
            noAdminApi: true as const,
            noPaymentActivation: true as const,
            noPublicAdmin: true as const,
            noRawCustomerDataReturned: true as const,
            rawPasswordReturned: false as const
          }
        };
      }
      const emailVerification = registrationEmailVerificationProof(input.emailVerification);
      const legalAgreement = legalAgreementProof(input.legalAgreement);
      const body = await withPortalAuthLock(() => jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/registration"), {
        method: "POST",
        body: JSON.stringify({
          email: requiredEmail(input.email),
          password: requiredText(input.password, "请输入密码。"),
          legalAgreement,
          emailVerification
        })
      }));
      readCookieSession(body.session);
      return mapRegistrationResult(body);
    },

    async authenticate(input) {
      if (input.mode === "email") {
        verifiedHuman(input.humanVerification);
        requiredEmail(input.email);
        requiredText(input.verificationCode, "请输入邮箱验证码。");
        throw portalError("邮箱验证码登录尚未启用。");
      }
      if (input.mode === "authenticator") {
        if (cognitoEnabled) cognitoUnavailable();
        return createSession(
          requiredText(input.accountId, "请输入电子邮箱。"),
          requiredText(input.totpCode, "请输入动态验证码。"),
          input.mode,
          verifiedHuman(input.humanVerification)
        );
      }
      if (input.mode === "password") {
        const accountId = requiredText(input.accountId, "请输入电子邮箱。");
        if (cognitoEnabled) {
          const password = requiredText(input.password, "请输入密码。");
          const token = await withPortalAuthLock(() => cognitoLogin(accountId, password));
          try {
            return await cognitoSessionFromToken(accountId, token);
          } catch {
            // Confirmed self-registered user whose provisioning did
            // not complete: provision once (idempotent) and retry.
            await cognitoProvisionRegistration(accountId, token);
            return cognitoSessionFromToken(accountId, token);
          }
        }
        const body = await withPortalAuthLock(() => jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/password/session"), {
          method: "POST",
          body: JSON.stringify({
            accountId,
            password: requiredText(input.password, "请输入密码。"),
            rememberMe: input.rememberMe === true,
            humanVerification: backendHumanVerification(input.humanVerification)
          })
        }));
        if (body.challenge) {
          const factors = Array.isArray(body.challenge.availableFactors)
            ? body.challenge.availableFactors.map((factor: unknown) => portalFactor(String(factor))).filter(Boolean) as PortalSecondFactorKind[]
            : [];
          return {
            status: "second_factor_required",
            challengeRef: requiredText(body.challenge.challengeRef, "二次验证会话无效。"),
            userRef: requiredText(body.challenge.userRef ?? body.challenge.loginRef ?? accountId, "用户会话无效。"),
            displayName: String(body.challenge.displayName ?? body.challenge.userRef ?? body.challenge.loginRef ?? accountId),
            authMode: "password",
            availableFactors: factors,
            expiresInSeconds: Number(body.challenge.expiresInSeconds ?? 300),
            issuedAt: body.challenge.issuedAt ?? now().toISOString(),
            safety: {
              noAdminApi: true,
              noPublicAuthActivated: true,
              noSessionCreated: true
            }
          };
        }
        const session = body.session ?? {};
        return readCookieSession(session);
      }

      if (cognitoEnabled) cognitoUnavailable();
      const humanVerification = verifiedHuman(input.humanVerification);
      const enrollmentBody = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/entry/enroll"), {
        method: "POST",
        body: JSON.stringify({
          entryToken: requiredText(input.entryToken, "开通链接无效，请重新打开邮件中的链接。"),
          encryptedTotpSecret: requiredText(input.encryptedTotpSecret, "请重新完成身份验证器设置。"),
          humanVerification
        })
      });
      const accountId = requiredText(enrollmentBody.enrollment?.accountId, "账号开通结果无效，请重新开始。");
      return createSession(accountId, requiredText(input.totpCode, "请输入动态验证码。"), input.mode, humanVerification);
    },

    async completeSecondFactor(input) {
      if (cognitoEnabled) cognitoUnavailable();
      const body = await withPortalAuthLock(() => jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/password/second-factor"), {
        method: "POST",
        body: JSON.stringify({
          challengeRef: requiredText(input.challengeRef, "二次验证会话无效。"),
          factor: backendFactor(input.factor),
          ...(input.factor === "authenticator"
            ? { code: requiredText(input.totpCode, "请输入身份验证器验证码。") }
            : { passkeyProof: requiredText(input.passkeyProof, "通行密钥验证失败。") })
        })
      }));
      const session = body.session ?? {};
      return readCookieSession(session);
    },

    async fetchCurrentState(input) {
      if (!input.userRef.trim()) {
        throw portalError("用户会话无效。");
      }
      if (cognitoEnabled) {
        // Access-requests (credential delivery) and security state are
        // deliberately not on the Worker read surface; entitlements are.
        // Usage rides the rollup aggregate endpoint: without it the
        // subscription page has no usage source in flag-on mode, so the
        // meter would sit at zero forever.
        const [body, requestsBody, usageBody] = await Promise.all([
          cognitoReadJson("/api/read/v1/me/entitlements"),
          cognitoReadJson("/api/read/v1/me/subscription/requests"),
          cognitoReadJson("/api/read/v1/me/usage"),
        ]);
        const subscriptionRequests = (Array.isArray(requestsBody.items)
          ? requestsBody.items as Record<string, unknown>[] : [])
          .map((item) => mapAccessRequest(item as never));
        const usageByEntitlement = new Map<string, Record<string, unknown>>();
        for (const row of Array.isArray(usageBody.usage)
          ? usageBody.usage as Record<string, unknown>[] : []) {
          if (typeof row.entitlementId === "string") {
            usageByEntitlement.set(row.entitlementId, row);
          }
        }
        const rows = Array.isArray(body.entitlements)
          ? body.entitlements as Record<string, unknown>[] : [];
        const accountEntitlements = rows.map((record) => {
          const trafficLimitBytes = Number(record.trafficLimitBytes ?? 0);
          const validUntil = typeof record.validUntil === "string" ? record.validUntil : undefined;
          const usageRow = typeof record.id === "string"
            ? usageByEntitlement.get(record.id) : undefined;
          return mapAccountEntitlement({
            ...record,
            // trafficLimitBytes 0 means unlimited, not unusable: most
            // rollup rows sit on limit-0 entitlements, and gating usable
            // on a positive limit hid their usage entirely.
            usable: record.status === "active" && !!validUntil
              && Date.parse(validUntil) > now().getTime(),
            quota: { trafficGb: trafficLimitBytes / (1024 ** 3) },
            ...(usageRow ? { usage: {
              uploadBytes: usageRow.uploadBytes,
              downloadBytes: usageRow.downloadBytes,
              usedBytes: usageRow.totalBytes,
              updatedAt: usageRow.lastObservedAt,
            } } : {}),
          });
        });
        return {
          userRef: input.userRef,
          subscriptionRequest:
            subscriptionRequests[subscriptionRequests.length - 1] ?? null,
          subscriptionRequests,
          accountEntitlements,
          historySummary: historySummaryForRequests(subscriptionRequests),
          security: fallbackHttpSecurityState(),
          updatedAt: now().toISOString(),
          safety: { noAdminApi: true, noPaymentActivation: true, noPublicAdmin: true },
        };
      }
      const query = new URLSearchParams({ portalUserRef: input.userRef });
      const body = await jsonRequest(fetchFn, endpoint(baseUrl, `/api/portal/access-requests/current?${query.toString()}`), {
        method: "GET",
        ...(input.sessionRef ? { headers: portalSessionHeaders(input.sessionRef) } : {})
      });
      const items = Array.isArray(body.items)
        ? body.items as Parameters<typeof mapAccessRequest>[0][]
        : [];
      const subscriptionRequests = items.map((item) => mapAccessRequest(item));
      const accountEntitlements = Array.isArray(body.accountEntitlements)
        ? (body.accountEntitlements as Record<string, unknown>[]).map((item) => mapAccountEntitlement(item))
        : [];
      const latest = subscriptionRequests[subscriptionRequests.length - 1] ?? null;
      const security = input.sessionRef
        ? mapSecurityState((await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/security/current"), {
          method: "GET",
          headers: portalSessionHeaders(input.sessionRef)
        })).security)
        : fallbackHttpSecurityState();
      return {
        userRef: input.userRef,
        subscriptionRequest: latest,
        subscriptionRequests,
        accountEntitlements,
        historySummary: historySummaryForRequests(subscriptionRequests),
        security,
        updatedAt: latest?.updatedAt ?? now().toISOString(),
        safety: {
          noAdminApi: true,
          noPaymentActivation: true,
          noPublicAdmin: true
        }
      };
    },

    async fetchCurrentResource(input) {
      if (cognitoEnabled) cognitoUnavailable();
      const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/resources/current"), {
        method: "GET",
        headers: portalSessionHeaders(input.sessionRef)
      });
      return parsePortalCurrentResource(body);
    },

    async createCurrentResourceSetup(input) {
      if (cognitoEnabled) cognitoUnavailable();
      const idempotencyKey = requiredText(input.idempotencyKey, "配置请求无效。");
      const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/resources/current/setup"), {
        method: "POST",
        headers: portalSessionHeaders(input.sessionRef),
        body: JSON.stringify({ idempotencyKey })
      });
      return parsePortalCurrentResourceSetupDelivery(body);
    },

    async acknowledgeCurrentResourceSetup(input) {
      if (cognitoEnabled) cognitoUnavailable();
      const handoffRef = requiredText(input.handoffRef, "配置确认无效。");
      await noContentRequest(fetchFn, endpoint(baseUrl, "/api/portal/resources/current/setup/ack"), {
        method: "POST",
        headers: portalSessionHeaders(input.sessionRef),
        body: JSON.stringify({ handoffRef })
      }, "配置确认结果无效。");
    },

    async fetchSecurityState(input) {
      if (cognitoEnabled) cognitoUnavailable();
      const sessionRef = requiredText(input.sessionRef, "用户会话无效。");
      const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/security/current"), {
        method: "GET",
        headers: portalSessionHeaders(sessionRef)
      });
      return mapSecurityState(body.security);
    },

    async fetchPaymentOrders(input) {
      if (cognitoEnabled) cognitoUnavailable();
      requiredText(input.userRef, "用户会话无效。");
      const query = new URLSearchParams();
      if (input.status) query.set("status", input.status);
      if (input.plan) query.set("plan", input.plan);
      const suffix = query.toString() ? `?${query.toString()}` : "";
      const body = await jsonRequest(fetchFn, endpoint(baseUrl, `/api/portal/payments/current${suffix}`), {
        method: "GET",
        headers: portalSessionHeaders(input.sessionRef)
      });
      const orders = Array.isArray(body.payments?.orders)
        ? body.payments.orders as Record<string, unknown>[]
        : [];
      return orders.map((order) => mapPaymentOrder(order));
    },

    async createPaymentCheckout(input) {
      if (cognitoEnabled) cognitoUnavailable();
      requiredText(input.userRef, "用户会话无效。");
      const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/payments/checkout"), {
        method: "POST",
        headers: portalSessionHeaders(input.sessionRef),
        body: JSON.stringify({
          plan: normalizePaymentPlan(input.planId),
          clientTarget: input.clientTarget,
          channel: input.channel,
          device: input.device
        })
      });
      const checkout = body.checkout ?? {};
      return {
        provider: String(checkout.provider ?? "niuniu-pay"),
        order: mapPaymentOrder(checkout.order ?? {}),
        safety: {
          noRawMerchantKey: true,
          noRawProviderPayload: true,
          noSubscriptionIssued: true
        }
      };
    },

    async startAuthenticatorEnrollment(input) {
      if (cognitoEnabled) cognitoUnavailable();
      const userRef = requiredText(input.userRef, "用户会话无效。");
      const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/security/totp/enrollment"), {
        method: "POST",
        headers: portalSessionHeaders(input.sessionRef),
        body: JSON.stringify({})
      });
      const enrollment = body.enrollment ?? {};
      const otpauthUri = requiredText(enrollment.otpauthUri, "身份验证器绑定结果无效。");
      return {
        status: "preview",
        enrollmentRef: requiredText(enrollment.enrollmentRef, "身份验证器绑定会话无效。"),
        userRef,
        issuer: requiredText(enrollment.issuer, "身份验证器绑定结果无效。"),
        accountLabel: String(enrollment.accountLabel ?? userRef),
        manualKey: requiredText(enrollment.manualKey, "身份验证器绑定结果无效。"),
        otpauthUri,
        qrDataUri: await createQrDataUri(otpauthUri),
        expiresInSeconds: Number(enrollment.expiresInSeconds ?? 300),
        issuedAt: enrollment.issuedAt ?? now().toISOString(),
        safety: {
          noAdminApi: true,
          noPublicAuthActivated: true,
          noProductionCredentialMutation: true
        }
      };
    },

    async confirmAuthenticatorEnrollment(input) {
      if (cognitoEnabled) cognitoUnavailable();
      const userRef = requiredText(input.userRef, "用户会话无效。");
      const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/security/totp/enrollment/confirm"), {
        method: "POST",
        headers: portalSessionHeaders(input.sessionRef),
        body: JSON.stringify({
          enrollmentRef: requiredText(input.enrollmentRef, "身份验证器绑定会话无效。"),
          code: requiredText(input.totpCode, "请输入 6 位动态码。")
        })
      });
      const binding = body.binding ?? {};
      return {
        status: "bound_preview",
        userRef,
        method: "totp",
        boundAt: binding.boundAt ?? now().toISOString(),
        safety: {
          noAdminApi: true,
          noPublicAuthActivated: true,
          noProductionCredentialMutation: true,
          noRawSecretReturned: true
        }
      };
    },

    async enablePasskey(input) {
      requiredText(input.userRef, "用户会话无效。");
      throw portalError("通行密钥绑定尚未启用。");
    },

    async exportPasskey(input) {
      requiredText(input.userRef, "用户会话无效。");
      throw portalError("通行密钥导出尚未启用。");
    },

    async applyForSubscription(input) {
      if (cognitoEnabled) {
        return cognitoSubscriptionWrite(
          "/api/write/v1/me/subscription/generate",
          `subscription-${crypto.randomUUID()}`,
          { planId: input.planId, clientTarget: input.clientTarget });
      }
      const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/access-requests"), {
        method: "POST",
        headers: portalSessionHeaders(input.sessionRef),
        body: JSON.stringify({
          portalUserRef: requiredText(input.userRef, "用户会话无效。"),
          plan: input.planId,
          clientTarget: input.clientTarget,
          durationDays: input.durationDays,
          quantity: input.quantity
        })
      });
      return mapAccessRequest(body.request ?? {});
    },

    async submitSupportRequest(input) {
      if (cognitoEnabled) cognitoUnavailable();
      const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/support-requests"), {
        method: "POST",
        headers: portalSessionHeaders(input.sessionRef),
        body: JSON.stringify({
          portalUserRef: requiredText(input.userRef, "用户会话无效。"),
          category: input.category,
          message: normalizeSupportMessage(input.message),
          clientTarget: input.clientTarget,
          subscriptionRequestRef: input.subscriptionRequestRef
        })
      });
      return mapSupportRequest(body.request ?? {});
    },

    async revealSubscription(input) {
      if (cognitoEnabled) {
        return cognitoSubscriptionWrite(
          "/api/write/v1/me/subscription/reveal",
          `subscription-${crypto.randomUUID()}`,
          { requestRef: requiredText(input.requestRef, "申请记录无效。") });
      }
      const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/access-requests/reveal"), {
        method: "POST",
        headers: portalSessionHeaders(input.sessionRef),
        body: JSON.stringify({
          portalUserRef: requiredText(input.userRef, "用户会话无效。"),
          requestRef: requiredText(input.requestRef, "申请记录无效。")
        })
      });
      return mapAccessRequest(body.request ?? {});
    },

    async refreshSubscription(input) {
      if (cognitoEnabled) cognitoUnavailable();
      const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/access-requests/refresh"), {
        method: "POST",
        headers: portalSessionHeaders(input.sessionRef),
        body: JSON.stringify({
          portalUserRef: requiredText(input.userRef, "用户会话无效。"),
          requestRef: requiredText(input.requestRef, "申请记录无效。"),
          clientTarget: input.clientTarget
        })
      });
      return mapAccessRequest(body.request ?? {});
    },

    async resetSubscriptionLink(input) {
      if (cognitoEnabled) {
        return cognitoSubscriptionWrite(
          "/api/write/v1/me/subscription/reset",
          requiredText(input.idempotencyKey, "重置请求无效。"),
          { requestRef: requiredText(input.requestRef, "申请记录无效。") });
      }
      const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/access-requests/reset-link"), {
        method: "POST",
        cache: "no-store",
        headers: portalSessionHeaders(input.sessionRef),
        body: JSON.stringify({
          requestRef: requiredText(input.requestRef, "申请记录无效。"),
          idempotencyKey: requiredText(input.idempotencyKey, "重置请求无效。"),
          confirmed: true
        })
      });
      return mapAccessRequest(body.request ?? {});
    },

    async disableSubscription(input) {
      if (cognitoEnabled) cognitoUnavailable();
      const body = await jsonRequest(fetchFn, endpoint(baseUrl, "/api/portal/access-requests/disable"), {
        method: "POST",
        headers: portalSessionHeaders(input.sessionRef),
        body: JSON.stringify({
          portalUserRef: requiredText(input.userRef, "用户会话无效。"),
          requestRef: requiredText(input.requestRef, "申请记录无效。")
        })
      });
      return mapAccessRequest(body.request ?? {});
    }
  };
}
