// Telegram message redaction (Phase A, 2026-12-29 review §3/§6-A).
//
// Subscription links, binding parameters, verification codes and
// access credentials must never reach the conversation preview, the
// stored message row, an Admin read projection, or a log line. This
// module is the single place that recognises them: the webhook
// projection redacts before anything is stored, and the Admin read
// handlers redact again on the way out so rows written before this
// change are masked without touching production data.
//
// Verification/binding parameters are only ever handled in memory
// while a webhook is being processed; the projection this module
// feeds carries placeholders only, so nothing downstream (storage,
// summary, logs) can persist the raw value.
//
// Placeholders are deliberately explicit so客服 can still see WHAT
// the user sent ("订阅链接已隐藏") without seeing the secret itself.

export const PLACEHOLDER_SUBSCRIPTION = "「订阅链接已隐藏」";
export const PLACEHOLDER_BIND = "「绑定请求」";
export const PLACEHOLDER_CODE = "「验证码已隐藏」";
export const PLACEHOLDER_CREDENTIAL = "「凭据已隐藏」";
export const PLACEHOLDER_LINK = "「链接已隐藏」";

// Media kinds are displayed by type only. Phase A stores no media
// file ids, so there is never an attachment to open; the label is
// the whole display contract (review §3.4).
const KIND_LABELS = Object.freeze({
  text: "文本",
  photo: "图片",
  video: "视频",
  video_note: "视频消息",
  voice: "语音",
  audio: "音频",
  document: "文件",
  sticker: "贴纸",
  animation: "动图",
  location: "位置",
  contact: "联系人",
  poll: "投票",
});

export function telegramKindLabel(kind) {
  return KIND_LABELS[kind] ?? "消息";
}

export function isTelegramMediaKind(kind) {
  return typeof kind === "string" && kind !== "text" && kind in KIND_LABELS;
}

// Characters that terminate a pasted link in chat text: whitespace,
// quotes/brackets and CJK punctuation a user types right after it.
const LINK_TAIL = "[^\\s<>\"'()，。；：、）】》」』]+";

// Query parameter names that carry credential material. A URL (or a
// bare assignment) using any of these is treated as a subscription /
// credential link, never shown as-is.
const SENSITIVE_PARAM =
  "(?:token|access[_-]?token|refresh[_-]?token|auth|authorization|secret|"
  + "password|passwd|pwd|api[_-]?key|key|uuid|sub|subscription|sign|signature|"
  + "credential|session|code|otp)";

const SUBSCRIPTION_HINT =
  /(?:sub(?:scribe|scription)?|clash|v2ray|sing-?box|shadowrocket|quantumult|surge|stash|token|uuid)/i;

function classifyUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl.startsWith("www.") ? `https://${rawUrl}` : rawUrl);
  } catch {
    return PLACEHOLDER_LINK;
  }
  const host = parsed.hostname.toLowerCase();
  // Bot deep links carry the binding parameter in ?start= / ?startapp=.
  if ((host === "t.me" || host === "telegram.me" || host === "telegram.dog")
      && (parsed.searchParams.has("start") || parsed.searchParams.has("startapp"))) {
    return PLACEHOLDER_BIND;
  }
  if (parsed.protocol === "tg:") {
    return parsed.searchParams.has("start") || parsed.searchParams.has("startapp")
      ? PLACEHOLDER_BIND : PLACEHOLDER_LINK;
  }
  if (parsed.username || parsed.password) return PLACEHOLDER_CREDENTIAL;
  const pathAndQuery = `${parsed.pathname}${parsed.search}`;
  if (SUBSCRIPTION_HINT.test(pathAndQuery)) return PLACEHOLDER_SUBSCRIPTION;
  for (const [name, value] of parsed.searchParams) {
    if (new RegExp(`^${SENSITIVE_PARAM}$`, "i").test(name)
        || value.length >= 20) {
      return PLACEHOLDER_SUBSCRIPTION;
    }
  }
  // An opaque path segment is credential-shaped even without a query.
  const opaqueSegment = parsed.pathname.split("/")
    .some((segment) => /^[A-Za-z0-9_-]{24,}$/.test(segment)
      || (/^[A-Za-z0-9_-]{20,}$/.test(segment)
        && /[A-Za-z]/.test(segment) && /[0-9]/.test(segment)
        && !/^[a-z]+(?:-[a-z]+)+-[0-9]{4}$/.test(segment)));
  if (opaqueSegment) return PLACEHOLDER_SUBSCRIPTION;
  if (parsed.search || parsed.hash) return PLACEHOLDER_LINK;
  // A plain site link with no query/fragment carries no credential
  // material; keep it so客服 can see what the user referenced.
  return rawUrl;
}

