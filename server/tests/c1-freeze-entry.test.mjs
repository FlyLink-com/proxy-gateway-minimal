// C1 freeze entry tests (T07).
//
// All fixtures are synthetic (s2s- prefix). No production data, no real
// credential material, no network, no E4/D1 calls. Databases are
// in-memory; the durable Agent authority guard is the real
// c1-agent-writer-authority implementation, so epoch +1 is enforced by
// the same trigger the C1 path uses. The entry under test is
// tools/d1-stage2/c1-freeze-entry.mjs; nothing here calls the admin
// freeze route or the shared freeze executor.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Writable } from "node:stream";

import {
  C1FreezeEntryError,
  createC1FreezeFixture,
  parseC1FreezeEntryArgs,
  runC1FreezeEntry,
  runC1FreezeEntryCli,
} from "../../tools/d1-stage2/c1-freeze-entry.mjs";
import {
  readWriterAuthority,
  transitionWriterAuthority,
} from "../services/platform/c1-agent-writer-authority.mjs";
import { ensureWriterAuthority as ensureSharedWriterAuthority } from "../services/platform/single-writer-authority.mjs";
import {
  readHighWaterMark as readC1HighWaterMark,
  verifyFreezeReceipt,
} from "../services/platform/c1/writer-freeze-receipt.mjs";
import { readHighWaterMark as readMasterHighWaterMark } from "../services/platform/writer-freeze-receipt.mjs";
import {
  COORDINATOR_LOG_TABLE,
  readCoordinatorLog,
  verifyCoordinatorLog,
  verifyCoordinatorReceipt,
} from "../services/platform/c1/d1-card9-freeze-drain-coordinator.mjs";

const TARGET = "synthetic-c1-freeze-e2e-001";
const OPERATOR = "s2s-t07-operator";
const SNAPSHOT = "s2s-c1-freeze-001";
const CHECKPOINT = "s2s-c1-freeze-checkpoint-001";

function makeClock() {
  let nowMs = Date.parse("2026-12-01T00:00:00.000Z");
  // Ticking clock: each now() call advances 1ms, mirroring real time so
  // the entry pre-check receipt and the T1 receipt built later carry
  // different timestamps (and therefore different digests).
  const now = () => new Date(nowMs++);
  return {
    now,
    advance(ms) { nowMs += ms; },
  };
}

function codeOf(fn) {
  try {
    fn();
  } catch (error) {
    return error?.code;
  }
  return null;
}

function tableNames(db) {
  return db.prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name asc").all().map((row) => row.name);
}

function collectStream() {
  let data = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      data += String(chunk);
      callback();
    },
  });
  return { stream, text: () => data };
}

test("E2E execute: gates pass, T1 freezes the Agent authority, both receipts verify", (t) => {
  const clock = makeClock();
  const { db, close } = createC1FreezeFixture({ now: clock.now });
  t.after(close);
  const before = readWriterAuthority(db);
  assert.equal(before.phase, "BWH_ACTIVE");

  const report = runC1FreezeEntry({
    target: TARGET,
    mode: "execute",
    operator: OPERATOR,
    snapshotId: SNAPSHOT,
    checkpointId: CHECKPOINT,
    now: clock.now,
    db,
  });

  assert.equal(report.status, "FROZEN");
  assert.equal(report.mode, "execute");
  assert.equal(report.target, TARGET);
  assert.equal(report.phaseTransition, "T1 BWH_ACTIVE -> FROZEN");
  // Epoch is live-read, never hard-coded: the freeze lands exactly one
  // past whatever the durable record held before the run.
  assert.equal(report.authorityAfter.phase, "FROZEN");
  assert.equal(report.authorityAfter.epoch, before.epoch + 1);
  assert.equal(report.authorityBefore.epoch, before.epoch);
  for (const gate of ["target", "authority", "credentialManifest", "hwmStability", "readinessBundle", "coverage", "drain"]) {
    assert.equal(report.gates[gate].passed, true, `gate ${gate} must pass`);
  }
  // The T1 freeze receipt is the structured output and verifies
  // standalone; its HWM excludes both authority tables.
  assert.equal(verifyFreezeReceipt(report.freezeReceipt), true);
  assert.equal(report.freezeReceiptVerified, true);
  assert.equal(report.freezeReceipt.phase, "BWH_ACTIVE");
  assert.equal(report.freezeReceipt.epoch, before.epoch);
  const hwmTables = report.freezeReceipt.highWaterMark.tables.map((entry) => entry.table);
  assert.ok(!hwmTables.includes("platform_agent_writer_authority"), "C1 HWM excludes the Agent authority table");
  assert.ok(!hwmTables.includes("platform_writer_authority"), "C1 HWM excludes the shared authority table");
  assert.equal(typeof report.entryReceiptDigest, "string");
  assert.match(report.entryReceiptDigest, /^[0-9a-f]{64}$/);
  assert.notEqual(report.entryReceiptDigest, report.freezeReceipt.receiptDigest);
  // The coordinator receipt verifies against the durable Agent log.
  assert.equal(verifyCoordinatorReceipt(db, report.coordinatorReceipt).valid, true);
  assert.equal(report.coordinatorReceiptVerified, true);
  assert.equal(report.coordinatorReceipt.transitionId, "T1");
  assert.equal(report.coordinatorReceipt.from, "BWH_ACTIVE");
  assert.equal(report.coordinatorReceipt.to, "FROZEN");
  assert.equal(report.coordinatorReceipt.fromEpoch, before.epoch);
  assert.equal(report.coordinatorReceipt.toEpoch, before.epoch + 1);
  assert.equal(report.coordinatorLog.table, COORDINATOR_LOG_TABLE);
  assert.equal(report.coordinatorLog.table, "d1_agent_freeze_drain_coordinator_log");
  assert.equal(report.coordinatorLog.verified, true);
  assert.equal(verifyCoordinatorLog(db).valid, true);
  const entries = readCoordinatorLog(db);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].transitionId, "T1");
  // Durable state agrees with the report.
  const after = readWriterAuthority(db);
  assert.equal(after.phase, "FROZEN");
  assert.equal(after.epoch, before.epoch + 1);
});

