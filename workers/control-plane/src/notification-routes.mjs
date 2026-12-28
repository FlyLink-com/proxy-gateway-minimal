// User notifications routes (2026-12-28 notifications
// engineering; migration 0038, gate in notification-write-gate.mjs,
// visibility/pagination in repositories/notification-repository.mjs).
//
// User surface (account resolved from the token only — Cognito
// portal binding or fldt_ desktop session via
// authenticatePortalAccount; never from the request):
//   GET  /v1/me/notifications?limit=&cursor=&platform=&appVersion=&versionCode=
//        -> { notifications: [...], nextCursor, unreadCount }
//   GET  /v1/me/notifications/unread-count?platform=&appVersion=&versionCode=
//        -> { unreadCount }
//   POST /v1/me/notifications/:id/read   -> { ok: true, unreadCount }
//   POST /v1/me/notifications/read-all   -> { ok: true, unreadCount }
//   platform: windows|macos|android|web. The two POSTs accept the
//   same platform/appVersion/versionCode view parameters (query or
//   JSON body) so the returned unreadCount is scoped exactly like
//   the list the client is looking at; read-all marks only rows
//   visible in that view.
// Admin surface (no UI in this slice):
//   POST /v1/admin/notifications — requireAdminFreshSession +
//   notifications.write capability; global / per-platform /
//   targeted-account announcement (or plan_expiring) send.
// Internal surface (release automation):
//   POST /v1/internal/notifications/version-update — dedicated
//   secret header, dedup_key version_update:{platform}:{appVersion},
//   re-posting with the secret corrects download_url/body in place.
//
// Write gate: NOTIFICATION_WRITE_PRODUCTION_ENABLED default off.
// Closed gate -> every write here is 503 with zero writes; reads
// keep working. Reads against a D1 where migration 0038 has not
// landed fail closed 503 notifications_unavailable (the
// business-read-routes convention: never fabricate an empty list,
// never 500). Mounting these routes enables nothing by itself.

import { authenticatePortalAccount } from "./business-read-routes.mjs";
import { requireAdminFreshSession } from "./admin-auth.mjs";
import { InvalidCursorError } from "./cursor.mjs";
import { createEpochFencedD1Global } from "./epoch-fenced-d1.mjs";
import { sha256Hex } from "./digests.mjs";
import {
  resolveNotificationWriteGate,
} from "./notification-write-gate.mjs";
import {
  NOTIFICATIONS_WRITE,
  resolveNotificationCapabilities,
  hasNotificationCapability,
} from "./notification-capabilities.mjs";
import {
  NotificationRepository,
  NOTIFICATION_PLATFORMS,
  NOTIFICATION_AUDIENCE_PLATFORMS,
  buildNotificationInsert,
  notificationVisibilityWhere,
  parseAppVersionSort,
  makeNotificationId,
} from "./repositories/notification-repository.mjs";

const LIST_LIMIT_DEFAULT = 20;
const LIST_LIMIT_MAX = 100;
const MAX_BODY_BYTES = 8192;
const NOTIFICATION_ID_PATTERN = /^ntf_[A-Za-z0-9_-]{1,160}$/;
const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ACTION_TYPE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const DEDUP_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/;

export const NOTIFICATION_INTERNAL_SECRET_HEADER =
  "x-flylink-notification-secret";

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function jsonError(status, code, message) {
  return jsonResponse(status, { error: { code, message } });
}

function nowMsOf(options) {
  if (Number.isSafeInteger(options?.nowMs)) return options.nowMs;
  if (Number.isSafeInteger(options?.now)) return options.now;
  return Date.now();
}

async function readJsonBody(request, { allowEmpty = false } = {}) {
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return null;
  if (allowEmpty && raw.trim() === "") return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed : null;
  } catch {
    return null;
  }
}

function exactKeys(parsed, allowed, required) {
  const keys = Object.keys(parsed);
  return keys.every((key) => allowed.includes(key))
    && required.every((key) => key in parsed);
}

