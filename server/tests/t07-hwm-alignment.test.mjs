// T07 HWM alignment — master/c1 freeze-receipt cross-constructor tests.
//
// Root cause (T07_FREEZE_DRAIN_DELTA_REPORT_2026-12-01 §2.2): the master
// readHighWaterMark excluded only platform_writer_authority, while the
// c1 definition excluded both authority tables, so the same database at
// the same instant produced two different HWMs (totalRows off by one)
// and coordinator T1 refused every freeze with freeze_t1_hwm_moved even
// when no write had landed. The fix aligns the master enumeration with
// the c1 definition and records the definition version (hwmDefinition)
// on every receipt.
//
// All fixtures are synthetic (s2s- prefix). No production data, no real
// credential material, no network, no E4/D1 calls. Databases are
// in-memory; both authority tables are installed so the fixture models
// the production shape that exposed the difference.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

import {
  ensureWriterAuthority as ensureGlobalWriterAuthority,
  readWriterAuthority as readGlobalWriterAuthority,
} from "../services/platform/single-writer-authority.mjs";
import {
  ensureWriterAuthority as ensureAgentWriterAuthority,
  readWriterAuthority as readAgentWriterAuthority,
} from "../services/platform/c1-agent-writer-authority.mjs";
import {
  HWM_DEFINITION as MASTER_HWM_DEFINITION,
  HWM_V1_DEFINITION as MASTER_HWM_V1_DEFINITION,
  EXCLUDED_TABLES as MASTER_EXCLUDED_TABLES,
  readHighWaterMark as readMasterHighWaterMark,
  buildFreezeReceipt as buildMasterFreezeReceipt,
  verifyFreezeReceipt as verifyMasterFreezeReceipt,
  verifyFreezeReceiptHistorical as verifyMasterFreezeReceiptHistorical,
} from "../services/platform/writer-freeze-receipt.mjs";
import {
  HWM_DEFINITION as C1_HWM_DEFINITION,
  HWM_V1_DEFINITION as C1_HWM_V1_DEFINITION,
  EXCLUDED_TABLES as C1_EXCLUDED_TABLES,
  readHighWaterMark as readC1HighWaterMark,
  buildFreezeReceipt as buildC1FreezeReceipt,
  verifyFreezeReceipt as verifyC1FreezeReceipt,
  verifyFreezeReceiptHistorical as verifyC1FreezeReceiptHistorical,
} from "../services/platform/c1/writer-freeze-receipt.mjs";
import { appendDeltaEntries } from "../services/platform/d1-card8-delta-journal.mjs";
import {
  buildWriteLockReceipt,
  buildSchedulerQuiescenceReceipt,
  buildCallbackDrainReceipt,
  buildHwmCompletenessReceipt,
  buildFreezeReadinessBundle,
  SCHEDULER_JOBS,
  UNFENCED_WRITER_BASELINE,
} from "../services/platform/d1-stage2-freeze-drain.mjs";
import {
  ensureCredentialVersionTracking,
  buildCredentialVersionManifest,
} from "../services/platform/d1-stage2-credential-reconciliation.mjs";
import { SNAPSHOT_FIXTURE_DDL } from "../services/platform/d1-stage2-source-manifest.mjs";
import {
  buildWriterCoverageMatrix,
  createDrainTracker,
  createFreezeDrainCoordinator as createMasterCoordinator,
} from "../services/platform/d1-card9-freeze-drain-coordinator.mjs";
import { ensureDeltaJournal } from "../services/platform/d1-card8-delta-journal.mjs";
import {
  createFreezeDrainCoordinator as createAgentCoordinator,
} from "../services/platform/c1/d1-card9-freeze-drain-coordinator.mjs";
import {
  G1_TABLES,
  G1_TABLE_NAMES,
} from "../../tools/d1-stage2/g1-formal-diff-tables.mjs";

const SNAPSHOT = "s2s-t07-hwm-001";
const CHECKPOINT = "s2s-checkpoint-t07-001";
const FIXED_NOW = () => new Date("2026-12-01T00:00:00.000Z");

function makeClock(t) {
  let nowMs = Date.parse("2026-11-21T00:00:00.000Z");
  const now = () => new Date(nowMs);
  return {
    now,
    advance(ms) { nowMs += ms; },
  };
}

