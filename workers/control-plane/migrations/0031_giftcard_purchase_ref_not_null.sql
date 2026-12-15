-- Giftcard purchase guard hardening (2026-12-15 sweep P1, #1135).
-- Migration 0030 defined purchase_ref as TEXT PRIMARY KEY without
-- NOT NULL; SQLite (and D1) allows NULL in a non-INTEGER PRIMARY KEY,
-- so the purchase batch guard's ELSE NULL did not abort the batch:
-- a concurrent spend draining the selected lots between the balance
-- read and the batch could still issue a card and write the debit
-- ledger with a NULL purchase_ref and zero lot rows updated.
-- The Worker code now also guards on the NOT NULL buyer_account_id
-- column (fail-closed even before this migration lands); this
-- migration rebuilds the table with purchase_ref explicitly
-- NOT NULL so the invariant holds at the schema layer too.
-- If any NULL purchase_ref row already exists the copy below fails
-- and the whole migration aborts -- that state is a financial
-- incident to investigate, never silently repaired here.
-- Applying to production D1 is a separate gated step (bookmark
-- first, count NULL purchase_ref rows first).

ALTER TABLE platform_giftcard_purchases
  RENAME TO platform_giftcard_purchases_0030;

CREATE TABLE platform_giftcard_purchases (
  purchase_ref TEXT NOT NULL PRIMARY KEY,
  buyer_account_id TEXT NOT NULL REFERENCES platform_accounts(id),
  giftcard_ref TEXT NOT NULL UNIQUE REFERENCES platform_giftcards(giftcard_ref) DEFERRABLE INITIALLY DEFERRED,
  code_ref TEXT NOT NULL UNIQUE REFERENCES platform_giftcard_codes(code_ref) DEFERRABLE INITIALLY DEFERRED,
  offer_ref TEXT NOT NULL,
  offer_version_ref TEXT NOT NULL,
  price_units INTEGER NOT NULL
    CHECK (typeof(price_units) = 'integer' AND price_units > 0),
  coin_type TEXT NOT NULL CHECK (coin_type = 'paid_coins'),
  wallet_ref TEXT NOT NULL REFERENCES platform_coin_wallets(wallet_ref),
  operation_ref TEXT NOT NULL UNIQUE
    REFERENCES platform_coin_operation_receipts(operation_ref)
    DEFERRABLE INITIALLY DEFERRED,
  idempotency_key_digest TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status = 'completed'),
  created_at TEXT NOT NULL,
  UNIQUE (buyer_account_id, idempotency_key_digest)
);

INSERT INTO platform_giftcard_purchases(
  purchase_ref, buyer_account_id, giftcard_ref, code_ref, offer_ref,
  offer_version_ref, price_units, coin_type, wallet_ref, operation_ref,
  idempotency_key_digest, request_digest, status, created_at)
SELECT purchase_ref, buyer_account_id, giftcard_ref, code_ref, offer_ref,
  offer_version_ref, price_units, coin_type, wallet_ref, operation_ref,
  idempotency_key_digest, request_digest, status, created_at
FROM platform_giftcard_purchases_0030;

DROP TABLE platform_giftcard_purchases_0030;

CREATE INDEX platform_giftcard_purchases_buyer_idx
  ON platform_giftcard_purchases(buyer_account_id, created_at DESC, purchase_ref DESC);

CREATE TRIGGER platform_giftcard_purchases_update_guard
BEFORE UPDATE ON platform_giftcard_purchases
BEGIN SELECT RAISE(ABORT, 'giftcard_purchase_update_denied'); END;

CREATE TRIGGER platform_giftcard_purchases_delete_guard
BEFORE DELETE ON platform_giftcard_purchases
BEGIN SELECT RAISE(ABORT, 'giftcard_purchase_delete_denied'); END;
