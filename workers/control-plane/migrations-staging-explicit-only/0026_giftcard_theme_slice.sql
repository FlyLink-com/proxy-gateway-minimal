-- Admin giftcard theme system v1 (2026-12-13): batch theme /
-- packaging / animation / effects / sound selection + immutable
-- backend-generated snapshot.
--
-- Journal state at authoring: migrations/ ends at 0022 (giftcard
-- audience/preview, already applied to production); 0023/0024/0025
-- live in this explicit-only directory (0024/0025 applied to
-- production by their own gates). 0026 therefore lands here too,
-- following the 0024/0025 explicit-only precedent: merging this
-- file applies nothing anywhere; casting it to production D1 and
-- gray-deploying the Worker that reads the new columns are separate
-- gated steps, migration first (the old Worker keeps working on the
-- widened table because every new column carries the tech-future v1
-- default; the new Worker must not serve before this file lands).
--
-- Shape: platform_giftcards gains theme_id/theme_version,
-- packaging_id/packaging_version, animation_id/animation_version,
-- effects_id/effects_version, sound_id/sound_version (mirrored
-- columns, per-column CHECK enums), theme_snapshot_json (the
-- backend-generated snapshot, json_valid) and theme_locked_at
-- (NULL while draft; stamped with published_at at publish, the
-- publish lock). Existing batches backfill to the default
-- tech-future/tech-hologram v1 snapshot -- exactly what the Web
-- claim page already renders for a batch without a snapshot -- and
-- already-published batches backfill theme_locked_at=published_at.
--
-- Enforcement beyond the application layer:
--   * BEFORE INSERT guard: the five id/version pairs must be one of
--     the three catalog pairings and theme_snapshot_json must agree
--     with the mirrored columns field for field, so no writer can
--     store a mismatched or client-forged snapshot.
--   * The 0022 immutable guard is recreated with every theme column
--     and the snapshot added, plus theme_locked_at may move only
--     NULL -> published_at (the publish stamp / this backfill) and
--     never change afterwards.
-- ALTER TABLE ADD COLUMN has no IF NOT EXISTS: each database takes
-- this file exactly once (0023/0024 precedent). Trigger bodies keep
-- their semicolons off line ends so the test harness statement
-- splitter (helpers.mjs) stays exact.

ALTER TABLE platform_giftcards ADD COLUMN theme_id TEXT NOT NULL
  DEFAULT 'tech-future'
  CHECK (theme_id IN ('tech-future', 'cute-flink', 'black-gold'));

ALTER TABLE platform_giftcards ADD COLUMN theme_version TEXT NOT NULL
  DEFAULT 'v1' CHECK (theme_version = 'v1');

ALTER TABLE platform_giftcards ADD COLUMN packaging_id TEXT NOT NULL
  DEFAULT 'tech-hologram'
  CHECK (packaging_id IN ('tech-hologram', 'cute-robot', 'blackgold-box'));

ALTER TABLE platform_giftcards ADD COLUMN packaging_version TEXT NOT NULL
  DEFAULT 'v1' CHECK (packaging_version = 'v1');

ALTER TABLE platform_giftcards ADD COLUMN animation_id TEXT NOT NULL
  DEFAULT 'tech-unbox'
  CHECK (animation_id IN ('tech-unbox', 'cute-unbox', 'blackgold-unbox'));

ALTER TABLE platform_giftcards ADD COLUMN animation_version TEXT NOT NULL
  DEFAULT 'v1' CHECK (animation_version = 'v1');

ALTER TABLE platform_giftcards ADD COLUMN effects_id TEXT NOT NULL
  DEFAULT 'tech-spark'
  CHECK (effects_id IN ('tech-spark', 'cute-spark', 'blackgold-spark'));

ALTER TABLE platform_giftcards ADD COLUMN effects_version TEXT NOT NULL
  DEFAULT 'v1' CHECK (effects_version = 'v1');

ALTER TABLE platform_giftcards ADD COLUMN sound_id TEXT NOT NULL
  DEFAULT 'tech-chime'
  CHECK (sound_id IN ('tech-chime', 'cute-chime', 'blackgold-chime'));

ALTER TABLE platform_giftcards ADD COLUMN sound_version TEXT NOT NULL
  DEFAULT 'v1' CHECK (sound_version = 'v1');

ALTER TABLE platform_giftcards ADD COLUMN theme_snapshot_json TEXT NOT NULL
  DEFAULT '{"themeId":"tech-future","themeVersion":"v1","packagingId":"tech-hologram","packagingVersion":"v1","animationId":"tech-unbox","animationVersion":"v1","effectsId":"tech-spark","effectsVersion":"v1","soundId":"tech-chime","soundVersion":"v1"}'
  CHECK (json_valid(theme_snapshot_json));

