-- Synthetic commerce rehearsal only, after rc0001 and writer migrations.
CREATE TABLE checkout_plan50_permits(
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

CREATE TRIGGER checkout_plan50_permit_guard
BEFORE INSERT ON checkout_plan50_permits
WHEN NOT EXISTS(
  SELECT 1 FROM platform_writer_authority a JOIN platform_writer_gate g ON g.singleton=a.singleton
  JOIN checkout_candidate_marker m ON m.singleton=a.singleton AND m.mode='synthetic_only'
  WHERE a.singleton=1 AND a.authority='D1' AND a.phase='D1_ACTIVE'
    AND a.epoch=NEW.epoch AND g.accepted_epoch=NEW.epoch
) OR NEW.consumed_at IS NOT NULL
BEGIN
  SELECT raise(ABORT,'permit_writer_denied');
END;

CREATE TRIGGER checkout_plan50_permit_consume_only
BEFORE UPDATE ON checkout_plan50_permits
WHEN OLD.consumed_at IS NOT NULL OR NEW.consumed_at IS NULL OR NEW.consumed_at>=OLD.expires_at
  OR NEW.request_id IS NOT OLD.request_id OR NEW.envelope_digest IS NOT OLD.envelope_digest
  OR NEW.command_ref IS NOT OLD.command_ref OR NEW.order_ref IS NOT OLD.order_ref
  OR NEW.account_id IS NOT OLD.account_id OR NEW.entitlement_id IS NOT OLD.entitlement_id
  OR NEW.projection_version IS NOT OLD.projection_version OR NEW.epoch IS NOT OLD.epoch
  OR NEW.generation IS NOT OLD.generation OR NEW.expires_at IS NOT OLD.expires_at
  OR NOT EXISTS(
    SELECT 1 FROM platform_writer_authority a JOIN platform_writer_gate g ON g.singleton=a.singleton
    JOIN checkout_candidate_marker m ON m.singleton=a.singleton AND m.mode='synthetic_only'
    WHERE a.singleton=1 AND a.authority='D1' AND a.phase='D1_ACTIVE'
      AND a.epoch=OLD.epoch AND g.accepted_epoch=OLD.epoch
  )
BEGIN
  SELECT raise(ABORT,'permit_immutable');
END;

CREATE TRIGGER checkout_plan50_permit_no_delete
BEFORE DELETE ON checkout_plan50_permits
BEGIN
  SELECT raise(ABORT,'permit_immutable');
END;
