export type PortalRechargeOffer = {
  offerRef: string;
  quoteVersion: number;
  paidCoinUnits: number;
  amountMinor: number;
  currency: string;
  currencyExponent: number;
  paymentMethods: readonly PortalRechargePaymentMethod[];
};

export type PortalRechargePaymentMethod = "alipay" | "wechat_pay" | "paypal";

export type PortalRechargeNextAction = {
  type: "redirect";
  url: string;
  expiresAt: string;
  // Aggregate QR landing (Worker aggregate-pay): present only when
  // the server issued one; shape-validated in nextActionProjection.
  aggregateUrl?: string;
};

export type PortalRechargeOrderStatus =
  | "created"
  | "entry_ready"
  | "pending"
  | "payment_verified"
  | "credited"
  | "failed_no_charge"
  | "reconciliation_required"
  | "expired";

export type PortalRechargeOrder = {
  orderRef: string;
  offerRef: string;
  quoteVersion: number;
  expectedPaidCoinUnits: number;
  amountMinor: number;
  currency: string;
  currencyExponent: number;
  adapterKey: string;
  paymentMethod: PortalRechargePaymentMethod;
  status: PortalRechargeOrderStatus;
  providerOrderRef: string | null;
  nextAction: PortalRechargeNextAction | null;
  walletOperationRef: string | null;
  walletLotRef: string | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
};

export type PortalRechargeClient = {
  listOffers(input: { sessionRef: string }): Promise<PortalRechargeOffer[]>;
  createOrder(input: {
    sessionRef: string;
    offerRef: string;
    idempotencyKey: string;
    signal?: AbortSignal;
  }): Promise<PortalRechargeOrder>;
  listOrders(input: { sessionRef: string }): Promise<PortalRechargeOrder[]>;
  getOrder(input: {
    sessionRef: string;
    orderRef: string;
  }): Promise<PortalRechargeOrder>;
  captureOrder(input: {
    sessionRef: string;
    orderRef: string;
    idempotencyKey: string;
  }): Promise<PortalRechargeOrder>;
};

export type PortalRechargeClientErrorCode =
  | "payment_recharge_session_invalid"
  | "payment_recharge_order_not_found"
  | "payment_recharge_request_invalid"
  | "payment_recharge_unavailable"
  | "payment_recharge_channel_unavailable"
  | "payment_recharge_channel_unavailable_order_pending"
  | "payment_recharge_request_failed";

export class PortalRechargeClientError extends Error {
  readonly code: PortalRechargeClientErrorCode;
  readonly retryable: boolean;

  constructor(code: PortalRechargeClientErrorCode, retryable: boolean) {
    super("Portal recharge request failed.");
    this.name = "PortalRechargeClientError";
    this.code = code;
    this.retryable = retryable;
  }
}

const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const CURRENCY = /^[A-Z]{3}$/u;
const PAYMENT_METHODS = Object.freeze([
  "alipay", "wechat_pay", "paypal",
]) as readonly PortalRechargePaymentMethod[];
const STATUSES = new Set<PortalRechargeOrderStatus>([
  "created", "entry_ready", "pending", "payment_verified", "credited",
  "failed_no_charge", "reconciliation_required", "expired",
]);

function invalidProjection(): never {
  throw new PortalRechargeClientError("payment_recharge_request_failed", true);
}

function exactObject(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalidProjection();
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== fields.length
    || keys.some((key) => typeof key !== "string" || !fields.includes(key))
  ) return invalidProjection();
  const result: Record<string, unknown> = {};
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    if (!descriptor?.enumerable || !("value" in descriptor)) return invalidProjection();
    result[field] = descriptor.value;
  }
  return result;
}

function exactArray(value: unknown): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    return invalidProjection();
  }
  return [...value];
}

function reference(value: unknown) {
  if (typeof value !== "string" || !REFERENCE.test(value)) return invalidProjection();
  return value;
}

function positiveInteger(value: unknown) {
  if (!Number.isSafeInteger(value) || (value as number) < 1) return invalidProjection();
  return value as number;
}

function currencyCode(value: unknown) {
  if (typeof value !== "string" || !CURRENCY.test(value)) return invalidProjection();
  return value;
}

function currencyExponent(value: unknown) {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 9) {
    return invalidProjection();
  }
  return value as number;
}

