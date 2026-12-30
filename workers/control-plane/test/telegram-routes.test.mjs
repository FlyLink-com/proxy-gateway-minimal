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
import { redactTelegramText } from "../src/telegram-redaction.mjs";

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

// ---- Phase A hardening (2026-12-29 review §3/§6-A) ----
// Synthetic secrets only, built by concatenation like SECRET above.
const SYNTH_SUB = ["synthetic", "sub", "token", "0123456789abcdef"].join("-");
const SYNTH_BIND = ["bind", "Synthetic", "0123456789"].join("");
const SYNTH_CODE = ["654", "321"].join("");
const SYNTH_PASS = ["synthetic", "pass", "0123456789"].join("-");
const SYNTH_UUID = ["123e4567", "e89b", "12d3", "a456", "426614174000"].join("-");
const SYNTH_SECRETS = [SYNTH_SUB, SYNTH_BIND, SYNTH_CODE, SYNTH_PASS, SYNTH_UUID];

function synthUpdate(updateId, messageId, text, chatOverrides = {}, fromOverrides = {}) {
  return {
    update_id: updateId,
    message: {
      message_id: messageId,
      date: 1765684800 + messageId,
      chat: { id: 555000111, type: "private", first_name: "Synth", ...chatOverrides },
      from: { id: 555000111, first_name: "Synth", is_bot: false, ...fromOverrides },
      text,
    },
  };
}

test("phase A: secrets redacted in projection, storage, preview and logs", async () => {
  const db = await makeDb();
  const env = { CONTROL_DB: db, TELEGRAM_WEBHOOK_SECRET: SECRET };
  const text = [
    `订阅 https://example.invalid/sub/abc?token=${SYNTH_SUB} 打不开`,
    `/start ${SYNTH_BIND}`,
    `验证码是 ${SYNTH_CODE}`,
    `密码：${SYNTH_PASS}`,
    `uuid ${SYNTH_UUID}`,
  ].join("，");
  const projected = projectTelegramUpdate(synthUpdate(910001, 1, text));
  for (const secret of SYNTH_SECRETS) {
    assert.equal(JSON.stringify(projected).includes(secret), false, secret);
  }
  assert.match(projected.text, /「订阅链接已隐藏」/);
  assert.match(projected.text, /「绑定请求」/);
  assert.match(projected.text, /「验证码已隐藏」/);
  assert.match(projected.text, /「凭据已隐藏」/);

  const logged = [];
  const originals = {};
  for (const level of ["log", "info", "warn", "error"]) {
    originals[level] = console[level];
    console[level] = (...args) => logged.push(args.map(String).join(" "));
  }
  let res;
  try {
    res = await handleTelegramRequest(
      webhookRequest(synthUpdate(910001, 1, text)), env);
  } finally {
    for (const level of ["log", "info", "warn", "error"]) {
      console[level] = originals[level];
    }
  }
  assert.equal(res.status, 200);
  const stored = db._sqlite.prepare(
    "SELECT text FROM platform_telegram_messages WHERE update_id = 910001").get();
  const conv = db._sqlite.prepare(
    "SELECT last_message_preview FROM platform_telegram_conversations WHERE chat_id = 555000111").get();
  for (const secret of SYNTH_SECRETS) {
    assert.equal(stored.text.includes(secret), false, `stored ${secret}`);
    assert.equal(conv.last_message_preview.includes(secret), false, `preview ${secret}`);
    assert.equal(logged.join("\n").includes(secret), false, `log ${secret}`);
  }
  assert.match(conv.last_message_preview, /「订阅链接已隐藏」/);
  // Ordinary prose and a plain public link survive redaction.
  const plain = projectTelegramUpdate(
    synthUpdate(910002, 2, "你好，官网 https://flinkvpn.com/install 打不开，密码忘了"));
  assert.equal(plain.text, "你好，官网 https://flinkvpn.com/install 打不开，密码忘了");
});

