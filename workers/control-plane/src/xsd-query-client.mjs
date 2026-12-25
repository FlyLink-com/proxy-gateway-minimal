// XSD order-query client for recharge reconciliation (Yi ruling
// 2026-12-10: callback-miss补账 via provider query verification).
// Mirrors BWH xsd-payment-runtime query contract: POST form to
// https://www.xsd8866.com/api/gaia/query with mch_order_no/mchId,
// MD5 form signature (protocol-mandated); response envelope
// {code:"200",error,datas:{mch_order_no,partnerorderid,amount,
// status,sign}} where datas.sign is verified with the merchant
// secret before any crediting. Query status "3" is succeeded /
// confirmed_charged, "00" pending, anything else
// reconciliation-required (xsd-payment-protocol-codec).
//
// The verified fact intentionally reuses the callback dedupe key
// xsd_sha256(scope + NUL + partnerorderid): if the provider
// callback arrives after a query-based credit (or vice versa) the
// second delivery replay-hits the same receipt and credits zero
// extra. Secret values never logged.

import { createHash, timingSafeEqual } from "node:crypto";
import {
  parseXsdAmountMinor, xsdFormSignature, xsdProviderOrderRefMapping,
} from "./xsd-callback.mjs";
import { XSD_ACTION_ORIGIN } from "./xsd-create-client.mjs";

const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function reject(code) { throw Object.assign(new Error(code), { code }); }

// Returns a queryOrder function or null when config is absent or
// malformed (caller fails closed, zero writes).
export function xsdQueryOrderFromEnv(env, fetchImpl = fetch) {
  const merchantId = env?.XSD_MERCHANT_ID;
  const merchantSecret = env?.XSD_CALLBACK_SECRET;
  const merchantScopeDigest = env?.XSD_MERCHANT_SCOPE_DIGEST;
  if (!SAFE_REF_RE.test(merchantId ?? "")
      || typeof merchantSecret !== "string" || merchantSecret.length < 16
      || typeof merchantScopeDigest !== "string"
      || !/^[a-f0-9]{64}$/.test(merchantScopeDigest)
      || typeof fetchImpl !== "function") {
    return null;
  }
  // paymentOrderRef here is the provider mch_order_no to query:
  // the internal ref, or its suffixed recovery ref when the entry
  // was obtained on a retry. The returned fact maps it back to
  // the internal order (providerOrderRef keeps the full ref).
  return async function queryXsdOrder({ paymentOrderRef }) {
    if (!SAFE_REF_RE.test(paymentOrderRef ?? "")) {
      reject("payment_config_invalid");
    }
    const fields = { mch_order_no: paymentOrderRef, mchId: merchantId };
    fields.sign = xsdFormSignature(fields, merchantSecret);
    let response;
    try {
      response = await fetchImpl(`${XSD_ACTION_ORIGIN}/api/gaia/query`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
        body: new URLSearchParams(fields).toString(),
        // See xsd-create-client: redirect:"error" never leaves the
        // Worker without the compat flag; "manual" + non-2xx check.
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      reject("recharge_query_failed");
    }
    if (!response || response.status < 200 || response.status > 299) {
      reject("recharge_query_failed");
    }
    let body;
    try { body = await response.json(); } catch {
      reject("recharge_query_failed");
    }
    const datas = body?.datas;
    if (body?.code !== "200" || !datas || typeof datas !== "object"
        || Array.isArray(datas)) {
      reject("recharge_query_failed");
    }
    // datas values must all be strings (form contract); the sign
    // covers every field except sign/format/attach/empty.
    const entries = Object.entries(datas);
    if (entries.length < 5 || entries.length > 16
        || entries.some(([, value]) => typeof value !== "string")) {
      reject("recharge_query_failed");
    }
    const { mch_order_no: orderRef, partnerorderid, amount, status, sign } = datas;
    if (orderRef !== paymentOrderRef
        || !SAFE_REF_RE.test(partnerorderid ?? "")
        || !/^-?\d{1,2}$/.test(status ?? "")
        || !/^[a-f0-9]{32}$/.test(sign ?? "")) {
      reject("recharge_query_failed");
    }
    const expected = xsdFormSignature(datas, merchantSecret);
    if (!timingSafeEqual(Buffer.from(sign, "utf8"), Buffer.from(expected, "utf8"))) {
      reject("callback_signature_invalid");
    }
    const amountMinor = parseXsdAmountMinor(amount);
    const mapping = xsdProviderOrderRefMapping(orderRef);
    if (status !== "3") {
      return {
        paymentOrderRef: mapping.paymentOrderRef, providerStatus: status,
        state: status === "00" ? "pending" : "reconciliation_required",
        amountMinor,
      };
    }
    return {
      paymentOrderRef: mapping.paymentOrderRef,
      providerStatus: status,
      state: "succeeded",
      providerOrderRef: orderRef,
      providerCaptureRef: partnerorderid,
      providerEventRef: partnerorderid,
      eventDedupeKey: "xsd_" + createHash("sha256")
        .update(`${merchantScopeDigest}\0${partnerorderid}`, "utf8")
        .digest("hex"),
      merchantScopeDigest,
      // Payload digest binds the verified query response (canonical
      // sorted form), distinct from a callback raw-body digest.
      payloadDigest: createHash("sha256").update(
        "xsd_query\0" + entries
          .filter(([key]) => key !== "sign")
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, value]) => `${key}=${value}`).join("&"),
        "utf8").digest("hex"),
      amountMinor,
      currency: "CNY",
      currencyExponent: 2,
    };
  };
}
