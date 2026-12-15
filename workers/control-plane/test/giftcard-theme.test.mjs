// Giftcard theme catalog v1 unit tests: pairing, defaults,
// unknown/disabled rejection, snapshot parsing fallbacks.
import assert from "node:assert/strict";
import test from "node:test";
import {
  GIFTCARD_THEME_CATALOG,
  giftcardThemeSnapshotOf,
  parseGiftcardThemeSnapshot,
  resolveGiftcardThemeSelection,
} from "../src/giftcard-theme.mjs";

test("catalog pairings resolve to full v1 snapshots", () => {
  assert.deepEqual(resolveGiftcardThemeSelection({}).snapshot, {
    themeId: "tech-future", themeVersion: "v1",
    packagingId: "tech-hologram", packagingVersion: "v1",
    animationId: "tech-unbox", animationVersion: "v1",
    effectsId: "tech-spark", effectsVersion: "v1",
    soundId: "tech-chime", soundVersion: "v1",
  });
  assert.equal(
    resolveGiftcardThemeSelection({ themeId: "cute-flink" }).snapshot.packagingId,
    "cute-robot",
  );
  assert.equal(
    resolveGiftcardThemeSelection({ packagingId: "blackgold-box" }).snapshot.themeId,
    "black-gold",
  );
});

test("unknown, mismatched and disabled selections are rejected", () => {
  assert.equal(resolveGiftcardThemeSelection({ themeId: "neon-2099" }).error, "unknown_theme");
  assert.equal(resolveGiftcardThemeSelection({ packagingId: "nope" }).error, "unknown_packaging");
  assert.equal(
    resolveGiftcardThemeSelection({ themeId: "cute-flink", packagingId: "tech-hologram" }).error,
    "packaging_mismatch",
  );
  assert.equal(resolveGiftcardThemeSelection({ themeId: 42 }).error, "invalid_selection");
  for (const themeId of ["__proto__", "constructor", "toString"]) {
    assert.equal(resolveGiftcardThemeSelection({ themeId }).error, "unknown_theme");
  }
  const disabledTheme = {
    ...GIFTCARD_THEME_CATALOG,
    "cute-flink": {
      ...GIFTCARD_THEME_CATALOG["cute-flink"],
      theme: { ...GIFTCARD_THEME_CATALOG["cute-flink"].theme, enabled: false },
    },
  };
  assert.equal(
    resolveGiftcardThemeSelection({ themeId: "cute-flink" }, disabledTheme).error,
    "theme_disabled",
  );
  const disabledPackaging = {
    ...GIFTCARD_THEME_CATALOG,
    "black-gold": {
      ...GIFTCARD_THEME_CATALOG["black-gold"],
      packaging: { ...GIFTCARD_THEME_CATALOG["black-gold"].packaging, enabled: false },
    },
  };
  assert.equal(
    resolveGiftcardThemeSelection({ themeId: "black-gold" }, disabledPackaging).error,
    "packaging_disabled",
  );
});

test("stored snapshot parsing falls back to columns then default", () => {
  const cute = resolveGiftcardThemeSelection({ themeId: "cute-flink" }).snapshot;
  assert.deepEqual(parseGiftcardThemeSnapshot(JSON.stringify(cute)), cute);
  assert.equal(parseGiftcardThemeSnapshot("{}"), null);
  assert.equal(parseGiftcardThemeSnapshot("not json"), null);
  assert.equal(
    parseGiftcardThemeSnapshot({ ...cute, packagingId: "blackgold-box" }),
    null,
  );
  assert.deepEqual(giftcardThemeSnapshotOf({ theme_snapshot_json: "junk" }).themeId, "tech-future");
  assert.deepEqual(giftcardThemeSnapshotOf(null).packagingId, "tech-hologram");
});