test("phase A: duplicate and late deliveries never overwrite the summary", async () => {
  const db = await makeDb();
  const env = { CONTROL_DB: db, TELEGRAM_WEBHOOK_SECRET: SECRET };
  const convRow = () => db._sqlite.prepare(
    "SELECT message_count, last_message_preview, last_message_at"
    + " FROM platform_telegram_conversations WHERE chat_id = 555000111").get();

  await handleTelegramRequest(webhookRequest(synthUpdate(920001, 50, "最新一条")), env);
  assert.equal(convRow().message_count, 1);
  assert.equal(convRow().last_message_preview, "最新一条");
  const latestAt = convRow().last_message_at;

  // Same update_id redelivered with different text: nothing changes.
  const dup = await handleTelegramRequest(
    webhookRequest(synthUpdate(920001, 50, "篡改的摘要")), env);
  assert.deepEqual(await dup.json(), { ok: true, stored: false, duplicate: true });
  assert.equal(convRow().message_count, 1);
  assert.equal(convRow().last_message_preview, "最新一条");
  assert.equal(convRow().last_message_at, latestAt);

  // Late older message: stored and counted, summary untouched.
  const late = await handleTelegramRequest(
    webhookRequest(synthUpdate(920002, 49, "迟到的旧消息")), env);
  assert.deepEqual(await late.json(), { ok: true, stored: true, duplicate: false });
  assert.equal(convRow().message_count, 2);
  assert.equal(convRow().last_message_preview, "最新一条");
  assert.equal(convRow().last_message_at, latestAt);

  // Edit updates redacted display only; its duplicate changes nothing.
  const edit = {
    update_id: 920003,
    edited_message: {
      ...synthUpdate(0, 50, "").message,
      text: `改后 https://example.invalid/sub?token=${SYNTH_SUB}`,
    },
  };
  const edited = await handleTelegramRequest(webhookRequest(edit), env);
  assert.deepEqual(await edited.json(),
    { ok: true, stored: true, edited: true, duplicate: false });
  assert.equal(convRow().message_count, 2);
  assert.equal(convRow().last_message_preview.includes(SYNTH_SUB), false);
  assert.match(convRow().last_message_preview, /「订阅链接已隐藏」/);
  const editDup = await handleTelegramRequest(webhookRequest(edit), env);
  assert.deepEqual(await editDup.json(),
    { ok: true, stored: false, duplicate: true });
  assert.equal(convRow().message_count, 2);
  assert.match(convRow().last_message_preview, /「订阅链接已隐藏」/);
});

test("phase A: private/group split never infers private", async () => {
  const cases = [
    [{ type: "private" }, { is_bot: false }, "private", "private", true],
    [{ type: "private" }, { is_bot: true }, "unknown", "unknown", false],
    [{ type: "private" }, { is_bot: undefined }, "unknown", "unknown", false],
    [{ type: undefined }, { is_bot: false }, "unknown", "unknown", false],
    [{ type: "group" }, { is_bot: false }, "group", "group", false],
    [{ type: "supergroup" }, { is_bot: true }, "supergroup", "group", false],
    [{ type: "channel" }, { is_bot: true }, "channel", "channel", false],
    [{ type: "something-else" }, { is_bot: false }, "unknown", "unknown", false],
  ];
  for (const [chat, from, chatType, chatScope, isPrivateHuman] of cases) {
    const p = projectTelegramUpdate(synthUpdate(930001, 1, "hi", chat, from));
    assert.equal(p.chatType, chatType, JSON.stringify(chat));
    assert.equal(p.chatScope, chatScope);
    assert.equal(p.isPrivateHuman, isPrivateHuman);
  }
  // Stored classification follows the same口径: a group conversation
  // is marked group, a typeless one unknown, neither private.
  const db = await makeDb();
  const env = { CONTROL_DB: db, TELEGRAM_WEBHOOK_SECRET: SECRET };
  await handleTelegramRequest(webhookRequest(synthUpdate(930010, 1, "群里问",
    { id: -100555000111, type: "supergroup", title: "合成群" })), env);
  await handleTelegramRequest(webhookRequest(synthUpdate(930011, 1, "无类型",
    { id: 777000111, type: undefined })), env);
  const rows = db._sqlite.prepare(
    "SELECT chat_id, chat_type FROM platform_telegram_conversations ORDER BY chat_id").all();
  assert.deepEqual(rows.map((r) => [r.chat_id, r.chat_type]),
    [[-100555000111, "supergroup"], [777000111, "unknown"]]);
});

