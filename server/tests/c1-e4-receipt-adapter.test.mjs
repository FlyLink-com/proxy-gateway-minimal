// E4 receipt-adapter wiring tests (E4 v2): async operator, §5.2
// classification table, `verified` field, mode gate, S2 error retention,
// D-6 #4/#6, D-7 host-lock wiring (E4-IMPL-1) and lock contention
// (E4-IMPL-6). The real-D1 counterparts (R-1–R-15) run in the E4 drill
// against the isolated D1; this file pins the local behaviour.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, rmSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {createC1Operator} from '../services/platform/c1/c1-cutover-operator.mjs';
import {createC1OperatorWithHostLock, CUTOVER_OPERATOR_LOCK_PATH} from '../services/platform/c1/c1-cutover-operator-host.mjs';
import {createC1HostLock} from '../services/platform/c1/c1-async-signed-stage.mjs';
import {createD1SignedReceiptAdapter} from '../services/platform/c1/c1-d1-signed-receipt.mjs';
import {encode} from '../services/platform/c1/c1-target-offline.mjs';
import {generateKeyPairSync, sign} from 'node:crypto';

const digest = x => createHash('sha256').update(encode(x)).digest('hex');
const pinned = {source: 'bwh-synthetic', target: 'd1-synthetic', scope: 'agent-only', version: 'worker-fixture'};
const expiresAt = Date.parse('2026-11-29T04:15:00.000Z');
const now = () => Date.parse('2026-11-29T04:00:00.000Z');
const basis = {...pinned, intent: 'first', snapshot: 's2s-card9-offline', checkpoint: 's2s-checkpoint', initialEpoch: 1, frozenEpoch: 2, t1: 'b'.repeat(64), manifest: 'c'.repeat(64), delta: 'd'.repeat(64), verification: 'e'.repeat(64), expiresAt};
const {publicKey} = generateKeyPairSync('ed25519');

// Fake source. `signCurrent` returns a deterministic record for the
// (kind, basis) pair, mirroring the scoped signer: prepare is keyed by
// t1, activate by the T2 receipt digest.
function fakeSource({phase = 'FROZEN', epoch = 2, switchToD1 = () => {}} = {}) {
  return {
    coordinator: {switchToD1},
    state: () => ({phase, epoch}),
    signCurrent: (kind, b) => ({
      record: {
        kind, intent: b.intent, source: b.source, target: b.target, scope: b.scope, version: b.version,
        snapshot: b.snapshot, checkpoint: b.checkpoint, t1: b.t1, manifest: b.manifest, delta: b.delta,
        verification: b.verification, frozenEpoch: b.frozenEpoch, initialEpoch: b.initialEpoch, expiresAt: b.expiresAt,
        sourceEpoch: kind === 'prepare' ? b.frozenEpoch : b.frozenEpoch + 1,
        sourcePhase: kind === 'prepare' ? 'FROZEN' : 'D1_ACTIVE',
        sourceProof: kind === 'prepare' ? b.t1 : 'f'.repeat(64),
      },
      signature: Buffer.alloc(64),
    }),
  };
}

// Scriptable async fake target. `applyImpl` / `readImpl` override the
// default behaviour per test; the default apply writes the prepare event
// and returns `confirmed`, exactly like the integration fixture's repo.
function fakeTarget() {
  let state = {phase: 'BWH_ACTIVE', epoch: 1, acceptedEpoch: 0, prepareProof: null, activationProof: null};
  let reads = 0, applies = 0;
  let readImpl = null, applyImpl = null;
  const readback = intent => ({...state, target: pinned.target, version: pinned.version, intent, verified: true});
  return {
    counts: () => ({reads, applies}),
    setState: s => { state = s; },
    getState: () => state,
    setReadImpl: f => { readImpl = f; },
    setApplyImpl: f => { applyImpl = f; },
    async read(intent) {
      reads += 1;
      if (readImpl) return readImpl(intent, readback(intent), reads);
      return readback(intent);
    },
    async apply(signed) {
      applies += 1;
      if (applyImpl) return applyImpl(signed);
      state = {phase: 'FROZEN', epoch: 2, acceptedEpoch: 0, prepareProof: digest(signed.record), activationProof: null};
      return {status: 'confirmed', writesAttempted: 1, ack: true};
    },
  };
}

