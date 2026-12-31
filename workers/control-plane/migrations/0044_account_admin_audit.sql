-- Admin user disable/enable audit (2026-12-30, Yi: Admin 用户停用
-- 统一施工, backend). Soft disable only: platform_accounts.status
-- flips active/suspended -> disabled and back disabled -> active;
-- no row is ever deleted by this surface. Every actual transition
-- appends one row here in the same epoch-fenced batch as the status
-- flip and the desktop-session revocation, so the audit can never
-- claim a change that did not land (or miss one that did).
-- Deploy order: bookmark -> apply 0044 -> deploy Worker. The routes
-- fail closed (503) before 0044 because the audit insert is part of
-- the write batch; reads are unaffected.
-- Rollback: bookmark restore, or drop this table (status flips made
-- meanwhile stay; re-enable through the same surface once restored).

CREATE TABLE IF NOT EXISTS platform_account_admin_audit (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('disable', 'enable')),
  actor_account_ref TEXT NOT NULL,
  previous_status TEXT NOT NULL,
  new_status TEXT NOT NULL,
  reason TEXT,
  sessions_revoked INTEGER NOT NULL DEFAULT 0
    CHECK (sessions_revoked >= 0),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_account_admin_audit_account_idx
  ON platform_account_admin_audit (account_id, created_at);