function makeDb(t) {
  const db = new Database(":memory:");
  t.after(() => { if (db.open) db.close(); });
  db.exec(`create table s2s_items (id integer primary key, value text not null, updated_at text not null);
    create table s2s_notes (id integer primary key, body text not null);`);
  db.prepare("insert into s2s_items (id, value, updated_at) values (1, 'a', '2026-12-01T00:00:00.000Z'), (2, 'b', '2026-12-01T00:01:00.000Z')").run();
  db.prepare("insert into s2s_notes (id, body) values (1, 'n')").run();
  // The T1 freeze re-reads the credential manifest, so the fixture
  // installs credential version tracking with one live row.
  db.exec(SNAPSHOT_FIXTURE_DDL.platform_portal_edge_credentials);
  ensureCredentialVersionTracking(db);
  db.prepare(`insert into platform_portal_edge_credentials (request_id, edge_channel_ref, edge_credential_ref, edge_material_digest, ordinal) values (?, ?, ?, ?, ?)`).run(
    "s2s-request-001", "s2s-channel-a", "s2s-cred-001", "sha256:s2s-synthetic-material", 0,
  );
  // Both authority tables are installed, each with its single row at
  // BWH_ACTIVE epoch 1: this is the production shape that exposed the
  // one-row HWM difference. A fixed install time keeps the legacy-mark
  // assertion in T07-1 deterministic.
  ensureGlobalWriterAuthority(db, { now: FIXED_NOW });
  ensureAgentWriterAuthority(db, { now: FIXED_NOW });
  return db;
}

// Canonical JSON, identical to the receipt modules' canonicalization.
// A wrongly re-signed receipt is rejected by verifyFreezeReceipt, so
// these helpers are self-checking.
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function resignFreezeReceipt(receipt) {
  const { receiptDigest: _old, ...unsigned } = receipt;
  return {
    ...unsigned,
    receiptDigest: createHash("sha256").update(canonicalJson(unsigned)).digest("hex"),
  };
}

// Pre-fix master definition (ab309dd0
// server/services/platform/writer-freeze-receipt.mjs:83): the table
// enumeration excluded only platform_writer_authority, so the Agent
// authority table was included in the mark. Kept here as the definition
// of a stale preparation bundle — never used to build a fresh receipt.
function readLegacyMasterHighWaterMark(db) {
  const tables = db
    .prepare(
      `select name from sqlite_master
        where type = 'table'
          and name not like 'sqlite_%'
          and name != 'platform_writer_authority'
        order by name asc`,
    )
    .all()
    .map((row) => row.name);
  const marks = [];
  let totalRows = 0;
  for (const table of tables) {
    const columns = db.prepare(`pragma table_info(${table})`).all();
    const hasUpdatedAt = columns.some((column) => column.name === "updated_at");
    const rowCount = Number(db.prepare(`select count(*) as n from ${table}`).get().n);
    totalRows += rowCount;
    const rawMaxUpdatedAt = hasUpdatedAt
      ? db.prepare(`select max(updated_at) as m from ${table}`).get().m ?? null
      : null;
    marks.push({
      table,
      rowCount,
      maxUpdatedAt: rawMaxUpdatedAt === null ? null : String(rawMaxUpdatedAt),
    });
  }
  return { tables: marks, totalRows };
}

// A write-lock receipt exactly as pre-fix master code would have built
// it: the legacy HWM, no hwmDefinition marker, and a digest recomputed
// over those fields.
function toLegacyMasterReceipt(receipt, db) {
  const legacy = { ...receipt };
  delete legacy.hwmDefinition;
  legacy.highWaterMark = readLegacyMasterHighWaterMark(db);
  return resignFreezeReceipt(legacy);
}

function buildBundleFor(db, snapshotId, { writeLockReceipt } = {}) {
  // A2 step (production executor d1-freeze-executor.mjs:830): the
  // journal tables must exist before the bundle's write-lock receipt
  // scans the table set. Without this, the coordinator's D-3 ensure in
  // freeze() would add them only on the T1 side and the HWM comparison
  // would fail — the reverse-direction gap (D-3 §4.1), which only the
  // bundle side can guarantee.
  ensureDeltaJournal(db);
  const writeLock = writeLockReceipt
    ? {
      kind: "write-lock",
      snapshotId,
      receipt: writeLockReceipt,
      doesNotProve: [
        "scheduler quiescence",
        "completed async callbacks",
        "durable high-water mark completeness",
        "safe cross-system freeze",
      ],
    }
    : buildWriteLockReceipt(db, { snapshotId, checkpointId: CHECKPOINT, outstandingJobs: [] });
  const schedulerQuiescence = buildSchedulerQuiescenceReceipt({
    snapshotId,
    evidence: Object.fromEntries(SCHEDULER_JOBS.map((job) => [job.id, true])),
  });
  const callbackDrain = buildCallbackDrainReceipt({ snapshotId, callbacks: [] });
  const hwmCompleteness = buildHwmCompletenessReceipt({
    snapshotId,
    highWaterMark: { seq: 7, snapshotId },
    manifestSeq: 7,
    rowCounts: { s2s_items: 2 },
  });
  const credentialManifestHash = buildCredentialVersionManifest(db, { snapshotId }).manifestHash;
  return buildFreezeReadinessBundle({
    snapshotId, writeLock, schedulerQuiescence, callbackDrain, hwmCompleteness, credentialManifestHash,
  });
}

function buildBundle(db) {
  return buildBundleFor(db, SNAPSHOT);
}