test("phase A: media previews as type label, no attachment entry", async () => {
  const db = await makeDb();
  const env = { CONTROL_DB: db, TELEGRAM_WEBHOOK_SECRET: SECRET };
  const media = (updateId, messageId, extra) => ({
    update_id: updateId,
    message: {
      message_id: messageId, date: 1765684800 + messageId,
      chat: { id: 555000111, type: "private", first_name: "Synth" },
      from: { id: 555000111, first_name: "Synth", is_bot: false },
      ...extra,
    },
  });
  await handleTelegramRequest(webhookRequest(
    media(940001, 1, { photo: [{ file_id: "synth-file-1" }] })), env);
  let conv = db._sqlite.prepare(
    "SELECT last_message_preview FROM platform_telegram_conversations WHERE chat_id = 555000111").get();
  assert.equal(conv.last_message_preview, "图片");
  await handleTelegramRequest(webhookRequest(
    media(940002, 2, { voice: { file_id: "synth-file-2" } })), env);
  conv = db._sqlite.prepare(
    "SELECT last_message_preview FROM platform_telegram_conversations WHERE chat_id = 555000111").get();
  assert.equal(conv.last_message_preview, "语音");
  const doc = projectTelegramUpdate(media(940003, 3, {
    document: { file_id: "synth-file-3" },
    caption: `文件里是 https://example.invalid/sub?token=${SYNTH_SUB}`,
  }));
  assert.equal(doc.kind, "document");
  assert.equal(doc.kindLabel, "文件");
  assert.equal(doc.text.includes(SYNTH_SUB), false);
  assert.equal(JSON.stringify(doc).includes("synth-file-3"), false);
});

// Admin read fixture: RSA-signed synthetic Cognito admin token, the
// same pattern as support-center.test.mjs, over the in-memory DB.
async function makeAdminEnv(db, suffix = "") {
  const { createSign, generateKeyPairSync } = await import("node:crypto");
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const issuer = `https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_TgPhaseA${suffix}`;
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: `tg-phase-a-key${suffix}`, kty: "RSA", use: "sig", alg: "RS256" };
  const nowS = 1796700000;
  const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
  const header = b64({ alg: "RS256", kid: `tg-phase-a-key${suffix}`, typ: "JWT" });
  const payload = b64({
    sub: "tg-phase-a-admin-sub", iss: issuer, client_id: "test-admin-client",
    token_use: "access", scope: "openid profile",
    auth_time: nowS - 60, iat: nowS - 60, exp: nowS + 3600,
    username: "tg-phase-a-admin-sub", amr: ["mfa"],
  });
  const sign = createSign("RSA-SHA256");
  sign.update(`${header}.${payload}`);
  const jwt = `${header}.${payload}.${sign.sign(privateKey).toString("base64url")}`;
  db._sqlite.exec(
    "CREATE TABLE platform_accounts (id TEXT PRIMARY KEY, status TEXT,"
    + " created_at TEXT, updated_at TEXT, metadata_json TEXT);"
    + "CREATE TABLE platform_identity_bindings (id TEXT PRIMARY KEY,"
    + " account_id TEXT, issuer_ref TEXT, subject_ref TEXT, status TEXT,"
    + " created_at_ms INTEGER, updated_at_ms INTEGER, revoked_at_ms INTEGER);");
  db._sqlite.prepare(
    "INSERT INTO platform_accounts VALUES ('acct-tg-phase-a', 'active',"
    + " '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?)",
  ).run(JSON.stringify({ support_role: "support_agent" }));
  db._sqlite.prepare(
    "INSERT INTO platform_identity_bindings VALUES ('bind-tg-phase-a',"
    + " 'acct-tg-phase-a', 'cognito-admin', 'tg-phase-a-admin-sub', 'active',"
    + " 1796700000000, 1796700000000, NULL)").run();
  return {
    env: {
      CONTROL_DB: db,
      TELEGRAM_WEBHOOK_SECRET: SECRET,
      COGNITO_ADMIN_ISSUER: issuer,
      COGNITO_ADMIN_CLIENT_IDS: "test-admin-client",
    },
    options: {
      fetcher: async () => new Response(JSON.stringify({ keys: [jwk] }), {
        headers: { "content-type": "application/json" },
      }),
      nowSeconds: nowS,
    },
    headers: { authorization: ["Bearer", jwt].join(" ") },
  };
}

