-- Slope billing layer split (2027-01-01, Yi ruling: "基础倍率
-- 是不能停的" -- the base layer never stops).
--
-- The billed multiplier decomposes into two layers:
--   base layer       the constant anchor m* = 1.20. Under
--                    enforce it ALWAYS truly bills, in every
--                    multiplier state (green/yellow/red/frozen);
--   correction layer control minus anchor (currently +0.028).
--                    It follows the judgement band: green/yellow
--                    bills for real, red/frozen pauses accrual
--                    and is recorded as shadow only.
-- Until now a red/frozen control row degraded the WHOLE sample
-- to shadow, so a freeze stopped even the base layer. The three
-- columns below let one ledger row carry both layers:
--   base_extra_bytes       extra bytes from the base layer;
--   correction_extra_bytes extra bytes from the correction
--                          layer (would-be when shadowed);
--   correction_state       'enforced' when the correction extra
--                          is inside extra_bytes (really billed),
--                          'shadow' when it was recorded only,
--                          'none' when there is no correction
--                          layer (multiplier at/below anchor).
-- extra_bytes keeps its existing meaning -- the quota-effective
-- extra -- so quota reads (enforcedExtraBytes) and historical
-- rows need no rewrite: pre-0051 rows keep the defaults
-- (0 / 0 / 'none') and are never backfilled or restated. The
-- pre-freeze base bytes that were never billed before this
-- change are NOT backfilled either (Yi ruling: no catch-up, no
-- reversal; the split starts clean from the deploy day).
-- Code degrades pre-0051 (columns absent -> legacy whole-row
-- behaviour, frozen/red degrade to shadow exactly as before),
-- so the LEDGER behaves identically whichever side of the
-- deploy order a sample lands on. Deploy order still matters
-- for copy: the disclosure's frozen wording (base layer in
-- effect) is only true once these columns exist, so the
-- prescribed order stays bookmark -> migration -> Worker.

ALTER TABLE platform_slope_billing_ledger
  ADD COLUMN base_extra_bytes INTEGER NOT NULL DEFAULT 0;

ALTER TABLE platform_slope_billing_ledger
  ADD COLUMN correction_extra_bytes INTEGER NOT NULL DEFAULT 0;

ALTER TABLE platform_slope_billing_ledger
  ADD COLUMN correction_state TEXT NOT NULL DEFAULT 'none'
    CHECK (correction_state IN ('none', 'enforced', 'shadow'));