// All baseline items fenced except U-F17, which is derived from
// U-01..U-10. Mirrors the coordinator test's closedCoverage().
const FENCED_REF = "decisions/D3_28_ITEMS_DISPOSITION_R7_2026-11-24.md (R7-approved writer dispositions)";
function closedCoverage() {
  const fenced = Object.fromEntries(
    UNFENCED_WRITER_BASELINE.map((entry) => entry.id)
      .filter((id) => id !== "U-F17")
      .map((id) => [id, FENCED_REF]),
  );
  return buildWriterCoverageMatrix({ fenced });
}

function drainedTracker(clock) {
  const tracker = createDrainTracker({ timeoutMs: 60000, now: clock.now });
  tracker.registerWrite("s2s-tx-1");
  tracker.registerCallback("s2s-cb-1");
  tracker.settleWrite("s2s-tx-1");
  tracker.settleCallback("s2s-cb-1");
  tracker.markSchedulerQuiesced();
  tracker.recordHwmObservation({ rowCounts: { s2s_items: 2 }, maxUpdatedAt: { s2s_items: "2026-12-01T00:01:00.000Z" } });
  tracker.recordHwmObservation({ rowCounts: { s2s_items: 2 }, maxUpdatedAt: { s2s_items: "2026-12-01T00:01:00.000Z" } });
  return tracker;
}

function freezeArgs(db, clock, bundle) {
  return {
    readinessBundle: bundle,
    coverageMatrix: closedCoverage(),
    drainTracker: drainedTracker(clock),
    checkpointId: CHECKPOINT,
  };
}

function codeOf(fn) {
  try {
    fn();
  } catch (error) {
    return error.code;
  }
  return null;
}

function messageOf(fn) {
  try {
    fn();
  } catch (error) {
    return error.message;
  }
  return null;
}

// --- T07-1: cross-constructor HWM ------------------------------------------

test("T07-1 master and c1 readHighWaterMark agree on a database carrying the agent authority table", (t) => {
  const db = makeDb(t);
  // Sanity: the fixture really exercises the old difference — the Agent
  // authority table holds one row.
  assert.equal(db.prepare("select count(*) as n from platform_agent_writer_authority").get().n, 1);
  const masterHwm = readMasterHighWaterMark(db);
  const c1Hwm = readC1HighWaterMark(db);
  assert.deepEqual(masterHwm, c1Hwm);
  assert.equal(masterHwm.tables.some((entry) => entry.table === "platform_agent_writer_authority"), false);
  assert.equal(masterHwm.tables.some((entry) => entry.table === "platform_writer_authority"), false);
  // The legacy definition is exactly one row heavier: the Agent table.
  const legacyHwm = readLegacyMasterHighWaterMark(db);
  assert.equal(legacyHwm.totalRows, masterHwm.totalRows + 1);
  assert.deepEqual(
    legacyHwm.tables.find((entry) => entry.table === "platform_agent_writer_authority"),
    { table: "platform_agent_writer_authority", rowCount: 1, maxUpdatedAt: "2026-12-01T00:00:00.000Z" },
  );
});

// --- T07-2: cross-constructor receipts --------------------------------------

test("T07-2 master and c1 buildFreezeReceipt agree on the whole receipt for the same database", (t) => {
  const db = makeDb(t);
  const args = { snapshotId: SNAPSHOT, checkpointId: CHECKPOINT, outstandingJobs: [], now: FIXED_NOW };
  const masterReceipt = buildMasterFreezeReceipt(db, args);
  const c1Receipt = buildC1FreezeReceipt(db, args);
  assert.equal(MASTER_HWM_DEFINITION, C1_HWM_DEFINITION);
  assert.equal(masterReceipt.hwmDefinition, MASTER_HWM_DEFINITION);
  assert.equal(c1Receipt.hwmDefinition, C1_HWM_DEFINITION);
  assert.deepEqual(masterReceipt, c1Receipt);
  assert.equal(verifyMasterFreezeReceipt(masterReceipt), true);
  assert.equal(verifyC1FreezeReceipt(c1Receipt), true);
  // Each verifier also accepts the other builder's receipt: the two
  // definitions are one definition now.
  assert.equal(verifyMasterFreezeReceipt(c1Receipt), true);
  assert.equal(verifyC1FreezeReceipt(masterReceipt), true);
});

// --- T07-3: mixed use is refused (fail-closed) ------------------------------