function paymentMethod(value: unknown): PortalRechargePaymentMethod {
  if (!PAYMENT_METHODS.includes(value as PortalRechargePaymentMethod)) return invalidProjection();
  return value as PortalRechargePaymentMethod;
}

function paymentMethods(value: unknown): readonly PortalRechargePaymentMethod[] {
  const values = exactArray(value).map(paymentMethod);
  // An empty list is a valid projection, not a malformed one:
  // when every channel of a denomination is circuit-open, the
  // Worker keeps the offer listed with paymentMethods: [] as
  // its "temporarily unavailable" expression. Rejecting it here
  // would fail the whole catalog parse and hide denominations
  // that are still payable through another channel.
  if (
    values.some((method, index) => values.indexOf(method) !== index)
    || values.some((method, index) => (
      PAYMENT_METHODS.indexOf(method) <= (index === 0 ? -1 : PAYMENT_METHODS.indexOf(values[index - 1]))
    ))
  ) return invalidProjection();
  return Object.freeze(values);
}

function nullableReference(value: unknown) {
  return value === null ? null : reference(value);
}

function timestamp(value: unknown) {
  if (
    typeof value !== "string"
    || Number.isNaN(Date.parse(value))
    || new Date(value).toISOString() !== value
  ) return invalidProjection();
  return value;
}

function offerProjection(value: unknown): PortalRechargeOffer {
  const baseFields = [
    "offerRef", "quoteVersion", "paidCoinUnits", "amountMinor", "currency", "currencyExponent",
  ];
  const keys = value && typeof value === "object" && !Array.isArray(value)
    ? Reflect.ownKeys(value)
    : [];
  const isV1 = keys.length === baseFields.length
    && keys.every((key) => typeof key === "string" && baseFields.includes(key));
  const offer = exactObject(value, isV1 ? baseFields : [...baseFields, "paymentMethods"]);
  return {
    offerRef: reference(offer.offerRef),
    quoteVersion: positiveInteger(offer.quoteVersion),
    paidCoinUnits: positiveInteger(offer.paidCoinUnits),
    amountMinor: positiveInteger(offer.amountMinor),
    currency: currencyCode(offer.currency),
    currencyExponent: currencyExponent(offer.currencyExponent),
    paymentMethods: isV1 ? Object.freeze([]) : paymentMethods(offer.paymentMethods),
  };
}

export type PortalRechargeTrustedActionOriginsByAdapter = Readonly<
  Record<string, readonly string[]>
>;

const DEFAULT_TRUSTED_ACTION_ORIGINS_BY_ADAPTER: PortalRechargeTrustedActionOriginsByAdapter =
  Object.freeze({
    paypal_v1: Object.freeze(["https://www.sandbox.paypal.com"]),
    // Production XSD entry URLs are issued only from this origin
    // (Worker xsd-create-client pins the same origin). Compiling it
    // in means a build that omits the optional origins JSON cannot
    // silently reject every real payment entry as untrusted.
    xsd_v1: Object.freeze(["https://www.xsd8866.com"]),
  });

function isUnsafeActionHost(hostname: string) {
  const normalized = hostname.toLowerCase();
  return normalized === "localhost"
    || normalized.endsWith(".localhost")
    || normalized.endsWith(".")
    || /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(normalized)
    || (normalized.startsWith("[") && normalized.endsWith("]"));
}

