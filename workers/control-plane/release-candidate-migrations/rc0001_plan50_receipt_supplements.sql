-- Isolated candidate only, after the commerce schema and writer migrations.
-- Deliberately not in the production migration directory.
CREATE TABLE checkout_plan50_receipt_supplements(
  receipt_ref TEXT PRIMARY KEY NOT NULL,
  command_ref TEXT NOT NULL UNIQUE REFERENCES platform_coin_commerce_fulfillment_commands(command_ref),
  order_ref TEXT NOT NULL UNIQUE REFERENCES platform_coin_commerce_orders(order_ref),
  effect_ref TEXT NOT NULL UNIQUE,
  event_ref TEXT NOT NULL UNIQUE,
  writer_epoch INTEGER NOT NULL CHECK(typeof(writer_epoch)='integer' AND writer_epoch BETWEEN 1 AND 2147483647),
  recorded_at TEXT NOT NULL
);

CREATE TRIGGER checkout_plan50_supplement_insert_guard
BEFORE INSERT ON checkout_plan50_receipt_supplements
WHEN NOT EXISTS (
  SELECT 1 FROM platform_writer_authority a JOIN platform_writer_gate g ON g.singleton=a.singleton
  JOIN checkout_candidate_marker m ON m.singleton=a.singleton AND m.mode='synthetic_only'
  WHERE a.singleton=1 AND a.authority='D1' AND a.phase='D1_ACTIVE'
    AND a.epoch=NEW.writer_epoch AND g.accepted_epoch=NEW.writer_epoch
)
BEGIN
  SELECT raise(ABORT,'supplement_writer_denied');
END;

CREATE TRIGGER checkout_plan50_supplement_no_update
BEFORE UPDATE ON checkout_plan50_receipt_supplements
BEGIN
  SELECT raise(ABORT,'supplement_immutable');
END;

CREATE TRIGGER checkout_plan50_supplement_no_delete
BEFORE DELETE ON checkout_plan50_receipt_supplements
BEGIN
  SELECT raise(ABORT,'supplement_immutable');
END;