test("phase A: historical rows masked on read, scope filter分流", async () => {
  const db = await makeDb();
  const { env, options, headers } = await makeAdminEnv(db);
  const rawPreview = `旧摘要 https://example.invalid/sub?token=${SYNTH_SUB}`;
  const seedConv = db._sqlite.prepare(
    "INSERT INTO platform_telegram_conversations (chat_id, chat_type, title,"
    + " username, first_name, last_name, message_count, last_message_at,"
    + " last_message_preview, created_at, updated_at)"
    + " VALUES (?, ?, ?, NULL, ?, NULL, 1, ?, ?, ?, ?)");
  const at = "2026-12-29T00:00:00.000Z";
  seedConv.run(555000111, "private", null, "Synth", at, rawPreview, at, at);
  seedConv.run(-100555000111, "supergroup", "合成群", null, at, "群摘要", at, at);
  seedConv.run(-100555000222, "group", "合成群2", null, at, "群摘要2", at, at);
  seedConv.run(777000111, "unknown", null, "无类型", at, "未知摘要", at, at);
  db._sqlite.prepare(
    "INSERT INTO platform_telegram_messages (update_id, message_id, chat_id,"
    + " from_id, from_username, from_first_name, direction, kind, text,"
    + " sent_at, received_at) VALUES (950001, 1, 555000111, 555000111,"
    + " NULL, 'Synth', 'inbound', 'text', ?, ?, ?)",
  ).run(`旧正文 验证码 ${SYNTH_CODE} 绑定 /start ${SYNTH_BIND}`, at, at);
  db._sqlite.prepare(
    "INSERT INTO platform_telegram_messages (update_id, message_id, chat_id,"
    + " from_id, from_username, from_first_name, direction, kind, text,"
    + " sent_at, received_at) VALUES (950002, 2, 555000111, 555000111,"
    + " NULL, 'Synth', 'inbound', 'photo', NULL, ?, ?)",
  ).run(at, at);

  const list = await handleTelegramRequest(new Request(
    "https://worker.example.invalid/v1/admin/telegram/conversations",
    { headers }), env, options);
  assert.equal(list.status, 200);
  const listBody = await list.text();
  for (const secret of SYNTH_SECRETS) {
    assert.equal(listBody.includes(secret), false, `list ${secret}`);
  }
  const listJson = JSON.parse(listBody);
  const priv = listJson.items.find((i) => i.chatId === 555000111);
  assert.equal(priv.chatScope, "private");
  assert.equal(priv.isPrivateChat, true);
  assert.match(priv.lastMessagePreview, /「订阅链接已隐藏」/);
  // Read masking must not modify stored data.
  assert.equal(db._sqlite.prepare(
    "SELECT last_message_preview FROM platform_telegram_conversations"
    + " WHERE chat_id = 555000111").get().last_message_preview, rawPreview);

  const privateOnly = await (await handleTelegramRequest(new Request(
    "https://worker.example.invalid/v1/admin/telegram/conversations?scope=private",
    { headers }), env, options)).json();
  assert.deepEqual(privateOnly.items.map((i) => i.chatId), [555000111]);
  const groupOnly = await (await handleTelegramRequest(new Request(
    "https://worker.example.invalid/v1/admin/telegram/conversations?scope=group",
    { headers }), env, options)).json();
  assert.deepEqual(
    groupOnly.items.map((i) => i.chatId).sort((a, b) => a - b),
    [-100555000222, -100555000111]);
  assert.ok(groupOnly.items.every((i) => i.chatScope === "group" && !i.isPrivateChat));
  const badScope = await handleTelegramRequest(new Request(
    "https://worker.example.invalid/v1/admin/telegram/conversations?scope=all",
    { headers }), env, options);
  assert.equal(badScope.status, 400);

  const messages = await handleTelegramRequest(new Request(
    "https://worker.example.invalid/v1/admin/telegram/conversations/555000111/messages",
    { headers }), env, options);
  assert.equal(messages.status, 200);
  const messagesBody = await messages.text();
  for (const secret of SYNTH_SECRETS) {
    assert.equal(messagesBody.includes(secret), false, `messages ${secret}`);
  }
  const items = JSON.parse(messagesBody).items;
  assert.match(items[0].text, /「验证码已隐藏」/);
  assert.match(items[0].text, /「绑定请求」/);
  assert.equal(items[1].kind, "photo");
  assert.equal(items[1].kindLabel, "图片");
  assert.equal(items[1].displayText, "图片");
  assert.equal(items[1].attachmentAvailable, false);
});

