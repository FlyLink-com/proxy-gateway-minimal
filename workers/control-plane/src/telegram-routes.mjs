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
//   GET /v1/admin/telegram/conversations
//   GET /v1/admin/telegram/conversations/:chatId/messages
// Agent read-only reservation: a future agent surface may read the
// same two projections behind its own gate; phase 1 deliberately
// mounts no agent route and no outbound/send path at all.
//
// Idempotency: update_id is the messages primary key, so Telegram
// webhook retries store nothing twice. An edited_message carries a
// NEW update_id for an EXISTING (chat_id, message_id): it updates
// the stored row in place and never increments the conversation
// count (inserting it would collide with UNIQUE(chat_id,
// message_id) and 500, making Telegram retry the edit forever).
// Only display fields are
// kept (chat/from names, kind, text/caption capped at 4096 chars);
// media file ids, raw update JSON and tokens are never stored.

import { authenticateAdmin } from "./admin-auth.mjs";
import {
  SUPPORT_TICKETS_READ,
  resolveSupportCapabilitiesAndRole,
  hasSupportCapability,
} from "./support-capabilities.mjs";

const MAX_BODY_BYTES = 65536;
const MAX_TEXT_CHARS = 4096;
const LIST_LIMIT_DEFAULT = 50;
const LIST_LIMIT_MAX = 100;
const CHAT_ID_PATTERN = /^-?[0-9]{1,20}$/;
const WEBHOOK_PATH = "/v1/internal/telegram/webhook";
const ADMIN_LIST_RE = /^\/(?:v1|api)\/admin\/telegram\/conversations$/;
const ADMIN_MESSAGES_RE =
  /^\/(?:v1|api)\/admin\/telegram\/conversations\/(-?[0-9]{1,20})\/messages$/;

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

function capText(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  return [...value].slice(0, MAX_TEXT_CHARS).join("");
}

function optString(value, max = 256) {
  if (typeof value !== "string" || value.length === 0) return null;
  return [...value].slice(0, max).join("");
}

function messageKind(message) {
  for (const kind of ["photo", "video", "voice", "audio", "document",
    "sticker", "animation", "location", "contact", "poll"]) {
    if (message[kind] !== undefined) return kind;
  }
  return "text";
}