ALTER TABLE platform_giftcards ADD COLUMN theme_locked_at TEXT;

UPDATE platform_giftcards
   SET theme_locked_at = published_at
 WHERE published_at IS NOT NULL;

CREATE TRIGGER platform_giftcards_theme_insert_guard
BEFORE INSERT ON platform_giftcards
BEGIN SELECT CASE WHEN NOT ((
  (
    (NEW.theme_id = 'tech-future' AND NEW.packaging_id = 'tech-hologram'
      AND NEW.animation_id = 'tech-unbox' AND NEW.effects_id = 'tech-spark'
      AND NEW.sound_id = 'tech-chime')
    OR (NEW.theme_id = 'cute-flink' AND NEW.packaging_id = 'cute-robot'
      AND NEW.animation_id = 'cute-unbox' AND NEW.effects_id = 'cute-spark'
      AND NEW.sound_id = 'cute-chime')
    OR (NEW.theme_id = 'black-gold' AND NEW.packaging_id = 'blackgold-box'
      AND NEW.animation_id = 'blackgold-unbox'
      AND NEW.effects_id = 'blackgold-spark'
      AND NEW.sound_id = 'blackgold-chime')
  )
  AND NEW.theme_version = 'v1' AND NEW.packaging_version = 'v1'
  AND NEW.animation_version = 'v1' AND NEW.effects_version = 'v1'
  AND NEW.sound_version = 'v1'
  AND json_extract(NEW.theme_snapshot_json, '$.themeId') = NEW.theme_id
  AND json_extract(NEW.theme_snapshot_json, '$.themeVersion') = NEW.theme_version
  AND json_extract(NEW.theme_snapshot_json, '$.packagingId') = NEW.packaging_id
  AND json_extract(NEW.theme_snapshot_json, '$.packagingVersion') = NEW.packaging_version
  AND json_extract(NEW.theme_snapshot_json, '$.animationId') = NEW.animation_id
  AND json_extract(NEW.theme_snapshot_json, '$.animationVersion') = NEW.animation_version
  AND json_extract(NEW.theme_snapshot_json, '$.effectsId') = NEW.effects_id
  AND json_extract(NEW.theme_snapshot_json, '$.effectsVersion') = NEW.effects_version
  AND json_extract(NEW.theme_snapshot_json, '$.soundId') = NEW.sound_id
  AND json_extract(NEW.theme_snapshot_json, '$.soundVersion') = NEW.sound_version
) IS 1) THEN RAISE(ABORT, 'giftcard_theme_snapshot_denied') END; END;

DROP TRIGGER platform_giftcards_immutable_guard;

CREATE TRIGGER platform_giftcards_immutable_guard
BEFORE UPDATE ON platform_giftcards
BEGIN SELECT CASE WHEN (
  NEW.giftcard_ref <> OLD.giftcard_ref OR NEW.kind <> OLD.kind
  OR NEW.audience <> OLD.audience OR NEW.node_id IS NOT OLD.node_id
  OR NEW.spec_json <> OLD.spec_json OR NEW.total_codes <> OLD.total_codes
  OR NEW.max_claims_per_account <> OLD.max_claims_per_account
  OR NEW.claim_start_at <> OLD.claim_start_at
  OR NEW.claim_end_at <> OLD.claim_end_at
  OR NEW.created_by_ref <> OLD.created_by_ref
  OR NEW.created_at <> OLD.created_at
  OR NEW.theme_id <> OLD.theme_id OR NEW.theme_version <> OLD.theme_version
  OR NEW.packaging_id <> OLD.packaging_id
  OR NEW.packaging_version <> OLD.packaging_version
  OR NEW.animation_id <> OLD.animation_id
  OR NEW.animation_version <> OLD.animation_version
  OR NEW.effects_id <> OLD.effects_id
  OR NEW.effects_version <> OLD.effects_version
  OR NEW.sound_id <> OLD.sound_id OR NEW.sound_version <> OLD.sound_version
  OR NEW.theme_snapshot_json <> OLD.theme_snapshot_json
  OR (OLD.theme_locked_at IS NOT NULL
      AND NEW.theme_locked_at IS NOT OLD.theme_locked_at)
  OR (OLD.theme_locked_at IS NULL AND NEW.theme_locked_at IS NOT NULL
      AND NEW.theme_locked_at IS NOT NEW.published_at)
) THEN RAISE(ABORT, 'giftcard_immutable_field_denied') END; END;
