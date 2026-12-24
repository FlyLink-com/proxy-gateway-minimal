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
  console.error(JSON.stringify({
    event: "xsd_create_entry_failed", stage,
    providerCode: clean(body?.code), providerError: clean(body?.error),
    entryScheme, entryHost,
  }));
}

function httpsUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) return null;
  return url.toString();
}

// Strict WeChat native payload: exactly
// weixin://wxpay/bizpayurl?pr=<token>, single pr parameter, no
// credentials/port/fragment/extra parameters. The token charset
// excludes whitespace and URL/markup delimiters so the value is
// safe to render as a QR payload and to use as a redirect target
// inside the WeChat webview, and nothing else rides along.
const WECHAT_PR_RE = /^[A-Za-z0-9][A-Za-z0-9._~%=-]{0,1023}$/;
function wechatEntryUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "weixin:" || url.hostname !== "wxpay"
      || url.pathname !== "/bizpayurl"
      || url.username || url.password || url.port || url.hash) return null;
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== "pr") return null;
  if (!WECHAT_PR_RE.test(url.searchParams.get("pr") ?? "")) return null;
  return url.toString();
}

// Shared entry-URL validation (create client + recharge order
// obtain-entry): XSD-hosted https page for either channel, plus
// the strict WeChat native payload for wechat_pay only. An
// alipay order can never carry a weixin:// entry and no other
// scheme/host is ever accepted.
export function xsdEntryUrl(value, paymentMethod) {
  const hosted = httpsUrl(value);
  if (hosted && new URL(hosted).origin === XSD_ACTION_ORIGIN) return hosted;
  if (paymentMethod === "wechat_pay") return wechatEntryUrl(value);
  return null;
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
      reject("recharge_order_not_created");
    }
    if (!response || response.status < 200 || response.status > 299) {
      logEntryFailure(`http_${response?.status ?? "none"}`, null);
      reject("recharge_order_not_created");
    }
    let body;
    try { body = await response.json(); } catch {
      logEntryFailure("invalid_json", null);
      reject("recharge_order_not_created");
    }
    const url = xsdEntryUrl(body?.datas?.code_url, method);
    if (body?.code !== "200" || !url) {
      logEntryFailure("provider_rejected", body, body?.datas?.code_url);
      reject("recharge_order_not_created");
    }
    return { url };
  };
}