test("T07-3 a legacy master-definition bundle is refused at bundle verification with freeze_receipt_invalid", (t) => {
  const clock = makeClock(t);
  const db = makeDb(t);
  const coordinator = createAgentCoordinator(db, { snapshotId: SNAPSHOT, now: clock.now });
  const fresh = buildMasterFreezeReceipt(db, { snapshotId: SNAPSHOT, checkpointId: CHECKPOINT, outstandingJobs: [] });
  const legacyReceipt = toLegacyMasterReceipt(fresh, db);
  // The legacy receipt is internally consistent as historical evidence:
  // the historical verifier accepts it, and the operational verifier
  // refuses it as a definition mismatch (never as a moved HWM).
  assert.equal(verifyMasterFreezeReceiptHistorical(legacyReceipt), true);
  assert.equal(verifyC1FreezeReceiptHistorical(legacyReceipt), true);
  assert.equal(codeOf(() => verifyMasterFreezeReceipt(legacyReceipt)), "freeze_receipt_invalid");
  assert.match(messageOf(() => verifyMasterFreezeReceipt(legacyReceipt)), /hwm definition mismatch/);
  assert.equal(legacyReceipt.highWaterMark.totalRows, fresh.highWaterMark.totalRows + 1);
  // The bundle cannot even be built from the legacy receipt: bundle
  // construction runs the operational verifier on the write-lock
  // receipt, so the freeze is refused before any coordinator runs.
  assert.equal(
    codeOf(() => buildBundleFor(db, SNAPSHOT, { writeLockReceipt: legacyReceipt })),
    "freeze_receipt_invalid",
  );
  assert.deepEqual(
    [readAgentWriterAuthority(db).phase, readAgentWriterAuthority(db).epoch],
    ["BWH_ACTIVE", 1],
  );
  assert.equal(coordinator.readLog().length, 0);
});

test("T07-3b a legacy master-definition bundle is refused at bundle verification with freeze_receipt_invalid", (t) => {
  const clock = makeClock(t);
  const db = makeDb(t);
  const coordinator = createMasterCoordinator(db, { snapshotId: SNAPSHOT, now: clock.now });
  const fresh = buildMasterFreezeReceipt(db, { snapshotId: SNAPSHOT, checkpointId: CHECKPOINT, outstandingJobs: [] });
  const legacyReceipt = toLegacyMasterReceipt(fresh, db);
  assert.equal(verifyMasterFreezeReceiptHistorical(legacyReceipt), true);
  assert.equal(
    codeOf(() => buildBundleFor(db, SNAPSHOT, { writeLockReceipt: legacyReceipt })),
    "freeze_receipt_invalid",
  );
  assert.deepEqual(
    [readGlobalWriterAuthority(db).phase, readGlobalWriterAuthority(db).epoch],
    ["BWH_ACTIVE", 1],
  );
  assert.equal(coordinator.readLog().length, 0);
});

// --- T07-4: same-definition bundle passes T1 --------------------------------

test("T07-4 a same-definition bundle passes T1 on the c1 coordinator", (t) => {
  const clock = makeClock(t);
  const db = makeDb(t);
  const coordinator = createAgentCoordinator(db, { snapshotId: SNAPSHOT, now: clock.now });
  const bundle = buildBundle(db);
  assert.equal(
    bundle.receipts.writeLock.receipt.highWaterMark.totalRows,
    readC1HighWaterMark(db).totalRows,
  );
  const result = coordinator.freeze(freezeArgs(db, clock, bundle));
  assert.equal(result.transitionId, "T1");
  assert.deepEqual([result.authority.phase, result.authority.epoch], ["FROZEN", 2]);
  assert.equal(result.freezeReceipt.hwmDefinition, C1_HWM_DEFINITION);
  assert.equal(result.coordinatorReceipt.seq, 1);
});

// --- T07-5/6: definition-marker verification semantics -----------------------

test("T07-5 a receipt carrying an unknown hwmDefinition is refused as a definition mismatch, not a moved HWM", (t) => {
  const db = makeDb(t);
  for (const [build, verify] of [
    [buildMasterFreezeReceipt, verifyMasterFreezeReceipt],
    [buildC1FreezeReceipt, verifyC1FreezeReceipt],
  ]) {
    const receipt = build(db, { snapshotId: SNAPSHOT, checkpointId: CHECKPOINT, outstandingJobs: [] });
    const tampered = resignFreezeReceipt({ ...receipt, hwmDefinition: "hwm-v99:exclude=nothing" });
    assert.match(
      messageOf(() => verify(tampered)),
      /hwm definition mismatch/,
    );
    assert.equal(codeOf(() => verify(tampered)), "freeze_receipt_invalid");
  }
});

test("T07-6 a legacy receipt without hwmDefinition still verifies historically; the operational path refuses it", (t) => {
  const db = makeDb(t);
  const fresh = buildMasterFreezeReceipt(db, { snapshotId: SNAPSHOT, checkpointId: CHECKPOINT, outstandingJobs: [] });
  const legacyReceipt = toLegacyMasterReceipt(fresh, db);
  assert.equal(legacyReceipt.hwmDefinition, undefined);
  // Historical evidence stays verifiable through the dedicated
  // historical function (G1 §8.2); the operational function refuses
  // a marker-less receipt as a definition mismatch.
  assert.equal(verifyMasterFreezeReceiptHistorical(legacyReceipt), true);
  assert.equal(verifyC1FreezeReceiptHistorical(legacyReceipt), true);
  assert.equal(codeOf(() => verifyMasterFreezeReceipt(legacyReceipt)), "freeze_receipt_invalid");
  assert.equal(codeOf(() => verifyC1FreezeReceipt(legacyReceipt)), "freeze_receipt_invalid");
  assert.match(messageOf(() => verifyMasterFreezeReceipt(legacyReceipt)), /hwm definition mismatch/);
});

