-- 0024_support_related_order_slice.sql (Guide + support popup, order link)
-- Adds related_order_id / related_order_kind to platform_support_tickets
-- (created by 0015_support_requests_slice.sql, extended by 0023; neither
-- file is modified here).
-- Location / application policy: same explicit-only directory as
-- 0015 / 0023. Merging this file does NOT apply it anywhere; applying it
-- to production is a separate, separately approved write (Yi approved
-- the production application for this slice on 2026-12-12).
-- Column contract:
--   related_order_id   TEXT NULL, 1-128 chars when present. Opaque order
--                      reference: a commerce order_ref
--                      (platform_coin_commerce_orders) or a recharge
--                      payment_order_ref (platform_payment_orders),
--                      discriminated by related_order_kind. No FK: the
--                      order tables live in the money slice and tickets
--                      must survive order retention (0015 precedent:
--                      opaque text references, no FK).
--   related_order_kind TEXT NULL, 'commerce' or 'recharge' when present.
-- Ownership is enforced by the application layer at create time: the
-- referenced order row must exist AND its account_id must equal the
-- ticket creator's account, otherwise the create is rejected and no
-- ticket row is written. Both columns are NULL together or set together
-- (application layer; ADD COLUMN CHECKs cannot span columns).
-- Worker code is schema-tolerant exactly like 0023: deployed before this
-- migration, reads project both fields as null and creates without a
-- related order still succeed, while a create that carries a related
-- order fails closed with 503 support_schema_not_ready instead of
-- silently dropping the link.
-- Recommended order: apply 0024 first, then deploy the Worker, then ship
-- a frontend that sends relatedOrderId.
-- ALTER TABLE ... ADD COLUMN has no IF NOT EXISTS form in SQLite, so
-- this file must be applied exactly once per database (tracked by the
-- explicit migration list in README.md next to this file).

ALTER TABLE platform_support_tickets
  ADD COLUMN related_order_id TEXT
    CHECK (related_order_id IS NULL OR length(related_order_id) BETWEEN 1 AND 128);
ALTER TABLE platform_support_tickets
  ADD COLUMN related_order_kind TEXT
    CHECK (related_order_kind IS NULL OR related_order_kind IN ('commerce', 'recharge'));
CREATE INDEX IF NOT EXISTS platform_support_tickets_related_order_idx
  ON platform_support_tickets (related_order_id)
  WHERE related_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS platform_support_tickets_account_related_order_idx
  ON platform_support_tickets (account_id, related_order_id)
  WHERE related_order_id IS NOT NULL;
