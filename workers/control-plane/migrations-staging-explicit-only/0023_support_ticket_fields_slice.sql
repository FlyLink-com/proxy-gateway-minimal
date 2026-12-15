-- 0023_support_ticket_fields_slice.sql (Support Center upgrade, backend)
-- Adds title / platform / urgency / contact_email to
-- platform_support_tickets (created by 0015_support_requests_slice.sql,
-- which this file does not modify).
-- Location / application policy: same explicit-only directory as 0015.
-- This file is NOT applied automatically to any environment by merging
-- it; applying it to Staging or production is a separate, separately
-- approved write. The Worker code that reads/writes these columns is
-- schema-tolerant: deployed before this migration is applied, reads
-- project the four fields as null/null/'general'/null and creates that
-- carry no non-default new-field data still succeed, while a create
-- that would lose non-default new-field data fails closed with
-- 503 support_schema_not_ready instead of silently dropping it.
-- Recommended order remains: apply 0023 first, then deploy the Worker,
-- then ship a frontend that sends the new fields.
-- Column contract:
--   title         TEXT NULL, 6-100 chars when present (app layer folds
--                 whitespace before storing; old tickets stay NULL).
--   platform      TEXT NULL, one of windows/macos/android/ios/other
--                 when present (old tickets stay NULL = unknown).
--   urgency       TEXT NOT NULL DEFAULT 'general', one of
--                 general/urgent/critical (old tickets read 'general').
--   contact_email TEXT NULL, <=254 chars; format is validated by the
--                 app layer (old tickets stay NULL).
-- Category values are unchanged (0015 enum: subscription /
-- client_import / account_security / other); no new category is added.
-- Attachments are not part of this slice (v1 has no attachment backend).
-- ALTER TABLE ... ADD COLUMN has no IF NOT EXISTS form in SQLite, so
-- this file must be applied exactly once per database (tracked by the
-- explicit migration list in README.md next to this file).

ALTER TABLE platform_support_tickets
  ADD COLUMN title TEXT
    CHECK (title IS NULL OR length(title) BETWEEN 6 AND 100);
ALTER TABLE platform_support_tickets
  ADD COLUMN platform TEXT
    CHECK (platform IS NULL OR platform IN
      ('windows', 'macos', 'android', 'ios', 'other'));
ALTER TABLE platform_support_tickets
  ADD COLUMN urgency TEXT NOT NULL DEFAULT 'general'
    CHECK (urgency IN ('general', 'urgent', 'critical'));
ALTER TABLE platform_support_tickets
  ADD COLUMN contact_email TEXT
    CHECK (contact_email IS NULL OR length(contact_email) BETWEEN 3 AND 254);
CREATE INDEX IF NOT EXISTS platform_support_tickets_urgency_created_idx
  ON platform_support_tickets (urgency, created_at_ms DESC, id DESC);
