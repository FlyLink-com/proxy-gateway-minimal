import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

import {
  handleTelegramRequest,
  isTelegramPath,
  projectTelegramUpdate,
} from "../src/telegram-routes.mjs";
import {
  relayForwardHeaders,
  resolveRelayMoneyRoute,
} from "../src/relay-money-entry.mjs";
import { createRelayMoneyHandler } from "../src/relay-money-handler.mjs";

// Telegram Admin chat slice: webhook secret gate, update_id
// idempotency, projection minimalism, relay contract. Synthetic
// values only; no real bot token anywhere.
const SECRET = ["synthetic", "webhook", "secret", "0123456789"].join("-");

async function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  const sql = await readFile(
    new URL("../migrations/0027_telegram_chat_slice.sql", import.meta.url),
    "utf8");
  sqlite.exec(sql);
  const wrap = (stmt, params) => ({
    bind: (...next) => wrap(stmt, next),
    run: async () => {
      const info = stmt.run(...params);
      return { meta: { changes: Number(info.changes) } };
    },
    all: async () => ({ results: stmt.all(...params) }),
    first: async () => stmt.get(...params) ?? null,
    _stmt: stmt,
    _params: params,
  });
  return {
    prepare: (text) => wrap(sqlite.prepare(text), []),
    batch: async (statements) => {
      const out = [];
      for (const s of statements) {
        const info = s._stmt.run(...s._params);
        out.push({ meta: { changes: Number(info.changes) } });
      }
      return out;
    },
    _sqlite: sqlite,
  };
}

function webhookRequest(update, secret = SECRET) {
  return new Request("https://worker.example.invalid/v1/internal/telegram/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(secret ? { "x-telegram-bot-api-secret-token": secret } : {}),
    },
    body: JSON.stringify(update),
  });
}

const UPDATE = {
  update_id: 900001,
  message: {
    message_id: 42,
    date: 1765684800,
    chat: { id: 555000111, type: "private", first_name: "Synth", username: "synth_user" },
    from: { id: 555000111, first_name: "Synth", username: "synth_user", is_bot: false },
    text: "你好，想咨询套餐",
  },
};

test("projection keeps only display fields", () => {
  const p = projectTelegramUpdate(UPDATE);
  assert.equal(p.updateId, 900001);
  assert.equal(p.chatId, 555000111);
  assert.equal(p.text, "你好，想咨询套餐");
  assert.equal(p.kind, "text");
  assert.equal(projectTelegramUpdate({ update_id: 1, callback_query: {} }), null);
  assert.equal(projectTelegramUpdate(null), null);
  const photo = projectTelegramUpdate({
    update_id: 2,
    message: {
      message_id: 1, date: 1765684800,
      chat: { id: 7, type: "private" },
      photo: [{ file_id: "should-not-store" }], caption: "截图",
    },
  });
  assert.equal(photo.kind, "photo");
  assert.equal(photo.text, "截图");
  assert.equal(JSON.stringify(photo).includes("should-not-store"), false);
});

test("webhook fails closed without secret binding and rejects wrong secret", async () => {
  const db = await makeDb();
  const noSecret = await handleTelegramRequest(
    webhookRequest(UPDATE), { CONTROL_DB: db });
  assert.equal(noSecret.status, 503);
  const wrong = await handleTelegramRequest(
    webhookRequest(UPDATE, "wrong-secret-value-123456"),
    { CONTROL_DB: db, TELEGRAM_WEBHOOK_SECRET: SECRET });
  assert.equal(wrong.status, 401);
  const missing = await handleTelegramRequest(
    webhookRequest(UPDATE, null),
    { CONTROL_DB: db, TELEGRAM_WEBHOOK_SECRET: SECRET });
  assert.equal(missing.status, 401);
});

