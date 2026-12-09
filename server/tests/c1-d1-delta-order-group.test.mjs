// C1 delta order + grouping (2026-12-07 commit stop, diag §4).
//
// The final delta's ops 39/40 (credit_origins INSERT) and 42/43 (lots
// INSERT) fail with FOREIGN KEY on the old one-op-per-batch adapter:
// the wallets they reference are ops 45/46 (later), and the
// credit_origins <-> lots pair references each other through two
// DEFERRABLE INITIALLY DEFERRED foreign keys, so no single-op order can
// ever land them. The fix derives the order and the grouping from the
// ops' own foreign-key references (never from op numbers or table names):
// a wallet INSERT moves before the ops that reference it, and a mutually
// referencing pair lands in one batch/transaction.
//
// Fixture: the three coin tables with the sealed DDL's foreign-key clauses
// verbatim in form (immediate wallet_ref references; the cyclic
// lot_ref / credit_origin_ref pair DEFERRABLE INITIALLY DEFERRED).
// Foreign keys are enforced on the target (PRAGMA foreign_keys = ON);
// the baseline/frozen dbs are seeded with enforcement off, exactly how
// the L1 loader loaded the baseline. A batch runs in one transaction, so
// deferred keys are checked at commit, as on D1.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {createD1ProjectionDigest} from '../services/platform/c1/c1-d1-projection-digest.mjs';
import {createD1DeltaApplier, computeOps, CHECKPOINT_TABLE} from '../services/platform/c1/c1-d1-delta-apply.mjs';
import {createD1DataDeltaAdapter, runD1FinalDelta} from '../services/platform/c1/c1-d1-data-delta-adapter.mjs';

const DB = createRequire(import.meta.url)('better-sqlite3');
const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const HEX64 = 'a'.repeat(64);
const BASIS = 'b'.repeat(64);
const FREEZE = 'c'.repeat(64);
const INTENT = 'c1-order-group-test-intent';
const PINNED = {target: 'c1-order-group-test-target', version: 'c1-order-group-test', intent: INTENT, source: 'c1-order-group-test-source', scope: 'c1-order-group-test'};
const DESTINATION = {snapshotId: 'c1-order-group-test', manifestDigest: HEX64, freezeDigest: FREEZE, cutoff: '2026-12-07T12:00:00.000Z', targetUuid: 'c1-order-group-test-target', workerVersion: 'c1-order-group-test'};
const BASIS_INPUT = {frozenEpoch: 1, initialEpoch: 0, basisHash: BASIS, prepareProof: HEX64};
const FIXED_NOW = () => new Date('2026-12-07T12:00:00.000Z');

// Map in the projection's sorted order (same enumeration order as the
// production delta: credit_origins < lots < wallets).
const MAPPING = {
  platform_coin_credit_origins: {pk: ['credit_origin_ref'], columns: ['wallet_ref', 'coin_type', 'source_type', 'source_ref', 'source_digest', 'operation_ref', 'lot_ref', 'created_at']},
  platform_coin_lots: {pk: ['lot_ref'], columns: ['wallet_ref', 'coin_type', 'credit_origin_ref', 'issued_units', 'available_units', 'expires_at', 'created_at', 'updated_at']},
  platform_coin_wallets: {pk: ['wallet_ref'], columns: ['account_id', 'status', 'version', 'created_at', 'updated_at']},
};
const MAP = Object.keys(MAPPING).sort().map(name => ({name, ...MAPPING[name]}));

const COIN_DDL = `CREATE TABLE platform_coin_wallets (wallet_ref TEXT PRIMARY KEY, account_id TEXT NOT NULL, status TEXT NOT NULL, version INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE platform_coin_credit_origins (credit_origin_ref TEXT PRIMARY KEY, wallet_ref TEXT NOT NULL REFERENCES platform_coin_wallets(wallet_ref), coin_type TEXT NOT NULL, source_type TEXT NOT NULL, source_ref TEXT NOT NULL, source_digest TEXT NOT NULL, operation_ref TEXT NOT NULL, lot_ref TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, FOREIGN KEY (lot_ref) REFERENCES platform_coin_lots(lot_ref) DEFERRABLE INITIALLY DEFERRED);
  CREATE TABLE platform_coin_lots (lot_ref TEXT PRIMARY KEY, wallet_ref TEXT NOT NULL REFERENCES platform_coin_wallets(wallet_ref), coin_type TEXT NOT NULL, credit_origin_ref TEXT NOT NULL UNIQUE, issued_units INTEGER NOT NULL, available_units INTEGER NOT NULL, expires_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, FOREIGN KEY (credit_origin_ref) REFERENCES platform_coin_credit_origins(credit_origin_ref) DEFERRABLE INITIALLY DEFERRED);`;