// Parse the client view (platform / appVersion / versionCode)
// from query parameters, with an optional JSON body as fallback
// for the POST read routes. Returns { view } or { error }.
// Unknown or duplicated query keys are rejected: the relay
// whitelist and the Worker allowlist must agree exactly.
function parseClientView(url, allowedKeys, body = null) {
  for (const key of url.searchParams.keys()) {
    if (!allowedKeys.includes(key) || url.searchParams.getAll(key).length !== 1) {
      return { error: jsonError(400, "invalid_query", `unknown query parameter: ${key}`) };
    }
  }
  const pick = (key) => {
    const fromQuery = url.searchParams.get(key);
    if (fromQuery !== null) return fromQuery;
    const fromBody = body?.[key];
    return fromBody === undefined || fromBody === null ? null : String(fromBody);
  };
  const platform = pick("platform");
  if (platform !== null && !NOTIFICATION_PLATFORMS.includes(platform)) {
    return { error: jsonError(400, "invalid_query", "platform is invalid") };
  }
  const appVersion = pick("appVersion");
  let appVersionSort = null;
  if (appVersion !== null) {
    appVersionSort = parseAppVersionSort(appVersion);
    if (appVersionSort === null) {
      return { error: jsonError(400, "invalid_query", "appVersion is invalid") };
    }
  }
  const versionCodeRaw = pick("versionCode");
  let versionCode = null;
  if (versionCodeRaw !== null) {
    if (!/^[1-9][0-9]{0,9}$/.test(versionCodeRaw)) {
      return { error: jsonError(400, "invalid_query", "versionCode is invalid") };
    }
    versionCode = Number(versionCodeRaw);
  }
  return { view: { platform, appVersion, appVersionSort, versionCode } };
}

function clientOf(auth, view, nowMs) {
  return {
    accountId: auth.account.id,
    platform: view.platform,
    appVersionSort: view.appVersionSort,
    versionCode: view.versionCode,
    nowMs,
  };
}

async function authenticateUser(request, env, options) {
  return options?.authenticator
    ? options.authenticator(request, env)
    : authenticatePortalAccount(request, env, options);
}

// --- User read surface ---

export async function handleListMyNotifications(request, env, options) {
  if (request.method !== "GET") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const url = new URL(request.url);
  const { view, error } = parseClientView(
    url, ["limit", "cursor", "platform", "appVersion", "versionCode"]);
  if (error) return error;
  let limit = LIST_LIMIT_DEFAULT;
  const limitRaw = url.searchParams.get("limit");
  if (limitRaw !== null) {
    if (!/^[1-9][0-9]{0,2}$/.test(limitRaw) || Number(limitRaw) > LIST_LIMIT_MAX) {
      return jsonError(400, "invalid_query", "limit is invalid");
    }
    limit = Number(limitRaw);
  }
  const auth = await authenticateUser(request, env, options);
  if (auth.response) return auth.response;
  const client = clientOf(auth, view, nowMsOf(options));
  const repo = new NotificationRepository(env.CONTROL_DB);
  try {
    const page = await repo.listVisible({
      client, cursor: url.searchParams.get("cursor"), limit,
    });
    const unreadCount = await repo.unreadCount(client);
    return jsonResponse(200, {
      notifications: page.items,
      nextCursor: page.nextCursor,
      unreadCount,
    });
  } catch (caught) {
    if (caught instanceof InvalidCursorError) {
      return jsonError(400, "invalid_query", "cursor is invalid");
    }
    // Table absent (migration 0038 not landed) or any other D1
    // failure: fail closed 503, never a fabricated empty list.
    return jsonError(503, "notifications_unavailable", "notifications are unavailable");
  }
}

export async function handleMyNotificationUnreadCount(request, env, options) {
  if (request.method !== "GET") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const url = new URL(request.url);
  const { view, error } = parseClientView(
    url, ["platform", "appVersion", "versionCode"]);
  if (error) return error;
  const auth = await authenticateUser(request, env, options);
  if (auth.response) return auth.response;
  const client = clientOf(auth, view, nowMsOf(options));
  try {
    const unreadCount = await new NotificationRepository(env.CONTROL_DB)
      .unreadCount(client);
    return jsonResponse(200, { unreadCount });
  } catch {
    return jsonError(503, "notifications_unavailable", "notifications are unavailable");
  }
}

