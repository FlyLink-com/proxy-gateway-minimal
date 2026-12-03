-- T6 single-use return transfer (PR-7, G-6 option 2; H1 §3 + gap-fill §3.3).
-- Permits the RECOVERY -> BWH_ACTIVE authority flip that migration 0005
-- deliberately left out. 0005 itself is NOT edited: its SQL body is pinned
-- byte-equal to the frozen Staging v1 record
-- (workers/control-plane/staging-sql/authority-guard-v1.sql, preserved by
-- workers/control-plane/test/staging-authority-ddl.test.mjs), and the
-- Staging README requires that v1 record stay frozen. This additive
-- migration (same convention as 0006) only replaces the transition guard
-- trigger with the same body plus the one T6 disjunct; every other
-- transition, the epoch +1 rule, the authority/phase CHECKs and the gate
-- triggers are unchanged.
-- The trigger permits the SHAPE of the flip only. The §3 gates (Yi
-- written approval, original rejection receipt, difference explanation
-- list, D1 disposition flip-to-bwh, credential manifest disposition)
-- are enforced in the BWH coordinator + authority guard, never by this
-- trigger. Applying this migration to any live D1 is a separately
-- approved step, not part of the code PR (same standing as 0006).
-- D1-side disposition (C-5, decided): at T6 execution the D1 authority
-- row flips to BWH/BWH_ACTIVE/epoch+1, mirroring the BWH row. The
-- trigger enforces epoch +1 per flip and has no RECOVERY -> FROZEN
-- transition, so leaving the D1 row at RECOVERY would strand the next
-- round's T1/T2 flips.
DROP TRIGGER IF EXISTS platform_writer_authority_transition_guard;
CREATE TRIGGER platform_writer_authority_transition_guard
BEFORE UPDATE ON platform_writer_authority
BEGIN
  SELECT CASE WHEN (
    NEW.singleton <> 1 OR NEW.epoch <> OLD.epoch + 1 OR
    NOT (
      (OLD.phase = 'BWH_ACTIVE' AND NEW.phase = 'FROZEN' AND NEW.authority = 'BWH') OR
      (OLD.phase = 'FROZEN' AND NEW.phase = 'BWH_ACTIVE' AND NEW.authority = 'BWH') OR
      (OLD.phase = 'FROZEN' AND NEW.phase = 'D1_ACTIVE' AND NEW.authority = 'D1') OR
      (OLD.phase = 'D1_ACTIVE' AND NEW.phase = 'RECOVERY' AND NEW.authority = 'D1') OR
      (OLD.phase = 'RECOVERY' AND NEW.phase = 'D1_ACTIVE' AND NEW.authority = 'D1') OR
      (OLD.phase = 'RECOVERY' AND NEW.phase = 'BWH_ACTIVE' AND NEW.authority = 'BWH')
    )
  ) THEN RAISE(ABORT, 'writer_authority_transition_denied') END; END;
