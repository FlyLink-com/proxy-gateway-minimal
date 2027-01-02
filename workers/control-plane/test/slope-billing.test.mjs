// Slope billing (斜率入账): shadow-first ledger, gray enforce
// allowlist, rollback by mode=off / reversal rows. Raw samples
// and rollups must never be inflated.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { Miniflare } from "miniflare";
import { splitMigrationStatements } from "./helpers.mjs";
import {
  computeSlopeBilling, computeSlopeBillingSplit,
  resolveSlopeBillingConfig,
  reverseSlopeBillingRows, slopeBillingDisclosure,
  slopeBillingReport, slopeControlCorrectionPaused,
  slopeEnforceApplies,
  resetSlopeLedgerTableCache,
} from "../src/slope-billing.mjs";
import {
  recordDeltaUsageIsolated, pruneUsageSamplesIsolated,
} from "../src/commerce/subscription-metering-isolated.mjs";
import { handleAdminSlopeBilling }
  from "../src/admin-slope-billing-routes.mjs";

globalThis.crypto ??= webcrypto;
const CHANNEL = "channel-vultr-jp-01-hy2";
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
const beijingDay = (ms) =>
  new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);

test("config defaults off, invalid mode fails closed", () => {
  assert.equal(resolveSlopeBillingConfig({}).mode, "off");
  assert.equal(resolveSlopeBillingConfig(
    { SLOPE_BILLING_MODE: "ENFORCE " }).mode, "enforce");
  assert.equal(resolveSlopeBillingConfig(
    { SLOPE_BILLING_MODE: "on" }).mode, "off");
  const cfg = resolveSlopeBillingConfig({
    SLOPE_BILLING_MODE: "enforce",
    SLOPE_BILLING_ALLOWLIST: "acct-a, acct-b",
  });
  assert.equal(slopeEnforceApplies(cfg, "acct-a"), true);
  assert.equal(slopeEnforceApplies(cfg, "acct-c"), false);
  // Empty allowlist enforces nobody; "*" is explicit.
  assert.equal(slopeEnforceApplies(
    resolveSlopeBillingConfig({ SLOPE_BILLING_MODE: "enforce" }),
    "acct-a"), false);
  assert.equal(slopeEnforceApplies(resolveSlopeBillingConfig({
    SLOPE_BILLING_MODE: "enforce", SLOPE_BILLING_ALLOWLIST: "*",
  }), "anyone"), true);
});

test("compute: per-direction rounding, garbage rejected", () => {
  const r = computeSlopeBilling({
    rawUploadBytes: 100, rawDownloadBytes: 200, multiplier: 1.233,
  });
  assert.equal(r.billedTotalBytes, 123 + 247);
  assert.equal(r.extraBytes, 70);
  assert.equal(computeSlopeBilling({
    rawUploadBytes: 1, rawDownloadBytes: 1, multiplier: 2,
  }), null);
  assert.equal(computeSlopeBilling({
    rawUploadBytes: 1, rawDownloadBytes: 1, multiplier: NaN,
  }), null);
  // Quantized to 3 decimals before billing = disclosed value.
  const q = computeSlopeBilling({
    rawUploadBytes: 1000, rawDownloadBytes: 0, multiplier: 1.23349,
  });
  assert.equal(q.multiplier, 1.233);
  assert.equal(q.billedTotalBytes, 1233);
});