// --- User read-marking write surface ---

async function resolveGateOr503(env) {
  try {
    return { gate: await resolveNotificationWriteGate(env) };
  } catch {
    return {
      response: jsonError(
        503, "notification_write_not_enabled",
        "notification writes are not enabled in this environment"),
    };
  }
}

async function parseReadView(request) {
  const body = await readJsonBody(request, { allowEmpty: true });
  if (body === null
      || !exactKeys(body, ["platform", "appVersion", "versionCode"], [])) {
    return { error: jsonError(400, "invalid_body", "request body is invalid") };
  }
  return parseClientView(
    new URL(request.url), ["platform", "appVersion", "versionCode"], body);
}

export async function handleMarkMyNotificationRead(request, env, options, notificationId) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const gated = await resolveGateOr503(env);
  if (gated.response) return gated.response;
  const { view, error } = await parseReadView(request);
  if (error) return error;
  const auth = await authenticateUser(request, env, options);
  if (auth.response) return auth.response;
  if (!NOTIFICATION_ID_PATTERN.test(notificationId)) {
    return jsonError(404, "notification_not_found", "notification not found");
  }
  const nowMs = nowMsOf(options);
  const client = clientOf(auth, view, nowMs);
  const repo = new NotificationRepository(env.CONTROL_DB);
  try {
    // Only a row visible in the caller's view can be marked
    // (another account's personal row is a plain 404). No
    // platform means the same fail-closed view as the list:
    // personal rows plus global announcements only, so a version
    // or platform-announcement row cannot be marked read from an
    // unidentified client.
    const visible = await repo.findVisibleById(client, notificationId);
    if (!visible) {
      return jsonError(404, "notification_not_found", "notification not found");
    }
    const fenced = createEpochFencedD1Global(env.CONTROL_DB, gated.gate.epoch);
    await fenced.prepare(
      `INSERT OR IGNORE INTO platform_user_notification_reads
         (notification_id, account_id, read_at_ms) VALUES (?, ?, ?)`,
    ).bind(notificationId, auth.account.id, nowMs).run();
    const unreadCount = await repo.unreadCount(client);
    return jsonResponse(200, { ok: true, unreadCount });
  } catch {
    return jsonError(503, "notifications_unavailable", "notifications are unavailable");
  }
}

export async function handleMarkAllMyNotificationsRead(request, env, options) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const gated = await resolveGateOr503(env);
  if (gated.response) return gated.response;
  const { view, error } = await parseReadView(request);
  if (error) return error;
  const auth = await authenticateUser(request, env, options);
  if (auth.response) return auth.response;
  const nowMs = nowMsOf(options);
  const client = clientOf(auth, view, nowMs);
  const visibility = notificationVisibilityWhere(client);
  const repo = new NotificationRepository(env.CONTROL_DB);
  try {
    const fenced = createEpochFencedD1Global(env.CONTROL_DB, gated.gate.epoch);
    await fenced.prepare(
      `INSERT OR IGNORE INTO platform_user_notification_reads
         (notification_id, account_id, read_at_ms)
       SELECT n.id, ?, ? FROM platform_user_notifications n
        WHERE ${visibility.sql}`,
    ).bind(auth.account.id, nowMs, ...visibility.args).run();
    const unreadCount = await repo.unreadCount(client);
    return jsonResponse(200, { ok: true, unreadCount });
  } catch {
    return jsonError(503, "notifications_unavailable", "notifications are unavailable");
  }
}

// --- Admin send surface ---

// action_url whitelist for Admin sends: https on our own domains
// (apex or any subdomain of flinkvpn.com / gccwebos.com), or a
// same-app relative path. Anything else (other hosts, http,
// credentials in URL, protocol-relative) is rejected so a
// broadcast can never become a phishing link.
export function isAllowedNotificationActionUrl(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    return false;
  }
  if (value.startsWith("/") && !value.startsWith("//")) {
    // Encoded slash/backslash (/%2f%2f, /%5c) would decode to a
    // protocol-relative or host-changing path in some clients.
    if (/^\/%(2f|5c)/i.test(value)) return false;
    return !/[\u0000-\u0020\u007f\\]/.test(value);
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return host === "flinkvpn.com" || host.endsWith(".flinkvpn.com")
    || host === "gccwebos.com" || host.endsWith(".gccwebos.com");
}

