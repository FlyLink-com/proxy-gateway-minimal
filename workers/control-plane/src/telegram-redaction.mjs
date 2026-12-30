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
  "(?:token|access[_-]?token|refresh[_-]?token|auth|authorization|"
  + "secret[ _-]?key|private[ _-]?key|secret|"
  + "password|passwd|pwd|api[ _-]?key|key|uuid|sub|subscription|sign|signature|"
  + "credential|session|code|otp)";

const SUBSCRIPTION_HINT =
  /(?:sub(?:scribe|scription)?|clash|v2ray|sing-?box|shadowrocket|quantumult|surge|stash|token|uuid)/i;

// Connector sequence between a label and its value: an optional
// copula (是/为/就是) followed by an optional colon/equals, or just
// the punctuation — 验证码是：739201, 验证码为: 739201, 绑定码就是：…,
// bind code: …. The English copula is kept separate because prose
// like "password is wrong" / "token is growing" must survive: an
// "is" connector only counts when the value itself is
// credential-shaped (letters and digits mixed), while a Chinese
// copula or explicit punctuation labels the value outright.
const CONNECTOR_COPULA_OR_PUNCT =
  "(?:\\s*(?:就是|是|为)\\s*(?:[:：=]\\s*)?|\\s*[:：=]\\s*)";
const CONNECTOR_IS = "\\s+is\\b\\s*(?:[:：=]\\s*)?";
const BRACKET_OPEN = "[【（(\\[「『《]";
const BRACKET_CLOSE = "[】）)\\]」』》]";
// A credential-shaped bare value: 4+ token-charset chars with at
// least one letter and one digit (XyZ9Ab12Qw), as opposed to an
// ordinary English word after a label (bind account, token
// economy, password manager), which is prose, not a secret.
const MIXED_TOKEN_VALUE =
  "(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])"
  + "[A-Za-z0-9][A-Za-z0-9_-]{3,}";

// Short-link path prefixes: /link/<code> and /s/<code> are how
// subscription/short links are actually pasted, and their codes are
// far shorter than a full token, so these prefixes are judged
// strictly (any mixed alphanumeric code of 6+ chars).
const SHORT_LINK_PREFIX = new Set(["link", "s"]);

// Public content/order path prefixes whose following segment is an
// ordinary article/product/order identifier, not a credential; the
// general opaque-segment rule below does not apply to them.
const PUBLIC_ID_PREFIX = new Set([
  "order", "orders", "article", "articles", "post", "posts",
  "product", "products", "item", "items", "video", "videos",
  "watch", "news", "blog", "page", "pages",
]);

