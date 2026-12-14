// AI support assistant request validation (2026-12-14).
// The browser may only send conversation history as user/assistant
// text turns. system/developer/tool roles, forged tool results, and
// any extra field (including any account identifier) are rejected:
// the account always comes from the verified Cognito binding, never
// from the request body.

export const ASSISTANT_LIMITS = Object.freeze({
  maxBodyBytes: 32_768,
  maxMessages: 20,
  maxMessageChars: 2_000,
  maxTotalChars: 12_000,
  maxOutputChars: 8_000,
  maxToolRounds: 3,
  maxToolResultChars: 8_000,
  providerTimeoutMs: 30_000,
  toolTimeoutMs: 5_000,
});

export class AssistantValidationError extends Error {
  constructor(code = "invalid_body") {
    super(code);
    this.name = "AssistantValidationError";
    this.code = code;
  }
}

function fail() {
  throw new AssistantValidationError();
}

// parsed -> [{role, text}] or throws AssistantValidationError.
export function validateRespondBody(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail();
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== "messages") fail();
  const { messages } = parsed;
  if (!Array.isArray(messages)
      || messages.length < 1
      || messages.length > ASSISTANT_LIMITS.maxMessages) fail();
  let total = 0;
  const out = [];
  for (const message of messages) {
    if (!message || typeof message !== "object" || Array.isArray(message)) fail();
    const messageKeys = Object.keys(message).sort();
    if (messageKeys.length !== 2
        || messageKeys[0] !== "role"
        || messageKeys[1] !== "text") fail();
    if (message.role !== "user" && message.role !== "assistant") fail();
    if (typeof message.text !== "string") fail();
    const text = message.text.trim();
    const length = [...text].length;
    if (length < 1 || length > ASSISTANT_LIMITS.maxMessageChars) fail();
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) fail();
    total += length;
    if (total > ASSISTANT_LIMITS.maxTotalChars) fail();
    out.push({ role: message.role, text });
  }
  if (out[out.length - 1].role !== "user") fail();
  return out;
}