test("dry-run: gates pass, no receipt is emitted, phase does not move", (t) => {
  const clock = makeClock();
  const { db, close } = createC1FreezeFixture({ now: clock.now });
  t.after(close);
  const before = readWriterAuthority(db);

  const report = runC1FreezeEntry({
    target: TARGET,
    mode: "dry-run",
    operator: OPERATOR,
    snapshotId: SNAPSHOT,
    checkpointId: CHECKPOINT,
    now: clock.now,
    db,
  });

  assert.equal(report.status, "DRY_RUN_PASS");
  assert.equal(report.phaseTransition, "none");
  assert.equal(report.freezeReceipt, null);
  assert.equal(report.coordinatorReceipt, null);
  assert.equal(report.authorityAfter, null);
  for (const gate of ["target", "authority", "credentialManifest", "hwmStability", "readinessBundle", "coverage", "drain"]) {
    assert.equal(report.gates[gate].passed, true, `gate ${gate} must pass`);
  }
  const after = readWriterAuthority(db);
  assert.equal(after.phase, before.phase);
  assert.equal(after.epoch, before.epoch);
  assert.equal(readCoordinatorLog(db).length, 0);
});

test("gate rejection: production target identifiers are refused before any database work", () => {
  for (const target of ["production", "prod-bwh-001", "prod-c1-freeze-001", "bwh-live", "live-library-001"]) {
    assert.equal(
      codeOf(() => parseC1FreezeEntryArgs(["--mode", "dry-run", "--target", target, "--operator", OPERATOR])),
      "c1_freeze_target_rejected",
      `target ${target} must be rejected`,
    );
  }
  assert.equal(
    codeOf(() => runC1FreezeEntry({ target: "production", mode: "dry-run", operator: OPERATOR, now: makeClock().now })),
    "c1_freeze_target_rejected",
  );
});

test("gate rejection: missing target is refused", () => {
  assert.equal(
    codeOf(() => parseC1FreezeEntryArgs(["--mode", "dry-run", "--operator", OPERATOR])),
    "c1_freeze_target_rejected",
  );
  assert.equal(
    codeOf(() => runC1FreezeEntry({ mode: "dry-run", operator: OPERATOR, now: makeClock().now })),
    "c1_freeze_target_rejected",
  );
  assert.equal(
    codeOf(() => runC1FreezeEntry({ target: "", mode: "dry-run", operator: OPERATOR, now: makeClock().now })),
    "c1_freeze_target_rejected",
  );
});

test("gate rejection: phase other than BWH_ACTIVE is refused and nothing moves", (t) => {
  const clock = makeClock();
  const { db, close } = createC1FreezeFixture({ now: clock.now });
  t.after(close);
  const before = readWriterAuthority(db);
  transitionWriterAuthority(db, { to: "FROZEN", expectedEpoch: before.epoch, now: clock.now });
  const frozen = readWriterAuthority(db);
  assert.equal(frozen.phase, "FROZEN");
  assert.equal(frozen.epoch, before.epoch + 1);

  const code = codeOf(() => runC1FreezeEntry({
    target: TARGET,
    mode: "execute",
    operator: OPERATOR,
    snapshotId: SNAPSHOT,
    checkpointId: CHECKPOINT,
    now: clock.now,
    db,
  }));
  assert.equal(code, "c1_freeze_authority_not_bwh");
  const after = readWriterAuthority(db);
  assert.equal(after.phase, "FROZEN");
  assert.equal(after.epoch, frozen.epoch);
  // The coordinator was never created: no Agent log table, no T1 entry.
  assert.ok(!tableNames(db).includes("d1_agent_freeze_drain_coordinator_log"));
});

