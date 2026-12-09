-- Capture-after refund slice (takeover batch 2026-12-09). Refund
-- was never enabled and has no stock: this table is new in D1, no
-- backfill. Column shape mirrors the isolated refund record the
-- Worker writes (commerce/recharge-referral-refund-isolated.mjs):
-- consumed lot units return to available, the entitlement is
-- revoked in the same epoch-fenced batch, the commerce order
-- status is not rewritten, and the refund row carries the fact.
-- Idempotency digest only; plaintext keys never enter the table.
-- IF NOT EXISTS keeps the file re-runnable.

CREATE TABLE IF NOT EXISTS platform_coin_commerce_refunds (
  refund_ref TEXT PRIMARY KEY,
  order_ref TEXT NOT NULL,
  account_id TEXT NOT NULL,
  amount_units INTEGER NOT NULL CHECK (amount_units > 0),
  idempotency_key_digest TEXT NOT NULL UNIQUE,
  request_digest TEXT NOT NULL CHECK (length(request_digest) = 64),
  status TEXT NOT NULL CHECK (status IN ('succeeded')),
  entitlement_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS platform_coin_commerce_refunds_order_idx
  ON platform_coin_commerce_refunds(order_ref, status);
CREATE INDEX IF NOT EXISTS platform_coin_commerce_refunds_account_idx
  ON platform_coin_commerce_refunds(account_id, created_at);
