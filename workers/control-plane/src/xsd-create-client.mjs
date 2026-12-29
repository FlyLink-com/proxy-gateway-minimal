// XSD create-entry client (money batch production recharge port).
// Mirrors BWH xsd-payment-runtime create contract: POST form to
// https://www.xsd8866.com/api/gaia/unifiedorder, MD5 form signature
// (protocol-mandated), channel 1917 alipay / 1923 wechat_pay,
// response {code:"200",error,datas:{code_url}}. Alipay returns an
// https://www.xsd8866.com hosted page; WeChat native returns a
// weixin://wxpay/bizpayurl?pr=... QR payload (not an https URL).
// Pinning code_url to the XSD https origin rejected every WeChat
// entry (2026-12-24: 7/7 wechat orders stuck 'created', alipay
// unaffected). Config is injected via env at switch time;
// absent/malformed config fails closed before any order row is
// written. Secret values never logged.

import { xsdFormSignature } from "./xsd-callback.mjs";
import { log } from "./structured-log.mjs";
import {
  isWechatAmountSupported,
  WECHAT_AMOUNT_NOT_SUPPORTED_CODE,
  WECHAT_AMOUNT_NOT_SUPPORTED_MESSAGE,
} from "./wechat-amount-policy.mjs";

const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CHANNELS = Object.freeze({ alipay: "1917", wechat_pay: "1923" });
export const XSD_ACTION_ORIGIN = "https://www.xsd8866.com";

function reject(code) { throw Object.assign(new Error(code), { code }); }

// Sanitized provider failure evidence for Worker logs: code/error
// only, never credentials, order refs, or the entry URL. Without
// this every provider rejection collapses into one generic code
// and the failure layer cannot be identified from logs.
function logEntryFailure(stage, body, codeUrl) {
  // Keep Unicode: XSD error text is Chinese (e.g. 金额错误), and
  // stripping non-ASCII left only punctuation in the log.
  const clean = (value) => typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]/gu, "").slice(0, 120) : null;
  // Desensitized entry shape only (scheme/host): enough to tell a
  // URL-shape rejection from a provider rejection, never the full
  // code_url (its pr token is a payment credential).
  let entryScheme = null; let entryHost = null;
  if (typeof codeUrl === "string") {
    try {
      const parsed = new URL(codeUrl);
      entryScheme = clean(parsed.protocol.replace(/:$/, ""));
      entryHost = clean(parsed.hostname);
    } catch { entryScheme = "unparseable"; }
  }
  log("error", "xsd_create_entry_failed", {
    subjectRef: "payment:xsd", stage,
    providerCode: clean(body?.code), providerError: clean(body?.error),
    entryScheme, entryHost,
  });
}

function httpsUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) return null;
  return url.toString();
}

// WeChat native payload: weixin://wxpay/bizpayurl?... with a
// non-empty pr parameter. The first fix (2026-12-24, #1170)
// pinned the exact single-parameter shape with a narrow token
// charset, and production WeChat creates STILL all rejected
// (12/12 'created', alipay entry_ready) — the real XSD payload
// differs from that assumed shape in some detail (extra
// parameters and/or token characters outside the narrow set).
// Accept the provider payload as-is within hard safety bounds:
// wxpay host only, bizpayurl path only, no credentials/port,
// no whitespace/control/markup delimiters, bounded length.
// The value is only ever rendered as a QR payload (aggregate
// cashier preferred) or handed to WeChat; it is never fetched
// or navigated to by a desktop browser.
const UNSAFE_ENTRY_CHARS = /[\s\u0000-\u001f\u007f<>"'`\\]/u;
function wechatEntryUrl(value) {
  if (typeof value !== "string" || value.length > 2048
      || UNSAFE_ENTRY_CHARS.test(value)) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "weixin:" || url.hostname !== "wxpay"
      || !url.pathname.startsWith("/bizpayurl")
      || url.username || url.password || url.port) return null;
  const pr = url.searchParams.get("pr");
  if (!pr) return null;
  return value;
}

// XSD-hosted https entry: the apex action origin or any
// *.xsd8866.com subdomain (cashier hosts differ per channel),
// fragment allowed (SPA cashier routes ride in the fragment;
// frontends accept it only on this trusted host family).
function xsdHostedUrl(value) {
  if (typeof value !== "string" || value.length > 2048
      || UNSAFE_ENTRY_CHARS.test(value)) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (url.hostname !== "xsd8866.com" && !url.hostname.endsWith(".xsd8866.com")) return null;
  return value;
}

// Shared entry-URL validation (create client + recharge order
// obtain-entry): XSD-hosted https page for either channel, plus
// the WeChat native payload for wechat_pay only. An alipay
// order can never carry a weixin:// entry and no other
// scheme/host is ever accepted.
export function xsdEntryUrl(value, paymentMethod) {
  const hosted = xsdHostedUrl(value);
  if (hosted) return hosted;
  if (paymentMethod === "wechat_pay") return wechatEntryUrl(value);
  return null;
}