function setup(t, {source, target, mode = 'local-rehearsal'} = {}) {
  const events = [];
  const op = createC1Operator({
    mode, source: source ?? fakeSource(), target: target ?? fakeTarget(), pinned, now,
    withOperatorLock: fn => fn(), diagnose: e => events.push(e),
  });
  return {op, events};
}

// The prepare proof the operator expects on the target for a resume:
// digest of the prepare record derived from the activate record.
function expectedPrepareProof(source, b) {
  const signed = source.signCurrent('activate', b);
  return digest({...signed.record, kind: 'prepare', sourcePhase: 'FROZEN', sourceEpoch: b.frozenEpoch, sourceProof: b.t1});
}

test('D-1: async target works end to end (prepare via async read/apply)', async t => {
  const target = fakeTarget();
  const {op} = setup(t, {target});
  assert.deepEqual(await op.prepare(basis), {status: 'prepared', trafficOpened: false});
  assert.deepEqual(target.counts(), {reads: 2, applies: 1});
});

test('D-1: resume activates through the async target', async t => {
  const source = fakeSource({phase: 'D1_ACTIVE', epoch: 3});
  const target = fakeTarget();
  target.setState({phase: 'FROZEN', epoch: 2, acceptedEpoch: 0, prepareProof: expectedPrepareProof(source, basis), activationProof: null});
  target.setApplyImpl(signed => {
    target.setState({phase: 'D1_ACTIVE', epoch: 3, acceptedEpoch: 0, prepareProof: expectedPrepareProof(source, basis), activationProof: digest(signed.record)});
    return {status: 'confirmed', writesAttempted: 1, ack: true};
  });
  const {op} = setup(t, {source, target});
  assert.deepEqual(await op.resume(basis), {status: 'activated', trafficOpened: false});
});

test('D-3: mode gate accepts local-rehearsal and remote-d1, rejects the rest', async t => {
  for (const mode of ['local-rehearsal', 'remote-d1']) {
    const {op} = setup(t, {mode});
    assert.deepEqual(await op.prepare(basis), {status: 'prepared', trafficOpened: false});
  }
  for (const mode of ['production', 'remote', '', undefined]) {
    assert.throws(() => createC1Operator({
      mode, source: fakeSource(), target: fakeTarget(), pinned, now, withOperatorLock: fn => fn(),
    }), {code: 'c1_operator_requires_local_rehearsal'});
  }
});

test('D-5: a failed read is diagnosed with code + intent + target only, and stays stop_unknown', async t => {
  const target = fakeTarget();
  target.setReadImpl(() => { throw Object.assign(new Error('boom'), {code: 'target_readback_invalid'}); });
  const {op, events} = setup(t, {target});
  assert.deepEqual(await op.prepare(basis), {status: 'stop_unknown', retainLock: true, trafficOpened: false});
  assert.equal(events.length, 1);
  assert.deepEqual(Object.keys(events[0]).sort(), ['code', 'intent', 'target', 'where']);
  assert.equal(events[0].code, 'target_readback_invalid');
  assert.equal(events[0].intent, basis.intent);
  assert.equal(events[0].target, pinned.target);
});

test('D-5: a transport read error with no adapter code is reported as c1_target_read_failed', async t => {
  const target = fakeTarget();
  target.setReadImpl(() => { throw new Error('socket hang up'); });
  const {op, events} = setup(t, {target});
  assert.equal((await op.prepare(basis)).status, 'stop_unknown');
  assert.equal(events[0].code, 'c1_target_read_failed');
});