test("webhook stores once; duplicate update_id does not double count", async () => {
  const db = await makeDb();
  const env = { CONTROL_DB: db, TELEGRAM_WEBHOOK_SECRET: SECRET };
  const first = await handleTelegramRequest(webhookRequest(UPDATE), env);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ok: true, stored: true, duplicate: false });
  const retry = await handleTelegramRequest(webhookRequest(UPDATE), env);
  assert.deepEqual(await retry.json(), { ok: true, stored: false, duplicate: true });
  const conv = db._sqlite.prepare(
    "SELECT message_count, last_message_preview FROM platform_telegram_conversations WHERE chat_id = ?",
  ).get(555000111);
  assert.equal(conv.message_count, 1);
  assert.equal(conv.last_message_preview, "你好，想咨询套餐");
  const ignored = await handleTelegramRequest(
    webhookRequest({ update_id: 900002, my_chat_member: {} }), env);
  assert.deepEqual(await ignored.json(), { ok: true, stored: false, ignored: true });
});

test("edited_message updates stored row, no count increment, no 500", async () => {
  const db = await makeDb();
  const env = { CONTROL_DB: db, TELEGRAM_WEBHOOK_SECRET: SECRET };
  const first = await handleTelegramRequest(webhookRequest(UPDATE), env);
  assert.equal(first.status, 200);
  // Edit: new update_id, same (chat_id, message_id). Previously the
  // insert collided with UNIQUE(chat_id, message_id) and threw.
  const edit = {
    update_id: 900010,
    edited_message: {
      ...UPDATE.message, edit_date: 1765684900, text: "你好，改一下：咨询年付套餐",
    },
  };
  const edited = await handleTelegramRequest(webhookRequest(edit), env);
  assert.equal(edited.status, 200);
  assert.deepEqual(await edited.json(),
    { ok: true, stored: true, edited: true, duplicate: false });
  const rows = db._sqlite.prepare(
    "SELECT update_id, text FROM platform_telegram_messages").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].update_id, 900010);
  assert.equal(rows[0].text, "你好，改一下：咨询年付套餐");
  const conv = db._sqlite.prepare(
    "SELECT message_count, last_message_preview FROM platform_telegram_conversations WHERE chat_id = ?",
  ).get(555000111);
  assert.equal(conv.message_count, 1);
  assert.equal(conv.last_message_preview, "你好，改一下：咨询年付套餐");
  // Same (chat_id, message_id) re-delivered as a plain message with
  // a fresh update_id also acknowledges instead of 500ing.
  const redelivered = await handleTelegramRequest(
    webhookRequest({ ...UPDATE, update_id: 900011 }), env);
  assert.equal(redelivered.status, 200);
  assert.deepEqual(await redelivered.json(),
    { ok: true, stored: false, duplicate: true });
  assert.equal(db._sqlite.prepare(
    "SELECT message_count FROM platform_telegram_conversations WHERE chat_id = ?",
  ).get(555000111).message_count, 1);
});

test("older edit retry never overwrites newer edit; preview by identity", async () => {
  const db = await makeDb();
  const env = { CONTROL_DB: db, TELEGRAM_WEBHOOK_SECRET: SECRET };
  await handleTelegramRequest(webhookRequest(UPDATE), env);
  const editA = { update_id: 900010, edited_message: {
    ...UPDATE.message, edit_date: 1765684900, text: "编辑A" } };
  const editB = { update_id: 900012, edited_message: {
    ...UPDATE.message, edit_date: 1765684950, text: "编辑B" } };
  await handleTelegramRequest(webhookRequest(editA), env);
  await handleTelegramRequest(webhookRequest(editB), env);
  const retryA = await handleTelegramRequest(webhookRequest(editA), env);
  assert.equal(retryA.status, 200);
  assert.equal(db._sqlite.prepare(
    "SELECT text FROM platform_telegram_messages WHERE chat_id = ? AND message_id = ?",
  ).get(555000111, 42).text, "编辑B");
  assert.equal(db._sqlite.prepare(
    "SELECT message_count FROM platform_telegram_conversations WHERE chat_id = ?",
  ).get(555000111).message_count, 1);
  // Same-second second message becomes latest; editing the earlier
  // one must not replace the preview (sent_at aliasing).
  const second = { update_id: 900013, message: {
    ...UPDATE.message, message_id: 43, text: "最新一条" } };
  await handleTelegramRequest(webhookRequest(second), env);
  const editEarlier = { update_id: 900014, edited_message: {
    ...UPDATE.message, edit_date: 1765684999, text: "编辑C" } };
  await handleTelegramRequest(webhookRequest(editEarlier), env);
  const conv = db._sqlite.prepare(
    "SELECT message_count, last_message_preview FROM platform_telegram_conversations WHERE chat_id = ?",
  ).get(555000111);
  assert.equal(conv.message_count, 2);
  assert.equal(conv.last_message_preview, "最新一条");
});

