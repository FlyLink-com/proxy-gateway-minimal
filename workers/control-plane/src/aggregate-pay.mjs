// Aggregate recharge QR landing (Yi 2026-12-16): one QR encodes
// this page instead of a single-channel XSD code_url, so both
// Alipay and WeChat can scan it. The page detects the scanning
// app from the UA and jumps to that channel's XSD entry; manual
// buttons cover every other case. Access is a per-order HMAC
// token (keyed by MONEY_DIGEST_HMAC_KEY, bound to orderRef +
// expiresAt) minted at order creation and returned transiently
// as nextAction.aggregateUrl; the token is never stored.
//
// Same method as the order: re-obtain the provider entry for the
// stored provider mch_order_no (the internal ref, or its suffixed
// recovery ref) and redirect.
// Other method: create a sibling order for the same account and
// offer on that channel (idempotency key derived from the token,
// so repeat scans reuse it) and redirect to its entry. The
// original order simply expires unpaid. If a user somehow pays
// both orders, both credit: money in equals Coins out, and each
// callback still credits exactly once per order.

import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import { moneyReceiptCodecFromEnv } from "./money-digest-construction.mjs";
import {
  isWechatAmountSupported,
  WECHAT_AMOUNT_NOT_SUPPORTED_MESSAGE,
} from "./wechat-amount-policy.mjs";

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const METHODS = ["alipay", "wechat_pay"];