function validText(value, { max, allowNewline = false }) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || [...trimmed].length > max) return null;
  const control = allowNewline
    ? /[\u0000-\u0009\u000b-\u001f\u007f]/
    : /[\u0000-\u001f\u007f]/;
  if (control.test(trimmed)) return null;
  return trimmed;
}

const ADMIN_SEND_KINDS = Object.freeze(["announcement", "plan_expiring"]);

export async function handleAdminSendNotification(request, env, options) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  if ([...new URL(request.url).searchParams.keys()].length !== 0) {
    return jsonError(400, "invalid_query", "query is invalid");
  }
  const gated = await resolveGateOr503(env);
  if (gated.response) return gated.response;
  const session = options?.sessionValidator
    ? await options.sessionValidator(request, env)
    : await requireAdminFreshSession(request, env, options);
  if (session.response) return session.response;
  let capabilities;
  try {
    capabilities = await resolveNotificationCapabilities(
      env.CONTROL_DB, session.actor.accountRef);
  } catch {
    return jsonError(503, "source_unavailable", "capability source is unavailable");
  }
  if (!hasNotificationCapability(capabilities, NOTIFICATIONS_WRITE)) {
    return jsonError(
      403, "notifications_forbidden", "notifications.write capability is required");
  }
  const parsed = await readJsonBody(request);
  const allowed = [
    "kind", "titleZh", "titleEn", "bodyZh", "bodyEn",
    "audiencePlatform", "accountId", "actionType", "actionRef",
    "actionUrl", "expiresAtMs", "dedupKey",
  ];
  if (!parsed || !exactKeys(parsed, allowed,
      ["kind", "titleZh", "titleEn", "bodyZh", "bodyEn"])) {
    return jsonError(400, "invalid_body", "notification send body is invalid");
  }
  // Admin sends are announcements, never forged system events:
  // support/payment/wallet/version rows only come from their
  // semantic writers.
  if (!ADMIN_SEND_KINDS.includes(parsed.kind)) {
    return jsonError(400, "invalid_body", "kind must be announcement or plan_expiring");
  }
  const titleZh = validText(parsed.titleZh, { max: 120 });
  const titleEn = validText(parsed.titleEn, { max: 120 });
  const bodyZh = validText(parsed.bodyZh, { max: 1000, allowNewline: true });
  const bodyEn = validText(parsed.bodyEn, { max: 1000, allowNewline: true });
  if (!titleZh || !titleEn || !bodyZh || !bodyEn) {
    return jsonError(400, "invalid_body", "title/body are invalid");
  }
  const audiencePlatform = parsed.audiencePlatform ?? null;
  if (audiencePlatform !== null
      && !NOTIFICATION_AUDIENCE_PLATFORMS.includes(audiencePlatform)) {
    return jsonError(400, "invalid_body", "audiencePlatform is invalid");
  }
  const accountId = parsed.accountId ?? null;
  if (accountId !== null
      && (typeof accountId !== "string" || !ACCOUNT_ID_PATTERN.test(accountId))) {
    return jsonError(400, "invalid_body", "accountId is invalid");
  }
  if (audiencePlatform !== null && accountId !== null) {
    return jsonError(
      400, "invalid_body", "audiencePlatform and accountId are mutually exclusive");
  }
  const actionType = parsed.actionType ?? null;
  if (actionType !== null
      && (typeof actionType !== "string" || !ACTION_TYPE_PATTERN.test(actionType))) {
    return jsonError(400, "invalid_body", "actionType is invalid");
  }
  const actionRef = parsed.actionRef ?? null;
  if (actionRef !== null
      && (typeof actionRef !== "string" || actionRef.length === 0
        || actionRef.length > 256 || /[\u0000-\u001f\u007f]/.test(actionRef))) {
    return jsonError(400, "invalid_body", "actionRef is invalid");
  }
  const actionUrl = parsed.actionUrl ?? null;
  if (actionUrl !== null && !isAllowedNotificationActionUrl(actionUrl)) {
    return jsonError(400, "invalid_body", "actionUrl is not allowlisted");
  }
  const nowMs = nowMsOf(options);
  const expiresAtMs = parsed.expiresAtMs ?? null;
  if (expiresAtMs !== null
      && (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= nowMs)) {
    return jsonError(400, "invalid_body", "expiresAtMs must be a future epoch ms");
  }
  const dedupKey = parsed.dedupKey ?? `admin:${crypto.randomUUID()}`;
  // Caller-supplied keys must carry the admin: namespace so an
  // Admin send can never squat on a system event's dedup key
  // (payment_credited:..., version_update:..., notification:...).
  if (typeof dedupKey !== "string" || !DEDUP_KEY_PATTERN.test(dedupKey)
      || !dedupKey.startsWith("admin:")) {
    return jsonError(400, "invalid_body", "dedupKey must start with admin:");
  }
  const repo = new NotificationRepository(env.CONTROL_DB);
  try {
    if (accountId !== null) {
      const target = await env.CONTROL_DB
        .prepare("SELECT id FROM platform_accounts WHERE id = ?")
        .bind(accountId).first();
      if (!target) {
        return jsonError(400, "invalid_body", "accountId does not exist");
      }
    }
    const existing = await repo.findByDedupKey(dedupKey);
    if (existing) {
      return jsonResponse(200, { ok: true, id: existing.id, deduped: true });
    }
    const id = makeNotificationId();
    const insert = buildNotificationInsert({
      id,
      kind: parsed.kind,
      accountId,
      audiencePlatform,
      titleZh, titleEn, bodyZh, bodyEn,
      actionType, actionRef, actionUrl,
      dedupKey,
      payload: { source: "admin" },
      createdBy: session.actor.accountRef,
      createdAtMs: nowMs,
      expiresAtMs,
    });
    const fenced = createEpochFencedD1Global(env.CONTROL_DB, gated.gate.epoch);
    await fenced.prepare(insert.sql).bind(...insert.args).run();
    const stored = await repo.findByDedupKey(dedupKey);
    if (!stored) {
      return jsonError(503, "notifications_unavailable", "notifications are unavailable");
    }
    return jsonResponse(stored.id === id ? 201 : 200, {
      ok: true, id: stored.id, deduped: stored.id !== id,
    });
  } catch {
    return jsonError(503, "notifications_unavailable", "notifications are unavailable");
  }
}