// A credential-shaped path segment: letters and digits interleaved
// (abc123def456, AbC123xYz9QwEr), as opposed to a word slug with a
// year/order number stuck on one end (gettingstarted2026,
// AB202612290001), which has at most two letter<->digit transitions.
function isOpaqueSegment(segment) {
  if (/^[A-Za-z0-9_-]{24,}$/.test(segment)) return true;
  if (/^[A-Za-z0-9_-]{20,}$/.test(segment)
      && /[A-Za-z]/.test(segment) && /[0-9]/.test(segment)
      && !/^[a-z]+(?:-[a-z]+)+-[0-9]{4}$/.test(segment)) return true;
  if (!/^[A-Za-z0-9]{12,}$/.test(segment)) return false;
  if (!/[A-Za-z]/.test(segment) || !/[0-9]/.test(segment)) return false;
  let transitions = 0;
  for (let i = 1; i < segment.length; i += 1) {
    if (/[0-9]/.test(segment[i]) !== /[0-9]/.test(segment[i - 1])) {
      transitions += 1;
    }
  }
  return transitions >= 3;
}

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
  // An opaque path segment is credential-shaped even without a
  // query. Short-link prefixes (/link/, /s/) are strict at 6+
  // mixed chars; elsewhere a 12+ interleaved letter/digit segment
  // counts, except after a public content/order prefix.
  const segments = parsed.pathname.split("/").filter(Boolean);
  const opaqueSegment = segments.some((segment, index) => {
    const prefix = (segments[index - 1] ?? "").toLowerCase();
    if (SHORT_LINK_PREFIX.has(prefix)) {
      return /^[A-Za-z0-9_-]{6,}$/.test(segment)
        && /[A-Za-z]/.test(segment) && /[0-9]/.test(segment);
    }
    if (PUBLIC_ID_PREFIX.has(prefix)) return false;
    return isOpaqueSegment(segment);
  });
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
      `\\b(?:vmess|vless|trojan|ssr?|hysteria2?|hy2|tuic|wireguard|socks5?)://${LINK_TAIL}`,
      "gi"),
    PLACEHOLDER_SUBSCRIPTION);

  // Bot deep links and any other URL: classified per link so a plain
  // public link survives but anything credential-shaped does not.
  out = out.replace(
    new RegExp(`\\b(?:https?://|tg://|www\\.)${LINK_TAIL}`, "gi"),
    (match) => classifyUrl(match));

  // Bare host/path links pasted without a scheme go through the
  // same classification as full URLs, so a bare short link
  // (example.com/s/abc123def456) is caught while a bare public
  // page (flinkvpn.com/install) or plain domain mention survives.
  out = out.replace(
    new RegExp(
      `\\b(?:[a-z0-9-]+\\.)+[a-z]{2,}(?:/${LINK_TAIL})?`, "gi"),
    (match) => {
      if (SUBSCRIPTION_HINT.test(match)
          || new RegExp(`[?&]${SENSITIVE_PARAM}=`, "i").test(match)) {
        return PLACEHOLDER_SUBSCRIPTION;
      }
      if (!match.includes("/") && !match.includes("?")) return match;
      const classified = classifyUrl(`https://${match}`);
      // classifyUrl echoes its input for a plain public link; keep
      // the user's bare form instead of inventing a scheme.
      return classified === `https://${match}` ? match : classified;
    });

  // Binding commands and labelled binding parameters. The parameter
  // itself is a one-time credential: only the fact of the request is
  // displayable. The label may be followed by a connector sequence
  // (绑定码是：…, 绑定码就是：…, bind code: …, binding code: …), by a
  // bracket pair around the value (绑定码【AbC123】), or by nothing
  // but a space (绑定码 AbC123xYz 就这个); the value charset is the
  // Telegram start-parameter charset, so prose after the label
  // (绑定码是什么) never matches. An English label separated from
  // its value by a bare space only counts when the value is
  // credential-shaped, so "please bind account first" and the slug
  // in /help/how-to-bind-account survive.
  out = out.replace(
    /\/(?:start|bind)(?:@[A-Za-z0-9_]+)?\s+[A-Za-z0-9_-]{4,}/gi,
    PLACEHOLDER_BIND);
  const BIND_VALUE = "[A-Za-z0-9][A-Za-z0-9_-]{3,}";
  const BIND_LABEL_EN =
    "(?:bind(?:ing)?(?:[ _-]?(?:code|token|param(?:eter)?))?"
    + "|start[ _-]?(?:code|token|param(?:eter)?))(?![A-Za-z])";
  // Chinese label: connector sequence, bracket, space, or the value
  // glued straight on — all label the value.
  out = out.replace(
    new RegExp(
      "(?:绑定码|绑定代码|绑定参数|绑定凭据)"
      + `(?:${CONNECTOR_COPULA_OR_PUNCT})?\\s*`
      + `${BRACKET_OPEN}?\\s*${BIND_VALUE}\\s*${BRACKET_CLOSE}?`,
      "gi"),
    PLACEHOLDER_BIND);
  // English label with an explicit connector or bracket pair.
  out = out.replace(
    new RegExp(
      `${BIND_LABEL_EN}${CONNECTOR_COPULA_OR_PUNCT}\\s*`
      + `${BRACKET_OPEN}?\\s*${BIND_VALUE}\\s*${BRACKET_CLOSE}?`,
      "gi"),
    PLACEHOLDER_BIND);
  out = out.replace(
    new RegExp(
      `${BIND_LABEL_EN}${CONNECTOR_IS}\\s*`
      + `${BRACKET_OPEN}?\\s*${MIXED_TOKEN_VALUE}\\s*${BRACKET_CLOSE}?`,
      "gi"),
    PLACEHOLDER_BIND);
  out = out.replace(
    new RegExp(
      `${BIND_LABEL_EN}\\s*${BRACKET_OPEN}\\s*${BIND_VALUE}`
      + `\\s*${BRACKET_CLOSE}`,
      "gi"),
    PLACEHOLDER_BIND);
  // English label, bare space: credential-shaped values only.
  out = out.replace(
    new RegExp(`${BIND_LABEL_EN}\\s+${MIXED_TOKEN_VALUE}`, "gi"),
    PLACEHOLDER_BIND);
  // Reverse order: AbC123xYz（绑定码）.
  out = out.replace(
    /\b[A-Za-z0-9_-]{4,}\s*[【（(\[「『《]\s*(?:绑定码|绑定代码|绑定参数)\s*[】）)\]」』》]/g,
    PLACEHOLDER_BIND);
  out = out.replace(/\b(?:start|bind)\s*=\s*[^\s&，。；]+/gi, PLACEHOLDER_BIND);

  // Verification codes, labelled in either order. Common shapes:
  // 验证码为【483920】, 验证码是：739201, 验证码是 48 39 20
  // (space/dash-grouped), 验证码是-804-613 (leading dash before a
  // grouped code), verification code is 739201, your code is
  // 739201, 4 8 3 9 2 0, and reverse 483920（验证码）. The code must
  // sit right next to the label (optional connector sequence and
  // brackets), so 验证码收不到 / 验证码有效期5分钟 never match.
  const CODE_VALUE = "(?:[0-9]{2,4}(?:[- ][0-9]{2,4}){1,3}"
    + "|[0-9](?: [0-9]){3,7}"
    + "|[0-9]{4,8}"
    + "|(?=[A-Za-z0-9]*[0-9])[A-Za-z0-9]{4,10})";
  out = out.replace(
    new RegExp(
      `${BRACKET_OPEN}?\\s*`
      + "(?:验证码|校验码|动态码|短信码|verification\\s*code|otp|code)"
      + `\\s*${BRACKET_CLOSE}?`
      + `(?:${CONNECTOR_COPULA_OR_PUNCT}|${CONNECTOR_IS})?\\s*`
      + `${BRACKET_OPEN}?\\s*-?${CODE_VALUE}\\s*${BRACKET_CLOSE}?(?![A-Za-z0-9])`,
      "gi"),
    PLACEHOLDER_CODE);
  out = out.replace(
    new RegExp(
      `${BRACKET_OPEN}?\\s*(?:${CODE_VALUE})\\s*${BRACKET_CLOSE}?`
      + `\\s*(?:就是|是|为)?\\s*${BRACKET_OPEN}?\\s*(?:您的|你的)?`
      + `(?:验证码|校验码|动态码|短信码)\\s*${BRACKET_CLOSE}?`,
      "g"),
    PLACEHOLDER_CODE);

  // Labelled credentials and bearer tokens. A Chinese copula or
  // explicit punctuation labels any value (密码是：…, 兑换码是：…,
  // password: …, api key: …, secret key: …, private key: … — the
  // two-word key labels allow a space, hyphen, underscore or no
  // separator); an English "is" or a bare space after an English
  // label only counts for credential-shaped values, so "password
  // manager recommendation", "token economy is growing fast",
  // "api key is required" and "api key management guide" survive
  // while "password is P9xQw8Er7" and "my api key is Mn8Bv6Cx4Z9"
  // do not.
  out = out.replace(
    /\bBearer\s+\S+/gi, PLACEHOLDER_CREDENTIAL);

  // JSON-style quoted credential fields: {"password":"…"},
  // 'api_key': '…', {"密码":"…"}. The quoted field name defeats
  // the label rules below (they expect the connector right after
  // the label), and a short value slips under every length rule,
  // so match the quoted pair directly and keep the field name
  // visible for客服. Escaped quotes (\"password\":\"…\") count
  // too. A bare (unquoted) value after a quoted credential field
  // is the same family; true/false/null are not credentials, and
  // a bare numeric code/otp needs 4+ digits so an API status
  // {"code":200} survives.
  const JSON_CREDENTIAL_LABEL =
    `(?:${SENSITIVE_PARAM}|client[_-]?secret`
    + "|密码|口令|密钥|凭据|兑换码|卡密)";
  const jsonPlaceholder = (label) => (/^(?:code|otp)$/i.test(label)
    ? PLACEHOLDER_CODE : PLACEHOLDER_CREDENTIAL);
  // The escape and plain branches must be mutually exclusive:
  // if the plain branch could also consume a backslash, an
  // unclosed quote followed by many backslashes backtracks
  // exponentially (#1211 review). Plain chars therefore exclude
  // backslash as well as the closing quote sequence. The escape
  // branch consumes a backslash plus ANY character ([\s\S], not
  // "."): a credential continued after a backslash + real
  // LF/CR/U+2028/U+2029 must still match and redact (#1213
  // review), and the branches stay disjoint so it stays linear.
  out = out.replace(
    new RegExp(
      `(\\\\?["'])(${JSON_CREDENTIAL_LABEL})\\1(\\s*:\\s*)`
      + `(\\\\?["'])(?:\\\\[\\s\\S]|(?!\\4|\\\\)[\\s\\S])*?\\4`,
      "gi"),
    (match, quote, label, colon, valueQuote) =>
      `${quote}${label}${quote}${colon}`
      + `${valueQuote}${jsonPlaceholder(label)}${valueQuote}`);
  out = out.replace(
    new RegExp(
      `(\\\\?["'])(${JSON_CREDENTIAL_LABEL})\\1(\\s*:\\s*)`
      + "([^\\s,}\\]]+)",
      "gi"),
    (match, quote, label, colon, value) => {
      if (/^\\?["']/.test(value)
          || /^(?:true|false|null)$/i.test(value)) return match;
      if (/^(?:code|otp)$/i.test(label)
          && !/^[0-9]{4,8}$/.test(value)
          && !/^(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])/
            .test(value)) return match;
      return `${quote}${label}${quote}${colon}${jsonPlaceholder(label)}`;
    });
  const CREDENTIAL_LABEL =
    "(?:密码|口令|密钥|凭据|兑换码|卡密|password|passwd|pwd"
    + "|secret[ _-]?key|private[ _-]?key|api[ _-]?key|secret"
    + "|access[_-]?token|authorization|token)";
  const CREDENTIAL_VALUE = "[^\\s，。；：、）】》」』]+";
  const MIXED_CREDENTIAL_VALUE =
    "(?=[A-Za-z0-9!@#$%^&*_+.-]*[0-9])"
    + "(?=[A-Za-z0-9!@#$%^&*_+.-]*[A-Za-z])"
    + "[A-Za-z0-9!@#$%^&*_+.-]{4,}";
  out = out.replace(
    new RegExp(
      `${CREDENTIAL_LABEL}${CONNECTOR_COPULA_OR_PUNCT}\\s*`
      + `${BRACKET_OPEN}?\\s*${CREDENTIAL_VALUE}\\s*${BRACKET_CLOSE}?`,
      "gi"),
    PLACEHOLDER_CREDENTIAL);
  out = out.replace(
    new RegExp(
      `${CREDENTIAL_LABEL}${CONNECTOR_IS}\\s*`
      + `${BRACKET_OPEN}?\\s*${MIXED_CREDENTIAL_VALUE}\\s*${BRACKET_CLOSE}?`,
      "gi"),
    PLACEHOLDER_CREDENTIAL);
  // Bracketed or space-only label: 密码【AbC123】, 兑换码 AbC123.
  // Chinese labels keep any value; English labels need a
  // credential-shaped one (see above).
  out = out.replace(
    new RegExp(
      "(?:密码|口令|密钥|凭据|兑换码|卡密|password|passwd|token"
      + "|secret[ _-]?key|private[ _-]?key|api[ _-]?key)"
      + `\\s*(?:就是|是|为)?\\s*${BRACKET_OPEN}\\s*${CREDENTIAL_VALUE}`
      + `\\s*${BRACKET_CLOSE}`,
      "gi"),
    PLACEHOLDER_CREDENTIAL);
  out = out.replace(
    /(?:密码|口令|密钥|兑换码|卡密)\s+[A-Za-z0-9!@#$%^&*_+.-]{4,}/gi,
    PLACEHOLDER_CREDENTIAL);
  out = out.replace(
    new RegExp(
      "(?:password|passwd|token|secret[ _-]?key|private[ _-]?key"
      + `|api[ _-]?key)\\s+${MIXED_CREDENTIAL_VALUE}`, "gi"),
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
