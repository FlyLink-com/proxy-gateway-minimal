-- Giftcard mall purchase slice (2026-12-14, Yi: user gift-card
-- purchase flow must run end to end).
-- A mall purchase debits ONLY paid_coins (anti-loop policy,
-- giftcard-antiloop.mjs), issues one active single-code batch, and
-- records the buyer here so (a) the buyer can never claim their own
-- card (enforced in the claim CAS), and (b) 我的赠礼 can list the
-- buyer's cards and reissue a lost claim link by rotating the code
-- digest while the code is still unclaimed. Plaintext codes are
-- never stored (C4 unchanged): only the digest/prefix on the code
-- row, returned once per issuance/reissue.
-- Also: purchase rate-limit scope, and the code immutable trigger
-- learns the one legal digest rotation (unclaimed -> unclaimed,
-- every other immutable field pinned). Applying to production D1
-- is a separate gated step (bookmark first) and must land before
-- the Worker version mounting the purchase routes takes traffic.

CREATE TABLE IF NOT EXISTS platform_giftcard_purchases (
  purchase_ref TEXT PRIMARY KEY,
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

CREATE INDEX IF NOT EXISTS platform_giftcard_purchases_buyer_idx
  ON platform_giftcard_purchases(buyer_account_id, created_at DESC, purchase_ref DESC);

CREATE TRIGGER IF NOT EXISTS platform_giftcard_purchases_update_guard
BEFORE UPDATE ON platform_giftcard_purchases
BEGIN SELECT RAISE(ABORT, 'giftcard_purchase_update_denied'); END;

CREATE TRIGGER IF NOT EXISTS platform_giftcard_purchases_delete_guard
BEFORE DELETE ON platform_giftcard_purchases
BEGIN SELECT RAISE(ABORT, 'giftcard_purchase_delete_denied'); END;

-- Rate-limit scope for mall purchases (rebuild, 0029 precedent).
ALTER TABLE platform_giftcard_rate_limits
  RENAME TO platform_giftcard_rate_limits_0029;

CREATE TABLE platform_giftcard_rate_limits (
  scope TEXT NOT NULL CHECK (scope IN (
    'giftcard_redeem:account', 'giftcard_redeem:ip', 'giftcard_admin_write',
    'giftcard_preview:ip',
    'giftcard_gift_email:account', 'giftcard_gift_email:code',
    'giftcard_purchase:account'
  )),
  subject_ref TEXT NOT NULL,
  window_start_ms INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (scope, subject_ref, window_start_ms)
);

INSERT INTO platform_giftcard_rate_limits(
  scope, subject_ref, window_start_ms, count, updated_at_ms)
SELECT scope, subject_ref, window_start_ms, count, updated_at_ms
FROM platform_giftcard_rate_limits_0029;

DROP TABLE platform_giftcard_rate_limits_0029;

CREATE INDEX platform_giftcard_rate_limits_window_idx
  ON platform_giftcard_rate_limits(window_start_ms ASC);

-- Code digest rotation for link reissue: legal only while the code
-- stays unclaimed; identity fields remain immutable forever.
DROP TRIGGER IF EXISTS platform_giftcard_codes_immutable_guard;

CREATE TRIGGER platform_giftcard_codes_immutable_guard
BEFORE UPDATE ON platform_giftcard_codes
BEGIN SELECT CASE WHEN (
  NEW.code_ref <> OLD.code_ref OR NEW.giftcard_ref <> OLD.giftcard_ref
  OR NEW.created_at <> OLD.created_at
  OR ((NEW.code_digest <> OLD.code_digest
        OR NEW.code_prefix <> OLD.code_prefix)
      AND NOT (OLD.status = 'unclaimed' AND NEW.status = 'unclaimed'))
) THEN RAISE(ABORT, 'giftcard_code_immutable_field_denied') END; END;
