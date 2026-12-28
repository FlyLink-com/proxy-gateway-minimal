// User notifications repository (2026-12-28 notifications
// engineering; migration 0035 platform_user_notifications +
// platform_user_notification_reads).
//
// Visibility contract (frozen with the clients; enforced here in
// SQL, never trusted to the client):
// - version_update rows are platform broadcasts
//   (audience_platform = android|windows|macos). A windows client
//   sees only windows rows, macos only macos, android only
//   android, web sees windows+macos (the download buttons). When
//   the client's current version is >= the row's target version
//   the row is invisible and does not count as unread: android
//   compares versionCode, desktop/web compares appVersion as a
//   semantic version (via the internal version_sort column). A
//   client that sends no version sees version rows (it cannot
//   prove it is current).
// - Every other kind: visible when account_id is the caller, or
//   account_id IS NULL and (audience_platform IS NULL or matches
//   the client platform; web matches windows/macos/NULL, never
//   android).
// - Expired rows (expires_at_ms <= now) are invisible to everyone.
// - No platform parameter: fail closed to personal rows plus
//   global (audience NULL) announcements; no version row and no
//   platform announcement is shown to an unidentified client.
//
// Pagination is keyset (created_at_ms DESC, id DESC) with the
// shared cursor codec (src/cursor.mjs), mirroring the support
// ticket list. Read state joins platform_user_notification_reads
// on (notification_id, account_id); a broadcast row is therefore
// read independently per account.

import { encodeCursor, decodeCursor } from "../cursor.mjs";

export const NOTIFICATION_KINDS = Object.freeze([
  "support_reply",
  "support_resolved",
  "payment_credited",
  "wallet_credit",
  "plan_expiring",
  "version_update",
  "announcement",
]);

export const NOTIFICATION_PLATFORMS = Object.freeze([
  "windows", "macos", "android", "web",
]);

export const NOTIFICATION_AUDIENCE_PLATFORMS = Object.freeze([
  "android", "windows", "macos",
]);

const APP_VERSION_PATTERN = /^([0-9]{1,3})\.([0-9]{1,3})(?:\.([0-9]{1,3}))?$/;

// Parse "1.2" / "1.2.3" into the numeric sort key stored in
// version_sort, or null when the shape is not a plain semantic
// version with each part < 1000. Pre-release/build suffixes are
// rejected: release versions on every platform are plain numbers.
export function parseAppVersionSort(appVersion) {
  if (typeof appVersion !== "string") return null;
  const match = APP_VERSION_PATTERN.exec(appVersion.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] === undefined ? 0 : Number(match[3]);
  return major * 1_000_000 + minor * 1_000 + patch;
}

export function isValidAppVersion(appVersion) {
  return parseAppVersionSort(appVersion) !== null;
}

export function makeNotificationId() {
  return "ntf_" + crypto.randomUUID().replaceAll("-", "");
}

const INSERT_COLUMNS =
  "id, kind, account_id, audience_platform, title_zh, title_en, " +
  "body_zh, body_en, action_type, action_url, action_ref, " +
  "app_version, version_code, version_sort, download_url, sha256, " +
  "dedup_key, payload_json, created_by, created_at_ms, expires_at_ms";

function insertArgs(notification) {
  return [
    notification.id ?? makeNotificationId(),
    notification.kind,
    notification.accountId ?? null,
    notification.audiencePlatform ?? null,
    notification.titleZh,
    notification.titleEn,
    notification.bodyZh,
    notification.bodyEn,
    notification.actionType ?? null,
    notification.actionUrl ?? null,
    notification.actionRef ?? null,
    notification.appVersion ?? null,
    notification.versionCode ?? null,
    notification.appVersion != null
      ? parseAppVersionSort(notification.appVersion)
      : null,
    notification.downloadUrl ?? null,
    notification.sha256 ?? null,
    notification.dedupKey,
    JSON.stringify(notification.payload ?? {}),
    notification.createdBy ?? null,
    notification.createdAtMs,
    notification.expiresAtMs ?? null,
  ];
}

// Build one INSERT OR IGNORE statement descriptor { sql, args }
// for a notification. Callers map it through their own prepare
// helper into the epoch-fenced batch they already own (payment,
// support, giftcard, referral), so the notification lands
// atomically with the event that caused it or not at all. The
// dedup_key UNIQUE makes a replayed event a no-op. An optional
// guardSql/guardArgs pair gates the insert on in-batch state
// (e.g. the support changes() chain, or the giftcard redemption
// having actually reached 'credited' earlier in the same batch).
export function buildNotificationInsert(notification, { guardSql = null, guardArgs = [] } = {}) {
  const placeholders = INSERT_COLUMNS.split(",").map(() => "?").join(", ");
  if (guardSql === null) {
    return {
      sql: `INSERT OR IGNORE INTO platform_user_notifications (${INSERT_COLUMNS}) VALUES (${placeholders})`,
      args: insertArgs(notification),
    };
  }
  return {
    sql: `INSERT OR IGNORE INTO platform_user_notifications (${INSERT_COLUMNS}) SELECT ${placeholders} WHERE (${guardSql})`,
    args: [...insertArgs(notification), ...guardArgs],
  };
}

// Audience platforms a client platform may see on broadcast rows.
function audiencePlatformsFor(platform) {
  switch (platform) {
    case "windows": return ["windows"];
    case "macos": return ["macos"];
    case "android": return ["android"];
    case "web": return ["windows", "macos"];
    default: return [];
  }
}

