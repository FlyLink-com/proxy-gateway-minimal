// E4 rollback drills — shared harness (FL-ENGINEERING-CLOSURE-002, E4 lane).
//
// Every drill runs locally against synthetic throwaway SQLite databases
// built by this harness. Nothing here connects to BWH, a Worker, or any
// real D1 database, and no production SQLite file, backup, or secret ever
// enters a drill artifact. The phase machine, the coordinator, the freeze
// receipt, and the store fences are the REAL repository implementations
// (same code production would run); only the databases, the rows, the
// Worker version registry, and the D1-side write gate are synthetic
// models, and each model is labelled where it is used.
//
// Dual-authority note (observed in-tree, 75685dce): the coordinator moves
// the Agent table (platform_agent_writer_authority) while the
// subscription-control store fences on the Shared table
// (platform_writer_authority); no in-tree code transitions both
// atomically. The drills install both tables and transition them in
// lockstep (Agent first, then Shared), asserting they agree on phase and
// epoch after every transition — i.e. the drills model the intended
// lockstep invariant (the staged preflight asserts the same agreement).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

import {
  WRITER_PHASES,
  ensureWriterAuthority as ensureAgentAuthority,
  readWriterAuthority as readAgentAuthority,
  transitionWriterAuthority as transitionAgentAuthority,
  guardedTransaction,
} from "../../server/services/platform/c1-agent-writer-authority.mjs";
import {
  ensureWriterAuthority as ensureSharedAuthority,
  readWriterAuthority as readSharedAuthority,
  transitionWriterAuthority as transitionSharedAuthority,
} from "../../server/services/platform/single-writer-authority.mjs";
import {
  buildWriteLockReceipt,
  buildSchedulerQuiescenceReceipt,
  buildCallbackDrainReceipt,
  buildHwmCompletenessReceipt,
  buildFreezeReadinessBundle,
  SCHEDULER_JOBS,
  UNFENCED_WRITER_BASELINE,
} from "../../server/services/platform/d1-stage2-freeze-drain.mjs";
import {
  ensureCredentialVersionTracking,
  buildCredentialVersionManifest,
} from "../../server/services/platform/d1-stage2-credential-reconciliation.mjs";
import { ensureDeltaJournal } from "../../server/services/platform/d1-card8-delta-journal.mjs";
import { SNAPSHOT_FIXTURE_DDL } from "../../server/services/platform/d1-stage2-source-manifest.mjs";
import {
  VERIFICATION_CHECK_IDS,
  buildSnapshotGateManifest,
  buildWriterCoverageMatrix,
  createDrainTracker,
  buildDeltaCatchupReport,
  buildTwoSidedVerificationReport,
  createFreezeDrainCoordinator,
  verifyCoordinatorLog,
  verifyCoordinatorReceipt,
  readCoordinatorLog,
} from "../../server/services/platform/c1/d1-card9-freeze-drain-coordinator.mjs";
import { createSqliteSubscriptionControlStore } from "../../server/services/platform/subscription-control-db.mjs";
import { verifyV5FreezeHwm } from "../../server/services/platform/c1/writer-freeze-receipt.mjs";

export const E4_SNAPSHOT_ID = "s2s-e4-drill-snapshot-001";
export const E4_CHECKPOINT_ID = "s2s-e4-drill-checkpoint-001";
export const E4_NOW_ISO = "2026-12-02T00:00:00.000Z";

export function codeOf(fn) {
  try {
    fn();
  } catch (error) {
    return error?.code ?? error?.message ?? String(error);
  }
  return null;
}

export function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function makeClock(startIso = E4_NOW_ISO) {
  let nowMs = Date.parse(startIso);
  return {
    now: () => new Date(nowMs),
    advance: (ms) => { nowMs += ms; },
  };
}

function seedCredentialRow(db, { requestId, channelRef, credentialRef }) {
  db.prepare(`insert into platform_portal_edge_credentials
    (request_id, edge_channel_ref, edge_credential_ref, edge_material_digest, ordinal)
    values (?, ?, ?, ?, ?)`).run(
    requestId, channelRef, credentialRef, "sha256:e4-synthetic-material", 0,
  );
}

// --- Drill databases -------------------------------------------------------

