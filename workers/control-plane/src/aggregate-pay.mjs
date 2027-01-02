// Aggregate recharge QR landing (Yi 2026-12-16): one QR encodes
// this page instead of a single-channel XSD code_url, so both
// Alipay and WeChat can scan it. The page detects the scanning
// app from the UA and jumps to that channel's XSD entry; manual
// buttons cover every other case. Access is a per-order HMAC
// token (keyed by MONEY_DIGEST_HMAC_KEY, bound to orderRef +
// expiresAt) minted at order creation and returned transiently
// as nextAction.aggregateUrl; the token is never stored.
//
// Either method: create a sibling order for the same account and
// offer on that channel and redirect to its entry. Re-obtaining
// the original order's entry is impossible: XSD registered the
// first unifiedorder and answers a same mch_order_no retry with
// code 400 重复订单 and no entry (2026-12-26: Android alipay
// aggregate jump white-screened 支付暂不可用; wechat same-method
// had the same latent failure). The entry URL is transient and
// never stored, so a repeat scan whose sibling is already
// entry_ready cannot replay its URL either; it chains to a fresh
// sibling instead of re-calling XSD with a registered number.
// Superseded orders simply expire unpaid. If a user somehow pays
// more than one, each credits: money in equals Coins out, and
// each callback still credits exactly once per order. The
// original order's detail read resolves this sibling chain
// (findCreditedAggregateSibling) so Portal polling sees the
// credited sibling instead of waiting on the unpaid original.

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

const MAX_SIBLING_CHAIN = 12;

async function siblingKeyFor(key, orderRef, method) {
  return "agg-" + (await hmacHex(key,
    `aggregate-sibling\0${orderRef}\0${method}`)).slice(0, 40);
}

// The Portal tracks the original order it created, but an
// aggregate scan pays a sibling. Resolve the exact sibling
// chain (same deterministic keys creation used, looked up by
// the stored idempotency digest) so a credited sibling can be
// reported back on the original order's detail read (#1182
// P1). Exact linkage only: no amount/offer/time heuristics, so
// an unrelated credited order never marks this one paid.
// Additive feedback only -- any failure returns null and the
// caller serves the original row unchanged.
export async function findCreditedAggregateSibling(env, accountId, orderRef) {
  try {
    const key = tokenKey(env);
    const codec = moneyReceiptCodecFromEnv(env);
    if (!key || !codec || !env?.CONTROL_DB) return null;
    for (const method of METHODS) {
      let ref = orderRef;
      for (let link = 0; link < MAX_SIBLING_CHAIN; link += 1) {
        const siblingKey = await siblingKeyFor(key, ref, method);
        const keys = await codec.paymentOrder(
          "portal:" + accountId, siblingKey);
        const row = await env.CONTROL_DB.prepare(
          `SELECT * FROM platform_payment_orders WHERE account_id=?
             AND create_idempotency_key_digest IN (SELECT value FROM json_each(?))`)
          .bind(accountId, JSON.stringify(keys.read)).first();
        if (!row) break;
        if (row.status === "credited") return row;
        ref = row.payment_order_ref;
      }
    }
    return null;
  } catch {
    return null;
  }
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
    const { loadRechargeOffers } = await import("./recharge-offer-projection.mjs");
    const catalogOffer = (await loadRechargeOffers(env))
      ?.find((offer) => offer.offerRef === order.offer_ref) ?? null;
    if (!catalogOffer) return fail(503, "支付暂不可用，请稍后重试。");
    const { createRechargeOrderIsolated } = await import(
      "./commerce/recharge-referral-refund-isolated.mjs");
    const { rechargeBonusEnabled } = await import("./recharge-bonus-policy.mjs");
    let entryUrl = null;
    let siblingKey = await siblingKeyFor(key, orderRef, method);
    // First scan creates the sibling and returns its entry. A
    // repeat scan replays that sibling entry_ready with no URL
    // (transient, never stored); chain to a fresh sibling keyed
    // off the replayed one rather than re-calling XSD with its
    // registered mch_order_no. Traversing the existing chain
    // must not eat the budget for creating the next link: the
    // Nth scan replays N-1 siblings before creating one, so a
    // small attempt cap would white-screen repeat scans again.
    // Cap total chain length instead (anti-spam; the token also
    // dies with the original order's expiry) and answer a
    // readable re-order prompt past it, never 支付暂不可用.
    for (let attempt = 0; attempt < MAX_SIBLING_CHAIN && !entryUrl; attempt += 1) {
      const sibling = await createRechargeOrderIsolated({
        db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.mode,
        accountId: order.account_id, offerRef: order.offer_ref,
        idempotencyKey: siblingKey, identity: null,
        receiptCodec: moneyReceiptCodecFromEnv(env),
        paymentConfig: { adapterKey: "xsd_v1", paymentMethod: method,
          merchantBindingRef: "xsd_production_primary" },
        catalogOffer, createEntry,
        bonusEnabled: rechargeBonusEnabled(env),
      });
      if (sibling.order?.status === "credited") {
        return fail(200, "已支付到账，请返回钱包查看。");
      }
      entryUrl = sibling.order?.nextAction?.url ?? null;
      siblingKey = await siblingKeyFor(key, sibling.paymentOrderRef, method);
    }
    if (!entryUrl) return fail(410, "订单已过期，请返回钱包重新下单。");
    return new Response(null, {
      status: 302,
      headers: { location: entryUrl, "cache-control": "no-store",
        "referrer-policy": "no-referrer" },
    });
  } catch {
    return fail(503, "支付暂不可用，请稍后重试。");
  }
}