test('§5.2 #1/#2: confirmed and already-recorded with a matching readback both report prepared', async t => {
  for (const status of ['confirmed', 'already-recorded']) {
    const target = fakeTarget();
    target.setApplyImpl(signed => {
      target.setState({phase: 'FROZEN', epoch: 2, acceptedEpoch: 0, prepareProof: digest(signed.record), activationProof: null});
      return {status, writesAttempted: status === 'confirmed' ? 1 : 0, ack: true};
    });
    const {op} = setup(t, {target});
    assert.deepEqual(await op.prepare(basis), {status: 'prepared', trafficOpened: false});
  }
});

test('§5.2 #3: a confirmed apply contradicted by the readback is stop_unknown, never activation_pending', async t => {
  // Prepare path: apply claims confirmed but the target never moved.
  const target = fakeTarget();
  target.setApplyImpl(() => ({status: 'confirmed', writesAttempted: 1, ack: true}));
  const {op} = setup(t, {target});
  assert.deepEqual(await op.prepare(basis), {status: 'stop_unknown', retainLock: true, trafficOpened: false});
  // Activate path: apply claims confirmed but the readback is still the
  // pre-state — still stop_unknown, not activation_pending.
  const source = fakeSource({phase: 'D1_ACTIVE', epoch: 3});
  const target2 = fakeTarget();
  target2.setState({phase: 'FROZEN', epoch: 2, acceptedEpoch: 0, prepareProof: expectedPrepareProof(source, basis), activationProof: null});
  target2.setApplyImpl(() => ({status: 'confirmed', writesAttempted: 1, ack: true}));
  const resumed = setup(t, {source, target: target2});
  assert.deepEqual(await resumed.op.resume(basis), {status: 'stop_unknown', retainLock: true, trafficOpened: false});
});

test('§5.2 #4 (D-6 accepted): historical reports stop_target_mismatch without a post-apply read', async t => {
  const target = fakeTarget();
  target.setApplyImpl(() => ({status: 'historical', writesAttempted: 0, readback: null}));
  const {op} = setup(t, {target});
  assert.deepEqual(await op.prepare(basis), {status: 'stop_target_mismatch', trafficOpened: false});
  assert.deepEqual(target.counts(), {reads: 1, applies: 1});
});

test('§5.2 #5: unknown apply with a matching readback is prepared (ACK lost)', async t => {
  const target = fakeTarget();
  target.setApplyImpl(signed => {
    target.setState({phase: 'FROZEN', epoch: 2, acceptedEpoch: 0, prepareProof: digest(signed.record), activationProof: null});
    return {status: 'unknown', writesAttempted: 1, ack: false};
  });
  const {op, events} = setup(t, {target});
  assert.deepEqual(await op.prepare(basis), {status: 'prepared', trafficOpened: false});
  assert.equal(events.find(e => e.code === 'c1_target_apply_unknown')?.status, 'unknown');
});

test('§5.2 #6 (D-6 maintained): unknown apply + pre-state readback is activation_pending on activate, stop_unknown on prepare', async t => {
  const target = fakeTarget();
  target.setApplyImpl(() => ({status: 'unknown', writesAttempted: 1, ack: false}));
  const {op} = setup(t, {target});
  assert.deepEqual(await op.prepare(basis), {status: 'stop_unknown', retainLock: true, trafficOpened: false});
  const source = fakeSource({phase: 'D1_ACTIVE', epoch: 3});
  const target2 = fakeTarget();
  target2.setState({phase: 'FROZEN', epoch: 2, acceptedEpoch: 0, prepareProof: expectedPrepareProof(source, basis), activationProof: null});
  target2.setApplyImpl(() => ({status: 'unknown', writesAttempted: 1, ack: false}));
  const resumed = setup(t, {source, target: target2});
  assert.deepEqual(await resumed.op.resume(basis), {status: 'activation_pending', trafficOpened: false});
});