function trustedActionOrigins(
  configured: PortalRechargeTrustedActionOriginsByAdapter | undefined,
) {
  // The compiled PayPal trust root cannot be overridden by build
  // config; other adapters (xsd_v1) may add reviewed origins on top
  // of their compiled defaults.
  if (configured && Object.hasOwn(configured, "paypal_v1")) {
    return invalidProjection();
  }
  const merged: Record<string, readonly string[]> = {
    ...DEFAULT_TRUSTED_ACTION_ORIGINS_BY_ADAPTER,
  };
  for (const [adapterKey, values] of Object.entries(configured ?? {})) {
    if (Array.isArray(values) && new Set(values).size !== values.length) {
      return invalidProjection();
    }
    merged[adapterKey] = [...new Set([
      ...(merged[adapterKey] ?? []),
      ...(Array.isArray(values) ? values : []),
    ])];
    // A non-array configured value must still fail closed below;
    // keep it visible to the validator instead of dropping it.
    if (!Array.isArray(values)) merged[adapterKey] = values;
  }
  const result = new Map<string, ReadonlySet<string>>();
  for (const [adapterKey, values] of Object.entries(merged)) {
    reference(adapterKey);
    if (!Array.isArray(values)) return invalidProjection();
    const origins = new Set<string>();
    for (const value of values) {
      if (typeof value !== "string" || /[^\x20-\x7e]/u.test(value)) {
        return invalidProjection();
      }
      let url: URL;
      try { url = new URL(value); } catch { return invalidProjection(); }
      if (
        url.protocol !== "https:"
        || url.origin !== value
        || url.username !== ""
        || url.password !== ""
        || isUnsafeActionHost(url.hostname)
      ) return invalidProjection();
      origins.add(url.origin);
    }
    if (origins.size !== values.length) return invalidProjection();
    result.set(adapterKey, origins);
  }
  return result;
}

export function parsePortalRechargeTrustedActionOriginsJson(
  raw: unknown,
): PortalRechargeTrustedActionOriginsByAdapter | undefined {
  if (raw === undefined || (typeof raw === "string" && raw.trim() === "")) {
    return undefined;
  }
  if (typeof raw !== "string") return invalidProjection();
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return invalidProjection(); }
  if (
    !parsed
    || typeof parsed !== "object"
    || Array.isArray(parsed)
    || Object.getPrototypeOf(parsed) !== Object.prototype
  ) return invalidProjection();
  const configured = parsed as PortalRechargeTrustedActionOriginsByAdapter;
  trustedActionOrigins(configured);
  return configured;
}

function nextActionProjection(
  value: unknown,
  adapterKey: string,
  trustedOrigins: ReadonlyMap<string, ReadonlySet<string>>,
): PortalRechargeOrder["nextAction"] {
  if (value === null) return null;
  const baseFields = ["type", "url", "expiresAt"];
  const keys = value && typeof value === "object" && !Array.isArray(value)
    ? Reflect.ownKeys(value)
    : [];
  const hasAggregate = keys.length === baseFields.length + 1
    && keys.every((key) => typeof key === "string"
      && [...baseFields, "aggregateUrl"].includes(key));
  const action = exactObject(
    value, hasAggregate ? [...baseFields, "aggregateUrl"] : baseFields);
  if (
    action.type !== "redirect"
    || typeof action.url !== "string"
    || /[^\x20-\x7e]/u.test(action.url)
  ) return invalidProjection();
  let url: URL;
  try { url = new URL(action.url); } catch { return invalidProjection(); }
  // Worker xsd-create-client accepts XSD-hosted https entries on
  // the apex or any *.xsd8866.com cashier subdomain, fragment
  // included (SPA cashier routes). Mirror that exactly, scoped to
  // the xsd_v1 adapter only; every other adapter (and any
  // configured non-XSD origin) keeps the strict origin allowlist
  // and no-fragment rule (#1171 P1).
  const isXsdHostFamily = adapterKey === "xsd_v1"
    && (url.hostname === "xsd8866.com"
      || url.hostname.endsWith(".xsd8866.com"));
  if (
    url.protocol !== "https:"
    || url.username !== ""
    || url.password !== ""
    || (url.hash !== "" && !isXsdHostFamily)
    || (isXsdHostFamily && url.port !== "")
    || isUnsafeActionHost(url.hostname)
    || (!isXsdHostFamily
      && !trustedOrigins.get(adapterKey)?.has(url.origin))
  ) return invalidProjection();
  const projected: PortalRechargeNextAction = {
    type: "redirect",
    url: action.url,
    expiresAt: timestamp(action.expiresAt),
  };
  if (hasAggregate) {
    // The aggregate origin is server-configured (relay domain), so
    // it cannot be pinned to the adapter trust roots; fail closed
    // on shape instead: https, safe host, exact landing path and
    // the 40-hex order token query the Worker issues.
    if (
      typeof action.aggregateUrl !== "string"
      || /[^\x20-\x7e]/u.test(action.aggregateUrl)
    ) return invalidProjection();
    let aggregate: URL;
    try { aggregate = new URL(action.aggregateUrl); }
    catch { return invalidProjection(); }
    const params = [...aggregate.searchParams.keys()];
    if (
      aggregate.protocol !== "https:"
      || aggregate.username !== ""
      || aggregate.password !== ""
      || aggregate.hash !== ""
      || isUnsafeActionHost(aggregate.hostname)
      || !/^\/pay\/recharge\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
        .test(aggregate.pathname)
      || params.length !== 1
      || params[0] !== "t"
      || !/^[a-f0-9]{40}$/u.test(aggregate.searchParams.get("t") ?? "")
    ) return invalidProjection();
    projected.aggregateUrl = action.aggregateUrl;
  }
  return projected;
}

