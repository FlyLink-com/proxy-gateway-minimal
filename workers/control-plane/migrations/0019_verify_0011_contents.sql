-- 0011 verification record (stage 2A schema authority, 2026-12-11).
-- The two 0011 files MUST NOT be renamed: wrangler tracks applied migrations by
-- filename, and renaming either file would make wrangler apply it a second time
-- under the new name. This migration therefore does not touch the 0011 files;
-- it asserts, fail-closed, that both of their contents are present in the
-- database, and records the verdict in one row so the check itself is idempotent.
--   refund_slice_applied: platform_coin_commerce_refunds table + its 2 indexes
--     (0011_refund_slice.sql) all exist.
--   admin_binding_applied: the platform_identity_bindings_active_account_idx unique
--     index exists AND is the 0011_admin definition, i.e. its SQL mentions
--     issuer_ref (the 0004 original covered account_id only).
-- If either file's content is missing, the INSERT violates its CHECK and the
-- migration fails instead of silently recording a pass. On a later run the
-- WHERE NOT EXISTS guard makes the INSERT a no-op, so re-running is safe.
-- NOTE for the production migration plan: production D1 was loaded from a BWH
-- snapshot, not through this wrangler chain, so this check must be evaluated
-- as part of that plan, not assumed to pass.

CREATE TABLE IF NOT EXISTS platform_schema_0011_verification (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  refund_slice_applied INTEGER NOT NULL CHECK (refund_slice_applied = 1),
  admin_binding_applied INTEGER NOT NULL CHECK (admin_binding_applied = 1)
);

INSERT INTO platform_schema_0011_verification
  (singleton, refund_slice_applied, admin_binding_applied)
SELECT 1,
  EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'platform_coin_commerce_refunds')
  AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'platform_coin_commerce_refunds_order_idx')
  AND EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'platform_coin_commerce_refunds_account_idx'),
  EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'platform_identity_bindings_active_account_idx' AND sql LIKE '%issuer_ref%')
WHERE NOT EXISTS (SELECT 1 FROM platform_schema_0011_verification WHERE singleton = 1);