// --- Internal version-update surface ---

const DESKTOP_DOWNLOAD_HOST = "github.com";
const DESKTOP_DOWNLOAD_PATH_PREFIX =
  "/gccltd/flylink-desktop/releases/download/";
const ANDROID_DOWNLOAD_HOSTS = Object.freeze([
  "flinkvpn.com", "gccwebos.com",
]);
const ANDROID_DOWNLOAD_PATH_PREFIX = "/android/releases/";

// download_url whitelist: desktop builds only from the official
// GitHub releases path, Android packages only from our own
// /android/releases/ paths. The platform and the URL family must
// agree, so an android row can never point at a desktop binary
// or vice versa. The check runs on the PARSED url (exact host +
// pathname prefix), never a raw-string prefix: a raw
// "https://github.com/gccltd/flylink-desktop/releases/download/../.."
// string prefix-matches the allowlist while resolving outside
// it. Raw values containing a backslash or percent-encoded dot
// (%2e) / slash (%2f) / backslash (%5c) are rejected outright,
// before parsing, so no client-side decoder can reinterpret the
// path after this check.
export function isAllowedVersionDownloadUrl(platform, value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    return false;
  }
  if (value.includes("\\") || /%(2e|2f|5c)/i.test(value)) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (platform === "windows" || platform === "macos") {
    return host === DESKTOP_DOWNLOAD_HOST
      && url.pathname.startsWith(DESKTOP_DOWNLOAD_PATH_PREFIX)
      && url.pathname.length > DESKTOP_DOWNLOAD_PATH_PREFIX.length;
  }
  if (platform === "android") {
    return ANDROID_DOWNLOAD_HOSTS.includes(host)
      && url.pathname.startsWith(ANDROID_DOWNLOAD_PATH_PREFIX)
      && url.pathname.length > ANDROID_DOWNLOAD_PATH_PREFIX.length;
  }
  return false;
}

