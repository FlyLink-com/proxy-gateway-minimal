import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import test from "node:test";
import { createSqliteAdsConsentStore } from "../services/platform/ads-consent-store.mjs";
import {
  adsBindingEnabled,
  adsFenceDiscardCount,
  enqueueAdsConversion,
  getAdsClickBinding,
  getAdsClickClaim,
  getAdsConversionOutboxRow,
  materializeAdsClickBinding,
  recordAdsClickClaim,
  safeCaptureAdsClickForOrder,
  safeEnqueueAdsConversion,
  safeMaterializeAdsClickForOrder
} from "../services/platform/ads-conversion-store.mjs";
import {
  ensureWriterAuthority,
  transitionWriterAuthority
} from "../services/platform/single-writer-authority.mjs";

// N-2 (FL-005) phase fence regression: H3 N2-1..N2-10.
// Assertions only look at row counts, table sets and return values; they
// never read business cell contents (no click values leave the tables).

const NOW = Date.parse("2026-10-31T00:00:00.000Z");
const ENABLED = { ADS_CLICK_BINDING_ENABLED: "true" };
const DISABLED = {};
const ADS_TABLES = [
  "platform_ads_click_bindings",
  "platform_ads_click_claims",
  "platform_ads_conversion_outbox"
];

function validClick(overrides = {}) {
  return {
    type: "gclid",
    value: "EAIaIQobChMI-test_click.001",
    clickAt: new Date(NOW - 60_000).toISOString(),
    consent: { adUserData: true, adPersonalization: false },
    ...overrides
  };
}

function withDb(fn) {
  const db = new Database(":memory:");
  try {
    // The production BWH database always carries the writer authority
    // record; install it (BWH_ACTIVE, epoch 1) so the fence can read it.
    ensureWriterAuthority(db);
    return fn(db);
  } finally {
    db.close();
  }
}

// Walk the legal phase path BWH_ACTIVE -> FROZEN -> D1_ACTIVE ->
// RECOVERY, one epoch step at a time.
function setPhase(db, phase) {
  const path = { FROZEN: ["FROZEN"], D1_ACTIVE: ["FROZEN", "D1_ACTIVE"], RECOVERY: ["FROZEN", "D1_ACTIVE", "RECOVERY"] }[phase];
  assert.ok(path, `unknown phase ${phase}`);
  let epoch = 1;
  for (const to of path) {
    transitionWriterAuthority(db, { to, expectedEpoch: epoch });
    epoch += 1;
  }
}

function tableNames(db) {
  return db.prepare(`
    select name from sqlite_master where type = 'table' order by name
  `).all().map((row) => row.name);
}

function adsTablesPresent(db) {
  return tableNames(db).filter((name) => ADS_TABLES.includes(name));
}

function adsRowCounts(db) {
  const counts = {};
  for (const table of ADS_TABLES) {
    counts[table] = tableNames(db).includes(table)
      ? db.prepare(`select count(*) from ${table}`).pluck().get()
      : 0;
  }
  counts.consentClaims = tableNames(db).includes("platform_ads_click_consent_claims")
    ? db.prepare("select count(*) from platform_ads_click_consent_claims").pluck().get()
    : 0;
  return counts;
}

function grantDefaultConsent(db) {
  const consent = createSqliteAdsConsentStore({
    database: db,
    env: ENABLED,
    nowFn: () => NOW
  });
  consent.recordConsent({ accountRef: "account_ads_001", adUserData: true });
  consent.close();
}

function captureInput(orderRef, overrides = {}) {
  return {
    orderRef,
    accountRef: "account_ads_001",
    model: "legacy",
    adsClick: validClick(),
    ...overrides
  };
}

