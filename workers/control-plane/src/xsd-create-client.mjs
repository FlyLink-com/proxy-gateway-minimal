// XSD create-entry client (money batch production recharge port).
// Mirrors BWH xsd-payment-runtime create contract: POST form to
// https://www.xsd8866.com/api/gaia/unifiedorder, MD5 form signature
// (protocol-mandated), channel 1917 alipay / 1923 wechat_pay,
// response {code:"200",error,datas:{code_url}}. Config is injected
// via env at switch time; absent/malformed config fails closed
// before any order row is written. Secret values never logged.

import { xsdFormSignature } from "./xsd-callback.mjs";

const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CHANNELS = Object.freeze({ alipay: "1917", wechat_pay: "1923" });
export const XSD_ACTION_ORIGIN = "https://www.xsd8866.com";

function reject(code) { throw Object.assign(new Error(code), { code }); }

function httpsUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) return null;
  return url.toString();
}

// Returns a createEntry function or null when config is absent or
// malformed (caller fails closed, zero writes).
export function xsdCreateEntryFromEnv(env, fetchImpl = fetch) {
  const merchantId = env?.XSD_MERCHANT_ID;
  const merchantSecret = env?.XSD_CALLBACK_SECRET;
  const paymentMethod = env?.XSD_PAYMENT_METHOD;
  const notifyUrl = httpsUrl(env?.XSD_NOTIFY_URL);
  const returnUrl = httpsUrl(env?.XSD_RETURN_URL);
  if (!SAFE_REF_RE.test(merchantId ?? "")
      || typeof merchantSecret !== "string" || merchantSecret.length < 16
      || !Object.hasOwn(CHANNELS, paymentMethod ?? "")
      || !notifyUrl || !returnUrl
      || typeof fetchImpl !== "function") {
    return null;
  }
  return async function createXsdEntry({ paymentOrderRef, amountMinor }) {
    if (!SAFE_REF_RE.test(paymentOrderRef ?? "")
        || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
      reject("payment_config_invalid");
    }
    const fields = {
      mch_order_no: paymentOrderRef,
      amount: (amountMinor / 100).toFixed(2),
      notifyurl: notifyUrl,
      callbackurl: returnUrl,
      mchId: merchantId,
      channel: CHANNELS[paymentMethod],
      format: "json",
    };
    fields.sign = xsdFormSignature(fields, merchantSecret);
    let response;
    try {
      response = await fetchImpl(`${XSD_ACTION_ORIGIN}/api/gaia/unifiedorder`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
        body: new URLSearchParams(fields).toString(),
        redirect: "error",
      });
    } catch { reject("recharge_order_not_created"); }
    if (!response || response.status < 200 || response.status > 299) {
      reject("recharge_order_not_created");
    }
    let body;
    try { body = await response.json(); } catch { reject("recharge_order_not_created"); }
    const url = httpsUrl(body?.datas?.code_url);
    if (body?.code !== "200" || !url || new URL(url).origin !== XSD_ACTION_ORIGIN) {
      reject("recharge_order_not_created");
    }
    return { url };
  };
}
