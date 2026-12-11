-- 0015_support_requests_slice.sql (DRAFT — FL-SUPPORT-CENTER-002, 2026-12-11)
-- Support Center slice: tickets / messages / events / attachments / outbox / rate limits.
-- 草稿状态：已提交为 PR #1097（Draft，未合并）、未应用到任何环境（本地 / Staging / 生产均未应用）。
-- 位置：独立检出 ~/workspace/pgm-lanes/worker-cognito-verifier/support-center-phase1/repo
--   下 workers/control-plane/migrations-staging-explicit-only/（路径 A 显式目录草稿）。
--   不得把本文件直接复制进 workers/control-plane/migrations/；Staging 应用须先完成
--   B-02、B-03 核验和批准（裁决 support-center-002-ruling-2026-12-11.md §四）。
-- 附件表只建结构，v1 无行（R2 未建，上传 1b 期）。
-- 幂等复用既有 platform_write_idempotency_keys (0002)，本文件不建幂等表。
-- 钱 / 订单 / 推荐 / 订阅表不在迁移链内；本文件对它们的引用一律为 opaque text、无 FK（0009 先例）。
-- 本文件不含本地 fixtures，不复制 migrations/ 的任何 fixture 内容。
-- close_reason / close_reason_detail 两列来源：Phase 1 设计同步
--   support-center-phase1/scratch/change-plan-2026-12-11.md 决策 3（裁决 §三.3）：
--   枚举 resolved / duplicate / invalid / out_of_scope / user_requested / other；
--   other 时 close_reason_detail 必填（<=500 字符）；目标状态为 CLOSED 时 reason 必填；
--   非 CLOSED 态 close_reason 必须为 NULL（重开时清 NULL）。跨列规则由应用层保证，
--   DDL 只钉死枚举值与长度上限，不设跨列 CHECK（与 01 文档 §3.1 closed_at_ms 的处理一致）。