const W0 = ['wallet_w0', 'acct_x', 'active', 1, '2026-11-27T05:20:56.777Z', '2026-11-27T05:20:56.777Z'];
const W0_AFTER = ['wallet_w0', 'acct_x', 'active', 2, '2026-11-27T05:20:56.777Z', '2026-12-04T05:21:19.057Z'];
const W1 = ['wallet_w1', 'acct_a', 'active', 1, '2026-12-03T03:40:14.497Z', '2026-12-03T03:40:14.497Z'];
const W2 = ['wallet_w2', 'acct_b', 'active', 1, '2026-12-01T14:26:07.868Z', '2026-12-01T14:26:07.868Z'];
const CO0 = ['co_old', 'wallet_w0', 'bonus_coins', 'portal_registration_welcome_bonus', 'src_old', 'digest_old', 'op_old', 'lot_old', '2026-11-27T05:20:56.777Z'];
const CO1 = ['co_1', 'wallet_w1', 'bonus_coins', 'portal_registration_welcome_bonus', 'src_a', 'digest_a', 'op_a', 'lot_1', '2026-12-03T03:40:14.497Z'];
const CO2 = ['co_2', 'wallet_w2', 'bonus_coins', 'portal_registration_welcome_bonus', 'src_b', 'digest_b', 'op_b', 'lot_2', '2026-12-01T14:26:07.868Z'];
const LOT0 = ['lot_old', 'wallet_w0', 'bonus_coins', 'co_old', 10, 10, null, '2026-11-27T05:20:56.777Z', '2026-11-27T05:20:56.777Z'];
const LOT0_AFTER = ['lot_old', 'wallet_w0', 'bonus_coins', 'co_old', 10, 9, null, '2026-11-27T05:20:56.777Z', '2026-11-27T05:20:56.777Z'];
const LOT1 = ['lot_1', 'wallet_w1', 'bonus_coins', 'co_1', 10, 10, '2026-12-10T03:39:44.596Z', '2026-12-03T03:40:14.497Z', '2026-12-03T03:40:14.497Z'];
const LOT2 = ['lot_2', 'wallet_w2', 'bonus_coins', 'co_2', 10, 10, '2026-12-08T14:26:05.025Z', '2026-12-01T14:26:07.868Z', '2026-12-01T14:26:07.868Z'];

const BASE = {platform_coin_credit_origins: [CO0], platform_coin_lots: [LOT0], platform_coin_wallets: [W0]};
const FINAL = {
  platform_coin_credit_origins: [CO0, CO1, CO2],
  platform_coin_lots: [LOT0_AFTER, LOT1, LOT2],
  platform_coin_wallets: [W0_AFTER, W1, W2],
};

// computeOps over this fixture enumerates, in order:
//   1 co_1 INSERT, 2 co_2 INSERT, 3 lot_1 INSERT, 4 lot_2 INSERT,
//   5 lot_old UPDATE, 6 wallet_w0 UPDATE, 7 wallet_w1 INSERT,
//   8 wallet_w2 INSERT
// — the same shape as the production failure (inserts that reference
// later wallets first, cyclic pair split across single-op batches).

function sqliteQuery(db) {
  return async (sql, params = []) => db.prepare(sql).all(...params);
}

