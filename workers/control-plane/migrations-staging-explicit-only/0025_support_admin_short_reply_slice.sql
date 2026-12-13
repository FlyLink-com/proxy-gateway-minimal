-- 0025_support_admin_short_reply_slice.sql (Admin short reply, Yi 2026-12-13)
-- Relaxes the platform_support_messages body CHECK from
-- length(body_text) BETWEEN 6 AND 1200 to BETWEEN 1 AND 1200 so an
-- Admin客服 reply / internal note of 1-5 characters (e.g. 你好) can be
-- stored. The user-side rule is unchanged and stays enforced by the
-- application layer (validateMessageText 6-1200 on create + user
-- append); only the Admin path uses validateAdminMessageText 1-1200.
-- Location / application policy: same explicit-only directory as
-- 0015 / 0023 / 0024. Merging this file does NOT apply it anywhere;
-- applying it to production is part of the Yi-authorized Admin
-- ticket reply/assign fix deployment on 2026-12-13. Apply this
-- migration BEFORE deploying the Worker that accepts 1-5 char Admin
-- replies; the old Worker keeps working against the relaxed CHECK.
-- SQLite cannot alter a CHECK in place, so messages is rebuilt and
-- rows copied verbatim (0022 precedent). The two child tables that
-- reference messages(id) (attachments, outbox) are rebuilt alongside
-- with FKs pointing at the _v2 table, then the old tables drop
-- child-first and the _v2 tables rename into place (modern RENAME
-- rewrites the child FK references to the final names). FK
-- enforcement stays on throughout and no table is ever dropped
-- while referenced. Every other column, CHECK, UNIQUE and index is
-- recreated verbatim from 0015. Re-running the whole file rebuilds
-- again and preserves rows.

CREATE TABLE platform_support_messages_v2 (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES platform_support_tickets(id),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  author_type TEXT NOT NULL
    CHECK (author_type IN ('user', 'support_agent', 'super_admin')),
  author_ref TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'user_visible'
    CHECK (visibility IN ('user_visible', 'internal')),
  body_text TEXT NOT NULL CHECK (length(body_text) BETWEEN 1 AND 1200),
  created_at_ms INTEGER NOT NULL,
  UNIQUE (ticket_id, seq)
);

INSERT INTO platform_support_messages_v2(id, ticket_id, seq, author_type, author_ref, visibility, body_text, created_at_ms)
SELECT id, ticket_id, seq, author_type, author_ref, visibility, body_text, created_at_ms
FROM platform_support_messages;

CREATE TABLE platform_support_attachments_v2 (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES platform_support_tickets(id),
  message_id TEXT REFERENCES platform_support_messages_v2(id),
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

INSERT INTO platform_support_attachments_v2(id, ticket_id, message_id, uploader_type, uploader_ref, file_name, content_type, size_bytes, r2_bucket, r2_key, sha256_hex, storage_status, created_at_ms, updated_at_ms)
SELECT id, ticket_id, message_id, uploader_type, uploader_ref, file_name, content_type, size_bytes, r2_bucket, r2_key, sha256_hex, storage_status, created_at_ms, updated_at_ms
FROM platform_support_attachments;

CREATE TABLE platform_support_outbox_v2 (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES platform_support_tickets(id),
  message_id TEXT REFERENCES platform_support_messages_v2(id),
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

INSERT INTO platform_support_outbox_v2(id, ticket_id, message_id, dedup_key, event_type, recipient_kind, recipient_account_id, recipient_email_masked, purpose, payload_json, status, attempt_count, next_attempt_at_ms, last_error_code, sent_at_ms, created_at_ms, updated_at_ms)
SELECT id, ticket_id, message_id, dedup_key, event_type, recipient_kind, recipient_account_id, recipient_email_masked, purpose, payload_json, status, attempt_count, next_attempt_at_ms, last_error_code, sent_at_ms, created_at_ms, updated_at_ms
FROM platform_support_outbox;

DROP TABLE platform_support_attachments;
DROP TABLE platform_support_outbox;
DROP TABLE platform_support_messages;

ALTER TABLE platform_support_messages_v2 RENAME TO platform_support_messages;
ALTER TABLE platform_support_attachments_v2 RENAME TO platform_support_attachments;
ALTER TABLE platform_support_outbox_v2 RENAME TO platform_support_outbox;

CREATE INDEX platform_support_messages_ticket_seq_idx
  ON platform_support_messages (ticket_id, seq ASC);
CREATE INDEX platform_support_messages_ticket_visible_idx
  ON platform_support_messages (ticket_id, visibility, seq ASC);
CREATE UNIQUE INDEX platform_support_attachments_r2_key_uidx
  ON platform_support_attachments (r2_bucket, r2_key)
  WHERE r2_key IS NOT NULL;
CREATE INDEX platform_support_attachments_ticket_created_idx
  ON platform_support_attachments (ticket_id, created_at_ms DESC, id DESC);
CREATE INDEX platform_support_attachments_message_idx
  ON platform_support_attachments (message_id, created_at_ms DESC, id DESC);
CREATE INDEX platform_support_outbox_pending_idx
  ON platform_support_outbox (status, next_attempt_at_ms ASC, created_at_ms ASC, id ASC);
CREATE INDEX platform_support_outbox_ticket_created_idx
  ON platform_support_outbox (ticket_id, created_at_ms DESC, id DESC);