test("phase A: edit reusing another message's update_id acks, never 500s", async () => {
  const db = await makeDb();
  const env = { CONTROL_DB: db, TELEGRAM_WEBHOOK_SECRET: SECRET };
  await handleTelegramRequest(webhookRequest(synthUpdate(960001, 1, "第一条")), env);
  await handleTelegramRequest(webhookRequest(synthUpdate(960002, 2, "第二条")), env);
  const collidingEdit = {
    update_id: 960001,
    edited_message: { ...synthUpdate(0, 2, "").message, text: "篡改第二条" },
  };
  const res = await handleTelegramRequest(webhookRequest(collidingEdit), env);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, stored: false, duplicate: true });
  assert.equal(db._sqlite.prepare(
    "SELECT text FROM platform_telegram_messages WHERE message_id = 2").get().text,
  "第二条");
});

test("phase A fix: labelled secrets in common word orders, short links", () => {
  const cases = [
    // P1 acceptance samples, verbatim shapes.
    ["您的验证码为【483920】请勿泄露", "483920", "「验证码已隐藏」"],
    ["绑定码 AbC123xYz 就这个", "AbC123xYz", "「绑定请求」"],
    ["483920（验证码）", "483920", "「验证码已隐藏」"],
    ["验证码是 48 39 20", "48 39 20", "「验证码已隐藏」"],
    // Same families, neighbouring shapes.
    ["绑定码【AbC123xYz】", "AbC123xYz", "「绑定请求」"],
    ["AbC123xYz（绑定码）", "AbC123xYz", "「绑定请求」"],
    ["【483920】是验证码", "483920", "「验证码已隐藏」"],
    ["48 39 20（验证码）", "48 39 20", "「验证码已隐藏」"],
    ["验证码 4 8 3 9 2 0", "4 8 3 9 2 0", "「验证码已隐藏」"],
    ["密码【AbC123xYz】别告诉别人", "AbC123xYz", "「凭据已隐藏」"],
    ["兑换码 AbC123xYz", "AbC123xYz", "「凭据已隐藏」"],
    // P2 short-path subscription links, with and without scheme.
    ["https://example.com/link/AbC123xYz9QwEr", "AbC123xYz9QwEr", "「订阅链接已隐藏」"],
    ["example.com/s/abc123def456", "abc123def456", "「订阅链接已隐藏」"],
    ["https://example.com/share/abc123def456", "abc123def456", "「订阅链接已隐藏」"],
    // Second re-verification P1 family: copula + colon sequences
    // (是：/为:/就是：), English "is", and a space inside the
    // English bind/binding label. Whole sample table, verbatim.
    ["验证码是：739201", "739201", "「验证码已隐藏」"],
    ["验证码为: 739201", "739201", "「验证码已隐藏」"],
    ["验证码就是：739201", "739201", "「验证码已隐藏」"],
    ["绑定码是：XyZ9Ab12Qw", "XyZ9Ab12Qw", "「绑定请求」"],
    ["绑定码就是：XyZ9Ab12Qw", "XyZ9Ab12Qw", "「绑定请求」"],
    ["密码是：P9xQw8Er7", "P9xQw8Er7", "「凭据已隐藏」"],
    ["密码为：P9xQw8Er7", "P9xQw8Er7", "「凭据已隐藏」"],
    ["兑换码是：XyZ9Ab12Qw", "XyZ9Ab12Qw", "「凭据已隐藏」"],
    ["verification code is 739201", "739201", "「验证码已隐藏」"],
    ["your code is 739201", "739201", "「验证码已隐藏」"],
    ["bind code: XyZ9Ab12Qw", "XyZ9Ab12Qw", "「绑定请求」"],
    ["binding code: XyZ9Ab12Qw", "XyZ9Ab12Qw", "「绑定请求」"],
    // Short-link prefix threshold is 6 mixed chars, not 8.
    ["https://example.com/s/AbC123", "AbC123", "「订阅链接已隐藏」"],
    ["example.com/link/xYz789", "xYz789", "「订阅链接已隐藏」"],
    // Third re-verification P1: two-word key labels written with a
    // space (api-key/apikey/api_key already covered), plus the P2
    // same-family secret/private key labels.
    ["api key: Mn8Bv6Cx4Z9", "Mn8Bv6Cx4Z9", "「凭据已隐藏」"],
    ["api key is Mn8Bv6Cx4Z9", "Mn8Bv6Cx4Z9", "「凭据已隐藏」"],
    ["API Key: Mn8Bv6Cx4Z9", "Mn8Bv6Cx4Z9", "「凭据已隐藏」"],
    ["my api key is Mn8Bv6Cx4Z9", "Mn8Bv6Cx4Z9", "「凭据已隐藏」"],
    ["secret key: Mn8Bv6Cx4Z9", "Mn8Bv6Cx4Z9", "「凭据已隐藏」"],
    ["secret key is Mn8Bv6Cx4Z9", "Mn8Bv6Cx4Z9", "「凭据已隐藏」"],
    ["private key: Mn8Bv6Cx4Z9", "Mn8Bv6Cx4Z9", "「凭据已隐藏」"],
    // Binding label with the full word "parameter", not just param.
    ["binding parameter: XyZ9Ab12Qw", "XyZ9Ab12Qw", "「绑定请求」"],
    ["bind parameter: XyZ9Ab12Qw", "XyZ9Ab12Qw", "「绑定请求」"],
    ["start parameter is XyZ9Ab12Qw", "XyZ9Ab12Qw", "「绑定请求」"],
    // Leading dash before a grouped code after the copula.
    ["验证码是-804-613", "804-613", "「验证码已隐藏」"],
    // Sweep P1 (#1205 review): JSON quoted credential field names
    // defeat the label rules and short values slip under every
    // length rule; hy2:// was missing from the protocol list.
    ['{"password":"Ab12Cd"}', "Ab12Cd", "「凭据已隐藏」"],
    ['{"token": "Xy9Zq8"}', "Xy9Zq8", "「凭据已隐藏」"],
    ['"api_key":"Mn8Bv6"', "Mn8Bv6", "「凭据已隐藏」"],
    ["{'secret':'s3cr3t99'}", "s3cr3t99", "「凭据已隐藏」"],
    ['{"密码":"Ab12Cd"}', "Ab12Cd", "「凭据已隐藏」"],
    ['{"code":"483920"}', "483920", "「验证码已隐藏」"],
    ['{\\"password\\":\\"Ab12Cd\\"}', "Ab12Cd", "「凭据已隐藏」"],
    ['{"password":Ab12Cd}', "Ab12Cd", "「凭据已隐藏」"],
    ["hy2://Ab12Cd@example.com:443?insecure=1#node",
      "Ab12Cd", "「订阅链接已隐藏」"],
    ["hy2://shortpw@host.example:10443",
      "shortpw", "「订阅链接已隐藏」"],
  ];
  for (const [text, secret, placeholder] of cases) {
    const p = projectTelegramUpdate(synthUpdate(970001, 1, text));
    assert.equal(p.text.includes(secret), false, text);
    assert.match(p.text, new RegExp(placeholder), text);
    assert.equal(p.preview.includes(secret), false, `preview ${text}`);
  }
  // No false positives: public links, order numbers, label prose.
  const plain = [
    "官网 https://flinkvpn.com/install 打不开",
    "flinkvpn.com/install 打不开",
    "订单号 AB202612290001 已支付",
    "https://example.com/orders/AB202612290001 查看订单",
    "https://example.com/blog/getting-started-2026",
    "/blog/getting-started-2026",
    "验证码收不到怎么办",
    "绑定码是什么，在哪里看",
    "绑定码是什么",
    "验证码有效期5分钟",
    "密码忘了，怎么重置",
    "密码忘了",
    // English bind/token/password followed by a bare space and an
    // ordinary word is prose, not a labelled secret.
    "https://example.com/help/how-to-bind-account",
    "please bind account first",
    "token economy is growing fast",
    "password manager recommendation",
    // Two-word key labels followed by ordinary prose survive: an
    // "is" connector or bare space only counts for a
    // credential-shaped value.
    "api key is required",
    "api key is wrong",
    "api key management guide",
    "secret key management guide",
    "private key is required",
    "binding parameter is required",
    // JSON with no credential field, an API status code, and
    // protocol prose survive the quoted-field / hy2 rules.
    '{"name":"flink","region":"jp"}',
    '{"code":200,"msg":"ok"}',
    '"password" is wrong',
    "hy2 protocol is fast",
  ];
  for (const text of plain) {
    assert.equal(projectTelegramUpdate(synthUpdate(970002, 2, text)).text,
      text, text);
  }
});