function orderProjection(
  value: unknown,
  trustedOrigins: ReadonlyMap<string, ReadonlySet<string>>,
): PortalRechargeOrder {
  const order = exactObject(value, [
    "orderRef", "offerRef", "quoteVersion", "expectedPaidCoinUnits", "amountMinor",
    "currency", "currencyExponent", "adapterKey", "paymentMethod", "status",
    "providerOrderRef", "nextAction", "walletOperationRef", "walletLotRef",
    "expiresAt", "createdAt", "updatedAt",
  ]);
  if (!STATUSES.has(order.status as PortalRechargeOrderStatus)) return invalidProjection();
  const adapterKey = reference(order.adapterKey);
  return {
    orderRef: reference(order.orderRef),
    offerRef: reference(order.offerRef),
    quoteVersion: positiveInteger(order.quoteVersion),
    expectedPaidCoinUnits: positiveInteger(order.expectedPaidCoinUnits),
    amountMinor: positiveInteger(order.amountMinor),
    currency: currencyCode(order.currency),
    currencyExponent: currencyExponent(order.currencyExponent),
    adapterKey,
    paymentMethod: paymentMethod(order.paymentMethod),
    status: order.status as PortalRechargeOrderStatus,
    providerOrderRef: nullableReference(order.providerOrderRef),
    nextAction: nextActionProjection(order.nextAction, adapterKey, trustedOrigins),
    walletOperationRef: nullableReference(order.walletOperationRef),
    walletLotRef: nullableReference(order.walletLotRef),
    expiresAt: timestamp(order.expiresAt),
    createdAt: timestamp(order.createdAt),
    updatedAt: timestamp(order.updatedAt),
  };
}

function endpoint(baseUrl: string, path: string) {
  return `${baseUrl.replace(/\/+$/u, "")}${path}`;
}

// Worker circuit-breaker refusals (payment-circuit): both
// are definite failures -- the create was rejected BEFORE any
// provider entry call -- unlike a lost response, whose result
// is unknown and must be recovered with the same idempotency
// key. The BFF passes Worker write responses through
// unnormalized on this path, so the codes arrive intact; only
// these exact codes are promoted, every other error body
// keeps the generic mapping below. The two codes differ in
// what the Worker found under the caller's key:
//   CIRCUIT_OPEN_ERROR_CODE -- no order exists; the intent is
//     dead and the next create takes a fresh key.
//   CIRCUIT_OPEN_ORDER_PENDING_ERROR_CODE -- an order already
//     exists ('created', entry still owed); the intent MUST be
//     preserved so that order stays recoverable with the same
//     key once the channel closes.
const CHANNEL_UNAVAILABLE_ERROR_CODE = "payment_channel_temporarily_unavailable";
const CHANNEL_UNAVAILABLE_ORDER_PENDING_ERROR_CODE = "payment_channel_unavailable_order_pending";

async function request<T>(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  status: number | readonly number[],
  project: (value: unknown) => T,
) {
  let response: Response;
  try { response = await fetchFn(url, init); } catch {
    throw new PortalRechargeClientError("payment_recharge_request_failed", true);
  }
  if (!(Array.isArray(status) ? status : [status]).includes(response.status)) {
    if (response.status === 401) {
      throw new PortalRechargeClientError("payment_recharge_session_invalid", false);
    }
    if (response.status === 404) {
      throw new PortalRechargeClientError("payment_recharge_unavailable", true);
    }
    const errorBody: unknown = await response.json().catch(() => null);
    const errorCode = errorBody && typeof errorBody === "object"
      && "error" in errorBody
      && errorBody.error && typeof errorBody.error === "object"
      && "code" in errorBody.error
      ? (errorBody.error as { code?: unknown }).code
      : null;
    if (errorCode === CHANNEL_UNAVAILABLE_ERROR_CODE) {
      throw new PortalRechargeClientError("payment_recharge_channel_unavailable", false);
    }
    if (errorCode === CHANNEL_UNAVAILABLE_ORDER_PENDING_ERROR_CODE) {
      throw new PortalRechargeClientError("payment_recharge_channel_unavailable_order_pending", false);
    }
    throw new PortalRechargeClientError(
      "payment_recharge_request_failed",
      response.status >= 500 || response.status === 429,
    );
  }
  let body: unknown;
  try { body = await response.json(); } catch { return invalidProjection(); }
  return project(body);
}