// D1-shaped shim: query + atomic batch, recording every batch's statements.
function makeShim(db, hooks = {}) {
  const batches = [];
  const query = sqliteQuery(db);
  const batch = async statements => {
    batches.push(statements.map(s => s.sql));
    if (hooks.beforeBatch) await hooks.beforeBatch(statements);
    const run = db.transaction(() => statements.map(({sql, params}) => {
      const info = db.prepare(sql).run(...(params ?? []));
      return {changes: info.changes};
    }));
    const results = run();
    if (hooks.afterCommitThrow) {
      const error = hooks.afterCommitThrow;
      hooks.afterCommitThrow = null;
      throw error;
    }
    return results;
  };
  return {query, batch, batches};
}

function seedCoinTables(db, rows) {
  // better-sqlite3 enables foreign_keys by default; the cyclic
  // credit_origins <-> lots pair cannot be seeded one statement at a
  // time with enforcement on (a deferred check fires at the end of
  // each autocommit statement). Seed with enforcement off — exactly how
  // the L1 loader loaded the baseline — and let the caller turn it on
  // for the target before the run.
  db.pragma('foreign_keys = OFF');
  db.exec(COIN_DDL);
  const w = db.prepare('INSERT INTO platform_coin_wallets VALUES (?, ?, ?, ?, ?, ?)');
  for (const row of rows.platform_coin_wallets) w.run(...row);
  const c = db.prepare('INSERT INTO platform_coin_credit_origins VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const row of rows.platform_coin_credit_origins) c.run(...row);
  const l = db.prepare('INSERT INTO platform_coin_lots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const row of rows.platform_coin_lots) l.run(...row);
}

function fixtureDbs() {
  const baseline = new DB(':memory:');
  const frozen = new DB(':memory:');
  const target = new DB(':memory:');
  seedCoinTables(baseline, BASE);
  seedCoinTables(frozen, FINAL);
  seedCoinTables(target, BASE);
  // Foreign keys enforced on the target only, after seeding — the same
  // posture as production D1 writes face.
  target.pragma('foreign_keys = ON');
  return {baseline, frozen, target};
}

async function projections(baseline, frozen, targetShim) {
  const reader = createD1ProjectionDigest({query: sqliteQuery(baseline)});
  const base = (await reader.projectionDigest(MAPPING, Object.keys(MAPPING))).projection;
  const reader2 = createD1ProjectionDigest({query: sqliteQuery(frozen)});
  const final = (await reader2.projectionDigest(MAPPING, Object.keys(MAPPING))).projection;
  const targetReader = createD1ProjectionDigest({query: targetShim.query});
  return {base, final, readTargetProjection: async () => (await targetReader.projectionDigest(MAPPING, Object.keys(MAPPING))).projection};
}

function insertTables(sql) {
  // INSERT INTO "table" ... — the op-write statement's table, in order.
  // The checkpoint-init batch (INSERT INTO c1_delta_progress) is not an
  // op write and is excluded.
  return sql.filter(s => s.startsWith('INSERT INTO')).map(s => s.match(/INSERT INTO "([a-z0-9_]+)"/)[1])
    .filter(t => t !== CHECKPOINT_TABLE);
}

// The first recorded batch is the checkpoint init (1 statement); the op
// batches follow it.
function opBatches(shim) {
  return shim.batches.slice(1);
}

function checkpointSeq(target) {
  const row = target.prepare(`SELECT applied_seq AS s FROM ${CHECKPOINT_TABLE} WHERE id=1`).get();
  return row ? row.s : null;
}

test('order-group: applier completes the FK-shaped delta, wallets first, cyclic pairs in one batch', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const GUARD = {authorityTable: 'c1_rehearsal_authority', guardedTable: 'c1_rehearsal_guarded', guardedColumn: 'x', frozenEpoch: 1};
  target.exec(`CREATE TABLE ${CHECKPOINT_TABLE} (id INTEGER PRIMARY KEY CHECK(id=1), plan_id TEXT NOT NULL, applied_seq INTEGER NOT NULL CHECK(applied_seq>=0));
    CREATE TABLE c1_rehearsal_authority (singleton INTEGER PRIMARY KEY CHECK(singleton=1), phase TEXT NOT NULL, epoch INTEGER NOT NULL);
    CREATE TABLE c1_rehearsal_guarded (id INTEGER PRIMARY KEY CHECK(id=1), x TEXT NOT NULL);
    INSERT INTO c1_rehearsal_authority VALUES (1, 'FROZEN', 1);
    INSERT INTO c1_rehearsal_guarded VALUES (1, 'g');
    CREATE TRIGGER c1_rehearsal_guarded_no_update BEFORE UPDATE ON c1_rehearsal_guarded BEGIN SELECT RAISE(ABORT, 'delta_target_not_frozen'); END;`);
  const shim = makeShim(target);
  const {base, final, readTargetProjection} = await projections(baseline, frozen, shim);
  const ops = computeOps(base, final);
  assert.equal(ops.length, 8);
  assert.equal(ops[0].table, 'platform_coin_credit_origins');
  assert.equal(ops[6].table, 'platform_coin_wallets');
  const applier = createD1DeltaApplier({query: shim.query, batch: shim.batch});
  const result = await applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected: {snapshotId: 's2s-test', manifestDigest: HEX64, freezeDigest: HEX64, cutoff: '2026-12-07T12:00:00.000Z', targetUuid: 'c1-order-group-drill', workerVersion: 'c1-order-group-test', baseExportDigest: hash(base)},
    guard: GUARD, readTargetProjection,
  });
  assert.equal(result.completed, true);
  assert.equal(result.appliedSeq, 8);
  assert.equal(result.gate.verdict, 'PASS');
  assert.equal(checkpointSeq(target), 8);
  // Final target state equals the frozen projection.
  const targetReader = createD1ProjectionDigest({query: shim.query});
  assert.equal(hash((await targetReader.projectionDigest(MAPPING, Object.keys(MAPPING))).projection), hash(final));
  // Wallet INSERTs were applied before the credit_origins / lots INSERTs
  // that reference them.
  const inserts = shim.batches.flatMap(insertTables);
  const firstWallet = inserts.indexOf('platform_coin_wallets');
  const firstOrigin = inserts.indexOf('platform_coin_credit_origins');
  const firstLot = inserts.indexOf('platform_coin_lots');
  assert.ok(firstWallet !== -1 && firstOrigin !== -1 && firstLot !== -1);
  assert.ok(firstWallet < firstOrigin && firstWallet < firstLot, `wallets INSERT must precede referencing INSERTs (got ${inserts.join(',')})`);
  // Each cyclic pair landed in exactly one batch: 5 statements
  // [guard, 2 writes, 2 checkpoints]; every other op kept its own
  // single-op batch of 3 statements.
  assert.deepEqual(opBatches(shim).map(b => b.length), [3, 3, 3, 5, 3, 5]);
  const pairBatches = opBatches(shim).filter(b => b.length === 5);
  assert.equal(pairBatches.length, 2);
  for (const batchSql of pairBatches) {
    const tables = insertTables(batchSql);
    assert.deepEqual([...tables].sort(), ['platform_coin_credit_origins', 'platform_coin_lots']);
  }
  // Non-group ops kept their original relative order.
  const singleBatches = opBatches(shim).filter(b => b.length === 3).flatMap(insertTables);
  assert.deepEqual(singleBatches, ['platform_coin_wallets', 'platform_coin_wallets']);
});

