-- Plan50 slice (stage 2A schema authority, 2026-12-11).
-- Tables copied verbatim from workers/control-plane/release-candidate-migrations/
-- rc0001 (receipt_supplements), rc0002 (permits), rc0003 (handoffs, drain_receipts),
-- rc0004 (order_resources), plus checkout_candidate_marker and
-- checkout_fixture_legacy_mode from rc0000 (read by the plan50 fulfillment
-- scope checks); only `IF NOT EXISTS` was added. The
-- checkout_plan50_handoff_unsettled view is copied from rc0003 (read by
-- commerce/checkout-plan50-handoff.mjs); it is a plain SELECT view, no trigger.
-- All rc triggers are deliberately NOT copied: they join checkout_candidate_marker
-- with mode='synthetic_only' and the D1_ACTIVE writer gate, so on a production D1
-- without that marker row they would deny every insert into these tables.
-- Idempotent: every statement uses IF NOT EXISTS; re-running is a no-op.

CREATE TABLE IF NOT EXISTS checkout_plan50_receipt_supplements(
  receipt_ref TEXT PRIMARY KEY NOT NULL,
  command_ref TEXT NOT NULL UNIQUE REFERENCES platform_coin_commerce_fulfillment_commands(command_ref),
  order_ref TEXT NOT NULL UNIQUE REFERENCES platform_coin_commerce_orders(order_ref),
  effect_ref TEXT NOT NULL UNIQUE,
  event_ref TEXT NOT NULL UNIQUE,
  writer_epoch INTEGER NOT NULL CHECK(typeof(writer_epoch)='integer' AND writer_epoch BETWEEN 1 AND 2147483647),
  recorded_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS checkout_plan50_permits(
  request_id TEXT PRIMARY KEY NOT NULL,
  envelope_digest TEXT NOT NULL CHECK(length(envelope_digest)=64),
  command_ref TEXT NOT NULL REFERENCES platform_coin_commerce_fulfillment_commands(command_ref),
  order_ref TEXT NOT NULL REFERENCES platform_coin_commerce_orders(order_ref),
  account_id TEXT NOT NULL REFERENCES platform_accounts(id),
  entitlement_id TEXT NOT NULL REFERENCES platform_entitlements(id),
  projection_version INTEGER NOT NULL CHECK(projection_version>0),
  epoch INTEGER NOT NULL CHECK(epoch>0),
  generation INTEGER NOT NULL CHECK(generation>0),
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  UNIQUE(command_ref,generation)
);

CREATE TABLE IF NOT EXISTS checkout_plan50_handoffs(
  epoch INTEGER PRIMARY KEY,
  handoff_id TEXT NOT NULL UNIQUE,
  receiver_id TEXT NOT NULL,
  opened_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS checkout_plan50_drain_receipts(
  epoch INTEGER PRIMARY KEY REFERENCES checkout_plan50_handoffs(epoch),
  handoff_id TEXT NOT NULL UNIQUE REFERENCES checkout_plan50_handoffs(handoff_id),
  receiver_id TEXT NOT NULL,
  proof_digest TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS checkout_plan50_order_resources(
  order_ref TEXT PRIMARY KEY NOT NULL REFERENCES platform_coin_commerce_orders(order_ref),
  account_id TEXT NOT NULL REFERENCES platform_accounts(id),
  entitlement_id TEXT NOT NULL REFERENCES platform_entitlements(id),
  projection_version INTEGER NOT NULL CHECK(typeof(projection_version)='integer' AND projection_version>0),
  valid_from TEXT NOT NULL,
  valid_until TEXT NOT NULL CHECK(valid_until>valid_from)
);

CREATE TABLE IF NOT EXISTS checkout_candidate_marker(singleton INTEGER PRIMARY KEY CHECK(singleton=1),mode TEXT NOT NULL CHECK(mode='synthetic_only'));

CREATE TABLE IF NOT EXISTS checkout_fixture_legacy_mode(account_id TEXT PRIMARY KEY NOT NULL REFERENCES platform_accounts(id),mode TEXT NOT NULL CHECK(mode='legacy'),version INTEGER NOT NULL CHECK(version>0),purchase_allowed INTEGER NOT NULL CHECK(purchase_allowed IN (0,1)),entitlement_id TEXT NOT NULL REFERENCES platform_entitlements(id),expires_at TEXT NOT NULL);

CREATE VIEW IF NOT EXISTS checkout_plan50_handoff_unsettled AS
SELECT o.order_ref FROM platform_coin_commerce_orders o
WHERE o.offer_version_ref='offerv_plan_30d_50gb_monthly_v1'
AND (o.payment_status IN ('held','capture_pending','capture_failed','reconciliation_required')
  OR (o.payment_status='captured' AND NOT EXISTS(
    SELECT 1 FROM platform_coin_commerce_fulfillment_commands c
    WHERE c.order_ref=o.order_ref AND c.account_id=o.account_id AND c.status='delivered'
      AND (SELECT count(*) FROM platform_coin_commerce_fulfillment_receipts r
        WHERE r.command_ref=c.command_ref AND r.status='delivered')=1
      AND (SELECT count(*) FROM platform_coin_commerce_order_events e
        WHERE e.order_ref=o.order_ref AND e.event_type='fulfillment_delivered'
        AND e.actor_ref='coin_commerce_fulfillment')=1
  )));