// The visibility WHERE fragment (alias n) plus its bind args.
// client: { accountId, platform, appVersionSort, versionCode,
// nowMs } — appVersionSort/versionCode null means the client sent
// no version, so version rows stay visible.
export function notificationVisibilityWhere(client) {
  const audiences = audiencePlatformsFor(client.platform);
  const audiencePlaceholders = audiences.map(() => "?").join(", ");
  const versionAudience = audiences.length > 0
    ? `n.audience_platform IN (${audiencePlaceholders})`
    : "1 = 0";
  const announcementAudience = audiences.length > 0
    ? `(n.audience_platform IS NULL OR n.audience_platform IN (${audiencePlaceholders}))`
    : "n.audience_platform IS NULL";
  // Android compares version_code; desktop/web compares the
  // semantic app version. A row missing the compared field (or a
  // client that sent no version) stays visible.
  const versionCompare = client.platform === "android"
    ? "(n.version_code IS NULL OR ? IS NULL OR n.version_code > ?)"
    : "(n.version_sort IS NULL OR ? IS NULL OR n.version_sort > ?)";
  const clientVersion = client.platform === "android"
    ? client.versionCode ?? null
    : client.appVersionSort ?? null;
  const sql = `(
    (n.expires_at_ms IS NULL OR n.expires_at_ms > ?)
    AND (
      (n.kind = 'version_update'
        AND n.account_id IS NULL
        AND ${versionAudience}
        AND ${versionCompare})
      OR
      (n.kind <> 'version_update'
        AND (n.account_id = ?
          OR (n.account_id IS NULL AND ${announcementAudience})))
    )
  )`;
  const args = [
    client.nowMs,
    ...audiences,
    clientVersion, clientVersion,
    client.accountId,
    ...audiences,
  ];
  return { sql, args };
}

export function projectNotificationRow(row) {
  return {
    id: row.id,
    kind: row.kind,
    titleZh: row.title_zh,
    titleEn: row.title_en,
    bodyZh: row.body_zh,
    bodyEn: row.body_en,
    actionType: row.action_type ?? null,
    actionRef: row.action_ref ?? null,
    actionUrl: row.action_url ?? null,
    appVersion: row.app_version ?? null,
    versionCode: row.version_code ?? null,
    downloadUrl: row.download_url ?? null,
    createdAtMs: row.created_at_ms,
    read: row.is_read === 1 || row.is_read === true,
  };
}

export class NotificationRepository {
  constructor(db) {
    if (!db || typeof db.prepare !== "function") {
      throw new TypeError("NotificationRepository requires a D1Database binding");
    }
    this.db = db;
  }

  // Keyset page, newest first. Throws InvalidCursorError on a
  // malformed cursor (route maps to 400); a missing table throws
  // the D1 error (route maps to 503, fail-closed, never a
  // fabricated empty list).
  async listVisible({ client, cursor = null, limit }) {
    const visibility = notificationVisibilityWhere(client);
    const after = cursor === null || cursor === undefined
      ? null
      : decodeCursor(cursor);
    const afterMs = after ? Date.parse(after.createdAt) : null;
    const { results } = await this.db
      .prepare(
        `SELECT n.*, (r.notification_id IS NOT NULL) AS is_read
           FROM platform_user_notifications n
           LEFT JOIN platform_user_notification_reads r
             ON r.notification_id = n.id AND r.account_id = ?
          WHERE ${visibility.sql}
            AND (? IS NULL OR n.created_at_ms < ?
              OR (n.created_at_ms = ? AND n.id < ?))
          ORDER BY n.created_at_ms DESC, n.id DESC
          LIMIT ?`,
      )
      .bind(
        client.accountId,
        ...visibility.args,
        afterMs, afterMs, afterMs, after?.id ?? null,
        limit + 1,
      )
      .all();
    const rows = results ?? [];
    const hasNext = rows.length > limit;
    const page = hasNext ? rows.slice(0, limit) : rows;
    let nextCursor = null;
    if (hasNext && page.length > 0) {
      const last = page[page.length - 1];
      nextCursor = encodeCursor({
        createdAt: new Date(last.created_at_ms).toISOString(),
        id: last.id,
      });
    }
    return { items: page.map(projectNotificationRow), nextCursor };
  }

  async unreadCount(client) {
    const visibility = notificationVisibilityWhere(client);
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS n
           FROM platform_user_notifications n
          WHERE ${visibility.sql}
            AND NOT EXISTS (
              SELECT 1 FROM platform_user_notification_reads r
               WHERE r.notification_id = n.id AND r.account_id = ?)`,
      )
      .bind(...visibility.args, client.accountId)
      .first();
    return Number(row?.n ?? 0);
  }

  // Is this one notification visible to the client view? Used by
  // mark-read so an account cannot mark (or probe) another
  // account's personal notification.
  async findVisibleById(client, notificationId) {
    const visibility = notificationVisibilityWhere(client);
    const row = await this.db
      .prepare(
        `SELECT n.id FROM platform_user_notifications n
          WHERE n.id = ? AND ${visibility.sql}`,
      )
      .bind(notificationId, ...visibility.args)
      .first();
    return row ?? null;
  }

  async findByDedupKey(dedupKey) {
    const row = await this.db
      .prepare(
        "SELECT id, dedup_key FROM platform_user_notifications WHERE dedup_key = ?",
      )
      .bind(dedupKey)
      .first();
    return row ?? null;
  }
}