test("sweep P1 (#1211): unclosed JSON credential + backslashes"
  + " does not backtrack", () => {
  // Unclosed quoted value followed by a run of backslashes:
  // the escape/plain branches used to both consume backslashes
  // and backtrack exponentially (40 backslashes timed out).
  for (const count of [40, 200, 2000]) {
    const text = `{"password":"${"\\".repeat(count)}!`;
    const started = Date.now();
    const out = redactTelegramText(text);
    assert.ok(Date.now() - started < 1000,
      `${count} backslashes took too long`);
    assert.equal(out, text, `${count} backslashes mangled`);
  }
  // Normal, escaped-quote, single-quoted and escaped-field-name
  // JSON credentials still redact.
  const redacted = [
    ['{"password":"Ab12Cd"}', "Ab12Cd"],
    ['{"password":"a\\"b9x"}', 'a\\"b9x'],
    ["{'secret':'s3cr3t99'}", "s3cr3t99"],
    ['{\\"password\\":\\"Ab12Cd\\"}', "Ab12Cd"],
    ['{"token":"a\\\\b9x"}', "a\\\\b9x"],
  ];
  for (const [text, secret] of redacted) {
    const out = redactTelegramText(text);
    assert.equal(out.includes(secret), false, text);
    assert.match(out, /「凭据已隐藏」/, text);
  }
  // Non-credential JSON is untouched.
  assert.equal(redactTelegramText('{"name":"flink","region":"jp"}'),
    '{"name":"flink","region":"jp"}');
});

