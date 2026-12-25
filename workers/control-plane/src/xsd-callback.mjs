// XSD payment callback verification (money batch, Yi ruling
// 2026-12-08 option 3). Provider selected from production evidence:
// BWH runs PLATFORM_COIN_RECHARGE_ENABLED=true with
// PLATFORM_XSD_PAYMENT_ENABLED=true and PayPal sandbox / ChaoJiPay
// disabled, so XSD is the production provider.
//
// Mirrors the BWH XSD runtime contract
// (server/services/platform/xsd-payment-runtime.mjs): form fields
// mch_order_no, partnerorderid, status, mchId, amount, sign
// (+ optional attach); sign = md5(sorted "k=v" joined by "&",
// excluding sign/format/attach and empty values, + merchant
// secret); amount is a CNY decimal with exponent 2; callback
// status "1" is succeeded, "-1" pending, anything else
// reconciliation-required ("3"/"00" are query-interface states,
// per server/services/platform/xsd-payment-protocol-codec.mjs).
//
// The merchant secret is injected via env (XSD_CALLBACK_SECRET) by
// the deployment; this module never reads production credentials.
// Bad signature / wrong merchant / malformed form throws before
// any crediting, so a forged callback credits zero.

import { createHash, timingSafeEqual } from "node:crypto";

const EXPECTED_FIELDS = ["mch_order_no", "partnerorderid", "status", "mchId", "amount", "sign"];
const ALLOWED_FIELDS = new Set([...EXPECTED_FIELDS, "attach"]);
const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function reject(code) { throw Object.assign(new Error(code), { code }); }

export function xsdFormSignature(fields, merchantSecret) {
  const text = Object.keys(fields)
    .filter((key) => key !== "sign" && key !== "format" && key !== "attach" && fields[key] !== "")
    .sort()
    .map((key) => `${key}=${fields[key]}`)
    .join("&");
  // XSD protocol mandates MD5 form signing; not a general-purpose
  // hash choice. Verified with timingSafeEqual before crediting.
  // codeql[js/weak-cryptographic-algorithm]
  const hash = createHash("md5");
  return hash.update(`${text}${merchantSecret}`, "utf8").digest("hex");
}

// Recovery retries obtain the entry under a suffixed provider
// order ref ("<paymentOrderRef>-r<8 hex>") because XSD rejects a
// second unifiedorder with the same mch_order_no as 重复订单
// (2026-12-25: wechat 44 orders, 0 entry_ready). The callback
// therefore names the suffixed ref; map it back to the internal
// order while keeping the full ref as the provider identity, so
// the stored provider_order_ref must match exactly. Anything
// that does not match the strict suffix shape is its own
// internal ref (legacy / first-attempt orders).
const RECOVERY_PROVIDER_REF_RE = /^(payorder_[a-f0-9]{32})-r[a-f0-9]{8}$/;
export function xsdProviderOrderRefMapping(mchOrderNo) {
  const match = typeof mchOrderNo === "string"
    ? RECOVERY_PROVIDER_REF_RE.exec(mchOrderNo) : null;
  return {
    paymentOrderRef: match ? match[1] : mchOrderNo,
    providerOrderRef: mchOrderNo,
  };
}

export function parseXsdAmountMinor(value) {
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]*)\.[0-9]{2}$/.test(value)) {
    reject("callback_amount_invalid");
  }
  const amountMinor = Number(value.replace(".", ""));
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    reject("callback_amount_invalid");
  }
  return amountMinor;
}

// Verify a raw form body. Returns the crediting fact for a
// succeeded payment; throws a coded error otherwise (zero credit).
export function verifyXsdCallback({ rawBody, merchantId, merchantSecret, merchantScopeDigest }) {
  if (typeof merchantSecret !== "string" || merchantSecret.length < 16) {
    reject("callback_secret_required");
  }
  if (typeof merchantId !== "string" || !SAFE_REF_RE.test(merchantId)) {
    reject("callback_secret_required");
  }
  if (typeof rawBody !== "string" || rawBody.length < 1 || rawBody.length > 4096
      || /[\0\r\n]/.test(rawBody)) {
    reject("callback_body_invalid");
  }
  const entries = [...new URLSearchParams(rawBody).entries()];
  if (entries.length < EXPECTED_FIELDS.length || entries.length > ALLOWED_FIELDS.size
      || entries.some(([key]) => !ALLOWED_FIELDS.has(key))
      || new Set(entries.map(([key]) => key)).size !== entries.length) {
    reject("callback_body_invalid");
  }
  const fields = Object.fromEntries(entries);
  for (const key of EXPECTED_FIELDS) {
    if (!Object.hasOwn(fields, key) || fields[key] === "") reject("callback_body_invalid");
  }
  if (fields.mchId !== merchantId
      || !SAFE_REF_RE.test(fields.mch_order_no)
      || !SAFE_REF_RE.test(fields.partnerorderid)
      || !/^-?\d{1,2}$/.test(fields.status)) {
    reject("callback_body_invalid");
  }
  const expected = xsdFormSignature(fields, merchantSecret);
  const given = fields.sign;
  if (!/^[a-f0-9]{32}$/.test(given)
      || !timingSafeEqual(Buffer.from(given, "utf8"), Buffer.from(expected, "utf8"))) {
    reject("callback_signature_invalid");
  }
  const amountMinor = parseXsdAmountMinor(fields.amount);
  if (fields.status !== "1") {
    // Pending / failed / unknown: verified but not creditable.
    reject(fields.status === "-1" ? "payment_not_succeeded" : "payment_reconciliation_required");
  }
  // Verified fact mirrors BWH decodeVerifiedXsdCallback: provider
  // order ref is the mch_order_no we sent (the internal ref, or
  // its suffixed recovery ref mapped back above), capture ref is
  // partnerorderid,
  // event dedupe key is xsd_sha256(scope + NUL + capture) so a
  // pre-switch loaded receipt replay-hits under the legacy digest,
  // payload digest is sha256 of the raw form body. The merchant
  // scope digest is injected config (BWH
  // PLATFORM_XSD_MERCHANT_SCOPE_DIGEST); absent/invalid fails
  // closed before any crediting.
  if (typeof merchantScopeDigest !== "string"
      || !/^[a-f0-9]{64}$/.test(merchantScopeDigest)) {
    reject("callback_secret_required");
  }
  const mapping = xsdProviderOrderRefMapping(fields.mch_order_no);
  return {
    paymentOrderRef: mapping.paymentOrderRef,
    providerOrderRef: mapping.providerOrderRef,
    providerCaptureRef: fields.partnerorderid,
    providerEventRef: fields.partnerorderid,
    eventDedupeKey: "xsd_" + createHash("sha256")
      .update(`${merchantScopeDigest}\0${fields.partnerorderid}`, "utf8")
      .digest("hex"),
    merchantScopeDigest,
    payloadDigest: createHash("sha256").update(rawBody, "utf8").digest("hex"),
    amountMinor,
    currency: "CNY",
    currencyExponent: 2,
  };
}
