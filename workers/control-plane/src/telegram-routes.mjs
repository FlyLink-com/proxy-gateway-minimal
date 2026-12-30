// Telegram Admin chat routes (2026-12-14, Yi approved).
//
// Webhook (Telegram -> relay -> Worker):
//   POST /v1/internal/telegram/webhook
//   Authenticity: X-Telegram-Bot-Api-Secret-Token header must equal
//   the TELEGRAM_WEBHOOK_SECRET Worker secret (set via setWebhook
//   secret_token). Missing secret binding fails closed (503);
//   wrong/missing header is 401. The bot token itself is never
//   stored in the Worker or D1 and this slice never sends messages.
// Admin read-only surface (canonical + /api/admin alias, same
// handlers, support.tickets.read capability re-checked here):
//   GET /v1/admin/telegram/conversations[?scope=private|group|channel|unknown]
//   GET /v1/admin/telegram/conversations/:chatId/messages
// Agent read-only reservation: a future agent surface may read the
// same two projections behind its own gate; phase 1 deliberately
// mounts no agent route and no outbound/send path at all.
//
// Phase A hardening (2026-12-29 review §3/§6-A):
// - Redaction: subscription links, binding parameters, verification
//   codes and access credentials are replaced with placeholders in
//   the projection, before the preview is derived and before any
//   row is written; nothing in this module logs message text. Admin
//   reads redact again so pre-existing rows are masked on return
//   without modifying stored data. Raw verification/binding values
//   exist only in memory during webhook processing, never in the
//   projection, storage, summary or logs.
// - Private/group split: a chat counts as private only when the
//   update explicitly says chat.type=private AND the sender is a
//   valid human (from.id present, is_bot === false). A missing or
//   unknown chat type is stored as "unknown", never inferred as
//   private; group/supergroup/channel keep their own marking and
//   the list can be filtered by scope so group chats never enter
//   the private口径.
// - Duplicate/late/edit handling: first-processing is decided
//   before any summary or count is touched. A duplicate update_id
//   or (chat_id, message_id) changes nothing; a late older message
//   is stored and counted but never overwrites the newer preview
//   or last_message_at; an edit only updates the already-redacted
//   display fields and never re-executes anything.
// - Media: kinds are displayed by label （图片/语音/文件…); no media
//   file ids are stored, so no attachment entry is ever offered
//   (attachmentAvailable is always false in this phase).
//
// Idempotency: update_id is the messages primary key and
// (chat_id, message_id) is unique, so Telegram webhook retries
// store nothing twice. An edited_message carries a NEW update_id
// for an EXISTING (chat_id, message_id): it updates the stored row
// in place and never increments the conversation count. Only
// display fields are kept (chat/from names, kind, redacted
// text/caption capped at 4096 chars); media file ids, raw update
// JSON and tokens are never stored.

import { authenticateAdmin } from "./admin-auth.mjs";
import {
  SUPPORT_TICKETS_READ,
  resolveSupportCapabilitiesAndRole,
  hasSupportCapability,
} from "./support-capabilities.mjs";
import {
  isTelegramMediaKind,
  redactTelegramText,
  telegramKindLabel,
} from "./telegram-redaction.mjs";

const MAX_BODY_BYTES = 65536;
const MAX_TEXT_CHARS = 4096;
const MAX_PREVIEW_CHARS = 120;
const LIST_LIMIT_DEFAULT = 50;
const LIST_LIMIT_MAX = 100;
const CHAT_ID_PATTERN = /^-?[0-9]{1,20}$/;
const WEBHOOK_PATH = "/v1/internal/telegram/webhook";
const ADMIN_LIST_RE = /^\/(?:v1|api)\/admin\/telegram\/conversations$/;
const ADMIN_MESSAGES_RE =
  /^\/(?:v1|api)\/admin\/telegram\/conversations\/(-?[0-9]{1,20})\/messages$/;
const KNOWN_CHAT_TYPES = new Set(["private", "group", "supergroup", "channel"]);
const LIST_SCOPES = new Set(["private", "group", "channel", "unknown"]);

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function jsonError(status, code, message) {
  return jsonResponse(status, { error: { code, message } });
}

