// E4 rollback drills — D-1, D-2, D-3, D-5, D-6, D-7, D-8 (FL-ENGINEERING-CLOSURE-002).
//
// Every drill runs locally against synthetic throwaway SQLite databases.
// Nothing here connects to BWH, a Worker, or any real D1 database, and no
// production SQLite file, backup, or secret ever enters a drill artifact.
// The phase machine, the coordinator, the freeze receipt, the store
// fences, and the sealed-export verify are the REAL repository
// implementations; only the databases, the rows, the Worker version
// registry, and the D1-side write gate are synthetic models, labelled in
// the harness. D-4 (production Worker rollback) is NOT executed here —
// its runbook is tools/e4-rollback-drills/d4-production-rollback-runbook.md
// and it awaits a production-window authorization.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  WRITER_PHASES,
  readWriterAuthority as readAgentAuthority,
  transitionWriterAuthority as transitionAgentAuthority,
} from "../services/platform/c1-agent-writer-authority.mjs";
import {
  transitionWriterAuthority as transitionSharedAuthority,
} from "../services/platform/single-writer-authority.mjs";
import {
  buildTwoSidedVerificationReport,
  VERIFICATION_CHECK_IDS,
} from "../services/platform/c1/d1-card9-freeze-drain-coordinator.mjs";
import {
  E4_SNAPSHOT_ID,
  buildVersionRegistry,
  bwhWrite,
  codeOf,
  deployCandidateVersion,
  driveToD1,
  fingerprintTables,
  freezeHappy,
  makeCoordinatorDb,
  makeD1MirrorDb,
  makeStoreDb,
  promoteVersion,
  recoveryVerification,
  r1Evidence,
  rollbackVersion,
  sealExport,
  assertAuthoritiesAgree,
  transitionBoth,
  verifyAllCoordinatorReceipts,
  verifySealedExport,
  sha256Hex,
} from "../../tools/e4-rollback-drills/e4-drill-harness.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DRILLS_DIR = join(REPO_ROOT, "tools", "e4-rollback-drills");
const SEAL_CLI = join(DRILLS_DIR, "seal-d1-export.mjs");
const SERVICE_MODEL = join(DRILLS_DIR, "e4-service-model.mjs");
const FIXTURES_DIR = join(DRILLS_DIR, "fixtures");
const RECEIPT_FILE = process.env.E4_DRILL_RECEIPT ?? null;