test('§5.2 #7/#8: unknown apply + other-state or unreadable readback is stop_unknown', async t => {
  // #7: readback is some other state (here: BWH_ACTIVE with a foreign proof).
  const target = fakeTarget();
  target.setApplyImpl(() => ({status: 'unknown', writesAttempted: 1, ack: true}));
  target.setReadImpl((intent, current, n) => (n === 1 ? current : {...current, prepareProof: 'bad'}));
  const {op} = setup(t, {target});
  assert.deepEqual(await op.prepare(basis), {status: 'stop_unknown', retainLock: true, trafficOpened: false});
  // #8: the post-apply read throws.
  const target2 = fakeTarget();
  target2.setApplyImpl(signed => {
    target2.setState({phase: 'FROZEN', epoch: 2, acceptedEpoch: 0, prepareProof: digest(signed.record), activationProof: null});
    return {status: 'unknown', writesAttempted: 1, ack: false};
  });
  target2.setReadImpl((intent, current, n) => { if (n === 2) throw new Error('read unavailable'); return current; });
  const second = setup(t, {target: target2});
  assert.deepEqual(await second.op.prepare(basis), {status: 'stop_unknown', retainLock: true, trafficOpened: false});
});

test('S2: a thrown pre-write rejection is retained for diagnosis; the readback still decides (#10)', async t => {
  const target = fakeTarget();
  const source = fakeSource();
  const postState = {phase: 'FROZEN', epoch: 2, acceptedEpoch: 0, prepareProof: digest(source.signCurrent('prepare', basis).record), activationProof: null};
  // Pre-read sees the pre-state; apply is refused (target moved on);
  // the independent post-read sees the committed state — readback wins.
  target.setReadImpl((intent, current, n) => (n === 1 ? current : {...postState, target: pinned.target, version: pinned.version, intent, verified: true}));
  target.setApplyImpl(() => { throw Object.assign(new Error('target_state_mismatch'), {code: 'target_state_mismatch'}); });
  const {op, events} = setup(t, {target});
  assert.deepEqual(await op.prepare(basis), {status: 'prepared', trafficOpened: false});
  assert.equal(events.find(e => e.where === 'submitAndRead')?.code, 'target_state_mismatch');
});

test('D-6 #9 holding pattern: a throw + pre-state readback stays on readback classification (no new report code)', async t => {
  const source = fakeSource({phase: 'D1_ACTIVE', epoch: 3});
  const target = fakeTarget();
  target.setState({phase: 'FROZEN', epoch: 2, acceptedEpoch: 0, prepareProof: expectedPrepareProof(source, basis), activationProof: null});
  target.setApplyImpl(() => { throw Object.assign(new Error('target_state_mismatch'), {code: 'target_state_mismatch'}); });
  const {op, events} = setup(t, {source, target});
  assert.deepEqual(await op.resume(basis), {status: 'activation_pending', trafficOpened: false});
  assert.equal(events.find(e => e.where === 'submitAndRead')?.code, 'target_state_mismatch');
});