test("gate rejection: HWM moving between the two observations refuses the freeze", (t) => {
  const clock = makeClock();
  const { db, close } = createC1FreezeFixture({ now: clock.now });
  t.after(close);
  const before = readWriterAuthority(db);

  const code = codeOf(() => runC1FreezeEntry({
    target: TARGET,
    mode: "execute",
    operator: OPERATOR,
    snapshotId: SNAPSHOT,
    checkpointId: CHECKPOINT,
    now: clock.now,
    db,
    onBeforeSecondObservation: (handle) => {
      handle.prepare("insert into s2s_items (id, value, updated_at) values (3, 'c', '2026-12-01T00:02:00.000Z')").run();
    },
  }));
  assert.equal(code, "c1_freeze_hwm_unstable");
  const after = readWriterAuthority(db);
  assert.equal(after.phase, "BWH_ACTIVE");
  assert.equal(after.epoch, before.epoch);
  assert.equal(readCoordinatorLog(db).length, 0);
});

test("gate rejection: missing credential version tracking refuses the freeze", (t) => {
  const clock = makeClock();
  const { db, close } = createC1FreezeFixture({ now: clock.now, withCredentialTracking: false });
  t.after(close);
  const before = readWriterAuthority(db);

  const code = codeOf(() => runC1FreezeEntry({
    target: TARGET,
    mode: "execute",
    operator: OPERATOR,
    snapshotId: SNAPSHOT,
    checkpointId: CHECKPOINT,
    now: clock.now,
    db,
  }));
  assert.equal(code, "c1_freeze_credential_manifest_missing");
  const after = readWriterAuthority(db);
  assert.equal(after.phase, "BWH_ACTIVE");
  assert.equal(after.epoch, before.epoch);
});

test("arg validation: invalid mode, missing operator, unknown and duplicate arguments", () => {
  assert.equal(
    codeOf(() => parseC1FreezeEntryArgs(["--mode", "production", "--target", TARGET, "--operator", OPERATOR])),
    "c1_freeze_mode_not_allowed",
  );
  assert.equal(
    codeOf(() => parseC1FreezeEntryArgs(["--mode", "dry-run", "--target", TARGET])),
    "c1_freeze_operator_invalid",
  );
  assert.equal(
    codeOf(() => parseC1FreezeEntryArgs(["--mode", "dry-run", "--target", TARGET, "--operator", OPERATOR, "--db", "x.sqlite"])),
    "c1_freeze_argument_not_allowed",
  );
  assert.equal(
    codeOf(() => parseC1FreezeEntryArgs(["--mode", "dry-run", "--mode", "execute", "--target", TARGET, "--operator", OPERATOR])),
    "c1_freeze_argument_duplicate",
  );
  assert.equal(
    codeOf(() => parseC1FreezeEntryArgs(["--mode", "dry-run", "--target", TARGET, "--operator", OPERATOR, "--snapshot-id", "not-s2s"])),
    "c1_freeze_snapshot_id_invalid",
  );
});

test("admin-route isolation: the entry source never references the admin route or the shared path", () => {
  const raw = readFileSync(
    fileURLToPath(new URL("../../tools/d1-stage2/c1-freeze-entry.mjs", import.meta.url)),
    "utf8",
  );
  // Strip comments first: the header documents the forbidden modules
  // by name, so the assertion runs on code, not prose.
  const source = raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "$1");
  // Agent-only imports the entry must use.
  assert.ok(source.includes("server/services/platform/c1/writer-freeze-receipt.mjs"));
  assert.ok(source.includes("server/services/platform/c1/d1-card9-freeze-drain-coordinator.mjs"));
  assert.ok(source.includes("server/services/platform/c1-agent-writer-authority.mjs"));
  // Every server-side import must be an Agent (c1) module or one of
  // the three explicitly allowed shared receipt/credential modules
  // (the C1 coordinator itself imports the same shared modules).
  const specifiers = [...source.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]);
  const allowedShared = new Set([
    "../../server/services/platform/c1-agent-writer-authority.mjs",
    "../../server/services/platform/d1-card8-delta-journal.mjs",
    "../../server/services/platform/d1-stage2-freeze-drain.mjs",
    "../../server/services/platform/d1-stage2-credential-reconciliation.mjs",
    "../../server/services/platform/d1-stage2-source-manifest.mjs",
  ]);
  for (const specifier of specifiers) {
    if (!specifier.startsWith("../../server/")) continue;
    assert.ok(
      specifier.startsWith("../../server/services/platform/c1/") || allowedShared.has(specifier),
      `entry must not import ${specifier}`,
    );
  }
  // Shared/admin paths the entry must never touch.
  for (const forbidden of [
    "admin-d1-freeze",
    "d1-freeze-executor",
    "single-writer-authority",
    "server/services/platform/writer-freeze-receipt.mjs",
    "server/services/platform/d1-card9-freeze-drain-coordinator.mjs",
    "server/routes/",
    '"--db"',
  ]) {
    assert.ok(!source.includes(forbidden), `entry source must not contain ${forbidden}`);
  }
});