test("N2-1: FROZEN safeCapture returns null, writes nothing, creates no ads tables", () => {
  withDb((db) => {
    grantDefaultConsent(db);
    setPhase(db, "FROZEN");
    const before = adsFenceDiscardCount();
    const result = safeCaptureAdsClickForOrder(db, captureInput("order_n2_001"), { env: ENABLED, now: NOW });
    assert.equal(result, null);
    assert.deepEqual(adsTablesPresent(db), []);
    assert.deepEqual(adsRowCounts(db), {
      platform_ads_click_bindings: 0,
      platform_ads_click_claims: 0,
      platform_ads_conversion_outbox: 0,
      consentClaims: 0
    });
    assert.equal(adsFenceDiscardCount(), before + 1);
  });
});

test("N2-2: FROZEN safeMaterialize returns null and does not run the DELETE branch", () => {
  withDb((db) => {
    grantDefaultConsent(db);
    const binding = safeCaptureAdsClickForOrder(db, captureInput("order_n2_002"), { env: ENABLED, now: NOW });
    assert.equal(binding.clickType, "gclid");
    setPhase(db, "FROZEN");
    const result = safeMaterializeAdsClickForOrder(db, { orderRef: "order_n2_002" }, { env: ENABLED, now: NOW });
    assert.equal(result, null);
    // The stored binding survives: the frozen call neither materializes
    // nor deletes it.
    assert.equal(getAdsClickBinding(db, "order_n2_002").clickType, "gclid");
    assert.equal(getAdsClickClaim(db, "order_n2_002").claimState, "click");
  });
});

test("N2-3: FROZEN safeEnqueue returns null, writes no outbox row, keeps the binding", () => {
  withDb((db) => {
    grantDefaultConsent(db);
    const binding = safeCaptureAdsClickForOrder(db, captureInput("order_n2_003"), { env: ENABLED, now: NOW });
    assert.equal(binding.clickType, "gclid");
    setPhase(db, "FROZEN");
    const result = safeEnqueueAdsConversion(db, {
      orderRef: "order_n2_003",
      model: "legacy",
      valueUnits: 20,
      terminalAt: NOW
    }, { env: ENABLED, now: NOW });
    assert.equal(result, null);
    assert.equal(getAdsConversionOutboxRow(db, "order_n2_003"), null);
    assert.equal(adsRowCounts(db).platform_ads_conversion_outbox, 0);
    assert.equal(getAdsClickBinding(db, "order_n2_003").clickType, "gclid");
  });
});

for (const phase of ["D1_ACTIVE", "RECOVERY"]) {
  test(`N2-4: ${phase} discards all three safe wrappers with no ads tables created`, () => {
    withDb((db) => {
      grantDefaultConsent(db);
      setPhase(db, phase);
      assert.equal(safeCaptureAdsClickForOrder(db, captureInput("order_n2_004"), { env: ENABLED, now: NOW }), null);
      assert.equal(safeMaterializeAdsClickForOrder(db, { orderRef: "order_n2_004" }, { env: ENABLED, now: NOW }), null);
      assert.equal(safeEnqueueAdsConversion(db, {
        orderRef: "order_n2_004",
        model: "legacy",
        valueUnits: 20,
        terminalAt: NOW
      }, { env: ENABLED, now: NOW }), null);
      assert.deepEqual(adsTablesPresent(db), []);
      assert.deepEqual(adsRowCounts(db), {
        platform_ads_click_bindings: 0,
        platform_ads_click_claims: 0,
        platform_ads_conversion_outbox: 0,
        consentClaims: 0
      });
    });
  });
}

test("N2-5: BWH_ACTIVE claim + binding + outbox behave as before the fence", () => {
  withDb((db) => {
    grantDefaultConsent(db);
    const binding = safeCaptureAdsClickForOrder(db, captureInput("order_n2_005"), { env: ENABLED, now: NOW });
    assert.equal(binding.clickType, "gclid");
    assert.equal(binding.clickValue, "EAIaIQobChMI-test_click.001");
    const replayed = safeMaterializeAdsClickForOrder(db, { orderRef: "order_n2_005" }, { env: ENABLED, now: NOW });
    assert.equal(replayed.clickValue, "EAIaIQobChMI-test_click.001");
    const row = safeEnqueueAdsConversion(db, {
      orderRef: "order_n2_005",
      model: "legacy",
      valueUnits: 20,
      terminalAt: NOW
    }, { env: ENABLED, now: NOW });
    assert.equal(row.status, "pending");
    assert.equal(row.skipReason, null);
    assert.equal(row.valueUnits, 20);
    assert.deepEqual(adsRowCounts(db), {
      platform_ads_click_bindings: 1,
      platform_ads_click_claims: 1,
      platform_ads_conversion_outbox: 1,
      consentClaims: 1
    });
  });
});