// --- ACK fixture: target schema inlined (was c1-target-candidate.sql, deleted in cleanup batch 1) ---
const root = fileURLToPath(new URL('../../', import.meta.url));
const DB = createRequire(join(root, 'package.json'))('better-sqlite3');
const TARGET_CANDIDATE_SQL = `-- C1 OFFLINE CANDIDATE ONLY. Do not apply to any live DB.
-- Caller must authenticate the canonical source receipt before insertion.
CREATE TABLE IF NOT EXISTS c1_target_event (
  intent TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('prepare','activate','abort')),
  basis TEXT NOT NULL,
  proof TEXT NOT NULL UNIQUE CHECK(length(proof)=64),
  source_proof TEXT NOT NULL CHECK(length(source_proof)=64),
  prior_epoch INTEGER NOT NULL,
  next_epoch INTEGER NOT NULL,
  PRIMARY KEY (intent, kind)
);
CREATE TRIGGER IF NOT EXISTS c1_event_no_replace BEFORE INSERT ON c1_target_event WHEN EXISTS (
  SELECT 1 FROM c1_target_event WHERE (intent=NEW.intent AND kind=NEW.kind) OR proof=NEW.proof
) BEGIN
  SELECT RAISE(ABORT, 'c1_event_immutable');
END;
CREATE TRIGGER IF NOT EXISTS c1_event_immutable_update BEFORE UPDATE ON c1_target_event BEGIN
  SELECT RAISE(ABORT, 'c1_event_immutable');
END;
CREATE TRIGGER IF NOT EXISTS c1_event_immutable_delete BEFORE DELETE ON c1_target_event BEGIN
  SELECT RAISE(ABORT, 'c1_event_immutable');
END;
-- T6 is separate from the original prepare/activate/abort event ledger.
CREATE TABLE IF NOT EXISTS c1_target_return (
  intent TEXT PRIMARY KEY NOT NULL,
  basis TEXT NOT NULL CHECK(length(basis)=64),
  proof TEXT NOT NULL UNIQUE CHECK(length(proof)=64),
  source_proof TEXT NOT NULL UNIQUE CHECK(length(source_proof)=64),
  recovery_proof TEXT NOT NULL UNIQUE CHECK(length(recovery_proof)=64),
  activation_proof TEXT NOT NULL CHECK(length(activation_proof)=64),
  prior_epoch INTEGER NOT NULL UNIQUE CHECK(prior_epoch BETWEEN 1 AND 2147483646),
  next_epoch INTEGER NOT NULL CHECK(next_epoch=prior_epoch+1),
  accepted_epoch INTEGER NOT NULL CHECK(accepted_epoch=0)
);
CREATE TRIGGER IF NOT EXISTS c1_return_no_replace BEFORE INSERT ON c1_target_return WHEN EXISTS (
  SELECT 1 FROM c1_target_return WHERE intent=NEW.intent OR proof=NEW.proof OR
    source_proof=NEW.source_proof OR recovery_proof=NEW.recovery_proof OR prior_epoch=NEW.prior_epoch
) BEGIN
  SELECT RAISE(ABORT, 'c1_return_immutable');
END;
CREATE TRIGGER IF NOT EXISTS c1_return_immutable_update BEFORE UPDATE ON c1_target_return BEGIN
  SELECT RAISE(ABORT, 'c1_return_immutable');
END;
CREATE TRIGGER IF NOT EXISTS c1_return_immutable_delete BEFORE DELETE ON c1_target_return BEGIN
  SELECT RAISE(ABORT, 'c1_return_immutable');
END;
DROP TRIGGER IF EXISTS platform_writer_authority_transition_guard;
CREATE TRIGGER platform_writer_authority_transition_guard
BEFORE UPDATE ON platform_writer_authority
BEGIN
  SELECT CASE WHEN NEW.singleton <> OLD.singleton OR NOT (
    (NEW.epoch = OLD.epoch + 1 AND NEW.authority = 'D1' AND (
      (OLD.phase = 'D1_ACTIVE' AND NEW.phase = 'RECOVERY') OR
      (OLD.phase = 'RECOVERY' AND NEW.phase = 'D1_ACTIVE')
    )) OR EXISTS (
      SELECT 1 FROM c1_target_event e
       WHERE e.prior_epoch = OLD.epoch AND e.next_epoch = NEW.epoch AND (
        (e.kind='prepare' AND OLD.phase='BWH_ACTIVE' AND NEW.phase='FROZEN'
          AND NEW.authority='BWH' AND NEW.epoch > OLD.epoch) OR
        (e.kind='activate' AND OLD.phase='FROZEN' AND NEW.phase='D1_ACTIVE'
          AND NEW.authority='D1' AND NEW.epoch=OLD.epoch+1) OR
        (e.kind='abort' AND OLD.phase='FROZEN' AND NEW.phase='BWH_ACTIVE'
          AND NEW.authority='BWH' AND NEW.epoch=OLD.epoch+1)
      )
    ) OR (
      OLD.authority='D1' AND OLD.phase='RECOVERY' AND NEW.authority='BWH' AND NEW.phase='BWH_ACTIVE'
      AND EXISTS (
        SELECT 1 FROM c1_target_return r
        JOIN c1_target_event e ON e.intent=r.intent AND e.kind='activate' AND e.proof=r.activation_proof AND e.basis=r.basis
        JOIN platform_writer_gate g ON g.singleton=OLD.singleton AND g.accepted_epoch=r.accepted_epoch
        WHERE r.prior_epoch=OLD.epoch AND r.next_epoch=NEW.epoch AND e.next_epoch<r.prior_epoch
      )
    )
  ) THEN RAISE(ABORT, 'writer_authority_transition_denied') END;
END;
CREATE TRIGGER IF NOT EXISTS c1_apply_event AFTER INSERT ON c1_target_event BEGIN
  SELECT CASE WHEN NEW.kind='prepare' AND NOT EXISTS (
    SELECT 1 FROM platform_writer_gate WHERE singleton=1 AND accepted_epoch=0
  ) THEN RAISE(ABORT,'c1_target_not_pristine') END;
  SELECT CASE WHEN NEW.kind<>'prepare' AND (
    NOT EXISTS (SELECT 1 FROM c1_target_event p WHERE p.intent=NEW.intent
      AND p.kind='prepare' AND p.next_epoch=NEW.prior_epoch AND p.basis=NEW.basis)
    OR EXISTS (SELECT 1 FROM c1_target_event p WHERE p.intent=NEW.intent
      AND p.kind IN ('activate','abort') AND p.kind<>NEW.kind)
  ) THEN RAISE(ABORT,'c1_intent_mismatch') END;
  UPDATE platform_writer_authority
  SET authority=CASE NEW.kind WHEN 'activate' THEN 'D1' ELSE 'BWH' END,
      phase=CASE NEW.kind WHEN 'prepare' THEN 'FROZEN' WHEN 'activate' THEN 'D1_ACTIVE' ELSE 'BWH_ACTIVE' END,
      epoch=NEW.next_epoch, changed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE singleton=1 AND epoch=NEW.prior_epoch;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'c1_target_state_changed') END;
END;
CREATE TRIGGER IF NOT EXISTS c1_apply_return AFTER INSERT ON c1_target_return BEGIN
  UPDATE platform_writer_authority
  SET authority='BWH', phase='BWH_ACTIVE', epoch=NEW.next_epoch, changed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE singleton=1 AND authority='D1' AND phase='RECOVERY' AND epoch=NEW.prior_epoch;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'c1_target_state_changed') END;
END;
`;