export function redactTelegramText(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  let out = value;

  // Private key blocks first: they span lines and contain long
  // base64 runs the later token rules would only partly cover.
  out = out.replace(
    /-----BEGIN[^-]*-----[\s\S]*?(?:-----END[^-]*-----|$)/g,
    PLACEHOLDER_CREDENTIAL);

  // Telegram bot tokens and JWTs are unambiguous credentials.
  out = out.replace(/\b[0-9]{8,10}:[A-Za-z0-9_-]{30,}\b/g,
    PLACEHOLDER_CREDENTIAL);
  out = out.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g,
    PLACEHOLDER_CREDENTIAL);

  // Proxy protocol links are subscription credentials in one string.
  out = out.replace(
    new RegExp(
      `\\b(?:vmess|vless|trojan|ssr?|hysteria2?|tuic|wireguard|socks5?)://${LINK_TAIL}`,
      "gi"),
    PLACEHOLDER_SUBSCRIPTION);

  // Bot deep links and any other URL: classified per link so a plain
  // public link survives but anything credential-shaped does not.
  out = out.replace(
    new RegExp(`\\b(?:https?://|tg://|www\\.)${LINK_TAIL}`, "gi"),
    (match) => classifyUrl(match));

  // Bare host/path subscription links pasted without a scheme.
  out = out.replace(
    new RegExp(
      `\\b(?:[a-z0-9-]+\\.)+[a-z]{2,}(?:/${LINK_TAIL})?`, "gi"),
    (match) => (SUBSCRIPTION_HINT.test(match)
      || new RegExp(`[?&]${SENSITIVE_PARAM}=`, "i").test(match)
      ? PLACEHOLDER_SUBSCRIPTION : match));

  // Binding commands and labelled binding parameters. The parameter
  // itself is a one-time credential: only the fact of the request is
  // displayable.
  out = out.replace(
    /\/(?:start|bind)(?:@[A-Za-z0-9_]+)?\s+[A-Za-z0-9_-]{4,}/gi,
    PLACEHOLDER_BIND);
  out = out.replace(
    /(?:绑定码|绑定代码|绑定参数|绑定凭据|bind(?:ing)?[_-]?(?:code|token|param)?|start[_-]?(?:code|token|param))\s*(?:是|为|:|：|=)\s*\S+/gi,
    PLACEHOLDER_BIND);
  out = out.replace(/\b(?:start|bind)\s*=\s*[^\s&，。；]+/gi, PLACEHOLDER_BIND);

  // Verification codes, labelled in either order.
  out = out.replace(
    /(?:验证码|校验码|动态码|短信码|verification\s*code|otp|code)\s*(?:是|为|:|：|=)?\s*(?:[0-9]{3,4}[- ][0-9]{3,4}|[0-9]{4,8}|(?=[A-Za-z0-9]*[0-9])[A-Za-z0-9]{4,10})\b/gi,
    PLACEHOLDER_CODE);
  out = out.replace(
    /\b[0-9]{4,8}\b\s*(?:是|为)?\s*(?:您的|你的)?(?:验证码|校验码|动态码)/g,
    PLACEHOLDER_CODE);

  // Labelled credentials and bearer tokens.
  out = out.replace(
    /\bBearer\s+\S+/gi, PLACEHOLDER_CREDENTIAL);
  out = out.replace(
    new RegExp(
      `(?:密码|口令|密钥|凭据|兑换码|卡密|password|passwd|pwd|secret|api[_-]?key|access[_-]?token|authorization)\\s*(?:是|为|:|：|=)\\s*\\S+`,
      "gi"),
    PLACEHOLDER_CREDENTIAL);
  out = out.replace(
    /(?:密码|口令|password|passwd|token)\s+[A-Za-z0-9!@#$%^&*_+.-]{4,}/gi,
    PLACEHOLDER_CREDENTIAL);
  // Bare sensitive assignments (token=…, uuid=…, auth=…) outside a URL.
  out = out.replace(
    new RegExp(`\\b${SENSITIVE_PARAM}\\s*=\\s*[^\\s&，。；]+`, "gi"),
    (match) => (/^(?:code|otp)\s*=/i.test(match)
      ? PLACEHOLDER_CODE : PLACEHOLDER_CREDENTIAL));

  // Subscription/account UUIDs and long opaque tokens. A 32+ char
  // unbroken alphanumeric run in chat text is credential-shaped;
  // ordinary prose and short order numbers do not match.
  out = out.replace(
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    PLACEHOLDER_CREDENTIAL);
  out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, PLACEHOLDER_CREDENTIAL);
  out = out.replace(
    /\b[A-Z0-9]{4,6}(?:-[A-Z0-9]{4,6}){2,}\b/g, PLACEHOLDER_CREDENTIAL);
  out = out.replace(/\b[A-Za-z0-9_-]{32,}\b/g, PLACEHOLDER_CREDENTIAL);
  out = out.replace(/\b[A-Za-z0-9+/]{32,}={0,2}\b/g, PLACEHOLDER_CREDENTIAL);

  return out;
}
