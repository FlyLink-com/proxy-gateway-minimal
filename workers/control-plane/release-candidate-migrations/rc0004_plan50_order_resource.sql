-- Rehearsal only; no legacy backfill or production projection.
CREATE TABLE checkout_plan50_order_resources(
  order_ref TEXT PRIMARY KEY NOT NULL REFERENCES platform_coin_commerce_orders(order_ref),
  account_id TEXT NOT NULL REFERENCES platform_accounts(id),
  entitlement_id TEXT NOT NULL REFERENCES platform_entitlements(id),
  projection_version INTEGER NOT NULL CHECK(typeof(projection_version)='integer' AND projection_version>0),
  valid_from TEXT NOT NULL,
  valid_until TEXT NOT NULL CHECK(valid_until>valid_from)
);

CREATE TRIGGER checkout_plan50_order_resource_insert_guard BEFORE INSERT ON checkout_plan50_order_resources
WHEN NOT EXISTS(
  SELECT 1 FROM platform_coin_commerce_orders o JOIN platform_writer_authority a ON a.singleton=1
  JOIN platform_writer_gate g USING(singleton) JOIN checkout_candidate_marker k USING(singleton)
  JOIN platform_entitlements e ON e.id=NEW.entitlement_id AND e.account_id=o.account_id
  JOIN checkout_fixture_legacy_mode m ON m.account_id=o.account_id AND m.entitlement_id=e.id
  WHERE o.order_ref=NEW.order_ref AND o.account_id=NEW.account_id AND o.payment_status='held'
    AND o.offer_version_ref='offerv_plan_30d_50gb_monthly_v1' AND e.plan=o.offer_version_ref
    AND e.status='active' AND e.valid_from=NEW.valid_from AND e.valid_until=NEW.valid_until
    AND m.mode='legacy' AND m.version=NEW.projection_version AND m.purchase_allowed=1
    AND a.phase='D1_ACTIVE' AND a.authority='D1' AND g.accepted_epoch=a.epoch AND k.mode='synthetic_only'
)
BEGIN
  SELECT raise(ABORT,'plan50_order_resource_denied');
END;

CREATE TRIGGER checkout_plan50_order_resource_no_update BEFORE UPDATE ON checkout_plan50_order_resources
BEGIN
  SELECT raise(ABORT,'plan50_order_resource_immutable');
END;

CREATE TRIGGER checkout_plan50_order_resource_no_delete BEFORE DELETE ON checkout_plan50_order_resources
BEGIN
  SELECT raise(ABORT,'plan50_order_resource_immutable');
END;