async function secretMatches(presented, configured) {
  if (typeof presented !== "string" || presented.length === 0) return false;
  const [a, b] = await Promise.all([sha256Hex(presented), sha256Hex(configured)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function handleInternalVersionUpdateNotification(request, env, options) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  if ([...new URL(request.url).searchParams.keys()].length !== 0) {
    return jsonError(400, "invalid_query", "query is invalid");
  }
  // Unconfigured secret fails closed before anything else: the
  // surface does not exist until release automation is wired.
  const configured = env?.NOTIFICATION_INTERNAL_SECRET;
  if (typeof configured !== "string" || configured.length < 32) {
    return jsonError(
      503, "notification_internal_not_configured",
      "internal notification secret is not configured");
  }
  const gated = await resolveGateOr503(env);
  if (gated.response) return gated.response;
  const presented = request.headers.get(NOTIFICATION_INTERNAL_SECRET_HEADER);
  if (!(await secretMatches(presented, configured))) {
    return jsonError(401, "unauthorized", "a valid notification secret is required");
  }
  const parsed = await readJsonBody(request);
  const allowed = [
    "platform", "appVersion", "versionCode", "downloadUrl", "sha256",
    "titleZh", "titleEn", "bodyZh", "bodyEn",
  ];
  if (!parsed || !exactKeys(parsed, allowed, ["platform", "appVersion", "downloadUrl"])) {
    return jsonError(400, "invalid_body", "version-update body is invalid");
  }
  const { platform, appVersion, downloadUrl } = parsed;
  if (!NOTIFICATION_AUDIENCE_PLATFORMS.includes(platform)) {
    return jsonError(400, "invalid_body", "platform is invalid");
  }
  const versionSort = parseAppVersionSort(appVersion);
  if (versionSort === null) {
    return jsonError(400, "invalid_body", "appVersion is invalid");
  }
  const versionCode = parsed.versionCode ?? null;
  if (platform === "android"
      && (!Number.isSafeInteger(versionCode) || versionCode <= 0)) {
    return jsonError(400, "invalid_body", "versionCode is required for android");
  }
  if (versionCode !== null
      && (!Number.isSafeInteger(versionCode) || versionCode <= 0)) {
    return jsonError(400, "invalid_body", "versionCode is invalid");
  }
  if (!isAllowedVersionDownloadUrl(platform, downloadUrl)) {
    return jsonError(400, "invalid_body", "downloadUrl is not allowlisted");
  }
  let sha256 = parsed.sha256 ?? null;
  if (sha256 !== null) {
    if (typeof sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(sha256)) {
      return jsonError(400, "invalid_body", "sha256 is invalid");
    }
    sha256 = sha256.toLowerCase();
  }
  const platformLabel = { windows: "Windows", macos: "macOS", android: "Android" }[platform];
  const titleZh = parsed.titleZh === undefined
    ? `新版本 ${appVersion} 已发布`
    : validText(parsed.titleZh, { max: 120 });
  const titleEn = parsed.titleEn === undefined
    ? `Version ${appVersion} is available`
    : validText(parsed.titleEn, { max: 120 });
  const bodyZh = parsed.bodyZh === undefined
    ? `飞连 ${platformLabel} ${appVersion} 已发布，点击下载更新。`
    : validText(parsed.bodyZh, { max: 1000, allowNewline: true });
  const bodyEn = parsed.bodyEn === undefined
    ? `FlyLink ${platformLabel} ${appVersion} is available. Tap to download the update.`
    : validText(parsed.bodyEn, { max: 1000, allowNewline: true });
  if (!titleZh || !titleEn || !bodyZh || !bodyEn) {
    return jsonError(400, "invalid_body", "title/body are invalid");
  }
  const nowMs = nowMsOf(options);
  const dedupKey = `version_update:${platform}:${appVersion}`;
  const repo = new NotificationRepository(env.CONTROL_DB);
  try {
    const existing = await repo.findByDedupKey(dedupKey);
    const id = existing?.id ?? makeNotificationId();
    // INSERT OR IGNORE semantics with a correction path: the same
    // dedup_key re-posted with the secret updates download_url /
    // body / title / sha256 / version_code in place. id and
    // created_at_ms never change, so accounts that already read
    // the row stay read and list ordering is stable.
    const fenced = createEpochFencedD1Global(env.CONTROL_DB, gated.gate.epoch);
    await fenced.prepare(
      `INSERT INTO platform_user_notifications
         (id, kind, account_id, audience_platform, title_zh, title_en,
          body_zh, body_en, action_type, action_url, action_ref,
          app_version, version_code, version_sort, download_url, sha256,
          dedup_key, payload_json, created_by, created_at_ms, expires_at_ms)
       VALUES (?, 'version_update', NULL, ?, ?, ?, ?, ?, 'download_update',
               NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'internal:version-update', ?, NULL)
       ON CONFLICT(dedup_key) DO UPDATE SET
         title_zh = excluded.title_zh,
         title_en = excluded.title_en,
         body_zh = excluded.body_zh,
         body_en = excluded.body_en,
         version_code = excluded.version_code,
         version_sort = excluded.version_sort,
         download_url = excluded.download_url,
         sha256 = excluded.sha256,
         payload_json = excluded.payload_json`,
    ).bind(
      id, platform, titleZh, titleEn, bodyZh, bodyEn,
      `${platform}:${appVersion}`, appVersion, versionCode, versionSort,
      downloadUrl, sha256, dedupKey,
      JSON.stringify({ platform, appVersion, versionCode }),
      nowMs,
    ).run();
    const stored = await repo.findByDedupKey(dedupKey);
    if (!stored) {
      return jsonError(503, "notifications_unavailable", "notifications are unavailable");
    }
    return jsonResponse(existing ? 200 : 201, {
      ok: true, id: stored.id, created: !existing, dedupKey,
    });
  } catch {
    return jsonError(503, "notifications_unavailable", "notifications are unavailable");
  }
}

// --- Dispatcher (called from index.mjs) ---

const USER_LIST_RE = /^\/v1\/me\/notifications$/;
const USER_UNREAD_RE = /^\/v1\/me\/notifications\/unread-count$/;
const USER_READ_ALL_RE = /^\/v1\/me\/notifications\/read-all$/;
const USER_READ_ONE_RE = /^\/v1\/me\/notifications\/([^/]+)\/read$/;
const ADMIN_SEND_RE = /^\/v1\/admin\/notifications$/;
const INTERNAL_VERSION_RE = /^\/v1\/internal\/notifications\/version-update$/;

export function isNotificationPath(pathname) {
  return USER_LIST_RE.test(pathname)
    || USER_UNREAD_RE.test(pathname)
    || USER_READ_ALL_RE.test(pathname)
    || USER_READ_ONE_RE.test(pathname)
    || ADMIN_SEND_RE.test(pathname)
    || INTERNAL_VERSION_RE.test(pathname);
}

export async function handleNotificationRequest(request, env, options) {
  const pathname = new URL(request.url).pathname;
  let match;
  if (USER_LIST_RE.test(pathname)) {
    return handleListMyNotifications(request, env, options);
  }
  if (USER_UNREAD_RE.test(pathname)) {
    return handleMyNotificationUnreadCount(request, env, options);
  }
  if (USER_READ_ALL_RE.test(pathname)) {
    return handleMarkAllMyNotificationsRead(request, env, options);
  }
  if ((match = USER_READ_ONE_RE.exec(pathname))) {
    let notificationId = match[1];
    try { notificationId = decodeURIComponent(notificationId); } catch { /* keep raw */ }
    return handleMarkMyNotificationRead(request, env, options, notificationId);
  }
  if (ADMIN_SEND_RE.test(pathname)) {
    return handleAdminSendNotification(request, env, options);
  }
  if (INTERNAL_VERSION_RE.test(pathname)) {
    return handleInternalVersionUpdateNotification(request, env, options);
  }
  return null;
}
