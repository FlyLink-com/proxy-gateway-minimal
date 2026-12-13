// Giftcard batch theme catalog + immutable snapshot (theme system v1,
// 2026-12-13). A batch is created with a themeId (and optionally its
// paired packagingId); the backend -- never the client -- expands the
// selection into the full snapshot (theme / packaging / animation /
// effects / sound, each id + version) and stores it on the batch row
// (migration 0026). The snapshot is immutable from creation and is
// locked at publish (theme_locked_at); list / detail / preview /
// redeem all return the stored snapshot verbatim, so a later catalog
// change can never re-skin an issued batch.
//
// Web contract (flylink-web-portal PR #84, live): preview / redeem
// payloads carry themeId + themeVersion ("v1") + packagingId, flat
// and/or nested under `snapshot`. The snapshot object below keeps
// those three keys at its top level and adds the remaining
// id/version pairs alongside them; unknown keys are ignored by the
// Web resolver.
//
// Pairing is fixed in v1: each theme owns exactly one packaging,
// animation, effects and sound entry. Unknown ids, a packaging that
// belongs to another theme, and disabled catalog entries are all
// rejected at creation (400 giftcard_theme_invalid); omitting both
// ids defaults to tech-future / tech-hologram, and omitting only the
// packaging derives it from the theme.

function entry(id, version = "v1", enabled = true) {
  return Object.freeze({ id, version, enabled });
}

export const GIFTCARD_THEME_CATALOG = Object.freeze({
  "tech-future": Object.freeze({
    theme: entry("tech-future"),
    packaging: entry("tech-hologram"),
    animation: entry("tech-unbox"),
    effects: entry("tech-spark"),
    sound: entry("tech-chime"),
  }),
  "cute-flink": Object.freeze({
    theme: entry("cute-flink"),
    packaging: entry("cute-robot"),
    animation: entry("cute-unbox"),
    effects: entry("cute-spark"),
    sound: entry("cute-chime"),
  }),
  "black-gold": Object.freeze({
    theme: entry("black-gold"),
    packaging: entry("blackgold-box"),
    animation: entry("blackgold-unbox"),
    effects: entry("blackgold-spark"),
    sound: entry("blackgold-chime"),
  }),
});

export const GIFTCARD_DEFAULT_THEME_ID = "tech-future";

const SNAPSHOT_KEYS = [
  "themeId", "themeVersion",
  "packagingId", "packagingVersion",
  "animationId", "animationVersion",
  "effectsId", "effectsVersion",
  "soundId", "soundVersion",
];

function snapshotOf(catalogEntry) {
  return {
    themeId: catalogEntry.theme.id,
    themeVersion: catalogEntry.theme.version,
    packagingId: catalogEntry.packaging.id,
    packagingVersion: catalogEntry.packaging.version,
    animationId: catalogEntry.animation.id,
    animationVersion: catalogEntry.animation.version,
    effectsId: catalogEntry.effects.id,
    effectsVersion: catalogEntry.effects.version,
    soundId: catalogEntry.sound.id,
    soundVersion: catalogEntry.sound.version,
  };
}

export const GIFTCARD_DEFAULT_THEME_SNAPSHOT = Object.freeze(
  snapshotOf(GIFTCARD_THEME_CATALOG[GIFTCARD_DEFAULT_THEME_ID]),
);

// Resolve a create-time selection to the backend-generated snapshot.
// Returns { snapshot } on success or { error } with a stable reason:
// unknown_theme / unknown_packaging / packaging_mismatch /
// theme_disabled / packaging_disabled / invalid_selection.
// `catalog` is injectable so disabled-entry handling is testable
// while every v1 entry is enabled.
export function resolveGiftcardThemeSelection(
  { themeId = undefined, packagingId = undefined } = {},
  catalog = GIFTCARD_THEME_CATALOG,
) {
  if ((themeId !== undefined && typeof themeId !== "string")
      || (packagingId !== undefined && typeof packagingId !== "string")) {
    return { error: "invalid_selection" };
  }
  let resolvedThemeId = themeId;
  if (resolvedThemeId === undefined && packagingId !== undefined) {
    // Packaging alone identifies its theme (Web resolver parity).
    resolvedThemeId = Object.keys(catalog).find(
      (id) => catalog[id].packaging.id === packagingId,
    );
    if (resolvedThemeId === undefined) return { error: "unknown_packaging" };
  }
  resolvedThemeId ??= GIFTCARD_DEFAULT_THEME_ID;
  const catalogEntry = Object.hasOwn(catalog, resolvedThemeId)
    ? catalog[resolvedThemeId] : undefined;
  if (!catalogEntry) return { error: "unknown_theme" };
  if (!catalogEntry.theme.enabled) return { error: "theme_disabled" };
  if (packagingId !== undefined) {
    const known = Object.values(catalog).some(
      (candidate) => candidate.packaging.id === packagingId,
    );
    if (!known) return { error: "unknown_packaging" };
    if (catalogEntry.packaging.id !== packagingId) {
      return { error: "packaging_mismatch" };
    }
  }
  if (!catalogEntry.packaging.enabled) return { error: "packaging_disabled" };
  for (const part of ["animation", "effects", "sound"]) {
    if (!catalogEntry[part].enabled) return { error: `${part}_disabled` };
  }
  return { snapshot: snapshotOf(catalogEntry) };
}

// Parse a stored theme_snapshot_json. Returns the snapshot with
// exactly the v1 keys, or null when the stored value is missing /
// malformed / off-catalog -- callers then fall back to the mirrored
// columns and finally to the default theme, so presentation can
// never fail a read, preview or redeem.
export function parseGiftcardThemeSnapshot(value) {
  let parsed = value;
  if (typeof value === "string") {
    try { parsed = JSON.parse(value); } catch { return null; }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const catalogEntry = Object.hasOwn(GIFTCARD_THEME_CATALOG, parsed.themeId)
    ? GIFTCARD_THEME_CATALOG[parsed.themeId] : undefined;
  if (!catalogEntry) return null;
  const expected = snapshotOf(catalogEntry);
  for (const key of SNAPSHOT_KEYS) {
    if (parsed[key] !== expected[key]) return null;
  }
  return expected;
}

// Snapshot for a batch row: stored JSON first, mirrored columns
// second, default tech theme last (pre-0026 rows read through a
// not-yet-migrated projection, or a corrupt snapshot value).
export function giftcardThemeSnapshotOf(row) {
  const stored = parseGiftcardThemeSnapshot(row?.themeSnapshot ?? row?.theme_snapshot_json);
  if (stored) return stored;
  const fromColumns = parseGiftcardThemeSnapshot({
    themeId: row?.themeId ?? row?.theme_id,
    themeVersion: row?.themeVersion ?? row?.theme_version,
    packagingId: row?.packagingId ?? row?.packaging_id,
    packagingVersion: row?.packagingVersion ?? row?.packaging_version,
    animationId: row?.animationId ?? row?.animation_id,
    animationVersion: row?.animationVersion ?? row?.animation_version,
    effectsId: row?.effectsId ?? row?.effects_id,
    effectsVersion: row?.effectsVersion ?? row?.effects_version,
    soundId: row?.soundId ?? row?.sound_id,
    soundVersion: row?.soundVersion ?? row?.sound_version,
  });
  return fromColumns ?? { ...GIFTCARD_DEFAULT_THEME_SNAPSHOT };
}