test("disclosure: shadow says not in effect, enforce says counts", () => {
  const shadow = slopeBillingDisclosure({
    config: resolveSlopeBillingConfig({ SLOPE_BILLING_MODE: "shadow" }),
    multiplier: 1.233, accountId: "acct-a",
  });
  assert.equal(shadow.billing_multiplier_applies, false);
  assert.match(shadow.billing_multiplier_label_zh, /未生效/);
  assert.match(shadow.billing_multiplier_notice_zh, /1:1/);
  const enforce = slopeBillingDisclosure({
    config: resolveSlopeBillingConfig({
      SLOPE_BILLING_MODE: "enforce",
      SLOPE_BILLING_ALLOWLIST: "acct-a",
    }),
    multiplier: 1.233, accountId: "acct-a",
  });
  assert.equal(enforce.billing_multiplier_applies, true);
  assert.match(enforce.billing_multiplier_notice_zh, /1 GB 计 1\.233 GB/);
  assert.equal(enforce.billing_multiplier, 1.233);
  assert.match(enforce.billing_multiplier_notice_zh, /不追溯/);
  // Frozen/red/stale control: disclosure must not claim applies.
  const frozen = slopeBillingDisclosure({
    config: resolveSlopeBillingConfig({
      SLOPE_BILLING_MODE: "enforce",
      SLOPE_BILLING_ALLOWLIST: "acct-a",
    }),
    multiplier: 1.233, multiplierEnforceable: false,
    accountId: "acct-a",
  });
  assert.equal(frozen.billing_multiplier_applies, false);
  assert.match(frozen.billing_multiplier_label_zh, /未生效/);
});