test("N2-6: master switch off under FROZEN still returns null with zero writes", () => {
  withDb((db) => {
    grantDefaultConsent(db);
    setPhase(db, "FROZEN");
    assert.equal(adsBindingEnabled(DISABLED), false);
    assert.equal(safeCaptureAdsClickForOrder(db, captureInput("order_n2_006"), { env: DISABLED, now: NOW }), null);
    assert.equal(safeMaterializeAdsClickForOrder(db, { orderRef: "order_n2_006" }, { env: DISABLED, now: NOW }), null);
    assert.equal(safeEnqueueAdsConversion(db, {
      orderRef: "order_n2_006",
      model: "legacy",
      valueUnits: 20,
      terminalAt: NOW
    }, { env: DISABLED, now: NOW }), null);
    assert.deepEqual(adsTablesPresent(db), []);
  });
});

test("N2-7: freeze landing between purchase commit and the measurement step discards only the measurement", () => {
  withDb((db) => {
    grantDefaultConsent(db);
    // Purchase committed and claim recorded while BWH_ACTIVE.
    const binding = safeCaptureAdsClickForOrder(db, captureInput("order_n2_007"), { env: ENABLED, now: NOW });
    assert.equal(binding.clickType, "gclid");
    const tablesBefore = adsTablesPresent(db);
    const countsBefore = adsRowCounts(db);
    // Freeze lands after the purchase commit, before the terminal step.
    setPhase(db, "FROZEN");
    const result = safeEnqueueAdsConversion(db, {
      orderRef: "order_n2_007",
      model: "legacy",
      valueUnits: 20,
      terminalAt: NOW
    }, { env: ENABLED, now: NOW });
    assert.equal(result, null);
    // The committed claim and binding are untouched; the terminal
    // measurement is discarded, so no outbox row appears.
    assert.deepEqual(adsTablesPresent(db), tablesBefore);
    assert.deepEqual(adsRowCounts(db), countsBefore);
    assert.equal(getAdsClickClaim(db, "order_n2_007").claimState, "click");
    assert.equal(getAdsConversionOutboxRow(db, "order_n2_007"), null);
  });
});