export function isTelegramPath(pathname) {
  return pathname === WEBHOOK_PATH
    || ADMIN_LIST_RE.test(pathname)
    || ADMIN_MESSAGES_RE.test(pathname);
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Redact first, then cap: capping first could split a secret at the
// boundary and leave a usable fragment in storage.
function redactedCap(value, max = MAX_TEXT_CHARS) {
  const redacted = redactTelegramText(value);
  if (redacted === null || redacted.length === 0) return null;
  return [...redacted].slice(0, max).join("");
}

function optString(value, max = 256) {
  if (typeof value !== "string" || value.length === 0) return null;
  return [...value].slice(0, max).join("");
}

// A genuine Telegram username is a public [A-Za-z0-9_] identifier of
// at most 32 chars and is kept as-is. Anything else in a username
// field (a historical row written before redaction, or a crafted
// payload carrying a link/code/token there) goes through the same
// redaction as message text, on write and on read.
const USERNAME_PATTERN = /^[A-Za-z0-9_]{1,32}$/;
function redactedUsername(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  if (USERNAME_PATTERN.test(value)) return value;
  return redactedCap(value, 64);
}

function messageKind(message) {
  for (const kind of ["photo", "video", "video_note", "voice", "audio",
    "document", "sticker", "animation", "location", "contact", "poll"]) {
    if (message[kind] !== undefined) return kind;
  }
  return "text";
}

// Scope口径 shared by storage classification and read projection.
// Only an explicitly private chat with a verified human sender is
// "private"; anything unrecognised is "unknown", never private.
export function telegramChatScope(chatType) {
  if (chatType === "private") return "private";
  if (chatType === "group" || chatType === "supergroup") return "group";
  if (chatType === "channel") return "channel";
  return "unknown";
}

function classifyChat(chat, from) {
  const rawType = optString(chat.type, 32)?.toLowerCase() ?? null;
  const senderIsHuman = Boolean(from)
    && Number.isSafeInteger(from.id) && from.id > 0
    && from.is_bot === false;
  const isPrivateHuman = rawType === "private" && senderIsHuman;
  // A private-typed chat whose sender is a bot, missing, or not
  // explicitly human is not admitted to the private口径; it is
  // stored as unknown until a verified human private message
  // classifies the conversation.
  const chatType = isPrivateHuman
    ? "private"
    : (rawType !== null && rawType !== "private" && KNOWN_CHAT_TYPES.has(rawType)
      ? rawType : "unknown");
  return {
    chatType,
    chatScope: telegramChatScope(chatType),
    senderIsHuman,
    isPrivateHuman,
  };
}

// Extract the storable, already-redacted projection from one
// Telegram update, or null for update kinds phase 1 does not store
// (callbacks, member changes, reactions...). Exported for tests.
// The raw text never leaves this function: binding/verification
// parameters inside it are replaced by placeholders here, so no
// caller can persist or log them by accident.
export function projectTelegramUpdate(update) {
  if (!update || typeof update !== "object" || Array.isArray(update)) return null;
  const updateId = update.update_id;
  if (!Number.isSafeInteger(updateId) || updateId < 0) return null;
  const edited = update.message === undefined
    && update.channel_post === undefined
    && (update.edited_message !== undefined
      || update.edited_channel_post !== undefined);
  const message = update.message ?? update.edited_message
    ?? update.channel_post ?? update.edited_channel_post;
  if (!message || typeof message !== "object") return null;
  const chat = message.chat;
  if (!chat || !Number.isSafeInteger(chat.id)) return null;
  if (!Number.isSafeInteger(message.message_id)) return null;
  const from = message.from && typeof message.from === "object"
    ? message.from : null;
  const sentAt = Number.isSafeInteger(message.date)
    ? new Date(message.date * 1000).toISOString()
    : new Date().toISOString();
  const classification = classifyChat(chat, from);
  const kind = messageKind(message);
  const text = redactedCap(message.text) ?? redactedCap(message.caption);
  // Preview is derived from the redacted text only; media without a
  // caption previews as its type label, never as an attachment.
  const preview = text
    ? [...text].slice(0, MAX_PREVIEW_CHARS).join("")
    : (isTelegramMediaKind(kind) ? telegramKindLabel(kind) : null);
  return {
    updateId,
    edited,
    messageId: message.message_id,
    chatId: chat.id,
    chatType: classification.chatType,
    chatScope: classification.chatScope,
    senderIsHuman: classification.senderIsHuman,
    isPrivateHuman: classification.isPrivateHuman,
    title: redactedCap(chat.title, 256),
    username: redactedUsername(chat.username),
    firstName: redactedCap(chat.first_name, 256),
    lastName: redactedCap(chat.last_name, 256),
    fromId: from && Number.isSafeInteger(from.id) ? from.id : null,
    fromUsername: from ? redactedUsername(from.username) : null,
    fromFirstName: from ? redactedCap(from.first_name, 256) : null,
    kind,
    kindLabel: telegramKindLabel(kind),
    text,
    preview,
    sentAt,
  };
}

function isSchemaMissing(error) {
  return String(error?.message ?? "").includes("no such table");
}

export async function handleTelegramWebhook(request, env, options) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const secret = env?.TELEGRAM_WEBHOOK_SECRET;
  if (typeof secret !== "string" || secret.length < 16) {
    return jsonError(503, "telegram_not_configured",
      "telegram webhook secret is not configured");
  }
  const presented = request.headers.get("x-telegram-bot-api-secret-token");
  if (typeof presented !== "string" || presented.length === 0
      || (await sha256Hex(presented)) !== (await sha256Hex(secret))) {
    return jsonError(401, "unauthorized", "invalid webhook secret");
  }
  if (!env?.CONTROL_DB) {
    return jsonError(503, "source_unavailable",
      "control database binding is not configured");
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
    return jsonError(400, "invalid_body", "request body is too large");
  }
  let update;
  try {
    update = JSON.parse(raw);
  } catch {
    return jsonError(400, "invalid_body", "request body must be JSON");
  }
  const projected = projectTelegramUpdate(update);
  if (!projected) {
    // Acknowledge unsupported updates so Telegram stops retrying.
    return jsonResponse(200, { ok: true, stored: false, ignored: true });
  }
  const nowIso = new Date(
    Number.isSafeInteger(options?.nowMs) ? options.nowMs : Date.now(),
  ).toISOString();
  try {
    // Decide first-processing BEFORE touching any summary or count:
    // a duplicate delivery must not bump, overwrite, or re-order
    // the conversation, and a stale edit must not overwrite a
    // newer one. The unique keys below remain the atomic backstop
    // for concurrent deliveries of the same update.
    const { results: existingRows } = await env.CONTROL_DB.prepare(
      `SELECT update_id, message_id, chat_id
         FROM platform_telegram_messages
        WHERE update_id = ? OR (chat_id = ? AND message_id = ?)`,
    ).bind(projected.updateId, projected.chatId, projected.messageId).all();
    const existing = (existingRows ?? []).find(
      (row) => row.chat_id === projected.chatId
        && row.message_id === projected.messageId)
      ?? (existingRows ?? [])[0] ?? null;
    // An update_id already owned by a different message can never be
    // applied (it would collide with the primary key); acknowledge
    // it as a duplicate instead of erroring into a retry loop.
    const updateIdTaken = (existingRows ?? []).some(
      (row) => row.update_id === projected.updateId
        && !(row.chat_id === projected.chatId
          && row.message_id === projected.messageId));
    if (existing) {
      const sameMessage = existing.chat_id === projected.chatId
        && existing.message_id === projected.messageId;
      const isNewerEdit = projected.edited && sameMessage && !updateIdTaken
        && existing.update_id < projected.updateId;
      if (!isNewerEdit) {
        return jsonResponse(200,
          { ok: true, stored: false, duplicate: true });
      }
      // Edit of an already-stored message: update the redacted
      // display fields in place only. No new row, no count change,
      // no re-execution of anything the original message implied.
      // The update_id version guard keeps a retried or out-of-order
      // older edit from overwriting a newer edit.
      const updated = await env.CONTROL_DB.prepare(
        `UPDATE platform_telegram_messages
            SET update_id = ?, from_id = ?, from_username = ?,
                from_first_name = ?, kind = ?, text = ?
          WHERE chat_id = ? AND message_id = ? AND update_id < ?`,
      ).bind(projected.updateId, projected.fromId, projected.fromUsername,
        projected.fromFirstName, projected.kind, projected.text,
        projected.chatId, projected.messageId, projected.updateId).run();
      if ((updated?.meta?.changes ?? 0) === 0) {
        return jsonResponse(200,
          { ok: true, stored: false, duplicate: true });
      }
      // Preview refreshes only if the edited message is still the
      // conversation's latest by message_id identity (sent_at is
      // second-granular and same-second messages would alias).
      // Classification only ever upgrades unknown -> known here.
      await env.CONTROL_DB.prepare(
        `UPDATE platform_telegram_conversations
            SET last_message_preview = CASE
                  WHEN ? = (SELECT MAX(message_id)
                              FROM platform_telegram_messages
                             WHERE chat_id = ?)
                  THEN ? ELSE last_message_preview END,
                chat_type = CASE
                  WHEN chat_type = 'unknown' AND ? <> 'unknown'
                  THEN ? ELSE chat_type END,
                updated_at = ?
          WHERE chat_id = ?`,
      ).bind(projected.messageId, projected.chatId, projected.preview,
        projected.chatType, projected.chatType, nowIso,
        projected.chatId).run();
      return jsonResponse(200,
        { ok: true, stored: true, edited: true, duplicate: false });
    }
    // First processing of this message (an edit whose original was
    // never stored also lands here and is stored once). The
    // conversation summary follows the latest message_id only: a
    // late older message is stored and counted, but its preview,
    // last_message_at and chat classification never overwrite the
    // newer summary. message_count is recomputed from the stored
    // rows, so even a concurrent duplicate delivery cannot inflate
    // it. The summary upsert is additionally gated on changes()=1
    // (the established batch idiom in this codebase): when two
    // deliveries of the same update race past the existence check
    // above, the loser's message insert does nothing and its
    // summary upsert must not run at all — otherwise it would
    // overwrite preview/last_message_at/title with the duplicate's
    // payload even though nothing was stored.
    const isLatest = "(? >= (SELECT COALESCE(MAX(message_id), -1)"
      + " FROM platform_telegram_messages WHERE chat_id = ?))";
    const results = await env.CONTROL_DB.batch([
      env.CONTROL_DB.prepare(
        `INSERT INTO platform_telegram_messages
           (update_id, message_id, chat_id, from_id, from_username,
            from_first_name, direction, kind, text, sent_at, received_at)
         VALUES (?, ?, ?, ?, ?, ?, 'inbound', ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      ).bind(projected.updateId, projected.messageId, projected.chatId,
        projected.fromId, projected.fromUsername, projected.fromFirstName,
        projected.kind, projected.text, projected.sentAt, nowIso),
      env.CONTROL_DB.prepare(
        `INSERT INTO platform_telegram_conversations
           (chat_id, chat_type, title, username, first_name, last_name,
            message_count, last_message_at, last_message_preview,
            created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?
          WHERE changes() = 1
         ON CONFLICT(chat_id) DO UPDATE SET
           chat_type = CASE
             WHEN excluded.chat_type = 'unknown'
               THEN platform_telegram_conversations.chat_type
             WHEN platform_telegram_conversations.chat_type = 'unknown'
               THEN excluded.chat_type
             WHEN ${isLatest} THEN excluded.chat_type
             ELSE platform_telegram_conversations.chat_type END,
           title = COALESCE(excluded.title, platform_telegram_conversations.title),
           username = COALESCE(excluded.username, platform_telegram_conversations.username),
           first_name = COALESCE(excluded.first_name, platform_telegram_conversations.first_name),
           last_name = COALESCE(excluded.last_name, platform_telegram_conversations.last_name),
           message_count = (SELECT COUNT(*)
                              FROM platform_telegram_messages
                             WHERE chat_id = excluded.chat_id),
           last_message_at = CASE WHEN ${isLatest}
             THEN excluded.last_message_at
             ELSE platform_telegram_conversations.last_message_at END,
           last_message_preview = CASE WHEN ${isLatest}
             THEN excluded.last_message_preview
             ELSE platform_telegram_conversations.last_message_preview END,
           updated_at = excluded.updated_at`,
      ).bind(projected.chatId, projected.chatType, projected.title,
        projected.username, projected.firstName, projected.lastName,
        projected.sentAt, projected.preview, nowIso, nowIso,
        projected.messageId, projected.chatId,
        projected.messageId, projected.chatId,
        projected.messageId, projected.chatId),
    ]);
    const inserted = (results?.[0]?.meta?.changes ?? 0) > 0;
    return jsonResponse(200, { ok: true, stored: inserted, duplicate: !inserted });
  } catch (error) {
    if (isSchemaMissing(error)) {
      return jsonError(503, "telegram_schema_not_ready",
        "telegram chat tables are not applied yet");
    }
    throw error;
  }
}

async function adminAuth(request, env, options) {
  const auth = await authenticateAdmin(request, env, options);
  if (auth.response) return { response: auth.response };
  try {
    const { capabilities } = await resolveSupportCapabilitiesAndRole(
      env.CONTROL_DB, auth.actor.accountRef);
    if (!hasSupportCapability(capabilities, SUPPORT_TICKETS_READ)) {
      return {
        response: jsonError(403, "admin_capability_required",
          `admin capability required: ${SUPPORT_TICKETS_READ}`),
      };
    }
    return { actor: auth.actor, capabilities };
  } catch (error) {
    if (isSchemaMissing(error)) {
      return {
        response: jsonError(503, "telegram_schema_not_ready",
          "telegram chat tables are not applied yet"),
      };
    }
    throw error;
  }
}

function parseLimit(raw) {
  if (raw === null) return LIST_LIMIT_DEFAULT;
  if (!/^[1-9][0-9]{0,2}$/.test(raw)) return null;
  const value = Number(raw);
  return value <= LIST_LIMIT_MAX ? value : null;
}

function checkUnknownQuery(url, allowed) {
  for (const key of url.searchParams.keys()) {
    if (!allowed.includes(key)) return key;
  }
  return null;
}

export async function handleListTelegramConversations(request, env, options) {
  if (request.method !== "GET") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const auth = await adminAuth(request, env, options);
  if (auth.response) return auth.response;
  const url = new URL(request.url);
  const unknown = checkUnknownQuery(url, ["q", "limit", "scope"]);
  if (unknown) return jsonError(400, "validation_error", `unknown query parameter: ${unknown}`);
  const limit = parseLimit(url.searchParams.get("limit"));
  if (limit === null) return jsonError(400, "validation_error", "limit is invalid");
  const scope = url.searchParams.get("scope");
  if (scope !== null && !LIST_SCOPES.has(scope)) {
    return jsonError(400, "validation_error", "scope is invalid");
  }
  const qRaw = url.searchParams.get("q");
  const q = qRaw === null ? null : qRaw.trim();
  if (q !== null && (q.length < 1 || [...q].length > 100)) {
    return jsonError(400, "validation_error", "q is invalid");
  }
  try {
    const clauses = [];
    const binds = [];
    // Scope分流: private口径 contains only explicitly private chats;
    // group/supergroup, channel and unknown are separate buckets.
    if (scope === "private") clauses.push("chat_type = 'private'");
    if (scope === "group") clauses.push("chat_type IN ('group', 'supergroup')");
    if (scope === "channel") clauses.push("chat_type = 'channel'");
    if (scope === "unknown") {
      clauses.push(
        "chat_type NOT IN ('private', 'group', 'supergroup', 'channel')");
    }
    if (q) {
      const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
      clauses.push(
        "(CAST(chat_id AS TEXT) LIKE ? ESCAPE '\\'"
        + " OR title LIKE ? ESCAPE '\\' OR username LIKE ? ESCAPE '\\'"
        + " OR first_name LIKE ? ESCAPE '\\')");
      binds.push(like, like, like, like);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const stmt = env.CONTROL_DB.prepare(
      `SELECT chat_id, chat_type, title, username, first_name, last_name,
              message_count, last_message_at, last_message_preview
         FROM platform_telegram_conversations
        ${where}
        ORDER BY last_message_at DESC LIMIT ?`).bind(...binds, limit);
    const { results } = await stmt.all();
    return jsonResponse(200, {
      items: (results ?? []).map((row) => ({
        chatId: row.chat_id,
        chatType: row.chat_type,
        chatScope: telegramChatScope(row.chat_type),
        isPrivateChat: row.chat_type === "private",
        // Historical rows are masked on read; stored data is not
        // modified by this projection.
        title: redactedCap(row.title, 256),
        username: redactedUsername(row.username),
        firstName: redactedCap(row.first_name, 256),
        lastName: redactedCap(row.last_name, 256),
        messageCount: row.message_count,
        lastMessageAt: row.last_message_at,
        lastMessagePreview: redactedCap(row.last_message_preview, MAX_PREVIEW_CHARS),
      })),
      // Phase 1 is read-only for humans; agent read access is
      // reserved behind a future gate and is not mounted yet.
      agentReadOnly: { enabled: false },
    });
  } catch (error) {
    if (isSchemaMissing(error)) {
      return jsonError(503, "telegram_schema_not_ready",
        "telegram chat tables are not applied yet");
    }
    throw error;
  }
}

export async function handleListTelegramMessages(request, env, options, chatIdRaw) {
  if (request.method !== "GET") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  if (!CHAT_ID_PATTERN.test(chatIdRaw ?? "")) {
    return jsonError(400, "validation_error", "chatId is invalid");
  }
  const auth = await adminAuth(request, env, options);
  if (auth.response) return auth.response;
  const url = new URL(request.url);
  const unknown = checkUnknownQuery(url, ["limit", "before"]);
  if (unknown) return jsonError(400, "validation_error", `unknown query parameter: ${unknown}`);
  const limit = parseLimit(url.searchParams.get("limit"));
  if (limit === null) return jsonError(400, "validation_error", "limit is invalid");
  const beforeRaw = url.searchParams.get("before");
  let before = null;
  if (beforeRaw !== null) {
    if (!/^[0-9]{1,20}$/.test(beforeRaw)) {
      return jsonError(400, "validation_error", "before is invalid");
    }
    before = Number(beforeRaw);
  }
  try {
    const chatId = Number(chatIdRaw);
    const stmt = before !== null
      ? env.CONTROL_DB.prepare(
        `SELECT update_id, message_id, from_id, from_username,
                from_first_name, direction, kind, text, sent_at
           FROM platform_telegram_messages
          WHERE chat_id = ? AND update_id < ?
          ORDER BY update_id DESC LIMIT ?`).bind(chatId, before, limit)
      : env.CONTROL_DB.prepare(
        `SELECT update_id, message_id, from_id, from_username,
                from_first_name, direction, kind, text, sent_at
           FROM platform_telegram_messages
          WHERE chat_id = ?
          ORDER BY update_id DESC LIMIT ?`).bind(chatId, limit);
    const { results } = await stmt.all();
    const rows = [...(results ?? [])].reverse();
    return jsonResponse(200, {
      chatId,
      items: rows.map((row) => {
        // Historical masking on read only; the stored row is
        // returned nowhere and modified nowhere.
        const text = redactedCap(row.text);
        const kindLabel = telegramKindLabel(row.kind);
        return {
          updateId: row.update_id,
          messageId: row.message_id,
          fromId: row.from_id,
          fromUsername: redactedUsername(row.from_username),
          fromFirstName: redactedCap(row.from_first_name, 256),
          direction: row.direction,
          kind: row.kind,
          kindLabel,
          text,
          // Media displays as its type label; there is no stored
          // attachment to open in this phase.
          displayText: text ?? kindLabel,
          attachmentAvailable: false,
          sentAt: row.sent_at,
        };
      }),
      nextBefore: rows.length === limit ? rows[0].update_id : null,
    });
  } catch (error) {
    if (isSchemaMissing(error)) {
      return jsonError(503, "telegram_schema_not_ready",
        "telegram chat tables are not applied yet");
    }
    throw error;
  }
}

export async function handleTelegramRequest(request, env, options) {
  const pathname = new URL(request.url).pathname;
  if (pathname === WEBHOOK_PATH) {
    return handleTelegramWebhook(request, env, options);
  }
  if (ADMIN_LIST_RE.test(pathname)) {
    return handleListTelegramConversations(request, env, options);
  }
  const match = ADMIN_MESSAGES_RE.exec(pathname);
  if (match) {
    return handleListTelegramMessages(request, env, options, match[1]);
  }
  return null;
}