function sqliteTarget(t) {
  const db = new DB(':memory:');
  t.after(() => { if (db.open) db.close(); });
  for (const name of ['0005_writer_authority_guard_slice.sql', '0006_writer_authority_insert_guard_slice.sql']) {
    db.exec(readFileSync(join(root, 'workers/control-plane/migrations', name), 'utf8'));
  }
  db.exec(TARGET_CANDIDATE_SQL);
  return db;
}

// --- ACK: D1 meta.changes counts trigger effects --------------------------
// The receipt adapter's ack proves the transport saw the write land. It
// is diagnostic: the operator classifies by apply status + independent
// readback and never branches on ack (applied.ack has no repo consumer),
// so this fix changes the recorded ack value only, never a
// classification outcome. D1's meta.changes counts rows changed by the
// statement INCLUDING triggers (probe-ack receipt 2026-12-06: an INSERT
// with the c1_apply_event trigger reports changes=2, without it 1).
// better-sqlite3's run().changes uses sqlite3_changes(), which EXCLUDES
// trigger effects, so the test transport below measures the
// total_changes() delta to reproduce D1's counting faithfully; the
// real-D1 probe is the ground truth for the numbers.
const ackKeys = generateKeyPairSync('ed25519');

function d1QueryFor(db) {
  // D1-faithful transport over a better-sqlite3 DB: meta.changes is the
  // total_changes() delta of the statement, i.e. base row + trigger rows.
  return async (sql, params) => {
    const statement = db.prepare(sql);
    if (statement.reader) return [{success: true, meta: {changes: 0}, results: statement.all(...params)}];
    const before = db.prepare('SELECT total_changes() AS n').get().n;
    statement.run(...params);
    const after = db.prepare('SELECT total_changes() AS n').get().n;
    return [{success: true, meta: {changes: after - before}, results: []}];
  };
}

