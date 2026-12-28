// User notifications (2026-12-28): migration 0038 applied twice,
// visibility/version filtering, keyset pagination, read-marking,
// write gate closed = 503 + zero writes, account isolation,
// fldt_ desktop session, relay whitelist, Admin capability,
// internal version-update secret + URL whitelist + correction
// path, event writers (payment credited, referral settled,
// support reply batch) with dedup replay, and the history
// backfill SQL idempotency. Synthetic fixture D1 only.
import test from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { splitMigrationStatements, createWorker } from "./helpers.mjs";
import { resetCognitoJwksCacheForTests } from "../src/cognito-verifier.mjs";
import {
  handleListMyNotifications,
  handleMyNotificationUnreadCount,
  handleMarkMyNotificationRead,
  handleMarkAllMyNotificationsRead,
  handleAdminSendNotification,
  handleInternalVersionUpdateNotification,
  isAllowedNotificationActionUrl,
  isAllowedVersionDownloadUrl,
} from "../src/notification-routes.mjs";
import {
  buildNotificationInsert,
  parseAppVersionSort,
} from "../src/repositories/notification-repository.mjs";
import { notificationWritesEnabled } from "../src/notification-write-gate.mjs";
import {
  resolveRelayMoneyRoute,
  relayForwardHeaders,
} from "../src/relay-money-entry.mjs";
import { createRelayMoneyHandler } from "../src/relay-money-handler.mjs";
import { desktopTokenHash } from "../src/desktop-login-session.mjs";
import {
  acceptRechargeCallbackIsolated,
  settleReferralIsolated,
  syntheticCallbackSignature,
} from "../src/commerce/recharge-referral-refund-isolated.mjs";
import { SupportTicketRepository } from
  "../src/repositories/support-ticket-repository.mjs";
import { supportReplyNotification } from "../src/notification-events.mjs";
import { BACKFILL_SQL } from "../scripts/backfill-notifications.mjs";
import {
  handleCreateGiftcard,
  handlePublishGiftcard,
  handleRedeemGiftcard,
} from "../src/giftcard-routes.mjs";

globalThis.crypto ??= webcrypto;

const ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_PortalPool";
const SUB = "11111111-2222-3333-4444-555555555555";
const SUB_OTHER = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const NOW = 1_800_000_000_000;
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "portal-key", kty: "RSA", use: "sig", alg: "RS256" };
const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
function jwt(sub = SUB) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    sub, iss: ISSUER, client_id: "portalclient123", token_use: "access",
    scope: "openid profile", iat: now - 60, exp: now + 3600,
  };
  const h = b64({ alg: "RS256", kid: "portal-key", typ: "JWT" });
  const p = b64(claims);
  const sign = createSign("RSA-SHA256");
  sign.update(`${h}.${p}`);
  return `${h}.${p}.${sign.sign(privateKey).toString("base64url")}`;
}
const fetcher = async () => new Response(JSON.stringify({ keys: [jwk] }), {
  headers: { "content-type": "application/json" },
});
const options = { fetcher, nowMs: NOW };

async function applySqlFile(db, relative) {
  const sql = await readFile(new URL(relative, import.meta.url), "utf8");
  for (const statement of splitMigrationStatements(sql)) {
    await db.prepare(statement).run();
  }
}

async function setup(t, { withNotificationsTable = true } = {}) {
  const f = await fixture(t);
  if (withNotificationsTable) {
    // Applied twice: re-running 0038 is a no-op.
    await applySqlFile(f.db, "../migrations/0038_user_notifications_slice.sql");
    await applySqlFile(f.db, "../migrations/0038_user_notifications_slice.sql");
  }
  await f.db.prepare(
    "ALTER TABLE platform_accounts ADD COLUMN metadata_json TEXT").run();
  await f.db.prepare(`CREATE TABLE platform_identity_bindings (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, issuer_ref TEXT NOT NULL,
    subject_ref TEXT NOT NULL, status TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
    revoked_at_ms INTEGER)`).run();
  await f.db.batch([
    f.db.prepare(`INSERT INTO platform_identity_bindings VALUES
      ('idb_synth0001','acct','cognito-portal',?,'active',?,?,NULL)`)
      .bind(SUB, NOW, NOW),
    f.db.prepare(`INSERT INTO platform_identity_bindings VALUES
      ('idb_synth0002','other','cognito-portal',?,'active',?,?,NULL)`)
      .bind(SUB_OTHER, NOW, NOW),
    f.db.prepare(
      "INSERT INTO platform_accounts (id, status, metadata_json) VALUES ('admin1','active',NULL), ('boss','active',?)")
      .bind(JSON.stringify({ notification_role: "super_admin" })),
  ]);
  const env = {
    CONTROL_DB: f.db,
    COGNITO_PORTAL_ISSUER: ISSUER,
    COGNITO_PORTAL_CLIENT_IDS: "portalclient123",
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
  };
  const envOn = { ...env, NOTIFICATION_WRITE_PRODUCTION_ENABLED: "true" };
  return { ...f, env, envOn };
}

