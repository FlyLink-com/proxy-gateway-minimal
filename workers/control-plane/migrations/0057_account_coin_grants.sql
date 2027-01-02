-- Admin user coin grants audit (2027-01-02, Yi: 用户详情抽屉直接
-- 赠送 Coins). One row per Admin grant made through
-- POST /api/admin/platform/user-monitor/accounts/:id/grant-coins.
--
-- The financial fact stays in the coin ledger (platform_coin_lots /
-- platform_coin_ledger_entries / platform_coin_operation_receipts,
-- source_type 'admin_grant'); this table is the operator audit the
-- ledger has no columns for: who granted, to whom, how much, which
-- coin type, the lot expiry, the REQUIRED operator remark, and the
-- idempotency digest. The row is inserted in the same atomic batch
-- as the credit, guarded on the lot having landed, so the audit can
-- never claim a grant that did not happen (same doctrine as 0044).
--
-- Deploy order: bookmark -> apply 0057 -> deploy Worker. The route
-- fails closed (503) before 0057 because the audit insert is part
-- of the write batch; reads are unaffected.
-- Rollback: revert the Worker; the table is inert when unread.
-- Dropping it is not required and would destroy the grant audit
-- trail.

CREATE TABLE IF NOT EXISTS platform_account_coin_grants (
  grant_ref TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  wallet_ref TEXT NOT NULL,
  actor_account_ref TEXT NOT NULL,
  coin_type TEXT NOT NULL CHECK (coin_type IN ('paid_coins', 'bonus_coins')),
  amount_units INTEGER NOT NULL
    CHECK (typeof(amount_units) = 'integer' AND amount_units > 0),
  expires_at TEXT,
  reason TEXT NOT NULL,
  idempotency_key_digest TEXT NOT NULL,
  operation_ref TEXT NOT NULL UNIQUE,
  lot_ref TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_account_coin_grants_account_idx
  ON platform_account_coin_grants (account_id, created_at);
CREATE INDEX IF NOT EXISTS platform_account_coin_grants_idempotency_idx
  ON platform_account_coin_grants (actor_account_ref, idempotency_key_digest);