test('order-group: adapter runD1FinalDelta completes the same delta, checkpoint 8, verified', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  target.exec(`CREATE TABLE platform_writer_authority (singleton INTEGER PRIMARY KEY CHECK(singleton=1), authority TEXT NOT NULL, phase TEXT NOT NULL, epoch INTEGER NOT NULL, changed_at TEXT);
    CREATE TABLE platform_writer_gate (singleton INTEGER PRIMARY KEY CHECK(singleton=1), accepted_epoch INTEGER NOT NULL, changed_at TEXT);
    CREATE TABLE c1_target_event (intent TEXT NOT NULL, kind TEXT NOT NULL, basis TEXT, proof TEXT, source_proof TEXT, prior_epoch INTEGER, next_epoch INTEGER, changed_at TEXT, PRIMARY KEY (intent, kind));
    CREATE TABLE c1_target_return (intent TEXT NOT NULL PRIMARY KEY, basis TEXT, proof TEXT, source_proof TEXT, recovery_proof TEXT, activation_proof TEXT, prior_epoch INTEGER, next_epoch INTEGER, accepted_epoch INTEGER);
    CREATE TABLE ${CHECKPOINT_TABLE} (id INTEGER PRIMARY KEY CHECK(id=1), plan_id TEXT NOT NULL, applied_seq INTEGER NOT NULL CHECK(applied_seq>=0));
    CREATE TABLE c1_delta_guard (id INTEGER PRIMARY KEY CHECK(id=1), epoch_check INTEGER NOT NULL DEFAULT 0);
    INSERT INTO c1_delta_guard (id, epoch_check) VALUES (1, 0);
    CREATE TRIGGER c1_delta_guard_fail BEFORE UPDATE ON c1_delta_guard BEGIN SELECT RAISE(ABORT, 'delta_target_not_frozen'); END;
    INSERT INTO platform_writer_authority VALUES (1, 'BWH', 'FROZEN', 1, '2026-12-05T00:00:00.000Z');
    INSERT INTO platform_writer_gate VALUES (1, 0, '2026-12-05T00:00:00.000Z');`);
  target.prepare(`INSERT INTO c1_target_event VALUES (?, 'prepare', ?, ?, ?, 0, 1, '2026-12-05T00:00:00.000Z')`)
    .run(INTENT, BASIS, HEX64, FREEZE);
  const shim = makeShim(target);
  const adapter = createD1DataDeltaAdapter({session: shim, pinned: PINNED, now: FIXED_NOW});
  const {base, final} = await projections(baseline, frozen, shim);
  const result = await runD1FinalDelta({
    adapter, map: MAP, destination: DESTINATION, baseExportDigest: hash(base),
    baseline: base, frozenSource: final, ...BASIS_INPUT,
  });
  assert.equal(result.completed, true);
  assert.equal(result.verified, true);
  assert.equal(result.gate.verdict, 'PASS');
  assert.equal(result.appliedSeq, 8);
  assert.equal(checkpointSeq(target), 8);
  assert.deepEqual(opBatches(shim).map(b => b.length), [3, 3, 3, 5, 3, 5]);
  const targetReader = createD1ProjectionDigest({query: shim.query});
  assert.equal(hash((await targetReader.projectionDigest(MAPPING, Object.keys(MAPPING))).projection), hash(final));
});