async function applyMigration(db, name) {
  const sql = await readFile(
    new URL("../migrations/" + name, import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((s) => db.prepare(s)));
}

async function fixture(t, { ledger = true, split = true, control = true,
  controlStatus = "yellow", controlAgeDays = 1 } = {}) {
  resetSlopeLedgerTableCache();
  const mf = new Miniflare({
    host: "127.0.0.1", modules: true, script: "export default {}",
    d1Databases: { DB: "slope-billing" }, d1Persist: false,
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  const now = Date.now();
  const validFrom = iso(now - 10 * DAY);
  const validUntil = iso(now + 20 * DAY);
  await db.batch([
    db.prepare(`CREATE TABLE checkout_candidate_marker (
      singleton INTEGER PRIMARY KEY, mode TEXT NOT NULL)`),
    db.prepare(`INSERT INTO checkout_candidate_marker
      VALUES (1, 'synthetic_only')`),
    db.prepare(`CREATE TABLE platform_writer_authority_global (
      singleton INTEGER PRIMARY KEY, authority TEXT, phase TEXT,
      epoch INTEGER, changed_at TEXT, receipt_ref TEXT)`),
    db.prepare(`INSERT INTO platform_writer_authority_global
      VALUES (1, 'D1', 'D1_ACTIVE', 21, ?, 'synth')`).bind(iso(now)),
    db.prepare(`CREATE TABLE platform_writer_gate_global (
      singleton INTEGER PRIMARY KEY, accepted_epoch INTEGER)`),
    db.prepare(`CREATE TABLE platform_accounts (
      id TEXT PRIMARY KEY, metadata_json TEXT)`),
    db.prepare(`INSERT INTO platform_accounts VALUES ('acct-a', '{}')`),
    db.prepare(`INSERT INTO platform_accounts VALUES ('acct-b', '{}')`),
    db.prepare(`INSERT INTO platform_accounts VALUES ('ops', ?)`).bind(
      JSON.stringify({ ops_capabilities: ["ops.read"] })),
    db.prepare(`CREATE TABLE platform_entitlements (
      id TEXT PRIMARY KEY, account_id TEXT, plan TEXT, status TEXT,
      valid_from TEXT, valid_until TEXT, traffic_limit_bytes INTEGER)`),
    db.prepare(`CREATE TABLE platform_issuance_requests (
      id TEXT PRIMARY KEY, account_id TEXT, entitlement_id TEXT,
      status TEXT)`),
    db.prepare(`CREATE TABLE platform_portal_edge_credentials (
      request_id TEXT, edge_channel_ref TEXT, edge_credential_ref TEXT)`),
    db.prepare(`CREATE TABLE platform_portal_access_requests (
      id TEXT PRIMARY KEY, portal_user_ref TEXT)`),
    db.prepare(`CREATE TABLE platform_usage_samples (
      id TEXT PRIMARY KEY, source_ref TEXT, channel_ref TEXT,
      edge_credential_ref TEXT, account_id TEXT, entitlement_id TEXT,
      request_id TEXT, observed_at TEXT, interval_started_at TEXT,
      interval_ended_at TEXT, upload_bytes INTEGER,
      download_bytes INTEGER, total_bytes INTEGER,
      sample_digest TEXT UNIQUE, created_at TEXT)`),
    db.prepare(`CREATE TABLE platform_usage_rollups (
      edge_credential_ref TEXT PRIMARY KEY, account_id TEXT,
      entitlement_id TEXT, request_id TEXT, channel_ref TEXT,
      upload_bytes INTEGER, download_bytes INTEGER, total_bytes INTEGER,
      last_observed_at TEXT, updated_at TEXT, cycle_started_at TEXT,
      cycle_baseline_upload_bytes INTEGER,
      cycle_baseline_download_bytes INTEGER,
      cycle_baseline_total_bytes INTEGER)`),
    db.prepare(`CREATE TABLE platform_usage_counter_cursors (
      source_ref TEXT, channel_ref TEXT, edge_credential_ref TEXT,
      upload_bytes INTEGER, download_bytes INTEGER, observed_at TEXT,
      epoch INTEGER, updated_at TEXT,
      PRIMARY KEY (source_ref, channel_ref, edge_credential_ref))`),
  ]);
  for (const who of ["a", "b"]) {
    await db.batch([
      db.prepare(`INSERT INTO platform_entitlements VALUES
        (?, ?, 'monthly_basic', 'active', ?, ?, 100000)`)
        .bind(`ent-${who}`, `acct-${who}`, validFrom, validUntil),
      db.prepare(`INSERT INTO platform_issuance_requests VALUES
        (?, ?, ?, 'issued')`)
        .bind(`req-${who}`, `acct-${who}`, `ent-${who}`),
      db.prepare(`INSERT INTO platform_portal_edge_credentials VALUES
        (?, ?, ?)`).bind(`req-${who}`, CHANNEL, `cred-${who}`),
    ]);
  }
  await applyMigration(db, "0043_metering_health.sql");
  await applyMigration(db, "0045_cost_multiplier.sql");
  if (ledger) await applyMigration(db, "0047_slope_billing_shadow.sql");
  if (ledger && split) {
    await applyMigration(db, "0051_slope_billing_layer_split.sql");
  }
  if (control) {
    await db.prepare(
      `INSERT INTO platform_metering_daily_reconciliation
         (beijing_day, node_ref, cost_multiplier_observed,
          cost_multiplier_target, cost_multiplier_control,
          cumulative_gap_bytes, gap_delta_bytes, multiplier_status,
          created_at, updated_at)
       VALUES (?, 'node-vultr-jp-01', 1.58, 1.50, 1.533,
               0, 0, ?, ?, ?)`,
    ).bind(beijingDay(now - controlAgeDays * DAY), controlStatus,
      iso(now), iso(now)).run();
  }
  const meter = (who, atMs, up, down, config) => recordDeltaUsageIsolated({
    db, epoch: 21, gateMode: "synthetic", sourceRef: "collector-1",
    channelRef: CHANNEL, edgeCredentialRef: `cred-${who}`,
    accountId: `acct-${who}`, entitlementId: `ent-${who}`,
    requestId: `req-${who}`, observedAt: iso(atMs),
    intervalStartedAt: iso(atMs - 300_000), intervalEndedAt: iso(atMs),
    uploadBytes: up, downloadBytes: down, slopeBilling: config,
  });
  return { db, now, meter };
}

const cfg = (mode, allowlist = "") => resolveSlopeBillingConfig({
  SLOPE_BILLING_MODE: mode, SLOPE_BILLING_ALLOWLIST: allowlist,
});

test("shadow records would-be billed, deducts nothing, raw stays raw",
  async (t) => {
    const { db, now, meter } = await fixture(t);
    const r = await meter("a", now - 3600_000, 100, 200, cfg("shadow"));
    assert.equal(r.status, "calculated");
    assert.deepEqual(r.slopeBilling,
      { kind: "shadow", multiplier: 1.533, extraBytes: 160 });
    assert.equal(r.usedBytes, 300);
    assert.equal(r.slopeExtraBytes, 0);
    const rollup = await db.prepare(
      "SELECT total_bytes FROM platform_usage_rollups").first();
    assert.equal(rollup.total_bytes, 300);
    const row = await db.prepare(
      "SELECT * FROM platform_slope_billing_ledger").first();
    assert.equal(row.kind, "shadow");
    assert.equal(row.raw_total_bytes, 300);
    assert.equal(row.billed_total_bytes, 460);
    assert.equal(row.multiplier_source, "control");
    // Replay: already_recorded, no second ledger row.
    const replay = await meter("a", now - 3600_000, 100, 200, cfg("shadow"));
    assert.equal(replay.status, "already_recorded");
    const count = await db.prepare(
      "SELECT COUNT(*) AS n FROM platform_slope_billing_ledger").first();
    assert.equal(count.n, 1);
  });

test("enforce counts extra only for allowlisted accounts", async (t) => {
  const { db, now, meter } = await fixture(t);
  const config = cfg("enforce", "acct-a");
  const a = await meter("a", now - 3600_000, 100, 200, config);
  assert.equal(a.slopeBilling.kind, "enforce");
  assert.equal(a.rawUsedBytes, 300);
  assert.equal(a.slopeExtraBytes, 160);
  assert.equal(a.usedBytes, 460);
  const b = await meter("b", now - 3600_000, 100, 200, config);
  assert.equal(b.slopeBilling.kind, "shadow");
  assert.equal(b.usedBytes, 300);
  const kinds = (await db.prepare(
    `SELECT account_id, kind FROM platform_slope_billing_ledger
      ORDER BY account_id`).all()).results;
  assert.deepEqual(kinds.map((r) => [r.account_id, r.kind]),
    [["acct-a", "enforce"], ["acct-b", "shadow"]]);
});

test("enforce without control row degrades to anchor shadow",
  async (t) => {
    const { db, now, meter } = await fixture(t, { control: false });
    const r = await meter("a", now - 3600_000, 100, 200,
      cfg("enforce", "acct-a"));
    assert.equal(r.slopeBilling.kind, "shadow");
    assert.equal(r.slopeBilling.multiplier, 1.50);
    assert.equal(r.usedBytes, 300);
    const row = await db.prepare(
      "SELECT multiplier_source FROM platform_slope_billing_ledger")
      .first();
    assert.equal(row.multiplier_source, "anchor_fallback");
  });

test("off and pre-0047 write no ledger and meter normally",
  async (t) => {
    const off = await fixture(t);
    const r1 = await off.meter("a", off.now - 3600_000, 100, 200, cfg("off"));
    assert.equal(r1.status, "calculated");
    assert.equal(r1.slopeBilling, undefined);
    assert.equal((await off.db.prepare(
      "SELECT COUNT(*) AS n FROM platform_slope_billing_ledger")
      .first()).n, 0);

    const pre = await fixture(t, { ledger: false });
    const r2 = await pre.meter("a", pre.now - 3600_000, 100, 200,
      cfg("enforce", "acct-a"));
    assert.equal(r2.status, "calculated");
    assert.equal(r2.usedBytes, 300);
    const report = await slopeBillingReport(pre.db, {
      config: cfg("shadow"), generatedAt: iso(pre.now),
    });
    assert.equal(report.status, "not_collected");
  });

test("enforce still degrades to shadow on stale control",
  async (t) => {
    // Stale green/yellow: measurement missing, nothing bills --
    // unlike red/frozen, which are fresh reconciliation verdicts.
    const { db, now, meter } = await fixture(t, { controlAgeDays: 5 });
    const r = await meter("a", now - 3600_000, 100, 200,
      cfg("enforce", "acct-a"));
    assert.equal(r.slopeBilling.kind, "shadow");
    assert.equal(r.slopeExtraBytes, 0);
    assert.equal(r.usedBytes, 300);
    const row = await db.prepare(
      "SELECT kind FROM platform_slope_billing_ledger").first();
    assert.equal(row.kind, "shadow");
  });

test("split math: base at anchor, correction is the remainder",
  () => {
    const s = computeSlopeBillingSplit({
      rawUploadBytes: 100, rawDownloadBytes: 200, multiplier: 1.533,
    });
    assert.equal(s.full.extraBytes, 160);
    assert.equal(s.baseExtraBytes, 150);
    assert.equal(s.correctionExtraBytes, 10);
    assert.equal(
      s.base.billedTotalBytes + s.correctionExtraBytes,
      s.full.billedTotalBytes);
    // At/below the anchor there is no correction layer.
    const at = computeSlopeBillingSplit({
      rawUploadBytes: 100, rawDownloadBytes: 200, multiplier: 1.50,
    });
    assert.equal(at.correctionExtraBytes, 0);
    assert.equal(at.baseExtraBytes, at.full.extraBytes);
    const below = computeSlopeBillingSplit({
      rawUploadBytes: 100, rawDownloadBytes: 200, multiplier: 1.10,
    });
    assert.equal(below.correctionExtraBytes, 0);
    assert.equal(computeSlopeBillingSplit({
      rawUploadBytes: 1, rawDownloadBytes: 1, multiplier: 9,
    }), null);
    assert.equal(slopeControlCorrectionPaused({ status: "red" }), true);
    assert.equal(slopeControlCorrectionPaused({ status: "frozen" }), true);
    assert.equal(slopeControlCorrectionPaused({ status: "yellow" }), false);
    assert.equal(slopeControlCorrectionPaused(null), false);
  });

test("frozen: base bills, correction shadow; red: base bills,"
  + " no shadow at all", async (t) => {
    for (const controlStatus of ["frozen", "red"]) {
      const { db, now, meter } = await fixture(t, { controlStatus });
      const r = await meter("a", now - 3600_000, 100, 200,
        cfg("enforce", "acct-a"));
      // kind stays enforce; only the base extra (x1.50) counts.
      assert.equal(r.slopeBilling.kind, "enforce", controlStatus);
      assert.equal(r.slopeBilling.multiplier, 1.533);
      assert.equal(r.slopeBilling.extraBytes, 150);
      assert.equal(r.slopeExtraBytes, 150);
      assert.equal(r.usedBytes, 450);
      const row = await db.prepare(
        "SELECT * FROM platform_slope_billing_ledger").first();
      assert.equal(row.kind, "enforce");
      assert.equal(row.extra_bytes, 150);
      assert.equal(row.billed_total_bytes, 450);
      assert.equal(row.base_extra_bytes, 150);
      if (controlStatus === "frozen") {
        assert.equal(row.correction_extra_bytes, 10);
        assert.equal(row.correction_state, "shadow");
      } else {
        // Red (Yi ruling 2027-01-01): no correction shadow
        // bytes are written at all; only the day's status
        // event (the reconciliation row) remains.
        assert.equal(row.correction_extra_bytes, 0);
        assert.equal(row.correction_state, "none");
      }
      // A non-allowlisted account still gets a pure shadow row.
      const b = await meter("b", now - 3600_000, 100, 200,
        cfg("enforce", "acct-a"));
      assert.equal(b.slopeBilling.kind, "shadow");
      assert.equal(b.usedBytes, 300);
    }
  });

test("frozen stock state at deploy: base resumes, no catch-up rows",
  async (t) => {
    // Production shape on deploy day: control row frozen at
    // 1.533 with historical shadow rows from the freeze window.
    const { db, now, meter } = await fixture(t,
      { controlStatus: "frozen" });
    await db.prepare(
      `INSERT INTO platform_slope_billing_ledger
         (id, sample_id, account_id, entitlement_id, channel_ref,
          node_ref, kind, raw_upload_bytes, raw_download_bytes,
          raw_total_bytes, multiplier, multiplier_source,
          billed_total_bytes, extra_bytes, cycle_started_at,
          observed_at, created_at)
       VALUES ('slope_hist', 'usage_hist', 'acct-a', 'ent-a', ?,
               'node-vultr-jp-01', 'shadow', 100, 200, 300, 1.233,
               'control', 370, 70, ?, ?, ?)`,
    ).bind(CHANNEL, iso(now - 10 * DAY), iso(now - 3600_000),
      iso(now - 3600_000)).run();
    const r = await meter("a", now - 1800_000, 100, 200,
      cfg("enforce", "acct-a"));
    assert.equal(r.slopeBilling.kind, "enforce");
    assert.equal(r.slopeExtraBytes, 150);
    // Exactly one new row (the new sample); the historical
    // shadow row is untouched and nothing backfills the base
    // bytes the freeze skipped (不追补).
    const rows = (await db.prepare(
      `SELECT id, kind, extra_bytes FROM platform_slope_billing_ledger
        ORDER BY id`).all()).results;
    assert.equal(rows.length, 2);
    const hist = rows.find((x) => x.id === "slope_hist");
    assert.equal(hist.kind, "shadow");
    assert.equal(hist.extra_bytes, 70);
  });

test("correction resumes automatically when reconciliation recovers",
  async (t) => {
    const { db, now, meter } = await fixture(t,
      { controlStatus: "frozen" });
    const frozen = await meter("a", now - 3600_000, 100, 200,
      cfg("enforce", "acct-a"));
    assert.equal(frozen.slopeExtraBytes, 150);
    // A newer reconciliation day lands back in yellow.
    await db.prepare(
      `INSERT INTO platform_metering_daily_reconciliation
         (beijing_day, node_ref, cost_multiplier_observed,
          cost_multiplier_target, cost_multiplier_control,
          cumulative_gap_bytes, gap_delta_bytes, multiplier_status,
          created_at, updated_at)
       VALUES (?, 'node-vultr-jp-01', 1.56, 1.50, 1.533,
               0, 0, 'yellow', ?, ?)`,
    ).bind(beijingDay(now), iso(now), iso(now)).run();
    const recovered = await meter("a", now - 1800_000, 100, 200,
      cfg("enforce", "acct-a"));
    assert.equal(recovered.slopeBilling.kind, "enforce");
    // Per-sample extra is the full 160 again (base 150 +
    // correction 10); the cycle-cumulative slope extra is
    // 150 + 160.
    assert.equal(recovered.slopeBilling.extraBytes, 160);
    assert.equal(recovered.slopeExtraBytes, 310);
    const row = await db.prepare(
      `SELECT correction_state FROM platform_slope_billing_ledger
        ORDER BY observed_at DESC LIMIT 1`).first();
    assert.equal(row.correction_state, "enforced");
  });

test("pre-0051 ledger keeps legacy frozen behaviour", async (t) => {
  const { db, now, meter } = await fixture(t,
    { controlStatus: "frozen", split: false });
  const r = await meter("a", now - 3600_000, 100, 200,
    cfg("enforce", "acct-a"));
  assert.equal(r.slopeBilling.kind, "shadow");
  assert.equal(r.usedBytes, 300);
  // Report marks the split as not collected (null, not invented).
  const report = await slopeBillingReport(db, {
    config: cfg("enforce", "acct-a"), generatedAt: iso(now),
  });
  assert.equal(report.layer_split, false);
  assert.equal(report.totals.shadow.base_extra_gb, null);
  assert.equal(report.days[0].correction_shadow_gb, null);
});

test("green/yellow enforce fills split columns, semantics unchanged",
  async (t) => {
    const { db, now, meter } = await fixture(t);
    const r = await meter("a", now - 3600_000, 100, 200,
      cfg("enforce", "acct-a"));
    assert.equal(r.slopeBilling.kind, "enforce");
    assert.equal(r.slopeExtraBytes, 160);
    const row = await db.prepare(
      "SELECT * FROM platform_slope_billing_ledger").first();
    assert.equal(row.extra_bytes, 160);
    assert.equal(row.base_extra_bytes, 150);
    assert.equal(row.correction_extra_bytes, 10);
    assert.equal(row.correction_state, "enforced");
    // Shadow mode: same would-be totals, split attribution only.
    const s = await meter("b", now - 3600_000, 100, 200, cfg("shadow"));
    assert.equal(s.slopeBilling.kind, "shadow");
    assert.equal(s.usedBytes, 300);
    const srow = await db.prepare(
      `SELECT * FROM platform_slope_billing_ledger
        WHERE account_id='acct-b'`).first();
    assert.equal(srow.billed_total_bytes, 460);
    assert.equal(srow.base_extra_bytes, 150);
    assert.equal(srow.correction_extra_bytes, 10);
    assert.equal(srow.correction_state, "shadow");
  });

test("reversal of a split row reverses base only, not shadowed correction",
  async (t) => {
    const { db, now, meter } = await fixture(t,
      { controlStatus: "frozen" });
    await meter("a", now - 3600_000, 100, 200, cfg("enforce", "acct-a"));
    const written = await reverseSlopeBillingRows(db, {
      entitlementId: "ent-a", reason: "split rollback test",
    });
    assert.equal(written, 1);
    const rows = (await db.prepare(
      `SELECT kind, extra_bytes, base_extra_bytes,
              correction_extra_bytes, correction_state
         FROM platform_slope_billing_ledger ORDER BY kind`).all())
      .results;
    assert.deepEqual(rows.map((x) => [
      x.kind, x.extra_bytes, x.base_extra_bytes,
      x.correction_extra_bytes, x.correction_state,
    ]), [
      ["enforce", 150, 150, 10, "shadow"],
      ["reversal", -150, -150, 0, "shadow"],
    ]);
    const r = await meter("a", now - 1800_000, 10, 10, cfg("off"));
    assert.equal(r.slopeExtraBytes, 0);
  });

test("report exposes layer split; shadowed correction stays out of enforce extra",
  async (t) => {
    const { db, now, meter } = await fixture(t,
      { controlStatus: "frozen" });
    await meter("a", now - 3600_000, 100_000_000, 200_000_000,
      cfg("enforce", "acct-a"));
    const report = await slopeBillingReport(db, {
      config: cfg("enforce", "acct-a"), generatedAt: iso(now),
    });
    assert.equal(report.layer_split, true);
    // extra counts the base layer only (150MB of 300MB at
    // x1.50); the 9.9MB correction extra is shadow-only and
    // stays out.
    assert.equal(report.totals.enforce.extra_gb, 0.15);
    assert.equal(report.totals.enforce.base_extra_gb, 0.15);
    assert.ok(Math.abs(
      report.totals.enforce.correction_shadow_gb - 0.0099) < 1e-9);
    assert.equal(report.totals.enforce.correction_extra_gb,
      report.totals.enforce.correction_shadow_gb);
  });

test("disclosure: frozen says base in effect, correction paused",
  () => {
    const config = resolveSlopeBillingConfig({
      SLOPE_BILLING_MODE: "enforce", SLOPE_BILLING_ALLOWLIST: "acct-a",
    });
    const frozen = slopeBillingDisclosure({
      config, multiplier: 1.533, multiplierEnforceable: false,
      controlStatus: "frozen", accountId: "acct-a",
    });
    assert.equal(frozen.billing_multiplier_applies, false);
    assert.equal(frozen.billing_multiplier_base_applies, true);
    assert.match(frozen.billing_multiplier_label_zh, /基础 ×1\.50 生效中/);
    assert.match(frozen.billing_multiplier_notice_zh, /不追溯/);
    // Without the status the legacy blanket wording stays.
    const legacy = slopeBillingDisclosure({
      config, multiplier: 1.533, multiplierEnforceable: false,
      accountId: "acct-a",
    });
    assert.equal(legacy.billing_multiplier_base_applies, false);
    assert.match(legacy.billing_multiplier_label_zh, /未生效/);
    // Non-allowlisted accounts never claim the base either.
    const outsider = slopeBillingDisclosure({
      config, multiplier: 1.533, multiplierEnforceable: false,
      controlStatus: "frozen", accountId: "acct-z",
    });
    assert.equal(outsider.billing_multiplier_base_applies, false);
    // Control at/below the anchor has no correction layer to
    // freeze; billing runs at the control itself, so the
    // "base x1.50 in effect" wording must not fire.
    const belowAnchor = slopeBillingDisclosure({
      config, multiplier: 1.10, multiplierEnforceable: false,
      controlStatus: "frozen", accountId: "acct-a",
    });
    assert.equal(belowAnchor.billing_multiplier_base_applies, false);
    assert.match(belowAnchor.billing_multiplier_label_zh, /未生效/);
  });

test("reversal cancels enforced extra, idempotent, original kept",
  async (t) => {
    const { db, now, meter } = await fixture(t);
    await meter("a", now - 3600_000, 100, 200, cfg("enforce", "acct-a"));
    const written = await reverseSlopeBillingRows(db, {
      entitlementId: "ent-a", reason: "rollback test",
    });
    assert.equal(written, 1);
    assert.equal(await reverseSlopeBillingRows(db, {
      entitlementId: "ent-a", reason: "rollback test again",
    }), 0);
    // Next sample (mode off = rollback) sees net extra 0.
    const r = await meter("a", now - 1800_000, 10, 10, cfg("off"));
    assert.equal(r.slopeExtraBytes, 0);
    assert.equal(r.usedBytes, 320);
    const rows = (await db.prepare(
      `SELECT kind, extra_bytes, base_extra_bytes,
              correction_extra_bytes, correction_state
         FROM platform_slope_billing_ledger
        ORDER BY kind`).all()).results;
    // Full-enforce reversal negates BOTH layers (the correction
    // was really billed, state='enforced').
    assert.deepEqual(rows.map((x) => [
      x.kind, x.extra_bytes, x.base_extra_bytes,
      x.correction_extra_bytes, x.correction_state,
    ]), [
      ["enforce", 160, 150, 10, "enforced"],
      ["reversal", -160, -150, -10, "enforced"],
    ]);
  });

test("report compares shadow vs actual with extra ratio", async (t) => {
  const { db, now, meter } = await fixture(t);
  await meter("a", now - 3600_000, 100_000_000, 200_000_000, cfg("shadow"));
  await meter("b", now - 3600_000, 100_000_000, 200_000_000,
    cfg("enforce", "acct-b"));
  const report = await slopeBillingReport(db, {
    config: cfg("enforce", "acct-b"), generatedAt: iso(now),
  });
  assert.equal(report.status, "collected");
  assert.equal(report.mode, "enforce");
  assert.equal(report.allowlist_size, 1);
  assert.equal(report.totals.shadow.raw_gb, 0.3);
  assert.ok(Math.abs(report.totals.shadow.extra_ratio - 0.533) < 0.001);
  assert.equal(report.totals.enforce.samples, 1);
  assert.ok(report.days.length >= 2);
});

test("admin route gate and projection", async (t) => {
  const { db, now, meter } = await fixture(t);
  await meter("a", now - 3600_000, 100, 200, cfg("shadow"));
  const call = (accountRef) => handleAdminSlopeBilling(
    new Request(
      "https://worker.test/api/admin/platform/metering/slope-billing"),
    { CONTROL_DB: db, SLOPE_BILLING_MODE: "shadow" },
    { now }, { subject: "admin-1", accountRef });
  assert.equal((await call("acct-a")).status, 403);
  const ok = await call("ops");
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.schemaVersion, "admin-slope-billing/v1");
  assert.equal(body.status, "collected");
  assert.equal(body.mode, "shadow");
});

test("prune ages shadow rows only, enforce rows stay", async (t) => {
  const { db, now, meter } = await fixture(t);
  await meter("a", now - 3600_000, 100, 200, cfg("shadow"));
  await meter("b", now - 3600_000, 100, 200, cfg("enforce", "acct-b"));
  const r = await pruneUsageSamplesIsolated({
    db, epoch: 21, retentionDays: 45,
    now: new Date(now + 60 * DAY), gateMode: "synthetic",
  });
  assert.equal(r.shadowDeleted, 1);
  const rows = (await db.prepare(
    "SELECT kind FROM platform_slope_billing_ledger").all()).results;
  assert.deepEqual(rows.map((x) => x.kind), ["enforce"]);
});