export function makeTempDir(prefix) {
  const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// Coordinator drill DB: business tables + credential fixture + BOTH
// authority tables + coordinator. The store is NOT installed here (its
// DDL would collide with the coordinator fixture); store drills use
// makeStoreDb() below.
export function makeCoordinatorDb({ snapshotId = E4_SNAPSHOT_ID } = {}) {
  const dir = makeTempDir("e4-coordinator");
  const path = join(dir, "bwh.sqlite");
  const db = new Database(path);
  db.pragma("foreign_keys = ON");
  db.exec(`create table s2s_items (id integer primary key, value text not null, updated_at text not null);
    create table s2s_notes (id integer primary key, body text not null);`);
  db.prepare("insert into s2s_items (id, value, updated_at) values (1, 'a', '2026-12-02T00:00:00.000Z'), (2, 'b', '2026-12-02T00:01:00.000Z')").run();
  db.prepare("insert into s2s_notes (id, body) values (1, 'n')").run();
  db.exec(SNAPSHOT_FIXTURE_DDL.platform_portal_edge_credentials);
  ensureCredentialVersionTracking(db);
  seedCredentialRow(db, { requestId: "e4-request-001", channelRef: "e4-channel-a", credentialRef: "e4-cred-001" });
  seedCredentialRow(db, { requestId: "e4-request-002", channelRef: "e4-channel-a", credentialRef: "e4-cred-002" });
  ensureAgentAuthority(db);
  ensureSharedAuthority(db);
  const clock = makeClock();
  const coordinator = createFreezeDrainCoordinator(db, { snapshotId, now: clock.now });
  return {
    db, dir, path, coordinator, clock, snapshotId,
    checkpointId: E4_CHECKPOINT_ID,
    cleanup() {
      try { if (db.open) db.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// Store drill DB: real subscription-control schema + BOTH authority
// tables. No coordinator (the store fences on the Shared table).
export function makeStoreDb() {
  const dir = makeTempDir("e4-store");
  const path = join(dir, "store.sqlite");
  const db = new Database(path);
  db.pragma("foreign_keys = ON");
  ensureAgentAuthority(db);
  ensureSharedAuthority(db);
  const store = createSqliteSubscriptionControlStore({ database: db });
  const clock = makeClock();
  return {
    db, dir, path, store, clock,
    cleanup() {
      try { store.close(); } catch {}
      try { if (db.open) db.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// D1-side mirror DB (MODEL): a second SQLite file carrying the same
// Agent authority record, standing in for the Worker-side phase view
// (workers/control-plane/src/writer-authority.mjs enforces the phase on
// D1). Transitions on the mirror are driven by the drill in lockstep
// with the coordinator's decisions; the mirror is NOT the real Worker.
export function makeD1MirrorDb() {
  const dir = makeTempDir("e4-d1mirror");
  const path = join(dir, "d1.sqlite");
  const db = new Database(path);
  db.pragma("foreign_keys = ON");
  db.exec(`create table d1_orders (id integer primary key, order_ref text not null unique, amount_coins integer not null, status text not null, created_at text not null);
    create table d1_sessions (id integer primary key, session_ref text not null unique, created_at text not null);`);
  ensureAgentAuthority(db);
  const writeLog = [];
  return {
    db, dir, path, writeLog,
    // Model D1-side write gate: only D1_ACTIVE admits a D1 write.
    write(orderRef, amountCoins, createdAt) {
      const current = readAgentAuthority(db);
      if (current.phase !== WRITER_PHASES.D1_ACTIVE) {
        throw new Error(`d1_write_refused: D1 writes require phase D1_ACTIVE, current phase is ${current.phase} (epoch ${current.epoch})`);
      }
      db.prepare("insert into d1_orders (order_ref, amount_coins, status, created_at) values (?, ?, 'applied', ?)").run(orderRef, amountCoins, createdAt);
      writeLog.push({ orderRef, amountCoins, createdAt });
      return writeLog.length;
    },
    cleanup() {
      try { if (db.open) db.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// --- Lockstep authority transitions ---------------------------------------

export function readBothAuthorities(db) {
  return { agent: readAgentAuthority(db), shared: readSharedAuthority(db) };
}

export function assertAuthoritiesAgree(db) {
  const { agent, shared } = readBothAuthorities(db);
  if (agent.phase !== shared.phase || agent.epoch !== shared.epoch || agent.authority !== shared.authority) {
    throw new Error(`authority tables diverged: agent=${agent.phase}/${agent.epoch}/${agent.authority} shared=${shared.phase}/${shared.epoch}/${shared.authority}`);
  }
  return { agent, shared };
}

// Transition BOTH authority tables to the same phase in lockstep
// (Agent first, then Shared) and assert they agree afterwards. This is
// the drill's model of the production operator flow; no in-tree code
// performs an atomic cross-table transition.
export function transitionBoth(db, { to, expectedEpoch, receiptRef = "", now = () => new Date() } = {}) {
  const agent = transitionAgentAuthority(db, { to, expectedEpoch, receiptRef, now });
  const shared = transitionSharedAuthority(db, { to, expectedEpoch, receiptRef, now });
  assertAuthoritiesAgree(db);
  return { agent, shared };
}

// BWH business write through the REAL fence: phase must be BWH_ACTIVE
// (and the epoch must match when supplied), otherwise the write is
// refused before any business row lands.
export function bwhWrite(db, { epoch, fn }) {
  return guardedTransaction(db, epoch, fn);
}

// --- Coordinator fixture builders (same pattern as the coordinator's own
// tests: synthetic s2s/e4 rows, real builders, real verification) --------

export function buildBundleFor(db, snapshotId, checkpointId, { withCredentialHash = true } = {}) {
  // A2 step (production executor d1-freeze-executor.mjs:830): the
  // journal tables must exist before the bundle's write-lock receipt
  // scans the table set — the reverse-direction gap (D-3 §4.1), which
  // only the bundle side can guarantee.
  ensureDeltaJournal(db);
  const writeLock = buildWriteLockReceipt(db, { snapshotId, checkpointId, outstandingJobs: [] });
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
  const credentialManifestHash = withCredentialHash
    ? buildCredentialVersionManifest(db, { snapshotId }).manifestHash
    : undefined;
  return buildFreezeReadinessBundle({ snapshotId, writeLock, schedulerQuiescence, callbackDrain, hwmCompleteness, credentialManifestHash });
}

const FENCED_REF = "decisions/D3_28_ITEMS_DISPOSITION_R7_2026-11-24.md (R7-approved writer dispositions)";
export function closedCoverage() {
  const fenced = Object.fromEntries(
    UNFENCED_WRITER_BASELINE.map((entry) => entry.id).filter((id) => id !== "U-F17").map((id) => [id, FENCED_REF]),
  );
  return buildWriterCoverageMatrix({ fenced });
}

export function drainedTracker(clock) {
  const tracker = createDrainTracker({ timeoutMs: 60000, now: clock.now });
  tracker.registerWrite("e4-tx-1");
  tracker.registerCallback("e4-cb-1");
  tracker.settleWrite("e4-tx-1");
  tracker.settleCallback("e4-cb-1");
  tracker.markSchedulerQuiesced();
  tracker.recordHwmObservation({ rowCounts: { s2s_items: 2 }, maxUpdatedAt: { s2s_items: "2026-12-02T00:01:00.000Z" } });
  tracker.recordHwmObservation({ rowCounts: { s2s_items: 2 }, maxUpdatedAt: { s2s_items: "2026-12-02T00:01:00.000Z" } });
  return tracker;
}

export function passingVerification(freezeReceiptDigest, snapshotId, manifestDigest, v5Detail) {
  return buildTwoSidedVerificationReport({
    snapshotId,
    context: freezeReceiptDigest ? { kind: "freeze-switch", freezeReceiptDigest, manifestDigest } : null,
    checks: Object.fromEntries(VERIFICATION_CHECK_IDS.map((id) => [id, { passed: true, detail: id === "V-5" && v5Detail ? v5Detail : `e4 synthetic ${id}` }])),
  });
}

export function appliedDelta(freezeReceiptDigest, snapshotId, manifestDigest) {
  return buildDeltaCatchupReport({
    snapshotId,
    freezeReceiptDigest,
    manifestDigest,
    items: [{ table: "s2s_items", pk: "2", disposition: "applied" }],
  });
}

export function recoveryVerification(trigger, epoch, recoveryReceiptDigest, snapshotId, v5Detail) {
  return buildTwoSidedVerificationReport({
    snapshotId,
    checks: Object.fromEntries(VERIFICATION_CHECK_IDS.map((id) => [id, { passed: true, detail: id === "V-5" && v5Detail ? v5Detail : `e4 synthetic ${id}` }])),
    context: { kind: "recovery-resume", epoch, trigger, recoveryReceiptDigest },
  });
}

// G2 check #3 (PR-6): the R1 observation for the drill, same pattern
// as the T2 prepare evidence in driveToD1 above — a real HWM
// observation, null intent/drainDigest (no basis/drain gate here),
// observedBy "v5-r1". Check #3 re-reads again in-transaction
// before committing R1. frozenEpoch is the FROZEN epoch (B4-F1):
// the T1 receipt records the pre-freeze epoch.
export function r1Evidence(ctx) {
  const { evidence } = verifyV5FreezeHwm(ctx.db, {
    snapshotId: ctx.snapshotId,
    freezeReceipt: ctx.result.freezeReceipt,
    frozenEpoch: ctx.result.freezeReceipt.epoch + 1,
    intent: null,
    drainDigest: null,
    observedBy: "v5-r1",
    evidenceKind: "c1",
    now: ctx.clock.now,
  });
  return evidence;
}

export function freezeHappy(ctx) {
  const { db, coordinator, clock, snapshotId, checkpointId } = ctx;
  const result = coordinator.freeze({
    readinessBundle: buildBundleFor(db, snapshotId, checkpointId),
    coverageMatrix: closedCoverage(),
    drainTracker: drainedTracker(clock),
    checkpointId,
  });
  // Keep the Shared authority table in lockstep with the coordinator's
  // Agent-table T1 transition (epoch 1 -> 2, BWH_ACTIVE -> FROZEN).
  transitionSharedAuthority(db, { to: WRITER_PHASES.FROZEN, expectedEpoch: 1, receiptRef: result.coordinatorReceipt.receiptDigest, now: clock.now });
  assertAuthoritiesAgree(db);
  return { ...ctx, result };
}

export function bindFrozenSnapshot(ctx) {
  const { db, coordinator, result, snapshotId, checkpointId } = ctx;
  const schedulerQuiescence = buildSchedulerQuiescenceReceipt({
    snapshotId,
    evidence: Object.fromEntries(SCHEDULER_JOBS.map((job) => [job.id, true])),
  });
  const callbackDrain = buildCallbackDrainReceipt({ snapshotId, callbacks: [] });
  const instruction = coordinator.issueSnapshotGateInstruction({
    freezeReceipt: result.freezeReceipt,
    schedulerQuiescence,
    callbackDrain,
    operator: "e4-operator-001",
    windowStart: "2026-12-02T00:05:00.000Z",
    windowEnd: "2026-12-02T00:10:00.000Z",
  });
  const manifest = buildSnapshotGateManifest({
    snapshotId,
    checkpointId,
    freezeReceiptDigest: result.freezeReceipt.receiptDigest,
    basename: "e4-snapshot.sqlite",
    sha256: "b".repeat(64),
    byteCount: 4096,
    createdAt: "2026-12-02T00:05:00.000Z",
    quickCheck: true,
    foreignKeys: true,
    schemaVersion: 1,
    journalMode: "delete",
  });
  return coordinator.bindSnapshotManifest({
    instruction,
    manifest,
    acceptance: { quickCheck: true, foreignKeys: true },
  });
}

export function driveToD1(ctx) {
  const frozen = freezeHappy(ctx);
  const { manifestDigest } = bindFrozenSnapshot(frozen);
  // G2 check #2 (PR-5): the drill harness has no basis and no drain
  // gate, so its c1 evidence carries null intent/drainDigest — never
  // invented values. The HWM observation itself is real, and check #2
  // re-reads again in-transaction before committing T2.
  const { evidence } = verifyV5FreezeHwm(frozen.db, {
    snapshotId: frozen.snapshotId,
    freezeReceipt: frozen.result.freezeReceipt,
    frozenEpoch: readAgentAuthority(frozen.db).epoch,
    intent: null,
    drainDigest: null,
    observedBy: "v5-prepare",
    evidenceKind: "c1",
    now: frozen.clock.now,
  });
  const switched = frozen.coordinator.switchToD1({
    deltaReport: appliedDelta(frozen.result.freezeReceipt.receiptDigest, frozen.snapshotId, manifestDigest),
    verificationReport: passingVerification(frozen.result.freezeReceipt.receiptDigest, frozen.snapshotId, manifestDigest, `v5:${evidence.evidenceDigest}`),
    c1ApprovalRef: "e4-c1-approval-001",
    handover: { verifiedBy: "e4-reviewer-001", verifiedAt: "2026-12-02T00:05:00.000Z", receiptRef: "e4-handover-001" },
    freezeReceipt: frozen.result.freezeReceipt,
    v5PrepareEvidence: evidence,
  });
  // Lockstep: Shared table follows the coordinator's Agent-table T2
  // transition (epoch 2 -> 3, FROZEN -> D1_ACTIVE).
  transitionSharedAuthority(frozen.db, { to: WRITER_PHASES.D1_ACTIVE, expectedEpoch: 2, receiptRef: switched.coordinatorReceipt.receiptDigest, now: frozen.clock.now });
  assertAuthoritiesAgree(frozen.db);
  return { ...frozen, switched };
}

// Verify the coordinator log is intact and every coordinator receipt
// object issued during the drill still verifies against the stored log.
// `receipts` are the coordinatorReceipt objects returned by the
// coordinator's transition methods. Returns {log, verified}.
export function verifyAllCoordinatorReceipts(db, receipts) {
  const log = verifyCoordinatorLog(db);
  const stored = readCoordinatorLog(db);
  const verified = receipts.map((receipt) => verifyCoordinatorReceipt(db, receipt));
  return { log, storedEntries: stored.length, verified };
}

export function verifyReceiptObject(db, receipt) {
  return verifyCoordinatorReceipt(db, receipt);
}

// --- Fingerprint / dump / seal / verify (D-5, D-6) ------------------------

function canonicalValue(value) {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return `blob:${value.toString("hex")}`;
  if (typeof value === "number" || typeof value === "string") return value;
  return String(value);
}

function userTables(db) {
  return db.prepare(`
    select name, sql from main.sqlite_master
    where type = 'table' and name not like 'sqlite_%'
    order by name
  `).all();
}

export function fingerprintTables(db) {
  const tables = {};
  for (const { name } of userTables(db)) {
    const withoutRowid = /without\s+rowid/i.test(
      db.prepare("select sql from main.sqlite_master where type = 'table' and name = ?").get(name)?.sql ?? "",
    );
    let rows;
    try {
      rows = withoutRowid
        ? db.prepare(`select * from "${name}"`).all()
        : db.prepare(`select * from "${name}" order by rowid`).all();
    } catch {
      rows = db.prepare(`select * from "${name}"`).all();
    }
    const canonical = JSON.stringify(rows.map((row) => Object.fromEntries(
      Object.entries(row).map(([k, v]) => [k, canonicalValue(v)]),
    )));
    tables[name] = { rows: rows.length, hash: sha256Hex(canonical) };
  }
  return tables;
}

export function fingerprintDb(db) {
  const tables = fingerprintTables(db);
  const schemaRows = db.prepare(`
    select type, name, tbl_name, sql from main.sqlite_master
    where name not like 'sqlite_%' order by type, name
  `).all();
  const schemaHash = sha256Hex(JSON.stringify(schemaRows));
  const triggers = db.prepare(`
    select name, tbl_name, sql from main.sqlite_master
    where type = 'trigger' order by name
  `).all().map((t) => ({ name: t.name, table: t.tbl_name, sql: t.sql }));
  const authority = {
    agent: readAgentAuthority(db),
    shared: readSharedAuthority(db),
  };
  return { tables, schemaHash, triggers, authority };
}

function sqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  if (Buffer.isBuffer(value)) return `X'${value.toString("hex")}'`;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("cannot dump non-finite number");
    return String(value);
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function dumpSql(db) {
  const lines = ["PRAGMA foreign_keys=OFF;", "BEGIN TRANSACTION;"];
  // Schema first, but triggers LAST: the authority tables carry
  // before-insert guards that would refuse the restore INSERTs if the
  // triggers already existed. Data lands before any trigger is created,
  // so a restore re-creates the sealed state instead of tripping the
  // runtime guards. Foreign keys stay off for the whole restore.
  const tableDdl = db.prepare(`
    select sql from main.sqlite_master
    where type = 'table' and sql is not null and name not like 'sqlite_%'
    order by name
  `).all();
  for (const { sql } of tableDdl) lines.push(`${sql};`);
  for (const { name } of userTables(db)) {
    const withoutRowid = /without\s+rowid/i.test(
      db.prepare("select sql from main.sqlite_master where type = 'table' and name = ?").get(name)?.sql ?? "",
    );
    let rows;
    try {
      rows = withoutRowid
        ? db.prepare(`select * from "${name}"`).all()
        : db.prepare(`select * from "${name}" order by rowid`).all();
    } catch {
      rows = db.prepare(`select * from "${name}"`).all();
    }
    for (const row of rows) {
      const cols = Object.keys(row).map((c) => `"${c}"`).join(", ");
      const vals = Object.values(row).map(sqlLiteral).join(", ");
      lines.push(`INSERT INTO "${name}" (${cols}) VALUES (${vals});`);
    }
  }
  // Indexes, views, then triggers — after the data.
  const otherObjects = db.prepare(`
    select sql from main.sqlite_master
    where sql is not null and name not like 'sqlite_%' and type != 'table'
    order by case type when 'index' then 0 when 'view' then 1 when 'trigger' then 2 else 3 end, name
  `).all();
  for (const { sql } of otherObjects) lines.push(`${sql};`);
  lines.push("COMMIT;");
  return `${lines.join("\n")}\n`;
}

export function sealExport(db, outDir, label) {
  mkdirSync(outDir, { recursive: true });
  const fingerprint = fingerprintDb(db);
  const sql = dumpSql(db);
  const exportPath = join(outDir, "export.sql");
  writeFileSync(exportPath, sql, "utf8");
  const manifest = {
    kind: "e4-sealed-export",
    label,
    createdAt: new Date().toISOString(),
    exportFile: "export.sql",
    sha256: sha256Hex(sql),
    byteCount: Buffer.byteLength(sql, "utf8"),
    tables: fingerprint.tables,
    schemaHash: fingerprint.schemaHash,
    triggers: fingerprint.triggers,
    authority: {
      agent: { phase: fingerprint.authority.agent.phase, epoch: fingerprint.authority.agent.epoch },
      shared: { phase: fingerprint.authority.shared.phase, epoch: fingerprint.authority.shared.epoch },
    },
  };
  writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { exportPath, manifestPath: join(outDir, "manifest.json"), manifest };
}

// Restore a sealed export into a fresh database file and verify the
// four D-5 items: (a) data row counts + row hashes, (b) DDL zero diff,
// (c) triggers identical, (d) authority/gate readback identical.
export function verifySealedExport(exportDir, targetPath) {
  const manifest = JSON.parse(readFileSync(join(exportDir, "manifest.json"), "utf8"));
  const sql = readFileSync(join(exportDir, "export.sql"), "utf8");
  if (sha256Hex(sql) !== manifest.sha256) {
    return { pass: false, checks: [{ item: "export-integrity", pass: false, detail: "export.sql SHA-256 does not match manifest" }] };
  }
  if (existsSync(targetPath)) rmSync(targetPath, { force: true });
  const db = new Database(targetPath);
  try {
    db.exec(sql);
    const fingerprint = fingerprintDb(db);
    const checks = [];
    checks.push({
      item: "a-data",
      pass: JSON.stringify(fingerprint.tables) === JSON.stringify(manifest.tables),
      detail: `tables=${Object.keys(fingerprint.tables).length} rows=${Object.values(fingerprint.tables).reduce((n, t) => n + t.rows, 0)}`,
    });
    checks.push({
      item: "b-ddl",
      pass: fingerprint.schemaHash === manifest.schemaHash,
      detail: `schemaHash ${fingerprint.schemaHash.slice(0, 16)}…`,
    });
    const triggerNames = fingerprint.triggers.map((t) => t.name);
    checks.push({
      item: "c-triggers",
      pass: JSON.stringify(fingerprint.triggers) === JSON.stringify(manifest.triggers),
      detail: `triggers=${triggerNames.length} [${triggerNames.join(", ")}]`,
    });
    checks.push({
      item: "d-authority",
      pass: fingerprint.authority.agent.phase === manifest.authority.agent.phase
        && fingerprint.authority.agent.epoch === manifest.authority.agent.epoch
        && fingerprint.authority.shared.phase === manifest.authority.shared.phase
        && fingerprint.authority.shared.epoch === manifest.authority.shared.epoch,
      detail: `agent=${fingerprint.authority.agent.phase}/${fingerprint.authority.agent.epoch} shared=${fingerprint.authority.shared.phase}/${fingerprint.authority.shared.epoch}`,
    });
    return { pass: checks.every((c) => c.pass), checks, manifest };
  } finally {
    try { if (db.open) db.close(); } catch {}
  }
}

// --- Worker version registry simulation (D-3) ------------------------------
//
// MODEL: the registry replays the REAL deployment history
// (t08-01-deployments.json: 9 deployments, version ids, percentages,
// timestamps). The per-version binding snapshot is an OPAQUE SYNTHETIC
// label (sha256 of the version id + a fixed tag) — it stands in for the
// real Cloudflare binding, which this drill cannot read without a token.
// The drill proves the rollback PROCEDURE preserves the binding
// reference of the rollback target; it does NOT prove the live
// Cloudflare bindings. A live rollback is D-4 (production window).

export function buildVersionRegistry(deployments) {
  const sorted = [...deployments].sort((a, b) => Date.parse(a.created_on) - Date.parse(b.created_on));
  const versions = new Map();
  for (const deployment of sorted) {
    for (const version of deployment.versions) {
      if (!versions.has(version.version_id)) {
        versions.set(version.version_id, {
          versionId: version.version_id,
          firstSeen: deployment.created_on,
          // Synthetic opaque binding label — NOT a real Cloudflare binding.
          bindingDigest: sha256Hex(`e4-synthetic-binding:${version.version_id}`),
        });
      }
      versions.get(version.version_id).lastPercentage = version.percentage;
      versions.get(version.version_id).lastSeen = deployment.created_on;
    }
  }
  const latest = sorted[sorted.length - 1];
  const current100 = latest.versions.find((v) => v.percentage === 100)?.version_id ?? null;
  return {
    versions,
    history: sorted,
    current100,
    deployments: [],
    // The D1-side write log this registry must never touch.
    d1WriteLogLengthAtBuild: null,
  };
}

export function deployCandidateVersion(registry, { versionId, percentage }) {
  if (registry.versions.has(versionId)) {
    throw new Error(`candidate version ${versionId} already exists in the registry`);
  }
  registry.versions.set(versionId, {
    versionId,
    firstSeen: new Date().toISOString(),
    bindingDigest: sha256Hex(`e4-synthetic-binding:${versionId}`),
    lastPercentage: percentage,
    lastSeen: new Date().toISOString(),
  });
  registry.deployments.push({ kind: "candidate-deploy", versionId, percentage, at: new Date().toISOString() });
  return registry.versions.get(versionId);
}

export function promoteVersion(registry, versionId, percentage) {
  const version = registry.versions.get(versionId);
  if (!version) throw new Error(`unknown version ${versionId}`);
  version.lastPercentage = percentage;
  if (percentage === 100) registry.current100 = versionId;
  registry.deployments.push({ kind: "promote", versionId, percentage, at: new Date().toISOString() });
  return version;
}

export function rollbackVersion(registry, targetVersionId) {
  const target = registry.versions.get(targetVersionId);
  if (!target) throw new Error(`rollback target ${targetVersionId} is not a known version`);
  const previous100 = registry.current100;
  const targetBindingBefore = target.bindingDigest;
  registry.current100 = targetVersionId;
  registry.deployments.push({ kind: "rollback", from: previous100, to: targetVersionId, at: new Date().toISOString() });
  return {
    previous100,
    current100: registry.current100,
    targetBindingUnchanged: registry.versions.get(targetVersionId).bindingDigest === targetBindingBefore,
    targetBindingDigest: target.bindingDigest,
  };
}
