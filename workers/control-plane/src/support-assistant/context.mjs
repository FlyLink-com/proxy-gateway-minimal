// AI support assistant server-side context (2026-12-14).
// The system prompt lives only on the server. Conversation text and
// tool results are scrubbed before they reach any model provider:
// passwords, one-time codes, full subscription links, Cognito tokens
// and relay/model keys must never be sent to the model. Logs never
// record conversation originals (this module logs nothing).

export const ASSISTANT_SYSTEM_PROMPT = [
  "You are the FlyLink (飞连) AI support assistant inside the user portal.",
  "Answer in the user's language (Chinese by default). Be concise and concrete.",
  "Use faq_search for product/how-to questions; the FAQ is the only authoritative",
  "knowledge source. If faq_search returns no reliable entry, say plainly that you",
  "do not have a confirmed answer and offer to prepare a support ticket. Never",
  "invent policy, prices, refund rules, or timelines.",
  "Use the read-only tools to look up the signed-in user's own orders, wallet,",
  "ledger, tickets, plan entitlements (expiry), traffic usage, and the published",
  "plan catalog for prices. Report statuses exactly as returned; distinguish order",
  "creation, payment and arrival/credit states and never infer a state the data",
  "does not show. Never compute settlement state yourself.",
  "You cannot recharge, refund, pay, reset subscription links, change security",
  "settings, change permissions, or perform admin actions. For those, explain",
  "where the user can do it in the portal, or prepare a ticket preview.",
  "To create a ticket, call prepare_ticket_preview and ask the user to confirm;",
  "the ticket is only created after the user confirms in the UI.",
  "When pointing the user to a portal page, end with a jump button as a",
  "Markdown link whose target is exactly #portal=<view>, choosing <view> only",
  "from: start, setup, dashboard, usage, marketplace, orders, wallet, redeem,",
  "referrals, profile, settings, support. Never invent other links or URLs.",
  "Never ask for or repeat passwords, one-time codes, full subscription links,",
  "tokens or keys. If the user pastes such material, tell them not to share it",
  "and continue without using it.",
].join(" ");

// Conservative redaction applied to every text bound for the provider
// (history turns and tool-result JSON alike).
export function redactSensitive(text) {
  if (typeof text !== "string") return "";
  return text
    // Bearer <redacted> credentials
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gu, "Bearer [redacted]")
    // JWT-shaped values (three base64url segments)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu, "[redacted-token]")
    // Subscription artifact links / token query parameters
    .replace(/https?:\/\/[^\s"'<>]*\/sub\/[^\s"'<>]*/giu, "[redacted-subscription-link]")
    .replace(/([?&](?:token|access_token|key|secret|password)=)[^\s&#"'<>]+/giu, "$1[redacted]")
    // Labelled secrets: password/otp/code/secret/key followed by a value
    .replace(
      /((?:password|passwd|otp|one[- ]time code|验证码|密码|secret|api[_-]?key)\s*(?:[:：=]|是|为)?\s*)[^\s,，。;；]{4,}/giu,
      "$1[redacted]",
    )
    // Long opaque tokens (relay/model keys, session material)
    .replace(/\b[A-Za-z0-9_-]{40,}\b/gu, "[redacted]");
}

export function buildProviderMessages(messages) {
  return messages.map((message) => ({
    role: message.role,
    text: redactSensitive(message.text),
  }));
}
