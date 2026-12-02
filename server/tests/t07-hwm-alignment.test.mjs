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
  readHighWaterMark as readMasterHighWaterMark,
  buildFreezeReceipt as buildMasterFreezeReceipt,
  verifyFreezeReceipt as verifyMasterFreezeReceipt,
} from "../services/platform/writer-freeze-receipt.mjs";
import {
  HWM_DEFINITION as C1_HWM_DEFINITION,
  readHighWaterMark as readC1HighWaterMark,
  buildFreezeReceipt as buildC1FreezeReceipt,
  verifyFreezeReceipt as verifyC1FreezeReceipt,
} from "../services/platform/c1/writer-freeze-receipt.mjs";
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

test("T07-3 a legacy master-definition bundle is refused by the c1 coordinator with freeze_t1_hwm_moved", (t) => {
  const clock = makeClock(t);
  const db = makeDb(t);
  const coordinator = createAgentCoordinator(db, { snapshotId: SNAPSHOT, now: clock.now });
  const fresh = buildMasterFreezeReceipt(db, { snapshotId: SNAPSHOT, checkpointId: CHECKPOINT, outstandingJobs: [] });
  const legacyReceipt = toLegacyMasterReceipt(fresh, db);
  // The legacy receipt is internally consistent (it still verifies: a
  // missing marker is tolerated for pre-fix historical receipts).
  assert.equal(verifyMasterFreezeReceipt(legacyReceipt), true);
  assert.equal(legacyReceipt.highWaterMark.totalRows, fresh.highWaterMark.totalRows + 1);
  const bundle = buildBundleFor(db, SNAPSHOT, { writeLockReceipt: legacyReceipt });
  assert.equal(codeOf(() => coordinator.freeze(freezeArgs(db, clock, bundle))), "freeze_t1_hwm_moved");
  assert.deepEqual(
    [readAgentWriterAuthority(db).phase, readAgentWriterAuthority(db).epoch],
    ["BWH_ACTIVE", 1],
  );
  assert.equal(coordinator.readLog().length, 0);
});

test("T07-3b a legacy master-definition bundle is refused by the master coordinator with freeze_t1_hwm_moved", (t) => {
  const clock = makeClock(t);
  const db = makeDb(t);
  const coordinator = createMasterCoordinator(db, { snapshotId: SNAPSHOT, now: clock.now });
  const fresh = buildMasterFreezeReceipt(db, { snapshotId: SNAPSHOT, checkpointId: CHECKPOINT, outstandingJobs: [] });
  const legacyReceipt = toLegacyMasterReceipt(fresh, db);
  const bundle = buildBundleFor(db, SNAPSHOT, { writeLockReceipt: legacyReceipt });
  assert.equal(codeOf(() => coordinator.freeze(freezeArgs(db, clock, bundle))), "freeze_t1_hwm_moved");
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

test("T07-6 a legacy receipt without hwmDefinition still verifies (historical evidence stays verifiable)", (t) => {
  const db = makeDb(t);
  const fresh = buildMasterFreezeReceipt(db, { snapshotId: SNAPSHOT, checkpointId: CHECKPOINT, outstandingJobs: [] });
  const legacyReceipt = toLegacyMasterReceipt(fresh, db);
  assert.equal(legacyReceipt.hwmDefinition, undefined);
  assert.equal(verifyMasterFreezeReceipt(legacyReceipt), true);
  assert.equal(verifyC1FreezeReceipt(legacyReceipt), true);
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
//   (b) both carry the same hwmDefinition (hwm-v1, both authority
//       tables excluded);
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

  assert.equal(MASTER_HWM_DEFINITION, "hwm-v1:exclude=platform_writer_authority,platform_agent_writer_authority");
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