test('order-group: maxOps stops before a group, resume converges, checkpoint is the execution-order position', async () => {
  const {baseline, frozen, target} = fixtureDbs();
  const GUARD = {authorityTable: 'c1_rehearsal_authority', guardedTable: 'c1_rehearsal_guarded', guardedColumn: 'x', frozenEpoch: 1};
  target.exec(`CREATE TABLE ${CHECKPOINT_TABLE} (id INTEGER PRIMARY KEY CHECK(id=1), plan_id TEXT NOT NULL, applied_seq INTEGER NOT NULL CHECK(applied_seq>=0));
    CREATE TABLE c1_rehearsal_authority (singleton INTEGER PRIMARY KEY CHECK(singleton=1), phase TEXT NOT NULL, epoch INTEGER NOT NULL);
    CREATE TABLE c1_rehearsal_guarded (id INTEGER PRIMARY KEY CHECK(id=1), x TEXT NOT NULL);
    INSERT INTO c1_rehearsal_authority VALUES (1, 'FROZEN', 1);
    INSERT INTO c1_rehearsal_guarded VALUES (1, 'g');
    CREATE TRIGGER c1_rehearsal_guarded_no_update BEFORE UPDATE ON c1_rehearsal_guarded BEGIN SELECT RAISE(ABORT, 'delta_target_not_frozen'); END;`);
  const shim = makeShim(target);
  const {base, final, readTargetProjection} = await projections(baseline, frozen, shim);
  const expected = {snapshotId: 's2s-test', manifestDigest: HEX64, freezeDigest: HEX64, cutoff: '2026-12-07T12:00:00.000Z', targetUuid: 'c1-order-group-drill', workerVersion: 'c1-order-group-test', baseExportDigest: hash(base)};
  const applier = createD1DeltaApplier({query: shim.query, batch: shim.batch});
  const first = await applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected, guard: GUARD, readTargetProjection, maxOps: 3,
  });
  assert.equal(first.completed, false);
  assert.equal(first.reason, 'max_ops_per_invocation');
  assert.equal(first.appliedSeq, 3);
  assert.equal(checkpointSeq(target), 3);
  // The three applied ops are the first three of the EXECUTION order
  // (lot_old UPDATE, wallet_w0 UPDATE, wallet_w1 INSERT) — not the first
  // three of the enumerated order (which would be the two failing
  // credit_origins INSERTs plus a lots INSERT).
  const appliedInserts = shim.batches.flatMap(insertTables);
  assert.deepEqual(appliedInserts, ['platform_coin_wallets']);
  const resumed = await applier.runD1Delta({
    map: MAP, baselineProjection: base, finalProjection: final,
    expected, guard: GUARD, readTargetProjection,
  });
  assert.equal(resumed.completed, true);
  assert.equal(resumed.gate.verdict, 'PASS');
  assert.equal(checkpointSeq(target), 8);
});

