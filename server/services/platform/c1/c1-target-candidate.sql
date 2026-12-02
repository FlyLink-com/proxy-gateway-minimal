-- C1 OFFLINE CANDIDATE ONLY. Do not apply to any live DB.
-- Caller must authenticate the canonical source receipt before insertion.
CREATE TABLE c1_target_event (
  intent TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('prepare','activate','abort')),
  basis TEXT NOT NULL,
  proof TEXT NOT NULL UNIQUE CHECK(length(proof)=64),
  source_proof TEXT NOT NULL CHECK(length(source_proof)=64),
  prior_epoch INTEGER NOT NULL,
  next_epoch INTEGER NOT NULL,
  PRIMARY KEY (intent, kind)
);
CREATE TRIGGER c1_event_no_replace BEFORE INSERT ON c1_target_event WHEN EXISTS (
  SELECT 1 FROM c1_target_event WHERE (intent=NEW.intent AND kind=NEW.kind) OR proof=NEW.proof
) BEGIN
  SELECT RAISE(ABORT, 'c1_event_immutable');
END;
CREATE TRIGGER c1_event_immutable_update BEFORE UPDATE ON c1_target_event BEGIN
  SELECT RAISE(ABORT, 'c1_event_immutable');
END;
CREATE TRIGGER c1_event_immutable_delete BEFORE DELETE ON c1_target_event BEGIN
  SELECT RAISE(ABORT, 'c1_event_immutable');
END;
DROP TRIGGER platform_writer_authority_transition_guard;
CREATE TRIGGER platform_writer_authority_transition_guard
BEFORE UPDATE ON platform_writer_authority
BEGIN
  SELECT CASE WHEN NEW.singleton <> OLD.singleton OR NOT (
    (NEW.epoch = OLD.epoch + 1 AND NEW.authority = 'D1' AND (
      (OLD.phase = 'D1_ACTIVE' AND NEW.phase = 'RECOVERY') OR
      (OLD.phase = 'RECOVERY' AND NEW.phase = 'D1_ACTIVE')
    )) OR EXISTS (
      SELECT 1 FROM c1_target_event e
       WHERE e.prior_epoch = OLD.epoch AND e.next_epoch = NEW.epoch AND (
        (e.kind='prepare' AND OLD.phase='BWH_ACTIVE' AND NEW.phase='FROZEN'
          AND NEW.authority='BWH' AND NEW.epoch > OLD.epoch) OR
        (e.kind='activate' AND OLD.phase='FROZEN' AND NEW.phase='D1_ACTIVE'
          AND NEW.authority='D1' AND NEW.epoch=OLD.epoch+1) OR
        (e.kind='abort' AND OLD.phase='FROZEN' AND NEW.phase='BWH_ACTIVE'
          AND NEW.authority='BWH' AND NEW.epoch=OLD.epoch+1)
      )
    )
  ) THEN RAISE(ABORT, 'writer_authority_transition_denied') END;
END;
CREATE TRIGGER c1_apply_event AFTER INSERT ON c1_target_event BEGIN
  SELECT CASE WHEN NEW.kind='prepare' AND NOT EXISTS (
    SELECT 1 FROM platform_writer_gate WHERE singleton=1 AND accepted_epoch=0
  ) THEN RAISE(ABORT,'c1_target_not_pristine') END;
  SELECT CASE WHEN NEW.kind<>'prepare' AND (
    NOT EXISTS (SELECT 1 FROM c1_target_event p WHERE p.intent=NEW.intent
      AND p.kind='prepare' AND p.next_epoch=NEW.prior_epoch AND p.basis=NEW.basis)
    OR EXISTS (SELECT 1 FROM c1_target_event p WHERE p.intent=NEW.intent
      AND p.kind IN ('activate','abort') AND p.kind<>NEW.kind)
  ) THEN RAISE(ABORT,'c1_intent_mismatch') END;
  UPDATE platform_writer_authority
  SET authority=CASE NEW.kind WHEN 'activate' THEN 'D1' ELSE 'BWH' END,
      phase=CASE NEW.kind WHEN 'prepare' THEN 'FROZEN' WHEN 'activate' THEN 'D1_ACTIVE' ELSE 'BWH_ACTIVE' END,
      epoch=NEW.next_epoch, changed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE singleton=1 AND epoch=NEW.prior_epoch;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'c1_target_state_changed') END;
END;