test("sweep P2 (#1213): backslash + line terminator inside a"
  + " quoted credential still redacts", () => {
  // The escape branch used "\\."; "." does not match LF, CR,
  // U+2028 or U+2029, so a value continued after a backslash +
  // real line terminator failed the whole quoted-field match
  // and was stored raw. Every terminator must redact, in
  // double quotes, single quotes and escaped-field-name form.
  const terminators = ["\n", "\r", "\r\n", "\u2028", "\u2029"];
  for (const term of terminators) {
    const label = JSON.stringify(term);
    const cases = [
      `{"password":"Ab12\\${term}Cd34"}`,
      `{'secret':'Ab12\\${term}Cd34'}`,
      `{\\"token\\":\\"Ab12\\${term}Cd34\\"}`,
    ];
    for (const text of cases) {
      const out = redactTelegramText(text);
      assert.equal(out.includes("Ab12"), false, `${label} ${text}`);
      assert.equal(out.includes("Cd34"), false, `${label} ${text}`);
      assert.match(out, /「凭据已隐藏」/, `${label} ${text}`);
    }
  }
  // Normal JSON credentials still redact.
  assert.match(redactTelegramText('{"password":"Ab12Cd"}'),
    /「凭据已隐藏」/);
  // Unclosed value of 2000 backslash+LF pairs stays linear and
  // untouched (no closing quote, nothing to redact into).
  const unclosed = `{"password":"${"\\\n".repeat(2000)}!`;
  const started = Date.now();
  const out = redactTelegramText(unclosed);
  assert.ok(Date.now() - started < 1000,
    "2000 backslash+LF pairs took too long");
  assert.equal(out, unclosed);
});