// Sanitized failure shape for diagnostics: stage + provider
// code + entry scheme/host/first-path-segment/query-keys/length
// bucket. Never the entry value or its token. Worker logs are
// not readable with the current token scopes, so the caller
// persists this shape on the failed order row (provider ref)
// where it can be read back from D1.
export function xsdEntryFailureShape(stage, body, codeUrl) {
  const clean = (v, n = 24) => typeof v === "string"
    ? v.replace(/[^A-Za-z0-9._:-]/gu, "_").slice(0, n) : "none";
  let scheme = "none"; let host = "none"; let path = "none"; let keys = "none";
  let len = 0;
  if (typeof codeUrl === "string") {
    len = codeUrl.length;
    try {
      const u = new URL(codeUrl);
      scheme = clean(u.protocol.replace(/:$/, ""), 12);
      host = clean(u.hostname, 40);
      path = clean(u.pathname.split("/").filter(Boolean)[0] ?? "root", 24);
      keys = clean([...u.searchParams.keys()].join(".") || "none", 40);
    } catch { scheme = "unparseable"; }
  }
  // Provider error text (e.g. 商户号不对) is the decisive layer
  // evidence; hex-encode a bounded prefix so it survives the
  // diag charset without carrying any credential material.
  let errHex = "none";
  if (typeof body?.error === "string" && body.error) {
    errHex = [...new TextEncoder().encode(body.error.slice(0, 24))]
      .map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 64);
  }
  return `diag-${clean(stage, 16)}-code${clean(body?.code, 12)}`
    + `-${scheme}-${host}-${path}-q${keys}-len${len}-e${errHex}`.slice(0, 200);
}

// Returns a createEntry function or null when config is absent or
// malformed (caller fails closed, zero writes).
export function xsdCreateEntryFromEnv(env, fetchImpl = fetch) {
  const merchantId = env?.XSD_MERCHANT_ID;
  const merchantSecret = env?.XSD_CALLBACK_SECRET;
  const paymentMethod = env?.XSD_PAYMENT_METHOD;
  const notifyUrl = httpsUrl(env?.XSD_NOTIFY_URL);
  const returnUrl = httpsUrl(env?.XSD_RETURN_URL);
  // Optional egress bridge: when a bridge URL + ingress key are
  // configured the signed form is POSTed to the bridge instead,
  // which forwards it verbatim. Direct fetch also works (proven
  // 2026-12-09); the bridge stays as an optional fallback.
  const bridgeUrl = httpsUrl(env?.XSD_CREATE_BRIDGE_URL);
  const bridgeKey = env?.XSD_CREATE_BRIDGE_KEY;
  const useBridge = Boolean(bridgeUrl)
    && typeof bridgeKey === "string" && bridgeKey.length >= 32;
  if (!SAFE_REF_RE.test(merchantId ?? "")
      || typeof merchantSecret !== "string" || merchantSecret.length < 16
      || !Object.hasOwn(CHANNELS, paymentMethod ?? "")
      || !notifyUrl || !returnUrl
      || typeof fetchImpl !== "function") {
    return null;
  }
  return async function createXsdEntry({ paymentOrderRef, amountMinor, paymentMethod: requestedMethod }) {
    const method = requestedMethod ?? paymentMethod;
    if (!SAFE_REF_RE.test(paymentOrderRef ?? "")
        || !Object.hasOwn(CHANNELS, method ?? "")
        || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
      reject("payment_config_invalid");
    }
    // Provider constraint, enforced before any XSD call so a
    // doomed WeChat order never reaches channel 1923.
    if (method === "wechat_pay" && !isWechatAmountSupported(amountMinor)) {
      throw Object.assign(
        new Error(WECHAT_AMOUNT_NOT_SUPPORTED_MESSAGE),
        { code: WECHAT_AMOUNT_NOT_SUPPORTED_CODE });
    }
    const fields = {
      mch_order_no: paymentOrderRef,
      amount: (amountMinor / 100).toFixed(2),
      notifyurl: notifyUrl,
      callbackurl: returnUrl,
      mchId: merchantId,
      channel: CHANNELS[method],
      format: "json",
    };
    fields.sign = xsdFormSignature(fields, merchantSecret);
    let response;
    try {
      response = await fetchImpl(
        useBridge ? bridgeUrl : `${XSD_ACTION_ORIGIN}/api/gaia/unifiedorder`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded; charset=utf-8",
          ...(useBridge ? { "x-flylink-ingress-key": bridgeKey } : {}),
        },
        body: new URLSearchParams(fields).toString(),
        // NOT "error": Workers fetch throws TypeError on
        // redirect:"error" unless the fetch_redirect_error compat
        // flag is set, so the request never leaves the Worker
        // (2026-12-09 recharge outage). "manual" surfaces a 3xx
        // response, which the non-2xx check below rejects.
        redirect: "manual",
      });
    } catch (error) {
      logEntryFailure("fetch", { code: error?.name, error: error?.message });
      throw Object.assign(new Error("recharge_order_not_created"), {
        code: "recharge_order_not_created",
        diagShape: xsdEntryFailureShape("fetch", { code: error?.name }, null),
      });
    }
    if (!response || response.status < 200 || response.status > 299) {
      logEntryFailure(`http_${response?.status ?? "none"}`, null);
      throw Object.assign(new Error("recharge_order_not_created"), {
        code: "recharge_order_not_created",
        diagShape: xsdEntryFailureShape(`http${response?.status ?? "none"}`, null, null),
      });
    }
    let body;
    try { body = await response.json(); } catch {
      logEntryFailure("invalid_json", null);
      throw Object.assign(new Error("recharge_order_not_created"), {
        code: "recharge_order_not_created",
        diagShape: xsdEntryFailureShape("invalid_json", null, null),
      });
    }
    // Entry field name is code_url in the documented contract;
    // accept the common aliases too, each still passing the
    // same strict scheme/host validation above.
    const datas = body?.datas ?? {};
    const rawEntry = datas.code_url ?? datas.pay_url ?? datas.payUrl
      ?? datas.qrcode_url ?? datas.qr_code_url ?? datas.url ?? null;
    const url = xsdEntryUrl(rawEntry, method);
    if (body?.code !== "200" || !url) {
      logEntryFailure("provider_rejected", body, rawEntry);
      throw Object.assign(new Error("recharge_order_not_created"), {
        code: "recharge_order_not_created",
        diagShape: xsdEntryFailureShape("provider", body, rawEntry),
      });
    }
    return { url };
  };
}