test("edited_message for never-stored message stores it once", async () => {
  const db = await makeDb();
  const env = { CONTROL_DB: db, TELEGRAM_WEBHOOK_SECRET: SECRET };
  const edit = {
    update_id: 900020,
    edited_message: { ...UPDATE.message, text: "编辑后的第一条" },
  };
  const res = await handleTelegramRequest(webhookRequest(edit), env);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(),
    { ok: true, stored: true, duplicate: false });
  assert.equal(db._sqlite.prepare(
    "SELECT message_count FROM platform_telegram_conversations WHERE chat_id = ?",
  ).get(555000111).message_count, 1);
  assert.equal(projectTelegramUpdate(edit).edited, true);
  assert.equal(projectTelegramUpdate(UPDATE).edited, false);
});

test("admin lists require admin auth (unauthenticated never reads)", async () => {
  const db = await makeDb();
  const res = await handleTelegramRequest(
    new Request("https://worker.example.invalid/v1/admin/telegram/conversations"),
    { CONTROL_DB: db, TELEGRAM_WEBHOOK_SECRET: SECRET });
  assert.ok([401, 403, 503].includes(res.status));
  assert.equal(isTelegramPath("/v1/admin/telegram/conversations"), true);
  assert.equal(isTelegramPath("/api/admin/telegram/conversations/123/messages"), true);
  assert.equal(isTelegramPath("/v1/admin/telegram/send"), false);
});

test("relay webhook contract: exact path, secret header only, no ingress", async () => {
  assert.deepEqual(resolveRelayMoneyRoute("/api/telegram/webhook"), {
    workerPath: "/v1/internal/telegram/webhook",
    kind: "telegram_webhook", method: "POST",
  });
  assert.equal(resolveRelayMoneyRoute("/api/telegram/webhook", "?x=1"), null);
  const headers = relayForwardHeaders("telegram_webhook", {
    "x-telegram-bot-api-secret-token": SECRET,
    authorization: ["Bearer", "nope"].join(" "),
    cookie: "session=nope",
  });
  assert.equal(headers["x-telegram-bot-api-secret-token"], SECRET);
  assert.equal(headers.authorization, undefined);
  assert.equal(headers.cookie, undefined);

  let seen = null;
  const handler = createRelayMoneyHandler({
    env: {
      AGENT_FRONT_SECRET: ["synthetic", "ingress"].join("-"),
      CF_ACCESS_CLIENT_ID: "synthetic-access-id",
      CF_ACCESS_CLIENT_SECRET: ["synthetic", "access"].join("-"),
      WORKER_ORIGIN: "https://worker.example.invalid",
    },
    fetchImpl: async (url, init) => {
      seen = { url: String(url), init };
      return Response.json({ ok: true, stored: true });
    },
  });
  const res = await handler(new Request(
    "https://relay.example.invalid/api/telegram/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": SECRET,
      },
      body: JSON.stringify(UPDATE),
    }));
  assert.equal(res.status, 200);
  assert.match(seen.url, /\/v1\/internal\/telegram\/webhook$/);
  assert.equal(seen.init.headers["x-telegram-bot-api-secret-token"], SECRET);
  assert.equal(seen.init.headers["x-flylink-ingress-key"], undefined);
});