// --- T07-7 (E2): one snapshot, three HWM views agree ----------------------
//
// E2 closes the residual HWM question left by #967: the two freeze
// receipt builders agree (T07-1/2), but the G-1 formal diff consumes a
// 30-table HWM (its --hwm file / hwm-kind cutoff evidence), and the
// native-T1 normalizer derives 30-table counts from the freeze receipt
// HWM (ops/l1-source/l1-normalize-native-t1.mjs: counts from
// p[k].rowCount, scope check that all 30 tables are present). This test
// proves, on one fixture database carrying the 30 tables plus both
// authority tables plus two extra non-30 tables, that:
//   (a) master and c1 readHighWaterMark are identical (table set,
//       per-table row counts and maxUpdatedAt, totalRows);
//   (b) both carry the same hwmDefinition (hwm-v2, seven tables
//       excluded);
//   (c) the 30-table projection of either HWM has exactly the G-1 table
//       set, the same per-table row counts as the fixture inserts, and
//       a total equal to the 30-table row sum;
//   (d) the authority tables contribute nothing to any HWM (excluded,
//       1 row each) while the extra non-30 tables are present in the
//       full HWM and absent from the projection, so totalRows reconciles
//       exactly: full total = 30-table sum + extra-table sum.
test("T07-7 master HWM, c1 HWM and the G-1 30-table projection agree on one snapshot", (t) => {
  const db = new Database(":memory:");
  t.after(() => { if (db.open) db.close(); });
  const quote = (name) => `"${name.replaceAll('"', '""')}"`;
  const expectedCounts = {};
  for (const [index, table] of [...G1_TABLE_NAMES].sort().entries()) {
    const { pk, columns } = G1_TABLES[table];
    const allColumns = [...new Set([...pk, ...columns])];
    db.exec(`create table ${quote(table)} (${allColumns.map((c) => `${quote(c)} text`).join(", ")}, primary key (${pk.map(quote).join(", ")}))`);
    const rowCount = index % 3;
    expectedCounts[table] = rowCount;
    const insert = db.prepare(`insert into ${quote(table)} (${allColumns.map(quote).join(", ")}) values (${allColumns.map(() => "?").join(", ")})`);
    for (let n = 0; n < rowCount; n += 1) {
      insert.run(...allColumns.map((column) => (
        column === "updated_at"
          ? "2026-12-02T00:00:00.000Z"
          : `SYNTH-e2-hwm-${table}-${column}-${n}`
      )));
    }
  }
  // Both authority tables installed with their single BWH_ACTIVE/1 row
  // (the production shape); each must be excluded from every HWM.
  ensureGlobalWriterAuthority(db, { now: FIXED_NOW });
  ensureAgentWriterAuthority(db, { now: FIXED_NOW });
  // Two extra non-30 tables: in the full HWM, out of the projection.
  db.exec(`create table s2s_extra_one (id text primary key, updated_at text not null)`);
  db.prepare(`insert into s2s_extra_one (id, updated_at) values ('SYNTH-e2-hwm-extra-0', '2026-12-02T00:00:00.000Z'), ('SYNTH-e2-hwm-extra-1', '2026-12-02T00:01:00.000Z')`).run();
  db.exec(`create table s2s_extra_two (id text primary key)`);
  db.prepare(`insert into s2s_extra_two (id) values ('SYNTH-e2-hwm-extra-0'), ('SYNTH-e2-hwm-extra-1'), ('SYNTH-e2-hwm-extra-2')`).run();

  assert.equal(MASTER_HWM_DEFINITION, "hwm-v2:exclude=c1_scoped_signed_basis,d1_agent_freeze_drain_coordinator_log,d1_agent_snapshot_gate_log,d1_freeze_drain_coordinator_log,d1_snapshot_gate_log,platform_agent_writer_authority,platform_writer_authority");
  assert.equal(C1_HWM_DEFINITION, MASTER_HWM_DEFINITION);

  const masterHwm = readMasterHighWaterMark(db);
  const c1Hwm = readC1HighWaterMark(db);
  assert.deepEqual(c1Hwm, masterHwm, "master and c1 HWM are identical on one snapshot");

  const byTable = Object.fromEntries(masterHwm.tables.map((row) => [row.table, row]));
  assert.equal(byTable.platform_writer_authority, undefined, "global authority table excluded");
  assert.equal(byTable.platform_agent_writer_authority, undefined, "agent authority table excluded");
  assert.equal(byTable.s2s_extra_one.rowCount, 2, "extra table 1 in full HWM");
  assert.equal(byTable.s2s_extra_two.rowCount, 3, "extra table 2 in full HWM");

  // The G-1 30-table projection: same rule the native-T1 normalizer
  // uses (counts from p[k].rowCount for the 30 tables).
  const projection = Object.fromEntries(
    [...G1_TABLE_NAMES].sort().map((table) => [table, byTable[table].rowCount]),
  );
  assert.deepEqual(Object.keys(projection).sort(), [...G1_TABLE_NAMES].sort(), "projection table set is exactly the G-1 30");
  assert.deepEqual(projection, expectedCounts, "projection per-table counts equal the fixture inserts");
  const projectionTotal = Object.values(projection).reduce((sum, n) => sum + n, 0);
  assert.equal(projectionTotal, Object.values(expectedCounts).reduce((sum, n) => sum + n, 0));
  assert.equal(masterHwm.totalRows, projectionTotal + 2 + 3, "full total reconciles: 30-table sum + extra tables, authority rows excluded");
  for (const table of G1_TABLE_NAMES) {
    assert.equal(byTable[table].maxUpdatedAt,
      G1_TABLES[table].columns.includes("updated_at") && expectedCounts[table] > 0
        ? "2026-12-02T00:00:00.000Z"
        : null,
      `${table} maxUpdatedAt follows its updated_at column`);
  }
});