test("phase A fix: concurrent duplicate cannot overwrite the summary", async () => {
  const db = await makeDb();
  const env = { CONTROL_DB: db, TELEGRAM_WEBHOOK_SECRET: SECRET };
  const convRow = () => db._sqlite.prepare(
    "SELECT message_count, last_message_preview, last_message_at, updated_at"
    + " FROM platform_telegram_conversations WHERE chat_id = 555000111").get();
  await handleTelegramRequest(
    webhookRequest(synthUpdate(980001, 60, "原始最新一条")), env);
  const before = convRow();
  assert.equal(before.message_count, 1);

  // Simulate the race: the duplicate's existence check ran before
  // the first delivery committed, so it sees no existing row and
  // goes straight to the batch. Its message insert must do nothing
  // AND its summary upsert must not run (changes()=1 gate), even
  // though the duplicate carries a tampered preview and date and
  // its message_id is still the latest.
  const blindDb = {
    ...db,
    prepare: (text) => (text.includes("WHERE update_id = ? OR")
      ? { bind: () => ({ all: async () => ({ results: [] }) }) }
      : db.prepare(text)),
  };
  const tampered = synthUpdate(980001, 60, "并发篡改的摘要");
  tampered.message.date += 3600;
  const res = await handleTelegramRequest(webhookRequest(tampered),
    { CONTROL_DB: blindDb, TELEGRAM_WEBHOOK_SECRET: SECRET });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(),
    { ok: true, stored: false, duplicate: true });
  assert.deepEqual(convRow(), before);
});

test("phase A fix: historical username/fromUsername masked on read", async () => {
  const db = await makeDb();
  const { env, options, headers } = await makeAdminEnv(db, "B");
  const at = "2026-12-29T00:00:00.000Z";
  const rawUsername = `https://example.invalid/sub?token=${SYNTH_SUB}`;
  db._sqlite.prepare(
    "INSERT INTO platform_telegram_conversations (chat_id, chat_type, title,"
    + " username, first_name, last_name, message_count, last_message_at,"
    + " last_message_preview, created_at, updated_at)"
    + " VALUES (555000111, 'private', NULL, ?, 'Synth', NULL, 1, ?, '摘要', ?, ?)",
  ).run(rawUsername, at, at, at);
  db._sqlite.prepare(
    "INSERT INTO platform_telegram_conversations (chat_id, chat_type, title,"
    + " username, first_name, last_name, message_count, last_message_at,"
    + " last_message_preview, created_at, updated_at)"
    + " VALUES (555000222, 'private', NULL, 'synth_user', 'Synth', NULL, 1, ?, '摘要', ?, ?)",
  ).run(at, at, at);
  db._sqlite.prepare(
    "INSERT INTO platform_telegram_messages (update_id, message_id, chat_id,"
    + " from_id, from_username, from_first_name, direction, kind, text,"
    + " sent_at, received_at) VALUES (990001, 1, 555000111, 555000111,"
    + " ?, 'Synth', 'inbound', 'text', '你好', ?, ?)",
  ).run(`验证码为【${SYNTH_CODE}】`, at, at);

  const list = await (await handleTelegramRequest(new Request(
    "https://worker.example.invalid/v1/admin/telegram/conversations",
    { headers }), env, options)).json();
  const masked = list.items.find((i) => i.chatId === 555000111);
  assert.equal(masked.username.includes(SYNTH_SUB), false);
  assert.match(masked.username, /「订阅链接已隐藏」/);
  // A genuine username is a public identifier and survives.
  assert.equal(
    list.items.find((i) => i.chatId === 555000222).username, "synth_user");
  // Stored historical data is not modified by the read projection.
  assert.equal(db._sqlite.prepare(
    "SELECT username FROM platform_telegram_conversations"
    + " WHERE chat_id = 555000111").get().username, rawUsername);

  const messages = await (await handleTelegramRequest(new Request(
    "https://worker.example.invalid/v1/admin/telegram/conversations/555000111/messages",
    { headers }), env, options)).json();
  assert.equal(messages.items[0].fromUsername.includes(SYNTH_CODE), false);
  assert.match(messages.items[0].fromUsername, /「验证码已隐藏」/);

  // Write path applies the same rule to a crafted username.
  const crafted = projectTelegramUpdate(synthUpdate(990002, 2, "hi",
    { username: rawUsername }, { username: "synth_user" }));
  assert.equal(crafted.username.includes(SYNTH_SUB), false);
  assert.equal(crafted.fromUsername, "synth_user");
});