function headers(sessionRef: string, json = false): Record<string, string> {
  const result = { "X-Portal-Session": reference(sessionRef) };
  return json ? { ...result, "Content-Type": "application/json" } : result;
}

export function createPortalRechargeClient({
  baseUrl = "",
  fetchFn = fetch,
  trustedActionOriginsByAdapter,
}: {
  baseUrl?: string;
  fetchFn?: typeof fetch;
  trustedActionOriginsByAdapter?: PortalRechargeTrustedActionOriginsByAdapter;
} = {}): PortalRechargeClient {
  const trustedOrigins = trustedActionOrigins(trustedActionOriginsByAdapter);
  return Object.freeze({
    listOffers({ sessionRef }) {
      return request(
        fetchFn,
        endpoint(baseUrl, "/api/portal/coins/recharge/offers"),
        {
          method: "GET",
          headers: {
            ...headers(sessionRef),
            "X-Portal-Recharge-Offers-Version": "2",
          },
        },
        200,
        (body) => exactArray(exactObject(body, ["offers"]).offers).map(offerProjection),
      );
    },
    createOrder({ sessionRef, offerRef, idempotencyKey, signal }) {
      return request(
        fetchFn,
        endpoint(baseUrl, "/api/portal/coins/recharge/orders"),
        {
          method: "POST",
          signal,
          headers: headers(sessionRef, true),
          body: JSON.stringify({ offerRef: reference(offerRef), idempotencyKey: reference(idempotencyKey) }),
        },
        // Create answers 201; an idempotent replay of a historical
        // order may answer 200. Both carry the same order projection;
        // rejecting 200 wedges recovery on the unresolved attempt.
        [200, 201],
        (body) => orderProjection(
          exactObject(exactObject(body, ["recharge"]).recharge, ["order"]).order,
          trustedOrigins,
        ),
      );
    },
    listOrders({ sessionRef }) {
      return request(
        fetchFn,
        endpoint(baseUrl, "/api/portal/coins/recharge/orders"),
        { method: "GET", headers: headers(sessionRef) },
        200,
        (body) => exactArray(exactObject(body, ["recharges"]).recharges)
          .map((order) => orderProjection(order, trustedOrigins)),
      );
    },
    getOrder({ sessionRef, orderRef }) {
      const expectedRef = reference(orderRef);
      return request(
        fetchFn,
        endpoint(baseUrl, `/api/portal/coins/recharge/orders/${encodeURIComponent(expectedRef)}`),
        { method: "GET", headers: headers(sessionRef) },
        200,
        (body) => {
          const order = orderProjection(
            exactObject(exactObject(body, ["recharge"]).recharge, ["order"]).order,
            trustedOrigins,
          );
          return order.orderRef === expectedRef ? order : invalidProjection();
        },
      );
    },
    captureOrder({ sessionRef, orderRef, idempotencyKey }) {
      const expectedRef = reference(orderRef);
      return request(
        fetchFn,
        endpoint(baseUrl, `/api/portal/coins/recharge/orders/${encodeURIComponent(expectedRef)}/capture`),
        {
          method: "POST",
          headers: headers(sessionRef, true),
          body: JSON.stringify({ idempotencyKey: reference(idempotencyKey) }),
        },
        200,
        (body) => {
          const order = orderProjection(
            exactObject(exactObject(body, ["recharge"]).recharge, ["order"]).order,
            trustedOrigins,
          );
          return order.orderRef === expectedRef ? order : invalidProjection();
        },
      );
    },
  });
}
