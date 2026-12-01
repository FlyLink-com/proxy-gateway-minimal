-- Rehearsal only. No production cutover route.
CREATE TABLE checkout_plan50_handoffs(
  epoch INTEGER PRIMARY KEY,
  handoff_id TEXT NOT NULL UNIQUE,
  receiver_id TEXT NOT NULL,
  opened_at TEXT NOT NULL
);

CREATE TABLE checkout_plan50_drain_receipts(
  epoch INTEGER PRIMARY KEY REFERENCES checkout_plan50_handoffs(epoch),
  handoff_id TEXT NOT NULL UNIQUE REFERENCES checkout_plan50_handoffs(handoff_id),
  receiver_id TEXT NOT NULL,
  proof_digest TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);

CREATE TRIGGER checkout_plan50_handoff_guard BEFORE INSERT ON checkout_plan50_handoffs
WHEN NOT EXISTS(SELECT 1 FROM platform_writer_authority a JOIN platform_writer_gate g USING(singleton)
  JOIN checkout_candidate_marker m USING(singleton)
  WHERE a.singleton=1 AND a.authority='D1' AND a.phase='D1_ACTIVE'
    AND a.epoch=NEW.epoch AND g.accepted_epoch=NEW.epoch AND m.mode='synthetic_only')
BEGIN
  SELECT raise(ABORT,'plan50_handoff_denied');
END;

CREATE TRIGGER checkout_plan50_handoff_no_update BEFORE UPDATE ON checkout_plan50_handoffs
BEGIN
  SELECT raise(ABORT,'plan50_handoff_immutable');
END;

CREATE TRIGGER checkout_plan50_handoff_no_delete BEFORE DELETE ON checkout_plan50_handoffs
BEGIN
  SELECT raise(ABORT,'plan50_handoff_immutable');
END;

CREATE TRIGGER checkout_plan50_drain_receipt_no_update BEFORE UPDATE ON checkout_plan50_drain_receipts
BEGIN
  SELECT raise(ABORT,'plan50_handoff_immutable');
END;

CREATE TRIGGER checkout_plan50_drain_receipt_no_delete BEFORE DELETE ON checkout_plan50_drain_receipts
BEGIN
  SELECT raise(ABORT,'plan50_handoff_immutable');
END;

CREATE TRIGGER checkout_plan50_handoff_permit_stop BEFORE INSERT ON checkout_plan50_permits
WHEN EXISTS(SELECT 1 FROM checkout_plan50_handoffs h WHERE h.epoch=NEW.epoch)
BEGIN
  SELECT raise(ABORT,'plan50_permits_stopped');
END;

CREATE TRIGGER checkout_plan50_handoff_consume_stop BEFORE UPDATE ON checkout_plan50_permits
WHEN EXISTS(SELECT 1 FROM checkout_plan50_handoffs h WHERE h.epoch=OLD.epoch)
BEGIN
  SELECT raise(ABORT,'plan50_permits_stopped');
END;

CREATE TRIGGER checkout_plan50_handoff_order_stop BEFORE INSERT ON platform_coin_commerce_orders
WHEN NEW.offer_version_ref='offerv_plan_30d_50gb_monthly_v1'
  AND EXISTS(SELECT 1 FROM checkout_plan50_handoffs h JOIN platform_writer_authority a
    ON h.epoch=a.epoch WHERE a.singleton=1 AND a.phase='D1_ACTIVE')
BEGIN
  SELECT raise(ABORT,'plan50_order_intake_stopped');
END;

-- Pending debit/effect evidence is not settled by a receiver-only receipt.
-- Canonical settled orders only; supplemental/ambiguous delivery blocks this pilot gate.
CREATE VIEW checkout_plan50_handoff_unsettled AS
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

CREATE TRIGGER checkout_plan50_handoff_transition_guard BEFORE UPDATE ON platform_writer_authority
WHEN OLD.phase='D1_ACTIVE' AND EXISTS(SELECT 1 FROM checkout_plan50_handoffs WHERE epoch=OLD.epoch)
  AND (NOT EXISTS(SELECT 1 FROM checkout_plan50_handoffs h JOIN checkout_plan50_drain_receipts r
      ON h.epoch=r.epoch AND h.handoff_id=r.handoff_id AND h.receiver_id=r.receiver_id WHERE h.epoch=OLD.epoch)
    OR EXISTS(SELECT 1 FROM checkout_plan50_handoff_unsettled))
BEGIN
  SELECT raise(ABORT,'plan50_drain_required');
END;