function recordReceipt(entry) {
  if (!RECEIPT_FILE) return;
  appendFileSync(RECEIPT_FILE, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

const GIB = 1024 ** 3;
const NOW = "2026-12-02T00:00:00.000Z";

// Manual data-pack chain (same shape as the store's own tests): account
// -> entitlement -> issued request -> active link -> data-pack resource.
function seedDataPackChain(store, prefix) {
  store.createAccount({
    id: `${prefix}-acct-001`, ownerRef: `${prefix}-owner-001`, status: "active",
    createdAt: NOW, updatedAt: NOW,
  });
  store.createEntitlement({
    id: `${prefix}-ent-001`, accountId: `${prefix}-acct-001`, plan: "offerv_pack_100gb_v1",
    status: "active", validFrom: NOW, validUntil: "9999-12-31T23:59:59.999Z",
    trafficLimitBytes: 100 * GIB, createdAt: NOW, updatedAt: NOW,
  });
  store.createIssuanceRequest({
    id: `${prefix}-req-001`, accountId: `${prefix}-acct-001`, entitlementId: `${prefix}-ent-001`,
    approvalRef: `${prefix}-approval-001`, status: "issued", quantity: 1,
    nodeId: "channel-aliyun-a-tuic", purpose: "coin_commerce_data_pack_fulfillment",
    requestedByRef: "e4-issuer-001", createdAt: NOW, updatedAt: NOW,
  });
  store.linkIssuedSubscription({
    id: `${prefix}-link-001`, requestId: `${prefix}-req-001`, tenantRef: `${prefix}-tenant-001`,
    artifactRef: `${prefix}-artifact-001`, status: "active", createdAt: NOW, updatedAt: NOW,
  });
  const resource = {
    orderRef: `${prefix}-order-001`, commandRef: `${prefix}-cmd-001`,
    accountId: `${prefix}-acct-001`, requestRef: `${prefix}-req-001`,
    entitlementRef: `${prefix}-ent-001`, offerVersionRef: "offerv_pack_100gb_v1",
    quotaBytes: 100 * GIB, technicalValidUntil: "9999-12-31T23:59:59.999Z",
    commercialNeverExpires: true, createdAt: NOW,
  };
  return { resource, created: store.createDataPackResource(resource) };
}

// --- D-1: T5 abort (T2-before) ---------------------------------------------

test("D-1 T5 abort: FROZEN -> BWH_ACTIVE restores the BWH write path (T2-before)", (t) => {
  const ctx = makeCoordinatorDb();
  const mirror = makeD1MirrorDb();
  t.after(() => { ctx.cleanup(); mirror.cleanup(); });
  const receipts = [];

  // Baseline: BWH writes work at epoch 1.
  bwhWrite(ctx.db, {
    epoch: 1,
    fn: () => ctx.db.prepare("insert into s2s_items (id, value, updated_at) values (3, 'c', '2026-12-02T00:02:00.000Z')").run(),
  });
  assert.equal(ctx.db.prepare("select count(*) as c from s2s_items").get().c, 3);

  // T1 freeze (epoch 1 -> 2). BWH writes are refused while frozen.
  const frozen = freezeHappy(ctx);
  receipts.push(frozen.result.coordinatorReceipt);
  assert.equal(readAgentAuthority(ctx.db).phase, "FROZEN");
  assert.equal(readAgentAuthority(ctx.db).epoch, 2);
  assert.equal(codeOf(() => bwhWrite(ctx.db, {
    epoch: 2,
    fn: () => ctx.db.prepare("insert into s2s_items (id, value, updated_at) values (4, 'd', '2026-12-02T00:03:00.000Z')").run(),
  })), "writer_authority_not_bwh");
  assert.equal(ctx.db.prepare("select count(*) as c from s2s_items").get().c, 3);

  // Drill incremental rows applied to the D1 mirror while frozen (the
  // A-C drill's load path, modelled as direct inserts). They are this
  // round's evidence and must survive the abort untouched.
  mirror.db.prepare("insert into d1_orders (order_ref, amount_coins, status, created_at) values ('e4-d1-inc-001', 96, 'applied', '2026-12-02T00:04:00.000Z'), ('e4-d1-inc-002', 96, 'applied', '2026-12-02T00:04:00.000Z')").run();
  const mirrorBefore = fingerprintTables(mirror.db);
  assert.equal(mirrorBefore.d1_orders.rows, 2);

  // T5 abort: FROZEN -> BWH_ACTIVE. Epoch moves 2 -> 3, never back to 1.
  const unfrozen = ctx.coordinator.unfreeze({
    reason: "e4 drill: verification failure before T2",
    voidedFreezeReceiptRef: frozen.result.freezeReceipt.receiptDigest,
  });
  receipts.push(unfrozen.coordinatorReceipt);
  transitionSharedAuthority(ctx.db, {
    to: WRITER_PHASES.BWH_ACTIVE, expectedEpoch: 2,
    receiptRef: unfrozen.coordinatorReceipt.receiptDigest, now: ctx.clock.now,
  });
  const { agent } = assertAuthoritiesAgree(ctx.db);
  assert.equal(agent.phase, "BWH_ACTIVE");
  assert.equal(agent.epoch, 3);
  assert.equal(agent.authority, "BWH");

  // BWH write path is restored; D1-side rows are retained, not cleaned.
  bwhWrite(ctx.db, {
    epoch: 3,
    fn: () => ctx.db.prepare("insert into s2s_items (id, value, updated_at) values (4, 'd', '2026-12-02T00:03:00.000Z')").run(),
  });
  assert.equal(ctx.db.prepare("select count(*) as c from s2s_items").get().c, 4);
  assert.deepEqual(fingerprintTables(mirror.db), mirrorBefore);

  // No receipt lost: the coordinator log verifies and both receipts verify.
  const verified = verifyAllCoordinatorReceipts(ctx.db, receipts);
  assert.equal(verified.log.valid, true);
  assert.equal(verified.storedEntries, 2);
  assert.equal(verified.verified.length, 2);
  for (const receipt of verified.verified) assert.equal(receipt.valid, true);
  recordReceipt({
    drill: "D-1", verdict: "PASS",
    transitions: ["BWH_ACTIVE/1 -> FROZEN/2 (T1)", "FROZEN/2 -> BWH_ACTIVE/3 (T5)"],
    bwhWritesRefusedWhileFrozen: 1, bwhWritesAfterAbort: 1,
    d1MirrorRowsRetained: mirrorBefore.d1_orders.rows,
    coordinatorReceiptsVerified: verified.verified.length,
  });
});

// --- D-2: T3 -> R1 (T2-after) ----------------------------------------------

test("D-2 T3->R1: D1_ACTIVE -> RECOVERY -> D1_ACTIVE with zero data loss (T2-after)", (t) => {
  const ctx = makeCoordinatorDb();
  const mirror = makeD1MirrorDb();
  t.after(() => { ctx.cleanup(); mirror.cleanup(); });
  const receipts = [];

  // Drive to D1_ACTIVE (T1 -> T2). Mirror follows into D1_ACTIVE.
  const d1 = driveToD1(ctx);
  receipts.push(d1.result.coordinatorReceipt, d1.switched.coordinatorReceipt);
  assert.equal(readAgentAuthority(ctx.db).phase, "D1_ACTIVE");
  assert.equal(readAgentAuthority(ctx.db).epoch, 3);
  transitionAgentAuthority(mirror.db, { to: WRITER_PHASES.FROZEN, expectedEpoch: 1, receiptRef: "e4-d2-mirror-t1", now: ctx.clock.now });
  transitionAgentAuthority(mirror.db, { to: WRITER_PHASES.D1_ACTIVE, expectedEpoch: 2, receiptRef: "e4-d2-mirror-t2", now: ctx.clock.now });

  // Post-switch business rows on D1: 5 orders + 2 sessions (the 2
  // sessions echo T04's live drift observation).
  for (let i = 1; i <= 5; i += 1) {
    mirror.write(`e4-d2-order-00${i}`, 96, "2026-12-02T00:10:00.000Z");
  }
  mirror.db.prepare("insert into d1_sessions (session_ref, created_at) values ('e4-d2-session-01', '2026-12-02T00:10:00.000Z'), ('e4-d2-session-02', '2026-12-02T00:10:00.000Z')").run();
  const before = fingerprintTables(mirror.db);
  assert.equal(before.d1_orders.rows, 5);
  assert.equal(before.d1_sessions.rows, 2);

  // T3: D1_ACTIVE -> RECOVERY (epoch 3 -> 4). No new writes on either side.
  const t3 = ctx.coordinator.enterRecovery({ trigger: "post-switch-mismatch", detail: "e4 drill: synthetic post-switch mismatch" });
  receipts.push(t3.coordinatorReceipt);
  transitionSharedAuthority(ctx.db, {
    to: WRITER_PHASES.RECOVERY, expectedEpoch: 3,
    receiptRef: t3.coordinatorReceipt.receiptDigest, now: ctx.clock.now,
  });
  transitionAgentAuthority(mirror.db, { to: WRITER_PHASES.RECOVERY, expectedEpoch: 3, receiptRef: "e4-d2-mirror-t3", now: ctx.clock.now });
  assert.equal(readAgentAuthority(ctx.db).phase, "RECOVERY");
  assert.equal(readAgentAuthority(ctx.db).epoch, 4);
  assert.equal(codeOf(() => bwhWrite(ctx.db, {
    epoch: 4,
    fn: () => ctx.db.prepare("insert into s2s_items (id, value, updated_at) values (9, 'x', '2026-12-02T00:11:00.000Z')").run(),
  })), "writer_authority_not_bwh");
  assert.throws(() => mirror.write("e4-d2-order-006", 96, "2026-12-02T00:11:00.000Z"), /d1_write_refused/);

  // T4 stays sealed: no path back to BWH from RECOVERY.
  assert.equal(codeOf(() => ctx.coordinator.returnToBwh()), "freeze_return_blocked");
  assert.equal(codeOf(() => transitionAgentAuthority(ctx.db, {
    to: WRITER_PHASES.BWH_ACTIVE, expectedEpoch: 4, receiptRef: "e4-d2-blocked", now: ctx.clock.now,
  })), "writer_transition_blocked");
  assert.equal(readAgentAuthority(ctx.db).phase, "RECOVERY");

  // Epoch regression is refused by the durable trigger.
  assert.throws(
    () => ctx.db.prepare("update platform_agent_writer_authority set epoch = epoch - 1 where id = 1").run(),
    /writer_authority_transition_denied/,
  );
  assert.equal(readAgentAuthority(ctx.db).epoch, 4);

  // A failing reverification keeps the system in RECOVERY.
  const failingChecks = Object.fromEntries(
    VERIFICATION_CHECK_IDS.map((id) => [id, { passed: id !== "V-1", detail: `e4 synthetic ${id}` }]),
  );
  const failing = buildTwoSidedVerificationReport({
    snapshotId: E4_SNAPSHOT_ID,
    checks: failingChecks,
    context: {
      kind: "recovery-resume", epoch: 4, trigger: "post-switch-mismatch",
      recoveryReceiptDigest: t3.coordinatorReceipt.receiptDigest,
    },
  });
  assert.equal(codeOf(() => ctx.coordinator.resumeToD1({ reverificationReport: failing })), "freeze_verification_failed");
  assert.equal(readAgentAuthority(ctx.db).phase, "RECOVERY");

  // R1: RECOVERY -> D1_ACTIVE (epoch 4 -> 5) on a bound passing report.
  // PR-6: the report's V-5 item now cites a real "v5-r1" observation
  // (H1 §10.2 — the pre-placed "e4 synthetic V-5" detail no longer
  // authorizes R1); check #3 re-reads the HWM in-transaction.
  const evidence = r1Evidence(d1);
  const r1 = ctx.coordinator.resumeToD1({
    reverificationReport: recoveryVerification("post-switch-mismatch", 4, t3.coordinatorReceipt.receiptDigest, E4_SNAPSHOT_ID, `v5:${evidence.evidenceDigest}`),
    freezeReceipt: d1.result.freezeReceipt,
    v5R1Evidence: evidence,
  });
  assert.equal(r1.v5R1Evidence.observedBy, "v5-r1");
  receipts.push(r1.coordinatorReceipt);
  transitionSharedAuthority(ctx.db, {
    to: WRITER_PHASES.D1_ACTIVE, expectedEpoch: 4,
    receiptRef: r1.coordinatorReceipt.receiptDigest, now: ctx.clock.now,
  });
  transitionAgentAuthority(mirror.db, { to: WRITER_PHASES.D1_ACTIVE, expectedEpoch: 4, receiptRef: "e4-d2-mirror-r1", now: ctx.clock.now });
  assert.equal(readAgentAuthority(ctx.db).phase, "D1_ACTIVE");
  assert.equal(readAgentAuthority(ctx.db).epoch, 5);

  // Zero data loss across RECOVERY — business tables only. The mirror's
  // own authority row legitimately advances (epoch 3 -> 4 -> 5, new
  // receipt refs), so it is excluded from the data comparison and
  // asserted separately above (phase D1_ACTIVE, epoch 5).
  const after = fingerprintTables(mirror.db);
  assert.deepEqual(
    { d1_orders: after.d1_orders, d1_sessions: after.d1_sessions },
    { d1_orders: before.d1_orders, d1_sessions: before.d1_sessions },
  );
  mirror.write("e4-d2-order-006", 96, "2026-12-02T00:12:00.000Z");
  assert.equal(mirror.db.prepare("select count(*) as c from d1_orders").get().c, 6);

  // No receipt lost across all four transitions.
  const verified = verifyAllCoordinatorReceipts(ctx.db, receipts);
  assert.equal(verified.log.valid, true);
  assert.equal(verified.storedEntries, 4);
  assert.equal(verified.verified.length, 4);
  for (const receipt of verified.verified) assert.equal(receipt.valid, true);
  recordReceipt({
    drill: "D-2", verdict: "PASS",
    transitions: ["BWH_ACTIVE/1 -> FROZEN/2 (T1)", "FROZEN/2 -> D1_ACTIVE/3 (T2)", "D1_ACTIVE/3 -> RECOVERY/4 (T3)", "RECOVERY/4 -> D1_ACTIVE/5 (R1)"],
    writesRefusedInRecovery: 2, t4Blocked: true, epochRegressionRefused: true,
    failingReverificationHeldRecovery: true,
    d1RowsBeforeRecovery: before.d1_orders.rows + before.d1_sessions.rows,
    d1RowsAfterR1: 7, coordinatorReceiptsVerified: verified.verified.length,
  });
});

// --- D-3: Worker version rollback (registry simulation) ---------------------

test("D-3 worker version rollback over the real deployment history (registry simulation)", (t) => {
  const raw = JSON.parse(readFileSync(join(FIXTURES_DIR, "t08-01-deployments.json"), "utf8"));
  const deployments = raw.result.deployments;
  assert.equal(deployments.length, 9);
  const registry = buildVersionRegistry(deployments);
  // The real current 100% version, per T08's live readback.
  assert.equal(registry.current100, "7bec79b6-300e-4b19-a484-debacfcd50d6");

  const mirror = makeD1MirrorDb();
  t.after(() => mirror.cleanup());
  transitionAgentAuthority(mirror.db, { to: WRITER_PHASES.FROZEN, expectedEpoch: 1, receiptRef: "e4-d3-mirror-t1", now: () => new Date() });
  transitionAgentAuthority(mirror.db, { to: WRITER_PHASES.D1_ACTIVE, expectedEpoch: 2, receiptRef: "e4-d3-mirror-t2", now: () => new Date() });
  mirror.write("e4-d3-order-01", 96, "2026-12-02T00:10:00.000Z");
  mirror.write("e4-d3-order-02", 96, "2026-12-02T00:10:00.000Z");
  const d1LogBefore = mirror.writeLog.length;

  // A bad candidate deploy takes 100% …
  deployCandidateVersion(registry, { versionId: "e4-candidate-0001-1111-2222-3333-444444444444", percentage: 0 });
  promoteVersion(registry, "e4-candidate-0001-1111-2222-3333-444444444444", 100);
  assert.equal(registry.current100, "e4-candidate-0001-1111-2222-3333-444444444444");
  // … then the rollback points 100% back at the real production version,
  // its binding reference is unchanged, and D1 took no new writes.
  const rolled = rollbackVersion(registry, "7bec79b6-300e-4b19-a484-debacfcd50d6");
  assert.equal(rolled.previous100, "e4-candidate-0001-1111-2222-3333-444444444444");
  assert.equal(rolled.current100, "7bec79b6-300e-4b19-a484-debacfcd50d6");
  assert.equal(rolled.targetBindingUnchanged, true);
  assert.equal(mirror.writeLog.length, d1LogBefore);
  assert.equal(mirror.db.prepare("select count(*) as c from d1_orders").get().c, 2);
  assert.throws(() => rollbackVersion(registry, "00000000-0000-0000-0000-000000000000"), /not a known version/);
  recordReceipt({
    drill: "D-3", verdict: "PASS (simulation)",
    note: "Registry simulation over the real 9-deployment history; binding digests are synthetic opaque labels, not live Cloudflare bindings. Live Cloudflare rollback not executed.",
    deploymentsReplayed: deployments.length,
    rollbackTarget: "7bec79b6-300e-4b19-a484-debacfcd50d6",
    targetBindingUnchanged: true, d1WritesDuringRollback: 0,
  });
});

// --- D-5: sealed-export restore proof ---------------------------------------

test("D-5 sealed-export restore proof on an independent local database (four items)", (t) => {
  const { db, dir, store, cleanup } = makeStoreDb();
  t.after(cleanup);
  const { created } = seedDataPackChain(store, "e4-d5");
  assert.equal(created.commandRef, "e4-d5-cmd-001");

  const outDir = join(dir, "sealed");
  const { manifest } = sealExport(db, outDir, "e4-d5-synthetic-source");
  assert.equal(manifest.sha256, sha256Hex(readFileSync(join(outDir, "export.sql"), "utf8")));
  assert.ok(manifest.tables.platform_data_pack_resources.rows >= 1);
  assert.ok(manifest.triggers.length >= 1);

  const targetPath = join(dir, "restored.sqlite");
  const result = verifySealedExport(outDir, targetPath);
  assert.equal(result.pass, true);
  assert.deepEqual(result.checks.map((c) => c.item), ["a-data", "b-ddl", "c-triggers", "d-authority"]);
  for (const check of result.checks) assert.equal(check.pass, true, check.item);
  const totalRows = Object.values(manifest.tables).reduce((n, table) => n + table.rows, 0);
  recordReceipt({
    drill: "D-5", verdict: "PASS (local synthetic source)",
    note: "Procedure executed for real against a synthetic local source built from the real store schema. Restoring the sealed l1-final/E4 export into a real independent D1 awaits production-D1 authorization + token.",
    exportSha256: manifest.sha256.slice(0, 16), exportBytes: manifest.byteCount,
    tables: Object.keys(manifest.tables).length, rows: totalRows,
    triggers: manifest.triggers.length, checks: result.checks.map((c) => c.item),
  });
});

// --- D-6: sealed-export package CLI dry-run ---------------------------------

test("D-6 sealed-export package: CLI seal + verify dry-run (local SQLite)", async (t) => {
  const { dir, store, cleanup } = makeStoreDb();
  t.after(cleanup);
  seedDataPackChain(store, "e4-d6");

  const outDir = join(dir, "sealed-cli");
  const seal = await execFileAsync(process.execPath, [SEAL_CLI, "seal", "--db", join(dir, "store.sqlite"), "--out", outDir, "--label", "e4-d6-cli"], { cwd: REPO_ROOT });
  const sealJson = JSON.parse(seal.stdout);
  assert.equal(sealJson.ok, true);
  assert.equal(existsSync(join(outDir, "export.sql")), true);
  assert.equal(existsSync(join(outDir, "manifest.json")), true);
  const manifest = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8"));
  assert.equal(manifest.sha256, sealJson.sha256);

  const targetPath = join(dir, "restored-cli.sqlite");
  const verify = await execFileAsync(process.execPath, [SEAL_CLI, "verify", "--export", outDir, "--target", targetPath], { cwd: REPO_ROOT });
  const verifyJson = JSON.parse(verify.stdout);
  assert.equal(verifyJson.ok, true);
  assert.deepEqual(verifyJson.checks.map((c) => c.item), ["a-data", "b-ddl", "c-triggers", "d-authority"]);
  for (const check of verifyJson.checks) assert.equal(check.pass, true, check.item);

  // The package doc names the exact production wrangler commands
  // (verified against wrangler 4.158.0 --help this round).
  const pkg = readFileSync(join(DRILLS_DIR, "d6-sealed-export-package.md"), "utf8");
  for (const cmd of [
    "wrangler d1 export flylink-control-migration-l1-final --remote --output",
    "wrangler d1 time-travel info flylink-control-migration-l1-final --json",
  ]) assert.ok(pkg.includes(cmd), cmd);
  recordReceipt({
    drill: "D-6", verdict: "PASS (package dry-run; production D1 untouched)",
    note: "CLI seal+verify executed on a local synthetic DB. Production l1-final export and Time Travel bookmark readback await production-D1 authorization + token; wrangler 4.158.0 has no 'd1 time-travel list' subcommand — bookmark readback is 'time-travel info'.",
    sealSha256: manifest.sha256.slice(0, 16), checks: verifyJson.checks.map((c) => c.item),
  });
});

// --- D-7: idempotent replay --------------------------------------------------

test("D-7 idempotent replay: same receipt replays to the same record, no duplicate, no double effect", (t) => {
  const { db, store, cleanup } = makeStoreDb();
  t.after(cleanup);

  // (a) Reserve + complete replay: identical replays return the identical
  // record; one entitlement, one binding — no double issuance.
  store.createAccount({
    id: "e4-d7-acct", ownerRef: "e4-d7-owner", status: "active",
    createdAt: NOW, updatedAt: NOW,
  });
  const reserve = {
    commandRef: "e4-d7-cmd", orderRef: "e4-d7-order", accountId: "e4-d7-acct",
    offerVersionRef: "offerv_pack_500gb_v1", quotaBytes: 500 * GIB,
    nodeId: "channel_sg_pack", now: NOW,
  };
  const planned = store.reserveCoinCommerceDataPackIssuance(reserve);
  assert.deepEqual(
    store.reserveCoinCommerceDataPackIssuance({ ...reserve, now: "2026-12-03T00:00:00.000Z" }),
    planned,
  );
  const finalization = {
    commandRef: reserve.commandRef, orderRef: reserve.orderRef, accountId: reserve.accountId,
    requestRef: planned.requestRef, entitlementRef: planned.entitlementRef,
    nodeId: reserve.nodeId, tenantRef: "e4-d7-tenant", artifactRef: "e4-d7-artifact", now: NOW,
  };
  const issued = store.completeCoinCommerceDataPackIssuance(finalization);
  assert.deepEqual(
    store.completeCoinCommerceDataPackIssuance({ ...finalization, now: "2026-12-04T00:00:00.000Z" }),
    issued,
  );
  assert.equal(store.getAccountControlSummary("e4-d7-acct").entitlements.length, 1);
  assert.equal(store.listIssuedSubscriptionBindings({ accountId: "e4-d7-acct" }).length, 1);

  // (b) Direct resource replay: identical input returns the same record
  // (insert-or-ignore idempotency); the same command_ref under a new
  // order_ref is refused; still exactly one row.
  const { resource } = seedDataPackChain(store, "e4-d7b");
  assert.deepEqual(store.createDataPackResource(resource), resource);
  assert.deepEqual(store.createDataPackResource(resource), resource);
  assert.throws(() => store.createDataPackResource({ ...resource, orderRef: "e4-d7b-order-002" }),
    (error) => error.code === "reconciliation_required");
  assert.equal(db.prepare("select count(*) as c from platform_data_pack_resources where command_ref = 'e4-d7b-cmd-001'").get().c, 1);
  assert.equal(db.prepare("select count(*) as c from platform_data_pack_resources").get().c, 1);

  // (c) Writer-authority protection at the store layer: while FROZEN the
  // store refuses the write before any row lands; after the return to
  // BWH_ACTIVE the same kind of write succeeds.
  transitionBoth(db, { to: WRITER_PHASES.FROZEN, expectedEpoch: 1, receiptRef: "e4-d7-freeze", now: () => new Date(NOW) });
  assert.equal(codeOf(() => store.createAccount({
    id: "e4-d7-acct-frozen", ownerRef: "e4-d7-owner", status: "active",
    createdAt: NOW, updatedAt: NOW,
  })), "writer_authority_not_bwh");
  assert.equal(db.prepare("select count(*) as c from platform_accounts where id = 'e4-d7-acct-frozen'").get().c, 0);
  transitionBoth(db, { to: WRITER_PHASES.BWH_ACTIVE, expectedEpoch: 2, receiptRef: "e4-d7-unfreeze", now: () => new Date(NOW) });
  store.createAccount({
    id: "e4-d7-acct-frozen", ownerRef: "e4-d7-owner", status: "active",
    createdAt: NOW, updatedAt: NOW,
  });
  assert.equal(db.prepare("select count(*) as c from platform_accounts where id = 'e4-d7-acct-frozen'").get().c, 1);
  recordReceipt({
    drill: "D-7", verdict: "PASS",
    reserveReplayIdentical: true, completeReplayIdentical: true,
    entitlements: 1, bindings: 1, dataPackResourceRows: 1,
    duplicateCommandRefRefused: true, storeWriteRefusedWhileFrozen: true,
  });
});

// --- D-8: BWH service recovery (local process model) -------------------------

test("D-8 BWH service recovery (local process model): crash restarts, inconsistent state does not", async (t) => {
  const ctx = makeCoordinatorDb();
  t.after(() => ctx.cleanup());

  function runModel({ killAfterReady = false } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [SERVICE_MODEL, "--db", ctx.path], { cwd: REPO_ROOT });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { child.kill("SIGKILL"); } catch {}
          resolve({ timeout: true, stdout, stderr, code: null });
        }
      }, 15000);
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
        if (killAfterReady && stdout.includes('"READY"') && !settled) {
          settled = true;
          clearTimeout(timer);
          child.kill("SIGKILL");
          resolve({ killed: true, stdout, stderr, code: null });
        }
      });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("exit", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ stdout, stderr, code });
        }
      });
      child.on("error", reject);
    });
  }

  // 1. Healthy boot, SIGKILL, boot again: a crash restarts.
  const first = await runModel({ killAfterReady: true });
  assert.ok(first.stdout.includes('"READY"'), first.stdout);
  const second = await runModel({ killAfterReady: true });
  assert.ok(second.stdout.includes('"READY"'), second.stdout);

  // 2. Inconsistent state (an unfreeze that was reported successful but
  // never persisted — the 2026-11-28 accident): the boot refuses, and
  // three supervisor restarts all refuse. Restart is not recovery.
  transitionBoth(ctx.db, { to: WRITER_PHASES.FROZEN, expectedEpoch: 1, receiptRef: "e4-d8-freeze", now: ctx.clock.now });
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const refused = await runModel();
    assert.equal(refused.code, 3, `attempt ${attempt} must exit 3, got ${refused.code}: ${refused.stdout} ${refused.stderr}`);
    assert.ok(refused.stderr.includes("writer_authority_not_bwh"), refused.stderr);
  }

  // 3. Repair the state first (legitimate FROZEN -> BWH_ACTIVE, epoch
  // +1), then the boot succeeds.
  transitionBoth(ctx.db, { to: WRITER_PHASES.BWH_ACTIVE, expectedEpoch: 2, receiptRef: "e4-d8-repair", now: ctx.clock.now });
  assert.equal(readAgentAuthority(ctx.db).epoch, 3);
  const recovered = await runModel({ killAfterReady: true });
  assert.ok(recovered.stdout.includes('"READY"'), recovered.stdout);
  recordReceipt({
    drill: "D-8", verdict: "PASS (local process model)",
    note: "Local model of the BWH service boot contract; BWH-side drill awaits a maintenance window. BWH live baseline re-verified read-only this round: proxy-gateway-candidate.service active/running, Restart=always, MainPID 266095 since 2026-11-29T21:16:32Z.",
    crashRestarts: 2, refusedRestartsWhileInconsistent: 3, repairThenBoot: true,
  });
});