// --- G1 hwm-v2 (PR-4): T1 / T8 / T9 ---------------------------------------
//
// Fixture carrying every v2-excluded table with rows, plus the journal
// and credential-version tables that must stay in the scan.
function makeV2FixtureDb(t) {
  const db = makeDb(t);
  const clock = makeClock(t);
  // Constructing both coordinators creates both variants of the two
  // log tables (c1 + master names).
  createAgentCoordinator(db, { snapshotId: SNAPSHOT, now: clock.now });
  createMasterCoordinator(db, { snapshotId: SNAPSHOT, now: clock.now });
  // The scoped basis table (created by openScopedCard9Candidate in
  // production; the plain table + one row is all the HWM fixture needs).
  db.exec(`create table if not exists c1_scoped_signed_basis (
    freeze_digest text primary key, intent text not null unique, basis_text text not null
  )`);
  db.prepare("insert into c1_scoped_signed_basis (freeze_digest, intent, basis_text) values (?, ?, ?)")
    .run("s2s-freeze-digest", "s2s-intent", "s2s-basis");
  // One row in each coordinator log table (direct insert: the HWM only
  // reads row counts, and the log-entry shape is covered by the
  // coordinator tests, not by this fixture).
  for (const table of ["d1_agent_freeze_drain_coordinator_log", "d1_freeze_drain_coordinator_log"]) {
    db.prepare(`insert into ${table} (seq, transition_id, from_phase, to_phase, from_epoch, to_epoch, snapshot_id, receipt_ref, gate_refs, created_at, previous_digest, receipt_digest) values (1, 'T1', 'BWH_ACTIVE', 'FROZEN', 1, 2, ?, 's2s-receipt', '{}', '2026-12-01T00:00:00.000Z', 's2s-prev', 's2s-digest')`).run(SNAPSHOT);
  }
  for (const table of ["d1_agent_snapshot_gate_log", "d1_snapshot_gate_log"]) {
    db.prepare(`insert into ${table} (seq, kind, snapshot_id, checkpoint_id, freeze_receipt_digest, gate_refs, operator_ref, window_start, window_end, created_at, previous_digest, receipt_digest) values (1, 'instruction', ?, ?, 's2s-freeze-digest', '{}', 's2s-op', '2026-12-01T00:00:00.000Z', '2026-12-01T01:00:00.000Z', '2026-12-01T00:00:00.000Z', 's2s-prev', 's2s-digest')`).run(SNAPSHOT, CHECKPOINT);
  }
  // One real journal entry (and its checkpoint row) via the journal API.
  appendDeltaEntries(db, {
    snapshotId: SNAPSHOT,
    entries: [{ table: "s2s_items", pk: "1", kind: "update", fingerprint: "0".repeat(64) }],
    now: () => new Date("2026-12-01T00:00:00.000Z"),
  });
  return db;
}