async function hmacHex(key, message) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign(
    "HMAC", cryptoKey, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

function tokenKey(env) {
  const key = env?.MONEY_DIGEST_HMAC_KEY;
  return typeof key === "string" && key.length >= 32 ? key : null;
}

export async function aggregatePayUrl(env, origin, order) {
  const key = tokenKey(env);
  if (!key || !order?.nextAction || order.status !== "entry_ready") return null;
  const token = (await hmacHex(key,
    `aggregate-pay\0${order.orderRef}\0${order.expiresAt}`)).slice(0, 40);
  return `${origin}/pay/recharge/${encodeURIComponent(order.orderRef)}?t=${token}`;
}

function page({ amountYuan, coins, token, orderRef, wechatSupported }) {
  const base = `/pay/recharge/${encodeURIComponent(orderRef)}?t=${token}`;
  return new Response(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>FlinkVPN 充值支付</title>
<style>body{font-family:system-ui,sans-serif;margin:0;padding:32px 20px;text-align:center;color:#111}
.amount{font-size:34px;font-weight:700;margin:12px 0 4px}.sub{color:#666;margin-bottom:28px}
a.btn{display:block;max-width:340px;margin:12px auto;padding:15px;border-radius:12px;
color:#fff;text-decoration:none;font-size:17px;font-weight:600}
.alipay{background:#1677ff}.wechat{background:#07c160}</style></head>
<body><div>FlinkVPN Coins 充值</div>
<div class="amount">¥${amountYuan}</div>
<div class="sub">到账 ${coins} Coins · 请选择支付方式</div>
<a class="btn alipay" href="${base}&m=alipay">支付宝支付</a>
${wechatSupported
    ? `<a class="btn wechat" href="${base}&m=wechat_pay">微信支付</a>`
    : `<div class="sub">微信支付仅支持30/50元，本金额请使用支付宝。</div>`}
<script>
var ua=navigator.userAgent||"";
${wechatSupported
    ? `if(/MicroMessenger/i.test(ua))location.replace("${base}&m=wechat_pay");
else `
    : ""}if(/AlipayClient/i.test(ua))location.replace("${base}&m=alipay");
</script></body></html>`, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

function fail(status, message) {
  return new Response(message, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
}

// GET /pay/recharge/:orderRef?t=<token>[&m=alipay|wechat_pay]
export async function handleAggregatePay(request, env, orderRef, options) {
  if (request.method !== "GET") return fail(405, "method not allowed");
  const key = tokenKey(env);
  if (!key || !REF_RE.test(orderRef ?? "")) return fail(404, "not found");
  const url = new URL(request.url);
  const token = url.searchParams.get("t") ?? "";
  const method = url.searchParams.get("m");
  if (method !== null && !METHODS.includes(method)) return fail(400, "invalid payment method");
  const order = await env.CONTROL_DB.prepare(
    "SELECT * FROM platform_payment_orders WHERE payment_order_ref=?")
    .bind(orderRef).first().catch(() => null);
  if (!order || order.adapter_key !== "xsd_v1") return fail(404, "not found");
  const expected = (await hmacHex(key,
    `aggregate-pay\0${orderRef}\0${order.expires_at}`)).slice(0, 40);
  if (token.length !== expected.length) return fail(403, "invalid link");
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) {
    diff |= token.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  if (diff !== 0) return fail(403, "invalid link");
  if (order.status === "credited") return fail(200, "已支付到账，请返回钱包查看。");
  if (!["created", "entry_ready", "pending"].includes(order.status)
      || Date.parse(order.expires_at) <= Date.now()) {
    return fail(410, "订单已过期，请返回钱包重新下单。");
  }
  if (!method) {
    return page({
      amountYuan: (Number(order.amount_minor) / 100).toFixed(2),
      coins: Number(order.expected_paid_coin_units),
      token, orderRef,
      wechatSupported: isWechatAmountSupported(Number(order.amount_minor)),
    });
  }
  // Direct ?m=wechat_pay on a non-30/50 order (stale QR, manual
  // link): refuse readably before creating a sibling order the
  // provider would reject. Alipay is never affected.
  if (method === "wechat_pay"
      && !isWechatAmountSupported(Number(order.amount_minor))) {
    return fail(400, WECHAT_AMOUNT_NOT_SUPPORTED_MESSAGE);
  }
  try {
    const gate = await resolveMoneyWriteGate(env, { allowProduction: true });
    if (gate.mode !== "production") return fail(503, "支付暂不可用，请稍后重试。");
    const { xsdCreateEntryFromEnv } = await import("./xsd-create-client.mjs");
    const createEntry = xsdCreateEntryFromEnv(env, options?.fetchImpl ?? fetch);
    if (!createEntry) return fail(503, "支付暂不可用，请稍后重试。");
    let entryUrl;
    if (method === order.payment_method) {
      const providerRef = typeof order.provider_order_ref === "string"
        && order.provider_order_ref
        && !order.provider_order_ref.startsWith("diag-")
        ? order.provider_order_ref : orderRef;
      entryUrl = (await createEntry({
        paymentOrderRef: providerRef,
        amountMinor: Number(order.amount_minor),
        paymentMethod: method,
      })).url;
    } else {
      const { projectRechargeOffers } = await import("./recharge-offer-projection.mjs");
      const catalogOffer = projectRechargeOffers(env.RECHARGE_OFFER_CATALOG_JSON)
        ?.find((offer) => offer.offerRef === order.offer_ref) ?? null;
      if (!catalogOffer) return fail(503, "支付暂不可用，请稍后重试。");
      const { createRechargeOrderIsolated } = await import(
        "./commerce/recharge-referral-refund-isolated.mjs");
      const siblingKey = "agg-" + (await hmacHex(key,
        `aggregate-sibling\0${orderRef}\0${method}`)).slice(0, 40);
      const sibling = await createRechargeOrderIsolated({
        db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.mode,
        accountId: order.account_id, offerRef: order.offer_ref,
        idempotencyKey: siblingKey, identity: null,
        receiptCodec: moneyReceiptCodecFromEnv(env),
        paymentConfig: { adapterKey: "xsd_v1", paymentMethod: method,
          merchantBindingRef: "xsd_production_primary" },
        catalogOffer, createEntry,
      });
      entryUrl = sibling.order?.nextAction?.url ?? (await createEntry({
        paymentOrderRef: sibling.order?.providerOrderRef ?? sibling.paymentOrderRef,
        amountMinor: Number(order.amount_minor),
        paymentMethod: method,
      })).url;
    }
    return new Response(null, {
      status: 302,
      headers: { location: entryUrl, "cache-control": "no-store",
        "referrer-policy": "no-referrer" },
    });
  } catch {
    return fail(503, "支付暂不可用，请稍后重试。");
  }
}