test("admin-route isolation (behavioral): the freeze writes only Agent tables", (t) => {
  const clock = makeClock();
  const { db, close } = createC1FreezeFixture({ now: clock.now });
  t.after(close);
  runC1FreezeEntry({
    target: TARGET,
    mode: "execute",
    operator: OPERATOR,
    snapshotId: SNAPSHOT,
    checkpointId: CHECKPOINT,
    now: clock.now,
    db,
  });
  const names = tableNames(db);
  assert.ok(names.includes("platform_agent_writer_authority"));
  assert.ok(!names.includes("platform_writer_authority"), "the shared authority table must never be created");
  assert.ok(names.includes("d1_agent_freeze_drain_coordinator_log"));
  assert.ok(!names.includes("d1_freeze_drain_coordinator_log"), "the master coordinator log must never be created");
  assert.ok(names.includes("d1_agent_snapshot_gate_log"));
  assert.ok(!names.includes("d1_snapshot_gate_log"), "the master snapshot-gate log must never be created");
  const frozen = readWriterAuthority(db);
  assert.equal(frozen.phase, "FROZEN");
});

test("master and C1 HWM agree on the same database and exclude both authority tables", (t) => {
  const clock = makeClock();
  const { db, close } = createC1FreezeFixture({ now: clock.now });
  t.after(close);
  ensureSharedWriterAuthority(db, { now: clock.now });
  const tables = tableNames(db);
  assert.ok(tables.includes("platform_agent_writer_authority"));
  assert.ok(tables.includes("platform_writer_authority"));

  const master = readMasterHighWaterMark(db);
  const c1 = readC1HighWaterMark(db);
  assert.deepEqual(master, c1);
  const c1Tables = c1.tables.map((entry) => entry.table);
  assert.ok(!c1Tables.includes("platform_agent_writer_authority"));
  assert.ok(!c1Tables.includes("platform_writer_authority"));
});

test("CLI: --help, dry-run, execute JSON, and production-target refusal exit codes", (t) => {
  const clock = makeClock();
  const helpOut = collectStream();
  const helpErr = collectStream();
  assert.equal(runC1FreezeEntryCli({ argv: ["--help"], stdout: helpOut.stream, stderr: helpErr.stream, now: clock.now }), 0);
  assert.match(helpOut.text(), /dry-run/);
  assert.match(helpOut.text(), /--target/);

  const dryOut = collectStream();
  const dryErr = collectStream();
  assert.equal(runC1FreezeEntryCli({
    argv: ["--mode", "dry-run", "--target", TARGET, "--operator", OPERATOR, "--json"],
    stdout: dryOut.stream, stderr: dryErr.stream, now: clock.now,
  }), 0);
  assert.equal(JSON.parse(dryOut.text()).status, "DRY_RUN_PASS");

  const execOut = collectStream();
  const execErr = collectStream();
  assert.equal(runC1FreezeEntryCli({
    argv: ["--mode", "execute", "--target", TARGET, "--operator", OPERATOR, "--json"],
    stdout: execOut.stream, stderr: execErr.stream, now: clock.now,
  }), 0);
  const execReport = JSON.parse(execOut.text());
  assert.equal(execReport.status, "FROZEN");
  assert.equal(verifyFreezeReceipt(execReport.freezeReceipt), true);

  const refusedOut = collectStream();
  const refusedErr = collectStream();
  assert.equal(runC1FreezeEntryCli({
    argv: ["--mode", "dry-run", "--target", "production", "--operator", OPERATOR, "--json"],
    stdout: refusedOut.stream, stderr: refusedErr.stream, now: clock.now,
  }), 2);
  const refused = JSON.parse(refusedOut.text());
  assert.equal(refused.status, "STOPPED");
  assert.equal(refused.stopCode, "c1_freeze_target_rejected");
  assert.ok(refused.stopReason.length > 0);
});