test("G1-T1 v2 cross-builder consistency: master and c1 readHighWaterMark agree on a fixture carrying all seven excluded tables", (t) => {
  const db = makeV2FixtureDb(t);
  const masterHwm = readMasterHighWaterMark(db);
  const c1Hwm = readC1HighWaterMark(db);
  assert.deepEqual(masterHwm, c1Hwm);
  assert.equal(MASTER_HWM_DEFINITION, C1_HWM_DEFINITION);
  assert.equal(
    MASTER_HWM_DEFINITION,
    "hwm-v2:exclude=c1_scoped_signed_basis,d1_agent_freeze_drain_coordinator_log,d1_agent_snapshot_gate_log,d1_freeze_drain_coordinator_log,d1_snapshot_gate_log,platform_agent_writer_authority,platform_writer_authority",
  );
  for (const table of MASTER_EXCLUDED_TABLES) {
    assert.equal(masterHwm.tables.some((entry) => entry.table === table), false, `${table} is excluded from the HWM`);
    assert.equal(db.prepare(`select count(*) as n from ${table}`).get().n, 1, `${table} carries a row in the fixture`);
  }
  // The journal and credential-version tables stay in the scan.
  assert.equal(masterHwm.tables.find((entry) => entry.table === "d1_delta_journal").rowCount, 1);
  assert.equal(masterHwm.tables.find((entry) => entry.table === "d1_delta_checkpoint").rowCount, 1);
  assert.equal(masterHwm.tables.find((entry) => entry.table === "platform_credential_versions").rowCount, 1);
  // Both builders' receipts agree on the whole receipt too.
  const args = { snapshotId: SNAPSHOT, checkpointId: CHECKPOINT, outstandingJobs: [], now: FIXED_NOW };
  assert.deepEqual(buildMasterFreezeReceipt(db, args), buildC1FreezeReceipt(db, args));
});

test("G1-T8 v1 receipts are refused on the operational path and verify through the historical path", (t) => {
  const db = makeDb(t);
  assert.equal(MASTER_HWM_V1_DEFINITION, C1_HWM_V1_DEFINITION);
  const fresh = buildMasterFreezeReceipt(db, { snapshotId: SNAPSHOT, checkpointId: CHECKPOINT, outstandingJobs: [] });
  const legacy = toLegacyMasterReceipt(fresh, db);
  const v1Tables = legacy.highWaterMark.tables.filter(({ table }) => table !== "platform_agent_writer_authority");
  const v1Marked = resignFreezeReceipt({
    ...legacy,
    hwmDefinition: MASTER_HWM_V1_DEFINITION,
    highWaterMark: { tables: v1Tables, totalRows: v1Tables.reduce((sum, entry) => sum + entry.rowCount, 0) },
  });
  assert.equal(v1Marked.hwmDefinition, "hwm-v1:exclude=platform_writer_authority,platform_agent_writer_authority");
  for (const verify of [verifyMasterFreezeReceipt, verifyC1FreezeReceipt]) {
    assert.equal(codeOf(() => verify(v1Marked)), "freeze_receipt_invalid");
    assert.match(messageOf(() => verify(v1Marked)), /hwm definition mismatch/);
  }
  for (const verifyHistorical of [verifyMasterFreezeReceiptHistorical, verifyC1FreezeReceiptHistorical]) {
    assert.equal(verifyHistorical(v1Marked), true);
  }
  // A marker-less legacy receipt (v1-scope HWM, digest recomputed):
  // operational refusal, historical verification.
  const legacyReceipt = toLegacyMasterReceipt(fresh, db);
  assert.equal(verifyMasterFreezeReceiptHistorical(legacyReceipt), true);
  assert.equal(verifyC1FreezeReceiptHistorical(legacyReceipt), true);
  assert.equal(codeOf(() => verifyMasterFreezeReceipt(legacyReceipt)), "freeze_receipt_invalid");
  // An unknown definition is refused on both paths.
  const unknown = resignFreezeReceipt({ ...fresh, hwmDefinition: "hwm-v99:exclude=nothing" });
  assert.equal(codeOf(() => verifyMasterFreezeReceipt(unknown)), "freeze_receipt_invalid");
  assert.equal(codeOf(() => verifyMasterFreezeReceiptHistorical(unknown)), "freeze_receipt_invalid");
});

test("R-4b hashes typed row contents regardless of scan order", (t) => {
  const db = makeDb(t);
  db.exec(`create table "r4b notes" (a, b);
    insert into "r4b notes" values ('a|b', 'c'), (9007199254740992, x'aa'), (null, cast(x'80' as text));`);
  const mark = () => readMasterHighWaterMark(db).tables.find((entry) => entry.table === "r4b notes");
  const original = mark();
  assert.match(original.contentSha256, /^[0-9a-f]{64}$/);
  const scanOrder = () => db.prepare('select rowid from "r4b notes"').pluck().all();
  const originalOrder = scanOrder();
  db.pragma("reverse_unordered_selects = ON");
  assert.deepEqual(scanOrder(), originalOrder.toReversed());
  assert.deepEqual(mark(), original);
  for (const statement of [
    `update "r4b notes" set a = 'a', b = 'b|c' where a = 'a|b'`,
    `update "r4b notes" set a = 9007199254740993 where a = 9007199254740992`,
    `update "r4b notes" set b = 'aa' where typeof(b) = 'blob'`,
    `update "r4b notes" set b = cast(x'81' as text) where a is null`,
  ]) {
    const before = mark();
    db.exec(statement);
    const after = mark();
    assert.equal(after.rowCount, before.rowCount);
    assert.equal(after.maxUpdatedAt, null);
    assert.notEqual(after.contentSha256, before.contentSha256);
  }
  assert.deepEqual(readMasterHighWaterMark(db), readC1HighWaterMark(db));
});

