-- Telegram Admin chat read-only slice (2026-12-14).
-- Stores only the fields the Admin "聊天会话" page needs: one row
-- per Telegram chat (conversation) and one row per inbound message.
-- The bot token is never stored here; webhook authenticity is the
-- TELEGRAM_WEBHOOK_SECRET Worker secret checked in telegram-routes.
-- update_id is the idempotency key: Telegram retries collapse on
-- the primary key. Applying this file to production D1 is a
-- separate gated step (bookmark first); mounting the code alone
-- creates nothing.

CREATE TABLE IF NOT EXISTS platform_telegram_conversations (
  chat_id INTEGER PRIMARY KEY,
  chat_type TEXT NOT NULL DEFAULT 'private',
  title TEXT,
  username TEXT,
  first_name TEXT,
  last_name TEXT,
  message_count INTEGER NOT NULL DEFAULT 0,
  last_message_at TEXT,
  last_message_preview TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_telegram_messages (
  update_id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  from_id INTEGER,
  from_username TEXT,
  from_first_name TEXT,
  direction TEXT NOT NULL DEFAULT 'inbound'
    CHECK (direction IN ('inbound', 'outbound')),
  kind TEXT NOT NULL DEFAULT 'text',
  text TEXT,
  sent_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  UNIQUE (chat_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_platform_telegram_messages_chat
  ON platform_telegram_messages (chat_id, update_id DESC);
CREATE INDEX IF NOT EXISTS idx_platform_telegram_conversations_last
  ON platform_telegram_conversations (last_message_at DESC);