// Extract the storable projection from one Telegram update, or
// null for update kinds phase 1 does not store (callbacks, member
// changes, reactions...). Exported for tests.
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
  return {
    updateId,
    edited,
    messageId: message.message_id,
    chatId: chat.id,
    chatType: optString(chat.type, 32) ?? "private",
    title: optString(chat.title),
    username: optString(chat.username, 64),
    firstName: optString(chat.first_name),
    lastName: optString(chat.last_name),
    fromId: from && Number.isSafeInteger(from.id) ? from.id : null,
    fromUsername: from ? optString(from.username, 64) : null,
    fromFirstName: from ? optString(from.first_name) : null,
    kind: messageKind(message),
    text: capText(message.text) ?? capText(message.caption),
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
  const preview = projected.text
    ? [...projected.text].slice(0, 120).join("") : null;
  try {
    if (projected.edited) {
      // Edit of an already-stored message: update in place, no new
      // row, no message_count increment. The edit's update_id is
      // the version: it must exceed the stored one, so a retried or
      // out-of-order older edit can never overwrite a newer edit
      // (it falls through to the conflict-ack path below). Preview
      // refreshes only if the edited message is the conversation's
      // latest by message_id identity, not by second-granular
      // sent_at (same-second messages would alias).
      const updated = await env.CONTROL_DB.prepare(
        `UPDATE platform_telegram_messages
            SET update_id = ?, from_id = ?, from_username = ?,
                from_first_name = ?, kind = ?, text = ?
          WHERE chat_id = ? AND message_id = ? AND update_id < ?`,
      ).bind(projected.updateId, projected.fromId, projected.fromUsername,
        projected.fromFirstName, projected.kind, projected.text,
        projected.chatId, projected.messageId, projected.updateId).run();
      if ((updated?.meta?.changes ?? 0) > 0) {
        await env.CONTROL_DB.prepare(
          `UPDATE platform_telegram_conversations
              SET last_message_preview = ?, updated_at = ?
            WHERE chat_id = ?
              AND ? = (SELECT MAX(message_id)
                         FROM platform_telegram_messages
                        WHERE chat_id = ?)`,
        ).bind(preview, nowIso, projected.chatId,
          projected.messageId, projected.chatId).run();
        return jsonResponse(200,
          { ok: true, stored: true, edited: true, duplicate: false });
      }
      // Original never stored (edit arrived first / pre-webhook
      // message): fall through and store it as a new message.
    }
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
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET
           chat_type = excluded.chat_type,
           title = COALESCE(excluded.title, platform_telegram_conversations.title),
           username = COALESCE(excluded.username, platform_telegram_conversations.username),
           first_name = COALESCE(excluded.first_name, platform_telegram_conversations.first_name),
           last_name = COALESCE(excluded.last_name, platform_telegram_conversations.last_name),
           message_count = platform_telegram_conversations.message_count + 1,
           last_message_at = excluded.last_message_at,
           last_message_preview = excluded.last_message_preview,
           updated_at = excluded.updated_at`,
      ).bind(projected.chatId, projected.chatType, projected.title,
        projected.username, projected.firstName, projected.lastName,
        projected.sentAt, preview, nowIso, nowIso),
    ]);
    const inserted = (results?.[0]?.meta?.changes ?? 0) > 0;
    if (!inserted) {
      // Duplicate update_id: roll back the conversation bump so a
      // Telegram retry never inflates the count.
      await env.CONTROL_DB.prepare(
        `UPDATE platform_telegram_conversations
           SET message_count = MAX(message_count - 1, 0)
         WHERE chat_id = ?`,
      ).bind(projected.chatId).run();
    }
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
  const unknown = checkUnknownQuery(url, ["q", "limit"]);
  if (unknown) return jsonError(400, "validation_error", `unknown query parameter: ${unknown}`);
  const limit = parseLimit(url.searchParams.get("limit"));
  if (limit === null) return jsonError(400, "validation_error", "limit is invalid");
  const qRaw = url.searchParams.get("q");
  const q = qRaw === null ? null : qRaw.trim();
  if (q !== null && (q.length < 1 || [...q].length > 100)) {
    return jsonError(400, "validation_error", "q is invalid");
  }
  try {
    const like = q ? `%${q.replace(/[%_\\]/g, "\\$&")}%` : null;
    const stmt = q
      ? env.CONTROL_DB.prepare(
        `SELECT chat_id, chat_type, title, username, first_name, last_name,
                message_count, last_message_at, last_message_preview
           FROM platform_telegram_conversations
          WHERE CAST(chat_id AS TEXT) LIKE ? ESCAPE '\\'
             OR title LIKE ? ESCAPE '\\' OR username LIKE ? ESCAPE '\\'
             OR first_name LIKE ? ESCAPE '\\'
          ORDER BY last_message_at DESC LIMIT ?`).bind(like, like, like, like, limit)
      : env.CONTROL_DB.prepare(
        `SELECT chat_id, chat_type, title, username, first_name, last_name,
                message_count, last_message_at, last_message_preview
           FROM platform_telegram_conversations
          ORDER BY last_message_at DESC LIMIT ?`).bind(limit);
    const { results } = await stmt.all();
    return jsonResponse(200, {
      items: (results ?? []).map((row) => ({
        chatId: row.chat_id,
        chatType: row.chat_type,
        title: row.title,
        username: row.username,
        firstName: row.first_name,
        lastName: row.last_name,
        messageCount: row.message_count,
        lastMessageAt: row.last_message_at,
        lastMessagePreview: row.last_message_preview,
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
      items: rows.map((row) => ({
        updateId: row.update_id,
        messageId: row.message_id,
        fromId: row.from_id,
        fromUsername: row.from_username,
        fromFirstName: row.from_first_name,
        direction: row.direction,
        kind: row.kind,
        text: row.text,
        sentAt: row.sent_at,
      })),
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