CREATE TABLE IF NOT EXISTS platform_support_tickets (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  category TEXT NOT NULL
    CHECK (category IN ('subscription', 'client_import', 'account_security', 'other')),
  client_target TEXT NOT NULL DEFAULT 'clash'
    CHECK (client_target IN ('clash', 'karing')),
  subscription_request_ref TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN'
    CHECK (status IN ('OPEN', 'IN_PROGRESS', 'WAITING_USER', 'RESOLVED', 'CLOSED')),
  assigned_to TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_message_at_ms INTEGER,
  closed_at_ms INTEGER,
  close_reason TEXT
    CHECK (close_reason IS NULL OR close_reason IN
      ('resolved', 'duplicate', 'invalid', 'out_of_scope', 'user_requested', 'other')),
  close_reason_detail TEXT
    CHECK (close_reason_detail IS NULL OR length(close_reason_detail) BETWEEN 1 AND 500),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_support_tickets_account_created_idx
  ON platform_support_tickets (account_id, created_at_ms DESC, id DESC);
CREATE INDEX IF NOT EXISTS platform_support_tickets_status_created_idx
  ON platform_support_tickets (status, created_at_ms DESC, id DESC);
CREATE INDEX IF NOT EXISTS platform_support_tickets_assigned_idx
  ON platform_support_tickets (assigned_to, created_at_ms DESC, id DESC);

CREATE TABLE IF NOT EXISTS platform_support_messages (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES platform_support_tickets(id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  author_type TEXT NOT NULL
    CHECK (author_type IN ('user', 'support_agent', 'super_admin')),
  author_ref TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'user_visible'
    CHECK (visibility IN ('user_visible', 'internal')),
  body_text TEXT NOT NULL CHECK (length(body_text) BETWEEN 6 AND 1200),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (ticket_id, seq)
);
CREATE INDEX IF NOT EXISTS platform_support_messages_ticket_seq_idx
  ON platform_support_messages (ticket_id, seq ASC);
CREATE INDEX IF NOT EXISTS platform_support_messages_ticket_visible_idx
  ON platform_support_messages (ticket_id, visibility, seq ASC);

CREATE TABLE IF NOT EXISTS platform_support_events (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES platform_support_tickets(id),
  event_type TEXT NOT NULL
    CHECK (event_type IN ('created', 'assigned', 'unassigned', 'replied',
                          'status_changed', 'internal_noted', 'attachment_added',
                          'closed', 'reopened')),
  actor_type TEXT NOT NULL
    CHECK (actor_type IN ('user', 'support_agent', 'super_admin', 'system')),
  actor_ref TEXT NOT NULL,
  from_status TEXT
    CHECK (from_status IS NULL OR from_status IN
      ('OPEN', 'IN_PROGRESS', 'WAITING_USER', 'RESOLVED', 'CLOSED')),
  to_status TEXT
    CHECK (to_status IS NULL OR to_status IN
      ('OPEN', 'IN_PROGRESS', 'WAITING_USER', 'RESOLVED', 'CLOSED')),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_support_events_ticket_created_idx
  ON platform_support_events (ticket_id, created_at_ms ASC, id ASC);
CREATE INDEX IF NOT EXISTS platform_support_events_ticket_type_idx
  ON platform_support_events (ticket_id, event_type, created_at_ms ASC);

CREATE TABLE IF NOT EXISTS platform_support_attachments (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES platform_support_tickets(id),
  message_id TEXT REFERENCES platform_support_messages(id),
  uploader_type TEXT NOT NULL
    CHECK (uploader_type IN ('user', 'support_agent', 'super_admin')),
  uploader_ref TEXT NOT NULL,
  file_name TEXT NOT NULL CHECK (length(file_name) BETWEEN 1 AND 255),
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  r2_bucket TEXT,
  r2_key TEXT,
  sha256_hex TEXT CHECK (sha256_hex IS NULL OR length(sha256_hex) = 64),
  storage_status TEXT NOT NULL DEFAULT 'pending_upload'
    CHECK (storage_status IN ('pending_upload', 'stored', 'removed')),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS platform_support_attachments_r2_key_uidx
  ON platform_support_attachments (r2_bucket, r2_key)
  WHERE r2_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS platform_support_attachments_ticket_created_idx
  ON platform_support_attachments (ticket_id, created_at_ms DESC, id DESC);
CREATE INDEX IF NOT EXISTS platform_support_attachments_message_idx
  ON platform_support_attachments (message_id, created_at_ms DESC, id DESC);

CREATE TABLE IF NOT EXISTS platform_support_outbox (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES platform_support_tickets(id),
  message_id TEXT REFERENCES platform_support_messages(id),
  dedup_key TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL
    CHECK (event_type IN ('created', 'assigned', 'unassigned', 'replied',
                          'status_changed', 'internal_noted', 'attachment_added',
                          'closed', 'reopened')),
  recipient_kind TEXT NOT NULL
    CHECK (recipient_kind IN ('user', 'support_agent', 'super_admin')),
  recipient_account_id TEXT NOT NULL,
  recipient_email_masked TEXT,
  purpose TEXT NOT NULL
    CHECK (purpose IN ('ticket_created', 'agent_replied', 'status_changed',
                       'ticket_resolved', 'ticket_closed')),
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sent', 'failed', 'skipped', 'dead')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at_ms INTEGER,
  last_error_code TEXT,
  sent_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_support_outbox_pending_idx
  ON platform_support_outbox (status, next_attempt_at_ms ASC, created_at_ms ASC, id ASC);
CREATE INDEX IF NOT EXISTS platform_support_outbox_ticket_created_idx
  ON platform_support_outbox (ticket_id, created_at_ms DESC, id DESC);

CREATE TABLE IF NOT EXISTS platform_support_rate_limits (
  scope TEXT NOT NULL
    CHECK (scope IN ('support_request:create', 'support_message:create', 'support_admin_write')),
  subject_ref TEXT NOT NULL,
  window_start_ms INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (scope, subject_ref, window_start_ms)
);
CREATE INDEX IF NOT EXISTS platform_support_rate_limits_window_idx
  ON platform_support_rate_limits (window_start_ms ASC);