function ackAdapter(db, query) {
  return createD1SignedReceiptAdapter({
    pinned: {...pinned, intent: basis.intent}, publicKey: ackKeys.publicKey,
    query: query ?? d1QueryFor(db), assureIdentity: async id => id === pinned.target,
  });
}

function signedPrepare(expiresAt = Date.now() + 300000) {
  const record = {
    kind: 'prepare', intent: basis.intent, source: pinned.source, target: pinned.target,
    scope: pinned.scope, version: pinned.version, snapshot: basis.snapshot,
    checkpoint: basis.checkpoint, t1: basis.t1, manifest: basis.manifest, delta: basis.delta,
    verification: basis.verification, frozenEpoch: basis.frozenEpoch, initialEpoch: basis.initialEpoch,
    expiresAt, sourceEpoch: basis.frozenEpoch, sourcePhase: 'FROZEN', sourceProof: basis.t1,
  };
  return {record, signature: sign(null, encode(record), ackKeys.privateKey)};
}

test('ACK: prepare apply with the c1_apply_event trigger reports ack:true (D1 counts the trigger UPDATE)', async t => {
  const db = sqliteTarget(t);
  const out = await ackAdapter(db).apply(signedPrepare());
  assert.equal(out.status, 'confirmed');
  assert.equal(out.writesAttempted, 1);
  assert.equal(out.ack, true);
});

test('ACK: prepare apply without the trigger reports ack:true (changes=1)', async t => {
  const db = sqliteTarget(t);
  db.exec('DROP TRIGGER IF EXISTS c1_apply_event');
  const out = await ackAdapter(db).apply(signedPrepare());
  // No trigger means the authority row never flips to FROZEN, so the
  // readback cannot match and the status is unknown — that is the
  // trigger-as-state-machine consequence, not the ack criterion: the
  // event row did land, so ack is true.
  assert.equal(out.status, 'unknown');
  assert.equal(out.ack, true);
  assert.equal(db.prepare('SELECT count(*) AS n FROM c1_target_event').get().n, 1);
});