function getRequest(path, sub = SUB) {
  return new Request(`https://worker.test${path}`, {
    headers: { authorization: `Bearer ${jwt(sub)}` },
  });
}
function postRequest(path, body = {}, sub = SUB, headers = {}) {
  return new Request(`https://worker.test${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${jwt(sub)}`,
      "content-type": "application/json",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

let seedSeq = 0;
async function seed(db, over = {}) {
  seedSeq += 1;
  const insert = buildNotificationInsert({
    id: `ntf_seed${seedSeq}`,
    kind: "announcement",
    titleZh: "标题", titleEn: "Title",
    bodyZh: "正文", bodyEn: "Body",
    dedupKey: `seed:${seedSeq}`,
    createdAtMs: NOW - seedSeq * 1000,
    ...over,
  });
  await db.prepare(insert.sql).bind(...insert.args).run();
  return `ntf_seed${seedSeq}`;
}

async function listIds(env, query, sub = SUB) {
  const res = await handleListMyNotifications(
    getRequest(`/v1/me/notifications?${query}`, sub), env, options);
  assert.equal(res.status, 200, query);
  const body = await res.json();
  return body;
}

test("migration 0038: idempotent, kind CHECK, dedup UNIQUE, indexes", async (t) => {
  const { db } = await setup(t);
  const indexes = (await db.prepare(
    "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name LIKE 'platform_user_notification%'")
    .all()).results.map((r) => r.name);
  assert.ok(indexes.includes("platform_user_notifications_account_created_idx"));
  assert.ok(indexes.includes("platform_user_notifications_audience_created_idx"));
  await assert.rejects(
    db.prepare(`INSERT INTO platform_user_notifications
      (id, kind, title_zh, title_en, body_zh, body_en, dedup_key, created_at_ms)
      VALUES ('ntf_bad', 'nope', 't', 't', 'b', 'b', 'bad:1', 1)`).run());
  await seed(db, { dedupKey: "dup:1" });
  await assert.rejects(
    db.prepare(`INSERT INTO platform_user_notifications
      (id, kind, title_zh, title_en, body_zh, body_en, dedup_key, created_at_ms)
      VALUES ('ntf_dup', 'announcement', 't', 't', 'b', 'b', 'dup:1', 1)`).run());
  assert.equal(parseAppVersionSort("0.2.11"), 2011);
  assert.equal(parseAppVersionSort("1.2"), 1002000);
  assert.equal(parseAppVersionSort("1.2.3-beta"), null);
  assert.equal(parseAppVersionSort("v1.2.3"), null);
});

test("visibility matrix: platform, version filtering, expiry, isolation", async (t) => {
  resetCognitoJwksCacheForTests();
  const { env, db } = await setup(t);
  const mine = await seed(db, { kind: "support_reply", accountId: "acct" });
  const theirs = await seed(db, { kind: "support_reply", accountId: "other" });
  const global = await seed(db, {});
  const androidAnn = await seed(db, { audiencePlatform: "android" });
  const windowsAnn = await seed(db, { audiencePlatform: "windows" });
  const winVer = await seed(db, {
    kind: "version_update", audiencePlatform: "windows",
    appVersion: "0.3.0", downloadUrl: "https://github.com/gccltd/flylink-desktop/releases/download/v0.3.0/app.exe",
  });
  const macVer = await seed(db, {
    kind: "version_update", audiencePlatform: "macos", appVersion: "0.3.0",
    downloadUrl: "https://github.com/gccltd/flylink-desktop/releases/download/v0.3.0/app.dmg",
  });
  const andVer = await seed(db, {
    kind: "version_update", audiencePlatform: "android",
    appVersion: "0.5.0", versionCode: 16,
    downloadUrl: "https://flinkvpn.com/android/releases/app-0.5.0.apk",
  });
  await seed(db, { expiresAtMs: NOW - 1 });
  // A version_update row carrying an account_id is never a
  // broadcast: invisible even to that account on its platform.
  await seed(db, {
    kind: "version_update", accountId: "acct",
    audiencePlatform: "windows", appVersion: "0.9.0",
    downloadUrl: "https://github.com/gccltd/flylink-desktop/releases/download/v0.9.0/app.exe",
  });

  const ids = (body) => body.notifications.map((n) => n.id).sort();
  const expect = async (query, wanted, sub) => {
    const body = await listIds(env, query, sub);
    assert.deepEqual(ids(body), [...wanted].sort(), query);
    assert.equal(body.unreadCount, wanted.length, `unread ${query}`);
    const countRes = await handleMyNotificationUnreadCount(
      getRequest(`/v1/me/notifications/unread-count?${query.replace(/limit=[^&]*&?/, "")}`, sub),
      env, options);
    assert.equal((await countRes.json()).unreadCount, wanted.length, `count ${query}`);
  };

  await expect("platform=windows&appVersion=0.2.11", [mine, global, windowsAnn, winVer]);
  await expect("platform=windows&appVersion=0.3.0", [mine, global, windowsAnn]);
  await expect("platform=windows&appVersion=0.3.1", [mine, global, windowsAnn]);
  await expect("platform=windows", [mine, global, windowsAnn, winVer]);
  await expect("platform=macos&appVersion=0.2.0", [mine, global, macVer]);
  await expect("platform=android&versionCode=15", [mine, global, androidAnn, andVer]);
  await expect("platform=android&versionCode=16", [mine, global, androidAnn]);
  await expect("platform=android", [mine, global, androidAnn, andVer]);
  await expect("platform=web", [mine, global, windowsAnn, winVer, macVer]);
  await expect("platform=web&appVersion=0.3.0", [mine, global, windowsAnn]);
  await expect("", [mine, global]);
  await expect("platform=windows&appVersion=0.2.11",
    [theirs, global, windowsAnn, winVer], SUB_OTHER);

  // Frozen contract fields, exactly.
  const body = await listIds(env, "platform=windows&appVersion=0.2.11");
  assert.deepEqual(Object.keys(body.notifications[0]).sort(), [
    "actionRef", "actionType", "actionUrl", "appVersion", "bodyEn",
    "bodyZh", "createdAtMs", "downloadUrl", "id", "kind", "read",
    "titleEn", "titleZh", "versionCode",
  ]);
  const versionRow = body.notifications.find((n) => n.id === winVer);
  assert.equal(versionRow.appVersion, "0.3.0");
  assert.equal(versionRow.read, false);
});

test("keyset pagination and query validation", async (t) => {
  resetCognitoJwksCacheForTests();
  const { env, db } = await setup(t);
  const seeded = [];
  for (let i = 0; i < 5; i++) {
    seeded.push(await seed(db, {
      accountId: "acct", createdAtMs: NOW - (i % 2) * 1000,
    }));
  }
  const seen = [];
  let cursor = null;
  for (let page = 0; page < 4; page++) {
    const q = `platform=web&limit=2${cursor ? `&cursor=${cursor}` : ""}`;
    const body = await listIds(env, q);
    seen.push(...body.notifications.map((n) => n.id));
    cursor = body.nextCursor;
    if (cursor === null) break;
  }
  assert.equal(cursor, null);
  assert.deepEqual([...seen].sort(), [...seeded].sort());
  assert.equal(new Set(seen).size, 5);

  for (const q of [
    "limit=0", "limit=101", "limit=abc", "platform=ios",
    "appVersion=1.2.3-beta", "versionCode=0", "versionCode=-1",
    "cursor=!!!", "unknown=1", "platform=web&platform=windows",
  ]) {
    const res = await handleListMyNotifications(
      getRequest(`/v1/me/notifications?${q}`), env, options);
    assert.equal(res.status, 400, q);
  }
});

test("mark read / read-all, gate closed 503 zero writes, unauth, isolation", async (t) => {
  resetCognitoJwksCacheForTests();
  const { env, envOn, db } = await setup(t);
  const mine = await seed(db, { kind: "support_reply", accountId: "acct" });
  const theirs = await seed(db, { kind: "support_reply", accountId: "other" });
  const global = await seed(db, {});
  const andVer = await seed(db, {
    kind: "version_update", audiencePlatform: "android",
    appVersion: "0.5.0", versionCode: 16,
    downloadUrl: "https://flinkvpn.com/android/releases/app.apk",
  });
  const readsCount = async () => (await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_user_notification_reads").first()).n;

  // Gate closed: writes 503, zero read rows; reads still work.
  for (const [handler, path] of [
    [handleMarkMyNotificationRead, `/v1/me/notifications/${mine}/read?platform=web`],
    [handleMarkAllMyNotificationsRead, "/v1/me/notifications/read-all?platform=web"],
  ]) {
    const res = path.includes("/read?")
      ? await handler(postRequest(path), env, options, mine)
      : await handler(postRequest(path), env, options);
    assert.equal(res.status, 503, path);
  }
  assert.equal(await readsCount(), 0);
  assert.equal((await listIds(env, "platform=web")).unreadCount, 2);

  // Unauthenticated: list 401, mark 401, zero writes.
  const anonList = await handleListMyNotifications(
    new Request("https://worker.test/v1/me/notifications?platform=web"),
    envOn, options);
  assert.equal(anonList.status, 401);
  const anonMark = await handleMarkMyNotificationRead(
    new Request(`https://worker.test/v1/me/notifications/${mine}/read?platform=web`,
      { method: "POST" }),
    envOn, options, mine);
  assert.equal(anonMark.status, 401);
  assert.equal(await readsCount(), 0);

  // Another account's personal row: 404, no write.
  const cross = await handleMarkMyNotificationRead(
    postRequest(`/v1/me/notifications/${theirs}/read?platform=web`),
    envOn, options, theirs);
  assert.equal(cross.status, 404);
  assert.equal(await readsCount(), 0);

  // Mark one, replay, then read-all in the web view.
  const marked = await handleMarkMyNotificationRead(
    postRequest(`/v1/me/notifications/${mine}/read?platform=web`),
    envOn, options, mine);
  assert.equal(marked.status, 200);
  assert.deepEqual(await marked.json(), { ok: true, unreadCount: 1 });
  const replay = await handleMarkMyNotificationRead(
    postRequest(`/v1/me/notifications/${mine}/read`, { platform: "web" }),
    envOn, options, mine);
  assert.deepEqual(await replay.json(), { ok: true, unreadCount: 1 });
  const all = await handleMarkAllMyNotificationsRead(
    postRequest("/v1/me/notifications/read-all?platform=web"),
    envOn, options);
  assert.deepEqual(await all.json(), { ok: true, unreadCount: 0 });
  // Android version row was not in the web view: still unread there.
  const androidView = await listIds(envOn, "platform=android&versionCode=15");
  assert.equal(androidView.unreadCount, 1);
  assert.equal(androidView.notifications.find((n) => n.id === andVer).read, false);
  assert.equal(androidView.notifications.find((n) => n.id === global).read, true);
  // Other account unaffected by acct's read state.
  const otherView = await listIds(envOn, "platform=web", SUB_OTHER);
  assert.equal(otherView.unreadCount, 2);

  // Mark-one without platform uses the same fail-closed view as
  // the list: platform announcement / version rows are 404, a
  // global announcement is markable.
  const windowsAnn = await seed(db, { audiencePlatform: "windows" });
  const global2 = await seed(db, {});
  const noPlatformVersion = await handleMarkMyNotificationRead(
    postRequest(`/v1/me/notifications/${andVer}/read`),
    envOn, options, andVer);
  assert.equal(noPlatformVersion.status, 404);
  const noPlatformAnn = await handleMarkMyNotificationRead(
    postRequest(`/v1/me/notifications/${windowsAnn}/read`),
    envOn, options, windowsAnn);
  assert.equal(noPlatformAnn.status, 404);
  const noPlatformGlobal = await handleMarkMyNotificationRead(
    postRequest(`/v1/me/notifications/${global2}/read`),
    envOn, options, global2);
  assert.equal(noPlatformGlobal.status, 200);
  const withPlatform = await handleMarkMyNotificationRead(
    postRequest(`/v1/me/notifications/${windowsAnn}/read?platform=windows`),
    envOn, options, windowsAnn);
  assert.equal(withPlatform.status, 200);
});

test("reads fail closed 503 (not 500, not empty) before migration lands", async (t) => {
  resetCognitoJwksCacheForTests();
  const { env } = await setup(t, { withNotificationsTable: false });
  const list = await handleListMyNotifications(
    getRequest("/v1/me/notifications?platform=web"), env, options);
  assert.equal(list.status, 503);
  assert.equal((await list.json()).error.code, "notifications_unavailable");
  const count = await handleMyNotificationUnreadCount(
    getRequest("/v1/me/notifications/unread-count?platform=web"), env, options);
  assert.equal(count.status, 503);
});

test("fldt_ desktop session reads notifications; flag off rejects", async (t) => {
  resetCognitoJwksCacheForTests();
  const { env, db } = await setup(t);
  await applySqlFile(db, "../migrations/0034_desktop_web_login_slice.sql");
  const token = "fldt_" + "A".repeat(43);
  await db.prepare(`INSERT INTO platform_desktop_sessions
    (id, account_id, binding_id, subject_ref, email, access_hash,
     access_expires_at_ms, refresh_hash, prev_refresh_hash,
     refresh_expires_at_ms, revoked_at_ms, created_at_ms, updated_at_ms)
    VALUES ('dsess1','acct','idb_synth0001',?,'a@example.com',?,?,?,NULL,?,NULL,?,?)`)
    .bind(SUB, await desktopTokenHash(token), NOW + 600_000,
      "refresh-hash-1", NOW + 86_400_000, NOW, NOW).run();
  await seed(db, { accountId: "acct" });
  const req = () => new Request(
    "https://worker.test/v1/me/notifications?platform=windows",
    { headers: { authorization: `Bearer ${token}` } });
  const ok = await handleListMyNotifications(
    req(), { ...env, DESKTOP_WEB_LOGIN_ENABLED: "true" }, options);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).notifications.length, 1);
  const off = await handleListMyNotifications(req(), env, options);
  assert.equal(off.status, 401);
});

test("relay whitelist: read/write/admin/internal, query + headers + ingress", async (t) => {
  assert.deepEqual(
    resolveRelayMoneyRoute("/api/read/v1/me/notifications",
      "?platform=windows&appVersion=0.2.11&limit=20"),
    { workerPath: "/v1/me/notifications?limit=20&platform=windows&appVersion=0.2.11",
      kind: "notification_read", method: "GET" });
  assert.deepEqual(
    resolveRelayMoneyRoute("/api/me/notifications/unread-count", "?platform=android&versionCode=15"),
    { workerPath: "/v1/me/notifications/unread-count?platform=android&versionCode=15",
      kind: "notification_read", method: "GET" });
  assert.deepEqual(
    resolveRelayMoneyRoute("/api/write/v1/me/notifications/ntf_abc123/read", "?platform=web"),
    { workerPath: "/v1/me/notifications/ntf_abc123/read?platform=web",
      kind: "notification_write", method: "POST" });
  assert.deepEqual(
    resolveRelayMoneyRoute("/api/write/v1/me/notifications/read-all", ""),
    { workerPath: "/v1/me/notifications/read-all",
      kind: "notification_write", method: "POST" });
  assert.deepEqual(
    resolveRelayMoneyRoute("/api/write/v1/admin/notifications", ""),
    { workerPath: "/v1/admin/notifications",
      kind: "notification_admin_write", method: "POST" });
  assert.deepEqual(
    resolveRelayMoneyRoute("/api/write/v1/internal/notifications/version-update", ""),
    { workerPath: "/v1/internal/notifications/version-update",
      kind: "notification_internal_write", method: "POST" });
  for (const [path, search] of [
    ["/api/read/v1/me/notifications", "?platform=ios"],
    ["/api/read/v1/me/notifications", "?accountId=other"],
    ["/api/read/v1/me/notifications", "?appVersion=1.2.3-beta"],
    ["/api/read/v1/me/notifications/unread-count", "?limit=5"],
    ["/api/write/v1/me/notifications/read-all", "?cursor=abc"],
    ["/api/write/v1/admin/notifications", "?x=1"],
    ["/api/write/v1/me/notifications/evil/read", ""],
    ["/api/read/v1/me/notifications/ntf_abc/read", ""],
  ]) {
    assert.equal(resolveRelayMoneyRoute(path, search), null, `${path}${search}`);
  }
  assert.deepEqual(
    relayForwardHeaders("notification_internal_write", {
      "x-flylink-notification-secret": "s3cret",
      authorization: "Bearer should-not-forward",
      cookie: "session=should-not-forward",
    }),
    { "content-type": "application/json", "x-flylink-notification-secret": "s3cret" });
  assert.deepEqual(
    relayForwardHeaders("notification_read", {
      authorization: "Bearer token", cookie: "session=x",
    }),
    { "content-type": "application/json", authorization: "Bearer token" });

  // Handler: user read needs no ingress key; admin write does.
  const upstream = [];
  const handler = createRelayMoneyHandler({
    env: {
      AGENT_FRONT_SECRET: "ingress-secret",
      CF_ACCESS_CLIENT_ID: "cf-id",
      CF_ACCESS_CLIENT_SECRET: "cf-secret",
      WORKER_ORIGIN: "https://worker.example.com",
    },
    fetchImpl: async (url, init) => {
      upstream.push({ url: String(url), init });
      return new Response("{}", { status: 200 });
    },
  });
  const read = await handler(new Request(
    "https://relay.example.com/api/read/v1/me/notifications?platform=web",
    { headers: { authorization: "Bearer token" } }));
  assert.equal(read.status, 200);
  assert.equal(upstream[0].url,
    "https://worker.example.com/v1/me/notifications?platform=web");
  const adminNoIngress = await handler(new Request(
    "https://relay.example.com/api/write/v1/admin/notifications",
    { method: "POST", body: "{}" }));
  assert.equal(adminNoIngress.status, 401);
  void t;
});

test("admin send: capability, kinds, audience/target, actionUrl whitelist, dedup", async (t) => {
  resetCognitoJwksCacheForTests();
  const { env, envOn, db } = await setup(t);
  const asAdmin = (accountRef) => ({
    ...options,
    sessionValidator: async () => ({ actor: { accountRef } }),
  });
  const send = (body, accountRef = "admin1", useEnv = envOn) =>
    handleAdminSendNotification(
      postRequest("/v1/admin/notifications", body), useEnv, asAdmin(accountRef));
  const base = {
    kind: "announcement", titleZh: "公告", titleEn: "Notice",
    bodyZh: "正文", bodyEn: "Body",
  };
  const count = async () => (await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_user_notifications").first()).n;

  // Gate closed first: 503 even for a capable admin, zero writes.
  assert.equal((await send(base, "boss", env)).status, 503);
  // No grant: 403. Support/giftcard roles do not couple.
  assert.equal((await send(base)).status, 403);
  await db.prepare("UPDATE platform_accounts SET metadata_json = ? WHERE id = 'admin1'")
    .bind(JSON.stringify({
      support_role: "super_admin", giftcard_role: "super_admin",
    })).run();
  assert.equal((await send(base)).status, 403);
  assert.equal(await count(), 0);

  await db.prepare("UPDATE platform_accounts SET metadata_json = ? WHERE id = 'admin1'")
    .bind(JSON.stringify({ notification_capabilities: ["notifications.write"] }))
    .run();
  const global = await send({ ...base, dedupKey: "admin:launch-1" });
  assert.equal(global.status, 201);
  const globalBody = await global.json();
  assert.equal(globalBody.deduped, false);
  const replay = await send({ ...base, dedupKey: "admin:launch-1" });
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(),
    { ok: true, id: globalBody.id, deduped: true });
  assert.equal(await count(), 1);

  // Platform audience + targeted account + super_admin role.
  assert.equal((await send({ ...base, audiencePlatform: "android" })).status, 201);
  assert.equal((await send({ ...base, accountId: "acct" }, "boss")).status, 201);
  assert.equal((await listIds(envOn, "platform=android")).notifications.length, 3);
  assert.equal((await listIds(envOn, "platform=windows")).notifications.length, 2);
  assert.equal((await listIds(envOn, "platform=windows", SUB_OTHER))
    .notifications.length, 1);

  for (const body of [
    { ...base, kind: "payment_credited" },
    { ...base, kind: "version_update" },
    { ...base, audiencePlatform: "web" },
    { ...base, audiencePlatform: "android", accountId: "acct" },
    { ...base, accountId: "no-such-account" },
    { ...base, titleZh: "" },
    { ...base, actionUrl: "https://evil.example.com/phish" },
    { ...base, actionUrl: "http://flinkvpn.com/insecure" },
    { ...base, actionUrl: "//evil.example.com/x" },
    { ...base, actionUrl: "/%2f%2fevil.example.com/x" },
    { ...base, actionUrl: "/%5cevil.example.com" },
    { ...base, dedupKey: "payment_credited:payord_1" },
    { ...base, dedupKey: "version_update:windows:0.3.0" },
    { ...base, dedupKey: "launch-2" },
    { ...base, expiresAtMs: NOW - 1 },
    { ...base, accountRef: "acct" },
  ]) {
    assert.equal((await send(body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await send({
    ...base, actionType: "open_url",
    actionUrl: "https://portal.flinkvpn.com/wallet",
  })).status, 201);
  assert.equal((await send({ ...base, actionUrl: "/wallet" })).status, 201);
  assert.equal(isAllowedNotificationActionUrl("https://gccwebos.com/x"), true);
  assert.equal(isAllowedNotificationActionUrl("https://flinkvpn.com.evil.com/x"), false);
  assert.equal(isAllowedNotificationActionUrl("/%2F%2Fevil.example.com"), false);
});

test("internal version-update: secret, whitelist, dedup correction path", async (t) => {
  resetCognitoJwksCacheForTests();
  const { env, envOn, db } = await setup(t);
  const secret = "test-notification-secret-0123456789";
  const envSecret = { ...envOn, NOTIFICATION_INTERNAL_SECRET: secret };
  const post = (body, useEnv = envSecret, headers = {}) =>
    handleInternalVersionUpdateNotification(
      postRequest("/v1/internal/notifications/version-update", body, SUB, headers),
      useEnv, options);
  const winBody = {
    platform: "windows", appVersion: "0.3.0",
    downloadUrl: "https://github.com/gccltd/flylink-desktop/releases/download/v0.3.0/FlyLink-0.3.0.exe",
    sha256: "A".repeat(64),
  };
  const count = async () => (await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_user_notifications").first()).n;

  // Unconfigured secret: 503. Short (<32) secret: 503. Gate
  // closed: 503. Wrong secret: 401.
  assert.equal((await post(winBody, envOn,
    { "x-flylink-notification-secret": secret })).status, 503);
  assert.equal((await post(winBody,
    { ...envOn, NOTIFICATION_INTERNAL_SECRET: "short-secret-0123456789" },
    { "x-flylink-notification-secret": "short-secret-0123456789" })).status, 503);
  assert.equal((await post(winBody,
    { ...env, NOTIFICATION_INTERNAL_SECRET: secret },
    { "x-flylink-notification-secret": secret })).status, 503);
  assert.equal((await post(winBody, envSecret,
    { "x-flylink-notification-secret": "wrong-secret-value" })).status, 401);
  assert.equal(await count(), 0);

  const created = await post(winBody, envSecret,
    { "x-flylink-notification-secret": secret });
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  assert.equal(createdBody.created, true);
  assert.equal(createdBody.dedupKey, "version_update:windows:0.3.0");

  // Same dedup re-post corrects download_url/body in place.
  const corrected = await post({
    ...winBody,
    downloadUrl: "https://github.com/gccltd/flylink-desktop/releases/download/v0.3.0/FlyLink-0.3.0-fixed.exe",
    bodyZh: "修正后的说明", bodyEn: "Corrected notes",
  }, envSecret, { "x-flylink-notification-secret": secret });
  assert.equal(corrected.status, 200);
  assert.deepEqual(await corrected.json(), {
    ok: true, id: createdBody.id, created: false,
    dedupKey: "version_update:windows:0.3.0",
  });
  assert.equal(await count(), 1);
  const row = await db.prepare(
    "SELECT download_url, body_zh, created_at_ms, sha256 FROM platform_user_notifications")
    .first();
  assert.match(row.download_url, /fixed\.exe$/);
  assert.equal(row.body_zh, "修正后的说明");
  assert.equal(row.created_at_ms, NOW);
  assert.equal(row.sha256, "a".repeat(64));

  // Visible to old desktop, invisible once current.
  assert.equal((await listIds(envSecret,
    "platform=windows&appVersion=0.2.11")).notifications.length, 1);
  assert.equal((await listIds(envSecret,
    "platform=windows&appVersion=0.3.0")).notifications.length, 0);

  for (const body of [
    { ...winBody, appVersion: "0.3.1", downloadUrl: "https://evil.example.com/app.exe" },
    { ...winBody, appVersion: "0.3.1", downloadUrl: "https://github.com/other/repo/releases/download/v1/app.exe" },
    { platform: "android", appVersion: "0.5.0", downloadUrl: winBody.downloadUrl, versionCode: 16 },
    { platform: "android", appVersion: "0.5.0", downloadUrl: "https://flinkvpn.com/android/releases/app.apk" },
    { platform: "web", appVersion: "1.0.0", downloadUrl: winBody.downloadUrl },
    { ...winBody, appVersion: "0.3" , sha256: "xyz" },
    // Path-traversal bypasses of the raw-prefix whitelist.
    { ...winBody, appVersion: "0.3.1",
      downloadUrl: "https://github.com/gccltd/flylink-desktop/releases/download/../../evil.exe" },
    { ...winBody, appVersion: "0.3.1",
      downloadUrl: "https://github.com/gccltd/flylink-desktop/releases/download/%2e%2e%2f%2e%2e%2fevil.exe" },
    { ...winBody, appVersion: "0.3.1",
      downloadUrl: "https://github.com/gccltd/flylink-desktop/releases/download/v0.3.1\\..\\..\\evil.exe" },
    { platform: "android", appVersion: "0.5.1", versionCode: 17,
      downloadUrl: "https://flinkvpn.com/android/releases/../../evil.apk" },
    { platform: "android", appVersion: "0.5.1", versionCode: 17,
      downloadUrl: "https://gccwebos.com/android/releases/%2e%2e/evil.apk" },
  ]) {
    assert.equal((await post(body, envSecret,
      { "x-flylink-notification-secret": secret })).status, 400,
    JSON.stringify(body));
  }
  const android = await post({
    platform: "android", appVersion: "0.5.0", versionCode: 16,
    downloadUrl: "https://gccwebos.com/android/releases/flylink-0.5.0.apk",
  }, envSecret, { "x-flylink-notification-secret": secret });
  assert.equal(android.status, 201);
  assert.equal(isAllowedVersionDownloadUrl("macos",
    "https://flinkvpn.com/android/releases/app.apk"), false);
  assert.equal(isAllowedVersionDownloadUrl("windows",
    "https://github.com/gccltd/flylink-desktop/releases/download/v1/app.exe"), true);
  assert.equal(isAllowedVersionDownloadUrl("windows",
    "https://github.com/gccltd/flylink-desktop/releases/download/..%2fevil.exe"), false);
});

test("write gate helper and dedup replay at the descriptor level", async (t) => {
  assert.equal(notificationWritesEnabled({}), false);
  assert.equal(notificationWritesEnabled(
    { NOTIFICATION_WRITE_PRODUCTION_ENABLED: "TRUE" }), false);
  assert.equal(notificationWritesEnabled(
    { NOTIFICATION_WRITE_PRODUCTION_ENABLED: "true" }), true);
  const { db } = await setup(t);
  const notification = {
    kind: "wallet_credit", accountId: "acct",
    titleZh: "到账", titleEn: "Credited", bodyZh: "正文", bodyEn: "Body",
    dedupKey: "wallet_credit:test:1", createdAtMs: NOW,
  };
  for (let i = 0; i < 2; i++) {
    const insert = buildNotificationInsert(notification);
    await db.prepare(insert.sql).bind(...insert.args).run();
  }
  const row = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_user_notifications").first();
  assert.equal(row.n, 1);
});

test("payment credited event: same batch, dedup replay, gate off zero", async (t) => {
  const { db } = await setup(t);
  await db.prepare(`CREATE TABLE platform_payment_orders (
    payment_order_ref TEXT PRIMARY KEY, account_id TEXT, offer_ref TEXT,
    status TEXT, amount_minor INTEGER, currency TEXT,
    expected_paid_coin_units INTEGER, provider_order_ref TEXT,
    adapter_key TEXT, merchant_binding_ref TEXT, payment_method TEXT,
    latest_receipt_ref TEXT, wallet_operation_ref TEXT,
    wallet_lot_ref TEXT, updated_at TEXT)`).run();
  await db.prepare(`CREATE TABLE platform_payment_receipts (
    receipt_ref TEXT PRIMARY KEY, payment_order_ref TEXT, attempt_ref TEXT,
    provider_request_ref TEXT, receipt_type TEXT, canonical_state TEXT,
    charge_certainty TEXT, provider_order_ref TEXT,
    provider_capture_ref TEXT, provider_event_ref TEXT,
    event_dedupe_key_digest TEXT, merchant_scope_digest TEXT,
    payload_digest TEXT, next_action_type TEXT,
    next_action_expires_at TEXT, verification_result TEXT,
    amount_minor INTEGER, currency TEXT, currency_exponent INTEGER,
    expected_paid_coin_units INTEGER, accepted_at TEXT)`).run();
  const secret = "synthetic-callback-secret";
  const seedOrder = (ref) => db.prepare(
    `INSERT INTO platform_payment_orders VALUES
     (?,'acct','offer1','entry_ready',2000,'CNY',20,NULL,'xsd_v1',
      'xsd_production_primary','alipay',NULL,NULL,NULL,?)`)
    .bind(ref, new Date(NOW).toISOString()).run();
  const callback = (ref, event, enabled) => acceptRechargeCallbackIsolated({
    db, epoch: 21, paymentOrderRef: ref, providerEventRef: event,
    amountMinor: 2000, currency: "CNY", secret,
    signature: syntheticCallbackSignature(secret, {
      paymentOrderRef: ref, providerEventRef: event,
      amountMinor: 2000, currency: "CNY",
    }),
    notificationWriteEnabled: enabled,
  });
  const notifications = async () => (await db.prepare(
    "SELECT kind, account_id, action_ref, dedup_key FROM platform_user_notifications ORDER BY dedup_key")
    .all()).results;

  await seedOrder("payord_notif_1");
  const credited = await callback("payord_notif_1", "evt_notif_1", true);
  assert.equal(credited.status, "credited");
  assert.deepEqual(await notifications(), [{
    kind: "payment_credited", account_id: "acct",
    action_ref: "payord_notif_1",
    dedup_key: "payment_credited:payord_notif_1",
  }]);
  const replay = await callback("payord_notif_1", "evt_notif_1", true);
  assert.equal(replay.replayed, true);
  assert.equal((await notifications()).length, 1);

  // Gate closed: credit still lands, no notification row, and the
  // batch never references the notifications table.
  await seedOrder("payord_notif_2");
  const creditedOff = await callback("payord_notif_2", "evt_notif_2", false);
  assert.equal(creditedOff.status, "credited");
  assert.equal((await notifications()).length, 1);
});

test("referral settle event: notifies referrer once; gate off zero", async (t) => {
  const { db } = await setup(t);
  await db.prepare(`CREATE TABLE platform_referral_accruals (
    account_id TEXT PRIMARY KEY, status TEXT, reward_lot_ref TEXT,
    confirmation_at TEXT, reward_units INTEGER, reversed_units INTEGER,
    updated_at TEXT)`).run();
  await db.prepare(`CREATE TABLE platform_referral_origins (
    account_id TEXT PRIMARY KEY, referrer_id TEXT)`).run();
  await db.prepare(`CREATE TABLE platform_referral_events (
    event_ref TEXT PRIMARY KEY, account_id TEXT, kind TEXT,
    digest TEXT, occurred_at TEXT)`).run();
  const past = new Date(Date.now() - 86_400_000).toISOString();
  const nowIso = new Date().toISOString();
  // Referrer 'other' wallet + pending reward lot for referred 'acct'.
  await db.batch([
    db.prepare("INSERT INTO platform_coin_wallets VALUES ('wallet_other','other','active',0,?,?)")
      .bind(nowIso, nowIso),
    db.prepare(`INSERT INTO platform_coin_operation_receipts
      (operation_ref,wallet_ref,actor_scope,operation_type,idempotency_key_digest,request_digest,status,created_at)
      VALUES ('seedop_other','wallet_other','fixture','credit_coin','seed2','seed2','started',?)`)
      .bind(nowIso),
    db.prepare(`INSERT INTO platform_coin_credit_origins
      (credit_origin_ref,wallet_ref,coin_type,source_type,source_ref,source_digest,operation_ref,lot_ref,created_at)
      VALUES ('origin_reward1','wallet_other','reward_coins','portal_first_recharge_reward','referral_origin_x','digest','seedop_other','lot_reward1',?)`)
      .bind(nowIso),
    db.prepare(`INSERT INTO platform_coin_lots
      (lot_ref,wallet_ref,coin_type,credit_origin_ref,issued_units,pending_units,available_units,held_units,consumed_units,reversed_units,expired_units,source_type,source_ref,policy_ref,policy_version,expires_at,created_at,updated_at)
      VALUES ('lot_reward1','wallet_other','reward_coins','origin_reward1',10,10,0,0,0,0,0,'portal_first_recharge_reward','referral_origin_x','policy',1,NULL,?,?)`)
      .bind(nowIso, nowIso),
    db.prepare("INSERT INTO platform_referral_origins VALUES ('acct','other')"),
    db.prepare("INSERT INTO platform_referral_accruals VALUES ('acct','pending','lot_reward1',?,10,0,?)")
      .bind(past, nowIso),
  ]);
  const settled = await settleReferralIsolated({
    db, epoch: 21, accountId: "acct", notificationWriteEnabled: true,
  });
  assert.equal(settled.status, "available");
  let rows = (await db.prepare(
    "SELECT kind, account_id, dedup_key FROM platform_user_notifications").all()).results;
  assert.deepEqual(rows, [{
    kind: "wallet_credit", account_id: "other",
    dedup_key: "wallet_credit:referral_settle:acct",
  }]);
  const replay = await settleReferralIsolated({
    db, epoch: 21, accountId: "acct", notificationWriteEnabled: true,
  });
  assert.equal(replay.replayed, true);
  rows = (await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_user_notifications").first());
  assert.equal(rows.n, 1);
});

test("support reply batch: notification lands atomically, stale version none", async (t) => {
  const { db } = await setup(t);
  await db.batch([
    db.prepare(`CREATE TABLE platform_support_tickets (
      id TEXT PRIMARY KEY, account_id TEXT, category TEXT,
      client_target TEXT, subscription_request_ref TEXT, status TEXT,
      version INTEGER, assigned_to TEXT, last_message_at_ms INTEGER,
      title TEXT, platform TEXT, urgency TEXT, contact_email TEXT,
      related_order_id TEXT, related_order_kind TEXT,
      closed_at_ms INTEGER, close_reason TEXT, close_reason_detail TEXT,
      created_at_ms INTEGER, updated_at_ms INTEGER)`),
    db.prepare(`CREATE TABLE platform_support_messages (
      id TEXT PRIMARY KEY, ticket_id TEXT, seq INTEGER, author_type TEXT,
      author_ref TEXT, visibility TEXT, body_text TEXT, created_at_ms INTEGER)`),
    db.prepare(`CREATE TABLE platform_support_events (
      id TEXT PRIMARY KEY, ticket_id TEXT, event_type TEXT, actor_type TEXT,
      actor_ref TEXT, from_status TEXT, to_status TEXT,
      metadata_json TEXT, created_at_ms INTEGER)`),
    db.prepare(`CREATE TABLE platform_support_outbox (
      id TEXT PRIMARY KEY, ticket_id TEXT, message_id TEXT, dedup_key TEXT,
      event_type TEXT, recipient_kind TEXT, recipient_account_id TEXT,
      recipient_email_masked TEXT, purpose TEXT, payload_json TEXT,
      status TEXT, attempt_count INTEGER, next_attempt_at_ms INTEGER,
      last_error_code TEXT, sent_at_ms INTEGER, created_at_ms INTEGER,
      updated_at_ms INTEGER)`),
    db.prepare(`CREATE TABLE platform_write_idempotency_keys (
      scope TEXT, idempotency_key TEXT, request_fingerprint TEXT,
      response_status INTEGER, response_body_json TEXT, created_at TEXT,
      PRIMARY KEY (scope, idempotency_key))`),
    db.prepare(`INSERT INTO platform_support_tickets
      (id, account_id, status, version, last_message_at_ms, updated_at_ms)
      VALUES ('supt_test_1','acct','WAITING_USER',3,?,?)`).bind(NOW, NOW),
  ]);
  const repo = new SupportTicketRepository(db);
  const reply = (version, messageId) => repo.appendAdminMessage({
    epoch: 3,
    ticketId: "supt_test_1",
    message: {
      id: messageId, authorType: "support_agent", authorRef: "admin-sub",
      visibility: "user_visible", bodyText: "hello", createdAtMs: NOW,
    },
    event: {
      id: `supe_${messageId}`, type: "replied", actorType: "support_agent",
      actorRef: "admin-sub", fromStatus: "WAITING_USER",
      toStatus: "WAITING_USER", metadata: {}, createdAtMs: NOW,
    },
    outbox: {
      id: `supo_${messageId}`,
      dedupKey: `supt_test_1:replied:agent_replied:${messageId}`,
      recipientAccountId: "acct",
      payload: { ticketId: "supt_test_1" }, createdAtMs: NOW,
    },
    idempotency: {
      scope: "POST:/api/admin/support/tickets/supt_test_1/messages#actor:admin1",
      key: `key-${messageId}`, fingerprint: "fp",
      responseStatus: 201, responseBodyJson: "{}",
    },
    version,
    nowMs: NOW,
    notification: buildNotificationInsert(
      supportReplyNotification({
        accountId: "acct", ticketId: "supt_test_1",
        outboxDedupKey: `supt_test_1:replied:agent_replied:${messageId}`,
        nowMs: NOW,
      }),
      { guardSql: "changes() = 1" }),
  });
  const count = async (table) => (await db.prepare(
    `SELECT COUNT(*) AS n FROM ${table}`).first()).n;

  // Stale version: whole chain writes nothing, notification included.
  await assert.rejects(reply(2, "supm_stale"), /version/);
  assert.equal(await count("platform_user_notifications"), 0);
  assert.equal(await count("platform_support_messages"), 0);

  await reply(3, "supm_ok");
  assert.equal(await count("platform_support_messages"), 1);
  const rows = (await db.prepare(
    "SELECT kind, account_id, action_ref, dedup_key FROM platform_user_notifications")
    .all()).results;
  assert.deepEqual(rows, [{
    kind: "support_reply", account_id: "acct", action_ref: "supt_test_1",
    dedup_key: "notification:supt_test_1:replied:agent_replied:supm_ok",
  }]);
});

test("history backfill SQL: per-account TOTAL cap 20 across sources, idempotent, live dedup converges", async (t) => {
  const { db } = await setup(t);
  await db.batch([
    db.prepare(`CREATE TABLE platform_support_tickets (
      id TEXT PRIMARY KEY, account_id TEXT, status TEXT,
      updated_at_ms INTEGER)`),
    db.prepare(`CREATE TABLE platform_payment_orders (
      payment_order_ref TEXT PRIMARY KEY, account_id TEXT, status TEXT,
      updated_at TEXT)`),
    db.prepare(`CREATE TABLE platform_giftcard_redemptions (
      redemption_ref TEXT PRIMARY KEY, account_id TEXT, status TEXT,
      source_type TEXT, credited_at TEXT, updated_at TEXT)`),
    db.prepare(`CREATE TABLE platform_referral_accruals (
      account_id TEXT PRIMARY KEY, status TEXT, updated_at TEXT)`),
    db.prepare(`CREATE TABLE platform_referral_origins (
      account_id TEXT PRIMARY KEY, referrer_id TEXT)`),
  ]);
  const iso = new Date(NOW).toISOString();
  const statements = [];
  for (let i = 0; i < 25; i++) {
    statements.push(db.prepare(
      "INSERT INTO platform_support_tickets VALUES (?,?,?,?)")
      .bind(`supt_bf_${i}`, "acct", "WAITING_USER", NOW - i * 1000));
  }
  statements.push(
    db.prepare("INSERT INTO platform_support_tickets VALUES ('supt_bf_r','other','RESOLVED',?)")
      .bind(NOW),
    db.prepare("INSERT INTO platform_payment_orders VALUES ('payord_bf_1','acct','credited',?)")
      .bind(iso),
    db.prepare("INSERT INTO platform_payment_orders VALUES ('payord_bf_2','acct','credited',?)")
      .bind(iso),
    db.prepare(`INSERT INTO platform_giftcard_redemptions
      VALUES ('gfr_bf_1','acct','credited','giftcard_coins_grant',?,?)`)
      .bind(iso, iso),
    db.prepare("INSERT INTO platform_referral_origins VALUES ('acct','other')"),
    db.prepare("INSERT INTO platform_referral_accruals VALUES ('acct','available',?)")
      .bind(iso),
  );
  await db.batch(statements);
  // A live payment notification already landed for payord_bf_1:
  // backfill must converge, not duplicate.
  const live = buildNotificationInsert({
    kind: "payment_credited", accountId: "acct",
    titleZh: "充值到账", titleEn: "Top-up credited",
    bodyZh: "正文", bodyEn: "Body", actionType: "wallet",
    actionRef: "payord_bf_1", dedupKey: "payment_credited:payord_bf_1",
    createdAtMs: NOW,
  });
  await db.prepare(live.sql).bind(...live.args).run();

  const runBackfill = async () => {
    for (const statement of splitMigrationStatements(BACKFILL_SQL)) {
      await db.prepare(statement).run();
    }
  };
  await runBackfill();
  const counts = async () => (await db.prepare(
    `SELECT kind, account_id, COUNT(*) AS n FROM platform_user_notifications
      GROUP BY kind, account_id ORDER BY kind, account_id`).all()).results;
  const first = await counts();
  // acct candidates: 25 support + 2 payment + 1 giftcard = 28,
  // capped to the most recent 20 TOTAL (payment/giftcard at NOW
  // plus the 17 newest support rows), not 20 per source.
  assert.deepEqual(first, [
    { kind: "payment_credited", account_id: "acct", n: 2 },
    { kind: "support_reply", account_id: "acct", n: 17 },
    { kind: "support_resolved", account_id: "other", n: 1 },
    { kind: "wallet_credit", account_id: "acct", n: 1 },
    { kind: "wallet_credit", account_id: "other", n: 1 },
  ]);
  await runBackfill();
  assert.deepEqual(await counts(), first);
});

test("giftcard fulfillment notifications: coins + subscription credited, gate off zero", async (t) => {
  // Real migrations (helpers createWorker) + 0038, driven through
  // the actual Admin create/publish and user redeem routes, so
  // both fulfillment batches (including the subscription
  // completeIndex credited check with the appended notification
  // statement) are exercised end to end.
  resetCognitoJwksCacheForTests();
  const worker = await createWorker({ seed: false });
  t.after(() => worker.mf.dispose());
  const db = worker.db;
  await applySqlFile(db, "../migrations/0038_user_notifications_slice.sql");
  await db.prepare(
    `INSERT INTO platform_writer_authority_global
       (singleton, authority, phase, epoch, changed_at, receipt_ref)
     VALUES (1, 'BWH', 'FROZEN', 20, '2026-12-10T00:00:00.000Z', 'synth-freeze-20')`,
  ).run();
  await db.prepare(
    `UPDATE platform_writer_authority_global
        SET authority='D1', phase='D1_ACTIVE', epoch=21,
            changed_at='2026-12-10T00:00:01.000Z' WHERE singleton=1`,
  ).run();
  await db.prepare(
    "INSERT OR REPLACE INTO checkout_candidate_marker VALUES (1, 'synthetic_only')",
  ).run();

  const GC_NOW = Date.UTC(2026, 11, 12, 12, 0, 0);
  const GC_S = Math.floor(GC_NOW / 1000);
  const ADMIN_ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_AdminPool";
  const { privateKey: adminPriv, publicKey: adminPub } =
    generateKeyPairSync("rsa", { modulusLength: 2048 });
  const adminJwk = {
    ...adminPub.export({ format: "jwk" }),
    kid: "admin-key", kty: "RSA", use: "sig", alg: "RS256",
  };
  const gcFetcher = async (url) => new Response(JSON.stringify({
    keys: [url.startsWith(ISSUER) ? jwk : adminJwk],
  }), { headers: { "content-type": "application/json" } });
  const gcOpts = {
    fetcher: gcFetcher, nowMs: GC_NOW, now: GC_NOW, nowSeconds: GC_S,
  };
  const adminJwt = (() => {
    const claims = {
      sub: "admin-sub-1", iss: ADMIN_ISSUER, client_id: "test-admin-client",
      token_use: "access", scope: "openid profile",
      auth_time: GC_S - 60, iat: GC_S - 60, exp: GC_S + 3600,
      username: "admin-sub-1", amr: ["mfa"],
    };
    const h = b64({ alg: "RS256", kid: "admin-key", typ: "JWT" });
    const p = b64(claims);
    const sign = createSign("RSA-SHA256");
    sign.update(`${h}.${p}`);
    return `${h}.${p}.${sign.sign(adminPriv).toString("base64url")}`;
  })();
  const portalJwt = (sub) => {
    const claims = {
      sub, iss: ISSUER, client_id: "portalclient123", token_use: "access",
      scope: "openid profile", auth_time: GC_S - 60, iat: GC_S - 60,
      exp: GC_S + 3600,
    };
    const h = b64({ alg: "RS256", kid: "portal-key", typ: "JWT" });
    const p = b64(claims);
    const sign = createSign("RSA-SHA256");
    sign.update(`${h}.${p}`);
    return `${h}.${p}.${sign.sign(privateKey).toString("base64url")}`;
  };
  const old = new Date(GC_NOW - 30 * 86_400_000).toISOString();
  const seedGcAccount = async (id, issuerRef, sub, metadata = {}) => {
    await db.prepare(
      `INSERT INTO platform_accounts (id, owner_ref, status, created_at, updated_at, metadata_json)
       VALUES (?, ?, 'active', ?, ?, ?)`,
    ).bind(id, `owner-${id}`, old, old, JSON.stringify(metadata)).run();
    await db.prepare(
      `INSERT INTO platform_identity_bindings
         (id, account_id, issuer_ref, subject_ref, status, created_at_ms, updated_at_ms, revoked_at_ms)
       VALUES (?, ?, ?, ?, 'active', ?, ?, NULL)`,
    ).bind(`bind-${id}`, id, issuerRef, sub, GC_NOW, GC_NOW).run();
  };
  await seedGcAccount("gc-admin", "cognito-admin", "admin-sub-1",
    { giftcard_role: "super_admin" });
  await seedGcAccount("gc-user-1", "cognito-portal", "gc-user-sub-1");
  await seedGcAccount("gc-user-2", "cognito-portal", "gc-user-sub-2");
  await db.prepare(
    `INSERT INTO platform_edge_registered_nodes
       (node_ref, provider_ref, region_ref, role_ref, channel_refs_json,
        image_manifest_ref, release_ref, lifecycle, status,
        first_boot_packet_ref, registered_at, updated_at, metadata_json)
     VALUES ('node-gc-1','prov','region','edge','["chan-1"]','img','rel',
             'active','active','pkt',?,?, '{}')`,
  ).bind(old, old).run();

  const gcEnv = {
    CONTROL_DB: db,
    COGNITO_PORTAL_ISSUER: ISSUER,
    COGNITO_PORTAL_CLIENT_IDS: "portalclient123",
    COGNITO_ADMIN_ISSUER: ADMIN_ISSUER,
    COGNITO_ADMIN_CLIENT_IDS: "test-admin-client",
    COGNITO_ADMIN_REQUIRE_MFA: "true",
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    THIRD_PARTY_SUBSCRIPTION_SECRET_KEY: Buffer.alloc(32, 7).toString("base64url"),
  };
  const gcEnvOn = { ...gcEnv, NOTIFICATION_WRITE_PRODUCTION_ENABLED: "true" };
  const call = async (handler, path, body, token, useEnv, ref) => {
    const res = await handler(new Request(`https://worker.test${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }), useEnv, gcOpts, ref);
    return { status: res.status, json: await res.json() };
  };
  const notifications = async () => (await db.prepare(
    `SELECT kind, account_id, action_type, action_ref, dedup_key
       FROM platform_user_notifications ORDER BY dedup_key`).all()).results;

  // Coins, gate ON: credited + exactly one wallet_credit row;
  // replaying the code adds neither a lot nor a notification.
  const coins = await call(handleCreateGiftcard, "/v1/admin/giftcards",
    { kind: "coins", audience: "all", title: "synthetic coins", totalCodes: 2, amountUnits: 10 },
    adminJwt, gcEnvOn);
  assert.equal(coins.status, 201, JSON.stringify(coins.json));
  const coinsRef = coins.json.giftcard.giftcardRef;
  const coinsPub = await call(handlePublishGiftcard,
    `/v1/admin/giftcards/${coinsRef}/publish`, {}, adminJwt, gcEnvOn, coinsRef);
  assert.equal(coinsPub.status, 200, JSON.stringify(coinsPub.json));
  const redeemed = await call(handleRedeemGiftcard, "/v1/me/giftcard/redeem",
    { code: coins.json.codes[0] }, portalJwt("gc-user-sub-1"), gcEnvOn);
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed.json));
  assert.equal(redeemed.json.redemption.status, "credited");
  const coinsRedemptionRef = redeemed.json.redemption.redemptionRef;
  assert.deepEqual(await notifications(), [{
    kind: "wallet_credit", account_id: "gc-user-1", action_type: "wallet",
    action_ref: coinsRedemptionRef,
    dedup_key: `wallet_credit:giftcard:${coinsRedemptionRef}`,
  }]);
  const replay = await call(handleRedeemGiftcard, "/v1/me/giftcard/redeem",
    { code: coins.json.codes[0] }, portalJwt("gc-user-sub-1"), gcEnvOn);
  assert.equal(replay.json.redemption.replayed, true);
  assert.equal((await notifications()).length, 1);

  // Coins, gate OFF: second code credits user-2, no notification.
  const redeemedOff = await call(handleRedeemGiftcard, "/v1/me/giftcard/redeem",
    { code: coins.json.codes[1] }, portalJwt("gc-user-sub-2"), gcEnv);
  assert.equal(redeemedOff.status, 200, JSON.stringify(redeemedOff.json));
  assert.equal(redeemedOff.json.redemption.status, "credited");
  assert.equal((await notifications()).length, 1);

  // Subscription, gate ON: credited (completeIndex path with the
  // appended statement) + subscription notification.
  const sub = await call(handleCreateGiftcard, "/v1/admin/giftcards",
    {
      kind: "subscription", title: "synthetic sub", totalCodes: 1,
      plan: "offerv_plan_30d_50gb_monthly_v1", nodeId: "node-gc-1",
    },
    adminJwt, gcEnvOn);
  assert.equal(sub.status, 201, JSON.stringify(sub.json));
  const subRef = sub.json.giftcard.giftcardRef;
  const subPub = await call(handlePublishGiftcard,
    `/v1/admin/giftcards/${subRef}/publish`, {}, adminJwt, gcEnvOn, subRef);
  assert.equal(subPub.status, 200, JSON.stringify(subPub.json));
  const subRedeemed = await call(handleRedeemGiftcard, "/v1/me/giftcard/redeem",
    { code: sub.json.codes[0] }, portalJwt("gc-user-sub-1"), gcEnvOn);
  assert.equal(subRedeemed.status, 200, JSON.stringify(subRedeemed.json));
  assert.equal(subRedeemed.json.redemption.status, "credited");
  const subRedemptionRef = subRedeemed.json.redemption.redemptionRef;
  const rows = await notifications();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.find((r) => r.action_ref === subRedemptionRef), {
    kind: "wallet_credit", account_id: "gc-user-1",
    action_type: "subscription", action_ref: subRedemptionRef,
    dedup_key: `wallet_credit:giftcard:${subRedemptionRef}`,
  });
});