test("R-4b binds an accessible rowid used to break a notification ordering tie", (t) => {
  const db = makeDb(t);
  db.exec(`create table r4b_notifications (id text primary key, created_at text);
    insert into r4b_notifications(rowid, id, created_at) values
      (1, 'first', '2026-12-01T00:00:00.000Z'), (2, 'second', '2026-12-01T00:00:00.000Z');
    create table r4b_without_rowid (id text primary key) without rowid;
    insert into r4b_without_rowid values ('without rowid');
    create table r4b_shadowed_rowid (_rowid_ text, rowid text, oid text);
    insert into r4b_shadowed_rowid values ('declared 1', 'declared 2', 'declared 3');`);
  const declared = () => db.prepare("select * from r4b_notifications order by id").all();
  const newest = () => db.prepare("select id from r4b_notifications order by created_at desc, rowid desc limit 1").pluck().get();
  const mark = () => readMasterHighWaterMark(db).tables.find((entry) => entry.table === "r4b_notifications");
  const before = mark();
  const declaredBefore = declared();
  assert.equal(newest(), "second");
  db.exec("update r4b_notifications set rowid = 3 where id = 'first'");
  const after = mark();
  assert.equal(newest(), "first");
  assert.deepEqual(declared(), declaredBefore);
  assert.equal(after.rowCount, before.rowCount);
  assert.notEqual(after.contentSha256, before.contentSha256);
  assert.deepEqual(readMasterHighWaterMark(db), readC1HighWaterMark(db));
});

test("R-4b verifies old v2 receipts only historically and rejects incomplete current marks", (t) => {
  const db = makeDb(t);
  const receipt = buildMasterFreezeReceipt(db, { snapshotId: SNAPSHOT, checkpointId: CHECKPOINT });
  const { tables, totalRows } = receipt.highWaterMark;
  const countOnly = tables.map(({ table, rowCount, maxUpdatedAt }) => ({ table, rowCount, maxUpdatedAt }));
  const historical = resignFreezeReceipt({ ...receipt, highWaterMark: { tables: countOnly, totalRows } });
  const incomplete = resignFreezeReceipt({
    ...receipt,
    highWaterMark: { ...receipt.highWaterMark, tables: countOnly },
  });
  const malformed = resignFreezeReceipt({
    ...receipt,
    highWaterMark: { ...receipt.highWaterMark, tables: [null, ...tables.slice(1)] },
  });
  for (const [verify, verifyHistorical] of [
    [verifyMasterFreezeReceipt, verifyMasterFreezeReceiptHistorical],
    [verifyC1FreezeReceipt, verifyC1FreezeReceiptHistorical],
  ]) {
    assert.equal(verify(receipt), true);
    assert.equal(verifyHistorical(receipt), true);
    assert.equal(verifyHistorical(historical), true);
    assert.equal(codeOf(() => verify(historical)), "freeze_receipt_invalid");
    assert.equal(codeOf(() => verify(incomplete)), "freeze_receipt_invalid");
    assert.equal(codeOf(() => verifyHistorical(incomplete)), "freeze_receipt_invalid");
    assert.equal(codeOf(() => verify(malformed)), "freeze_receipt_invalid");
  }
});

test("G1-T9 definition three-way consistency: parsed HWM_DEFINITION == SQL actual exclusion == documented list", (t) => {
  // (1) The two builders export one definition, derived from one list.
  assert.equal(MASTER_HWM_DEFINITION, C1_HWM_DEFINITION);
  assert.deepEqual(MASTER_EXCLUDED_TABLES, C1_EXCLUDED_TABLES);
  assert.deepEqual([...MASTER_EXCLUDED_TABLES].sort(), [...MASTER_EXCLUDED_TABLES]);
  const parsed = MASTER_HWM_DEFINITION.replace("hwm-v2:exclude=", "").split(",");
  assert.deepEqual(parsed, [...MASTER_EXCLUDED_TABLES]);
  // (2) The SQL scan actually excludes exactly that list, and nothing else.
  const db = makeV2FixtureDb(t);
  const hwm = readMasterHighWaterMark(db);
  const scanned = hwm.tables.map((entry) => entry.table);
  for (const table of MASTER_EXCLUDED_TABLES) {
    assert.equal(scanned.includes(table), false, `${table} is excluded by the SQL scan`);
  }
  const present = db.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name asc").all().map((row) => row.name);
  assert.deepEqual(scanned, present.filter((name) => !MASTER_EXCLUDED_TABLES.includes(name)));
  // (3) The documented list matches.
  const doc = readFileSync(fileURLToPath(new URL("../../docs/D1_FREEZE_HWM_DEFINITION.md", import.meta.url)), "utf8");
  const match = doc.match(/hwm-v2:exclude=([a-z0-9_,]+)/);
  assert.ok(match, "v2 definition string is documented");
  assert.deepEqual(match[1].split(","), [...MASTER_EXCLUDED_TABLES]);
});