test('ACK: a transport that reports 0 rows changed reports ack:false and status unknown', async t => {
  const db = sqliteTarget(t);
  const realQuery = d1QueryFor(db);
  const query = async (sql, params) => {
    if (sql.startsWith('INSERT ')) return [{success: true, meta: {changes: 0}, results: []}];
    return realQuery(sql, params);
  };
  const out = await ackAdapter(db, query).apply(signedPrepare());
  assert.equal(out.status, 'unknown');
  assert.equal(out.ack, false);
  assert.equal(out.writesAttempted, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM c1_target_event').get().n, 0);
});

test('ACK: a transport that throws before submission reports ack:false and status unknown (R-11 shape)', async t => {
  const db = sqliteTarget(t);
  const realQuery = d1QueryFor(db);
  const query = async (sql, params) => {
    if (sql.startsWith('INSERT ')) throw new Error('transport failed before submission');
    return realQuery(sql, params);
  };
  const out = await ackAdapter(db, query).apply(signedPrepare());
  assert.equal(out.status, 'unknown');
  assert.equal(out.ack, false);
  assert.equal(out.writesAttempted, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM c1_target_event').get().n, 0);
});

test('ACK: write lands, response lost, readback fails → unknown with ack:false (R-10 shape)', async t => {
  const db = sqliteTarget(t);
  const realQuery = d1QueryFor(db);
  let inserted = false;
  const query = async (sql, params) => {
    if (sql.startsWith('INSERT ')) {
      const out = await realQuery(sql, params);
      inserted = true;
      throw Object.assign(new Error('drill fault: response lost after commit'), {code: 'drill_r10'});
    }
    if (inserted) throw Object.assign(new Error('drill fault: post-write readback failed'), {code: 'drill_r10'});
    return realQuery(sql, params);
  };
  const out = await ackAdapter(db, query).apply(signedPrepare());
  assert.equal(out.status, 'unknown');
  assert.equal(out.ack, false);
  assert.equal(out.writesAttempted, 1);
  // The write did land despite the lost ACK — that is the R-10 shape.
  assert.equal(db.prepare('SELECT count(*) AS n FROM c1_target_event').get().n, 1);
});

test('ACK: write lands, response lost, readback matches → confirmed with ack:false', async t => {
  const db = sqliteTarget(t);
  const realQuery = d1QueryFor(db);
  const query = async (sql, params) => {
    if (sql.startsWith('INSERT ')) {
      await realQuery(sql, params);
      throw Object.assign(new Error('drill fault: response lost after commit'), {code: 'drill_r10'});
    }
    return realQuery(sql, params);
  };
  const out = await ackAdapter(db, query).apply(signedPrepare());
  assert.equal(out.status, 'confirmed');
  assert.equal(out.ack, false);
  assert.equal(out.writesAttempted, 1);
});

// --- D-7: host-lock wiring and contention ---------------------------------
test('E4-IMPL-1: createC1OperatorWithHostLock wires the host lock and records the holding process', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'c1-e4-host-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const lockPath = join(directory, 'cutover.lock');
  const events = [];
  const op = createC1OperatorWithHostLock({
    lockPath, mode: 'local-rehearsal', source: fakeSource(), target: fakeTarget(), pinned, now,
    diagnose: e => events.push(e),
  });
  assert.deepEqual(await op.prepare(basis), {status: 'prepared', trafficOpened: false});
  assert.equal(existsSync(lockPath), false);
  const held = events.find(e => e.code === 'c1_operator_lock_held');
  assert.equal(held?.lockPath, lockPath);
  assert.equal(held?.pid, process.pid);
  assert.equal(typeof held?.acquiredAt, 'string');
  // A stop_unknown report retains the lock through the same wiring.
  const failing = fakeTarget();
  failing.setReadImpl(() => { throw new Error('unavailable simulation'); });
  const op2 = createC1OperatorWithHostLock({
    lockPath, mode: 'local-rehearsal', source: fakeSource(), target: failing, pinned, now,
    diagnose: () => {},
  });
  assert.deepEqual(await op2.prepare(basis), {status: 'stop_unknown', retainLock: true, trafficOpened: false});
  assert.equal(existsSync(lockPath), true);
});

test('E4-IMPL-1: the pinned lock path is the documented BWH value', t => {
  assert.equal(CUTOVER_OPERATOR_LOCK_PATH, '/opt/proxy-gateway-minimal-candidate/protected/c1-operator.lock');
});

test('E4-IMPL-6: a second operator run is refused with c1_lock_held and the lock is not removed', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'c1-e4-held-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const lockPath = join(directory, 'cutover.lock');
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const target = fakeTarget();
  target.setReadImpl(async (intent, current) => { await barrier; return current; });
  const first = createC1Operator({
    mode: 'local-rehearsal', source: fakeSource(), target, pinned, now,
    withOperatorLock: createC1HostLock(lockPath),
  });
  const firstRun = first.prepare(basis);
  // Wait until the first run has taken the lock.
  for (let i = 0; i < 50 && !existsSync(lockPath); i += 1) await new Promise(r => setTimeout(r, 10));
  assert.equal(existsSync(lockPath), true);
  const second = createC1Operator({
    mode: 'local-rehearsal', source: fakeSource(), target: fakeTarget(), pinned, now,
    withOperatorLock: createC1HostLock(lockPath),
  });
  await assert.rejects(second.prepare(basis), {code: 'c1_lock_held'});
  assert.equal(existsSync(lockPath), true);
  release();
  assert.deepEqual(await firstRun, {status: 'prepared', trafficOpened: false});
  assert.equal(existsSync(lockPath), false);
});