for (const [name, run] of Object.entries({
  capture: safeCaptureAdsClickForOrder,
  materialize: safeMaterializeAdsClickForOrder,
  enqueue: safeEnqueueAdsConversion
})) {
  test(`N2: ${name} writes nothing when a concurrent freeze commits first`, () => {
    const directory = mkdtempSync(join(tmpdir(), "flylink-n2-fence-"));
    const filename = join(directory, "fixture.sqlite");
    try {
      const ads = new Database(filename);
      const coordinator = new Database(filename);
      try {
        ensureWriterAuthority(ads);
        const tablesBefore = tableNames(ads);
        const countsBefore = adsRowCounts(ads);
        const exec = ads.exec.bind(ads);
        const transaction = ads.transaction.bind(ads);
        let freeze;
        const freezeBeforeWrite = () => {
          freeze ??= transitionWriterAuthority(coordinator, { to: "FROZEN", expectedEpoch: 1 });
        };
        // Run the coordinator on another connection after the caller's early
        // phase check, before either a bare DDL call or a writer transaction.
        ads.exec = (sql) => {
          freezeBeforeWrite();
          return exec(sql);
        };
        ads.transaction = (write) => {
          freezeBeforeWrite();
          return transaction(write);
        };

        const result = run(ads, captureInput("order_n2_race", { valueUnits: 20, terminalAt: NOW }), {
          env: ENABLED,
          now: NOW
        });

        assert.equal(freeze?.phase, "FROZEN");
        assert.equal(result, null);
        assert.deepEqual(tableNames(ads), tablesBefore);
        assert.deepEqual(adsRowCounts(ads), countsBefore);
      } finally {
        coordinator.close();
        ads.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test("N2-8: direct calls bypassing the wrappers are fenced at the same gate (FROZEN)", () => {
  withDb((db) => {
    grantDefaultConsent(db);
    setPhase(db, "FROZEN");
    assert.equal(recordAdsClickClaim(db, captureInput("order_n2_008"), { env: ENABLED, now: NOW }), null);
    assert.equal(materializeAdsClickBinding(db, { orderRef: "order_n2_008" }, { env: ENABLED, now: NOW }), null);
    assert.equal(enqueueAdsConversion(db, {
      orderRef: "order_n2_008",
      model: "legacy",
      valueUnits: 20,
      terminalAt: NOW
    }, { env: ENABLED, now: NOW }), null);
    assert.deepEqual(adsTablesPresent(db), []);
    assert.deepEqual(adsRowCounts(db), {
      platform_ads_click_bindings: 0,
      platform_ads_click_claims: 0,
      platform_ads_conversion_outbox: 0,
      consentClaims: 0
    });
  });
});

test("N2-8b: direct calls are fenced even when a claim already exists (FROZEN)", () => {
  withDb((db) => {
    grantDefaultConsent(db);
    const binding = safeCaptureAdsClickForOrder(db, captureInput("order_n2_008b"), { env: ENABLED, now: NOW });
    assert.equal(binding.clickType, "gclid");
    setPhase(db, "FROZEN");
    assert.equal(materializeAdsClickBinding(db, { orderRef: "order_n2_008b" }, { env: ENABLED, now: NOW }), null);
    assert.equal(enqueueAdsConversion(db, {
      orderRef: "order_n2_008b",
      model: "legacy",
      valueUnits: 20,
      terminalAt: NOW
    }, { env: ENABLED, now: NOW }), null);
    // Seeded rows survive untouched; no outbox row appears.
    assert.equal(getAdsClickBinding(db, "order_n2_008b").clickType, "gclid");
    assert.equal(getAdsConversionOutboxRow(db, "order_n2_008b"), null);
  });
});

test("N2-9: discards are observable as a memory-only count, never as click values", () => {
  withDb((db) => {
    grantDefaultConsent(db);
    const before = adsFenceDiscardCount();
    const binding = safeCaptureAdsClickForOrder(db, captureInput("order_n2_009"), { env: ENABLED, now: NOW });
    assert.equal(binding.clickType, "gclid");
    // An admitted BWH_ACTIVE write does not count as a discard.
    assert.equal(adsFenceDiscardCount(), before);
    setPhase(db, "FROZEN");
    assert.equal(safeCaptureAdsClickForOrder(db, captureInput("order_n2_009b"), { env: ENABLED, now: NOW }), null);
    assert.equal(adsFenceDiscardCount(), before + 1);
    // The counter is a plain number: no click value is exposed through it.
    assert.equal(typeof adsFenceDiscardCount(), "number");
    assert.equal(String(adsFenceDiscardCount()).includes("EAIaIQobChMI-test_click.001"), false);
  });
});

test("N2-extra: a missing authority record fails closed (legacy database, no authority installed)", () => {
  const db = new Database(":memory:");
  try {
    assert.equal(safeCaptureAdsClickForOrder(db, captureInput("order_n2_010"), { env: ENABLED, now: NOW }), null);
    assert.equal(recordAdsClickClaim(db, captureInput("order_n2_010"), { env: ENABLED, now: NOW }), null);
    assert.deepEqual(adsTablesPresent(db), []);
  } finally {
    db.close();
  }
});
