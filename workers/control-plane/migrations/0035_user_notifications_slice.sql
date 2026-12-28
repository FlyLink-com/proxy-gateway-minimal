-- User notifications slice (2026-12-28 notifications engineering):
-- the account-level notification center table set enters the
-- migration set so the Worker read surface
-- (GET /v1/me/notifications[/unread-count]), the read-marking write
-- surface (POST /v1/me/notifications/:id/read|read-all), the Admin
-- send surface (POST /v1/admin/notifications), the internal
-- version-update surface (POST /v1/internal/notifications/
-- version-update) and the in-batch event writers (support reply /
-- resolved, payment credited, giftcard credited, referral reward
-- settled) all share one schema-authoritative store.
--
-- Row shapes:
-- - account_id set, audience_platform NULL: a personal notification
--   (support / payment / wallet events, targeted Admin send). Only
--   that account ever sees it.
-- - account_id NULL, audience_platform set: a platform broadcast
--   (version_update rows carry the target platform here:
--   android/windows/macos; Admin platform announcements likewise).
-- - account_id NULL, audience_platform NULL: a global announcement.
-- Visibility (platform matching, version comparison, expiry) is
-- enforced in src/repositories/notification-repository.mjs, never
-- by the client. version_sort is the internal numeric form of
-- app_version (major*1000000 + minor*1000 + patch, each part < 1000)
-- so the desktop "current >= target is invisible" rule is one SQL
-- comparison; it is never projected to clients. Android compares
-- version_code instead.
--
-- dedup_key is UNIQUE NOT NULL: every writer (event batch, Admin
-- send with a caller key, internal version-update, history
-- backfill) inserts with INSERT OR IGNORE / ON CONFLICT(dedup_key),
-- so a replayed event can never create a second notification.
-- Read state is per (notification, account) so a broadcast row is
-- read independently by every account; marking read never mutates
-- the notification row itself.
--
-- CREATE TABLE IF NOT EXISTS keeps re-running a no-op. Applying to
-- production is a separate gated step (bookmark first) and MUST
-- land before the Worker version mounting the notification routes
-- takes traffic, and before NOTIFICATION_WRITE_PRODUCTION_ENABLED
-- is opened: with the write gate open and this table missing, the
-- event-side INSERT rides the payment/support/giftcard batch and
-- would abort it. The gate defaults closed, so deploying the
-- Worker before this migration only fail-closes the notification
-- surfaces themselves (reads 503, writes 503, events write
-- nothing); the safe order is migration -> Worker -> backfill ->
-- open the gate (see docs/NOTIFICATIONS.md).

CREATE TABLE IF NOT EXISTS platform_user_notifications (
  id TEXT PRIMARY KEY CHECK (substr(id, 1, 4) = 'ntf_'),
  kind TEXT NOT NULL CHECK (kind IN (
    'support_reply', 'support_resolved', 'payment_credited',
    'wallet_credit', 'plan_expiring', 'version_update',
    'announcement'
  )),
  account_id TEXT,
  audience_platform TEXT CHECK (
    audience_platform IS NULL
    OR audience_platform IN ('android', 'windows', 'macos')
  ),
  title_zh TEXT NOT NULL,
  title_en TEXT NOT NULL,
  body_zh TEXT NOT NULL,
  body_en TEXT NOT NULL,
  action_type TEXT,
  action_url TEXT,
  action_ref TEXT,
  app_version TEXT,
  version_code INTEGER CHECK (
    version_code IS NULL
    OR (typeof(version_code) = 'integer' AND version_code > 0)
  ),
  version_sort INTEGER CHECK (
    version_sort IS NULL
    OR (typeof(version_sort) = 'integer' AND version_sort >= 0)
  ),
  download_url TEXT,
  sha256 TEXT CHECK (
    sha256 IS NULL OR (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*')
  ),
  dedup_key TEXT NOT NULL UNIQUE,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT,
  created_at_ms INTEGER NOT NULL CHECK (typeof(created_at_ms) = 'integer'),
  expires_at_ms INTEGER CHECK (
    expires_at_ms IS NULL OR typeof(expires_at_ms) = 'integer'
  )
);

CREATE INDEX IF NOT EXISTS platform_user_notifications_account_created_idx
  ON platform_user_notifications (account_id, created_at_ms DESC, id DESC);

CREATE INDEX IF NOT EXISTS platform_user_notifications_audience_created_idx
  ON platform_user_notifications (audience_platform, created_at_ms DESC, id DESC);

CREATE TABLE IF NOT EXISTS platform_user_notification_reads (
  notification_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  read_at_ms INTEGER NOT NULL CHECK (typeof(read_at_ms) = 'integer'),
  PRIMARY KEY (notification_id, account_id)
);

CREATE INDEX IF NOT EXISTS platform_user_notification_reads_account_idx
  ON platform_user_notification_reads (account_id, read_at_ms DESC);
