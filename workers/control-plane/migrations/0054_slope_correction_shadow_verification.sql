-- Slope correction shadow verification (2027-01-01, Yi ruling
-- 06:02-06:06 PST, superseding the 01:18 ruling for red days).
--
-- Yi's accounting rules for the correction layer:
--   red    -- not booked, and NOT shadow-booked either. The
--             observation itself is untrustworthy, so any
--             shadow figure would be a fabricated number that
--             later pollutes the gap ledger. Only the day's
--             status event remains (the reconciliation row:
--             date, red verdict inputs, observed value). The
--             code change lands with this migration: red days
--             write correction_extra_bytes = 0 /
--             correction_state = 'none'.
--   yellow -- books strictly by the control law; the band is
--             not a bypass around the algorithm.
--   frozen -- the correction shadow is RECORDED but marked
--             unverified: it must not enter the verified
--             shadow aggregate (the difference report the
--             leveling / gray-rollout decisions read) until
--             reconciliation verifies the day. Verified rows
--             flip to 'verified'; days that can never be
--             verified are written off like red ('void', bytes
--             zeroed by the void helper, row kept).
--
-- This column carries that verification state for rows whose
-- correction_state = 'shadow':
--   'verified'   shadow bytes count in the report aggregate;
--   'unverified' recorded only, excluded from the aggregate;
--   'void'       written off, bytes zeroed, row kept.
-- Existing rows default to 'verified': their shadow bytes have
-- been part of the report since 0051, and restating history is
-- out of scope (Yi: history is report-only, never rewritten by
-- a migration). Only frozen-day correction shadow written
-- after this change starts out 'unverified'.
--
-- Code degrades pre-0054 (column absent -> frozen writes plain
-- verified shadow exactly as before), so the ledger behaves
-- identically on either side of the deploy window until the
-- migration lands; the prescribed order stays
-- bookmark -> migration -> Worker.

ALTER TABLE platform_slope_billing_ledger
  ADD COLUMN correction_verification TEXT NOT NULL DEFAULT 'verified'
    CHECK (correction_verification IN
      ('verified', 'unverified', 'void'));
