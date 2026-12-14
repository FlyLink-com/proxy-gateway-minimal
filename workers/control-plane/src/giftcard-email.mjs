// Giftcard gift-email provider (2026-12-14).
//
// Email is an OPTIONAL delivery channel for a gift card the holder
// already possesses: the claim link carries the code, and whoever
// holds the link/code can claim it. The recipient address is never
// recorded and never restricts who may claim; it is used only as
// the `to` of this one send. The plaintext code exists only in the
// request, in memory, and inside the delivered email -- it is never
// stored, logged, or returned by the API.
//
// Provider: Resend (POST https://api.resend.com/emails). The route
// fails closed with 503 email_not_configured until BOTH
// RESEND_API_KEY and GIFTCARD_EMAIL_FROM (a sender on a verified
// domain, e.g. "Flink <gift@flinkvpn.com>") are configured as
// Worker bindings. Nothing here pretends a mail was sent: send()
// resolves only on a provider 2xx and throws a generic error
// otherwise, without provider detail.

export const GIFTCARD_EMAIL_FROM_ENV = "GIFTCARD_EMAIL_FROM";
export const RESEND_API_KEY_ENV = "RESEND_API_KEY";
export const GIFTCARD_CLAIM_ORIGIN_ENV = "GIFTCARD_CLAIM_ORIGIN";
export const DEFAULT_GIFTCARD_CLAIM_ORIGIN = "https://web.flinkvpn.com";

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const SEND_TIMEOUT_MS = 10_000;
// Pragmatic address shape: one @, dotted domain, no whitespace or
// header-breaking characters. Deliverability is the provider's job.
const EMAIL_PATTERN =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const FROM_PATTERN =
  /^(?:[^<>\u0000-\u001f\u007f]{1,64}<)?[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+>?$/;

export function isValidGiftEmailAddress(value) {
  return typeof value === "string"
    && value.length >= 3 && value.length <= 254
    && EMAIL_PATTERN.test(value);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function claimOriginOf(env) {
  const raw = env?.[GIFTCARD_CLAIM_ORIGIN_ENV];
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol === "https:" && !parsed.username
          && !parsed.password && !parsed.search && !parsed.hash) {
        return parsed.origin;
      }
    } catch { /* fall through to default */ }
  }
  return DEFAULT_GIFTCARD_CLAIM_ORIGIN;
}

export function giftcardClaimLink(env, code) {
  return `${claimOriginOf(env)}/#portal=redeem&code=${encodeURIComponent(code)}`;
}

function faceLine(preview) {
  if (preview.kind === "coins") {
    return `${preview.spec.amountUnits} Coins`;
  }
  const parts = [];
  if (preview.spec.monthlyTrafficGb) parts.push(`${preview.spec.monthlyTrafficGb}GB/月`);
  if (preview.spec.durationDays) parts.push(`${preview.spec.durationDays} 天`);
  return parts.length ? `订阅流量（${parts.join(" · ")}）` : "订阅流量";
}

// Build the mail. Title and the sender's optional message are
// untrusted text: HTML-escaped in the html part, verbatim (length-
// capped by the route) in the text part. The subject carries no
// user input.
export function buildGiftcardGiftEmail({ env, code, preview, message }) {
  const link = giftcardClaimLink(env, code);
  const face = faceLine(preview);
  const title = typeof preview.title === "string" ? preview.title : "";
  const claimEnd = typeof preview.claimEndAt === "string"
    ? preview.claimEndAt.slice(0, 10) : "";
  const note = typeof message === "string" ? message.trim() : "";
  const subject = "你收到一张 Flink 礼品卡";
  const textLines = [
    "你好，",
    "",
    `朋友送给你一张 Flink 礼品卡${title ? `「${title}」` : ""}，面额：${face}。`,
    ...(note ? ["", `朋友留言：${note}`] : []),
    "",
    `点击领取：${link}`,
    "",
    "领取说明：打开链接后登录或注册 Flink 账号即可领取，不必使用收到这封邮件的邮箱注册。礼品卡只能领取一次，谁先领取归谁，请勿转发这封邮件或链接。",
    ...(claimEnd ? [`请在 ${claimEnd} 前领取，逾期失效。`] : []),
    "",
    "—— Flink",
  ];
  const html = [
    "<!doctype html><html><body style=\"font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:#111;line-height:1.6\">",
    "<p>你好，</p>",
    `<p>朋友送给你一张 <strong>Flink 礼品卡</strong>${title ? `「${escapeHtml(title)}」` : ""}，面额：<strong>${escapeHtml(face)}</strong>。</p>`,
    ...(note
      ? [`<p style="border-left:3px solid #ddd;padding-left:12px;color:#333">朋友留言：${escapeHtml(note).replaceAll("\n", "<br>")}</p>`]
      : []),
    `<p><a href="${escapeHtml(link)}" style="display:inline-block;background:#111;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none">点击领取礼品卡</a></p>`,
    `<p style="color:#555;font-size:13px">按钮打不开时复制这个链接到浏览器：<br>${escapeHtml(link)}</p>`,
    "<p style=\"color:#555;font-size:13px\">领取说明：打开链接后登录或注册 Flink 账号即可领取，不必使用收到这封邮件的邮箱注册。礼品卡只能领取一次，谁先领取归谁，请勿转发这封邮件或链接。</p>",
    ...(claimEnd
      ? [`<p style="color:#555;font-size:13px">请在 ${escapeHtml(claimEnd)} 前领取，逾期失效。</p>`]
      : []),
    "<p>—— Flink</p>",
    "</body></html>",
  ].join("\n");
  return { subject, text: textLines.join("\n"), html, claimLink: link };
}

// Returns null when the provider is not fully configured; the
// caller answers 503 email_not_configured. fetchImpl is injectable
// for tests; production uses the global fetch.
export function resolveGiftcardEmailProvider(env, fetchImpl) {
  const apiKey = env?.[RESEND_API_KEY_ENV];
  const from = env?.[GIFTCARD_EMAIL_FROM_ENV];
  if (typeof apiKey !== "string" || !apiKey.trim()
      || typeof from !== "string" || !FROM_PATTERN.test(from.trim())) {
    return null;
  }
  const doFetch = typeof fetchImpl === "function" ? fetchImpl : fetch;
  return Object.freeze({
    async send({ to, subject, text, html, idempotencyKey }) {
      let response;
      try {
        response = await doFetch(RESEND_ENDPOINT, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey.trim()}`,
            "content-type": "application/json",
            // Provider-side dedupe: a client retry with the same
            // Idempotency-Key (response lost after the provider
            // accepted) must not deliver a second mail.
            ...(typeof idempotencyKey === "string" && idempotencyKey
              ? { "idempotency-key": idempotencyKey } : {}),
          },
          body: JSON.stringify({ from: from.trim(), to: [to], subject, text, html }),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
      } catch {
        throw new Error("giftcard_email_send_failed");
      }
      if (!response || response.status < 200 || response.status >= 300) {
        throw new Error("giftcard_email_send_failed");
      }
      return { sent: true };
    },
  });
}
