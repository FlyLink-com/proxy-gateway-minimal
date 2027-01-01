-- Recharge bonus ladder (充值赠送阶梯, 2027-01-01, Yi 定版):
-- buying a recharge offer also grants bonus_coins on top of the
-- paid_coins the user paid for.
--
-- Numbering: authored as 0053 when 0052 was the latest on
-- master; renumbered to 0055 before merge because #1285 took
-- 0053 (cost_multiplier_override) and #1286 took 0054
-- (slope_correction_shadow_verification) while this branch
-- was in flight. No statement below depends on the number.
--
-- Ladder (Coins, env catalog defaults in
-- RECHARGE_OFFER_CATALOG_JSON `bonusCoinUnits` per offer):
--   10 -> 0, 30 -> 3, 50 -> 5, 100 -> 15, 200 -> 40, 300 -> 60.
-- An Admin policy row (below) overrides the env default per
-- offer; the effective value is policy ?? env default, resolved
-- at projection / order-creation time and pinned into the order
-- snapshot, so later ladder changes never rewrite in-flight
-- orders. Bonus lots expire 90 days after credit
-- (RECHARGE_BONUS_VALIDITY_DAYS in recharge-bonus-policy.mjs;
-- a recharge-bonus-specific constant -- the pre-existing 7-day
-- giftcard / welcome bonuses keep their own constants).
--
-- Changes:
--   * platform_payment_orders: expected_bonus_coin_units (the
--     snapshot, parallel to expected_paid_coin_units),
--     bonus_wallet_operation_ref / bonus_wallet_lot_ref (the
--     bonus credit's wallet refs, filled at credit time; NULL
--     whenever the snapshot is 0). The bonus refs are
--     deliberately NOT added to the credited-state CHECK:
--     a 0-bonus order has no bonus lot and could never credit
--     if they were required non-null.
--   * platform_recharge_bonus_policy: versioned Admin policy,
--     modelled on platform_referral_policies (append-only,
--     version = max+1 per offer, published via an epoch-fenced
--     batch; the latest version per offer is the live override).
--     updated_by / created_at are the audit fields.
--
-- Master switch: Worker env RECHARGE_BONUS_ENABLED ("true" =
-- on; absent / anything else = off). Off is byte-equivalent to
-- pre-0055 behaviour (no bonusCoinUnits key in the catalog
-- projection, snapshot 0, no bonus credit segment). The Admin
-- policy read/write surface is NOT behind the switch.
--
-- Deploy order (production, separately approved): D1
-- bookmark -> apply 0055 -> deploy Worker. New code references
-- the new columns unconditionally at order creation, so the
-- migration must land BEFORE the Worker deploy; there is no
-- pre-0055 degradation path for the write side (catalog reads
-- degrade fail-open on a missing policy table, mirroring the
-- payment-circuit read).
-- Rollback: revert the Worker; the added columns / table are
-- inert when unread (same posture as 0052). Dropping them is
-- not required and would destroy the snapshot audit trail.

ALTER TABLE platform_payment_orders
  ADD COLUMN expected_bonus_coin_units INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(expected_bonus_coin_units) = 'integer'
      AND expected_bonus_coin_units >= 0);
ALTER TABLE platform_payment_orders
  ADD COLUMN bonus_wallet_operation_ref TEXT;
ALTER TABLE platform_payment_orders
  ADD COLUMN bonus_wallet_lot_ref TEXT;

CREATE TABLE IF NOT EXISTS platform_recharge_bonus_policy (
  policy_ref TEXT NOT NULL,
  offer_ref TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  bonus_coin_units INTEGER NOT NULL
    CHECK (typeof(bonus_coin_units) = 'integer' AND bonus_coin_units >= 0),
  updated_by TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (offer_ref, version)
);