test('order-group: planner derives order and grouping from invented tables (no hardcoded names or numbers)', async () => {
  const {planOpExecution} = await import('../services/platform/c1/c1-d1-delta-apply.mjs');
  assert.equal(typeof planOpExecution, 'function');
  const map = [
    {name: 't_alpha', pk: ['alpha_ref'], columns: ['note']},
    {name: 't_beta', pk: ['beta_ref'], columns: ['alpha_ref', 'note']},
    {name: 't_gamma', pk: ['gamma_ref'], columns: ['beta_ref', 'alpha_ref']},
    {name: 't_mu', pk: ['mu_ref'], columns: ['nu_ref', 'note']},
    {name: 't_nu', pk: ['nu_ref'], columns: ['mu_ref', 'note']},
  ];
  const op = (table, key, after) => ({table, key: JSON.stringify([key]), before: null, after});
  const ops = [
    op('t_beta', 'b1', ['b1', 'a1', 'n']),          // 0: references alpha a1 (op 2)
    op('t_gamma', 'g1', ['g1', 'b1', 'a1']),        // 1: references beta b1 (op 0), alpha a1 (op 2)
    op('t_alpha', 'a1', ['a1', 'n']),               // 2: producer
    op('t_mu', 'm1', ['m1', 'n1', 'n']),            // 3: references nu n1 (op 4)
    op('t_nu', 'n1', ['n1', 'm1', 'n']),            // 4: references mu m1 (op 3) — cycle
    {table: 't_beta', key: '["b0"]', before: ['b0', 'a0', 'old'], after: ['b0', 'a0', 'new']}, // 5: UPDATE, refs unproduced a0 — no edge
  ];
  const groups = planOpExecution(ops, map);
  const flat = groups.flat();
  assert.equal(flat.length, 6);
  // Producer before consumers; the mutually referencing pair in one group.
  assert.ok(flat.indexOf(ops[2]) < flat.indexOf(ops[0]));
  assert.ok(flat.indexOf(ops[0]) < flat.indexOf(ops[1]));
  const muGroup = groups.find(g => g.includes(ops[3]));
  assert.ok(muGroup && muGroup.includes(ops[4]) && muGroup.length === 2);
  // Every other op kept a singleton batch, in original relative order.
  const singletons = groups.filter(g => g.length === 1).flat();
  assert.deepEqual(singletons, [ops[2], ops[0], ops[1], ops[5]]);
});

test('order-group: planner leaves an already-satisfied reference and a delete alone', async () => {
  const {planOpExecution} = await import('../services/platform/c1/c1-d1-delta-apply.mjs');
  const map = [
    {name: 't_alpha', pk: ['alpha_ref'], columns: ['note']},
    {name: 't_beta', pk: ['beta_ref'], columns: ['alpha_ref', 'note']},
  ];
  const ops = [
    {table: 't_beta', key: '["b1"]', before: null, after: ['b1', 'a9', 'n']}, // refs a9 — no producer op: already in target
    {table: 't_alpha', key: '["a1"]', before: ['a1', 'old'], after: null},   // DELETE: no outgoing edges
  ];
  const groups = planOpExecution(ops, map);
  assert.deepEqual(groups, [[ops[0]], [ops[1]]]);
});
