// First-stage D1 delta apply (E9 v2 §4): one GROUP per batch over injected
// transports — a singleton group is the old one-op batch; a mutually
// referencing group (planOpExecution) lands in one atomic batch. This is
// the execution side of Q12(a)'s drill items (b) and (c); the read side
// is `c1-d1-projection-digest.mjs`.
//
// Transports (injected by the caller, never constructed here):
//   query(sql, params) -> rows[]            (point checks, checkpoint reads)
//   batch(statements)  -> [{changes}]       (atomic; throws on any failure)
// The drill wires `query` to the D1 read client and `batch` to the D1 REST
// transport (`c1-d1-rest-transport.mjs`). Unit tests wire both to a
// better-sqlite3 shim, which proves the logic without any network.
//
// Semantics (E9 v2 §4.2 approach A, D-3; §7.1 resume; D-7 async afterCommit):
//   per group: batch-external point check per op (JS hash compare against
//   op.before) + batch [guard-fire, one guarded op write per op,
//   one checkpoint advance per op, chained through the group's
//   consecutive positions].
//   The batch is atomic: op writes and checkpoint advances live or die
//   together. A failed batch call is never auto-retried (M-2): resume
//   re-reads checkpoint + projection and lets the read state decide whether
//   the op landed (M-2a/M-2b). applied_seq is a position index into the
//   execution-ordered sequence (planOpExecution), not into computeOps'
//   enumeration order.
//
// Guard (D-5c, Yi 2026-12-05 ruling: trigger form):
//   Batch statement 1 fires a BEFORE UPDATE trigger on a guarded row:
//     UPDATE <guarded> SET <col>=<col> WHERE id=1
//       AND NOT EXISTS (SELECT 1 FROM <authority>
//                       WHERE singleton=1 AND phase='FROZEN' AND epoch=?)
//   The trigger is `BEFORE UPDATE ... BEGIN SELECT RAISE(ABORT,
//   'delta_target_not_frozen'); END`. When the authority row is FROZEN at
//   the expected epoch, NOT EXISTS is false, the UPDATE matches 0 rows, the
//   trigger never fires, and the statement reports changes=0. When the
//   authority row has moved, the UPDATE matches the row, the trigger fires,
//   RAISE(ABORT) fails the whole batch, and nothing in it persists.
//   This composes the two O-2-proven pieces (D-8 §5 T3 EXISTS predicate +
//   T4 trigger-form RAISE aborts the whole REST batch); the SELECT RAISE
//   form is NOT used (D-8 T1/T2: D1 rejects it at prepare time).
//   The runner asserts the guard statement's changes === 0: a value of 1
//   would mean the guard row was updated without the trigger firing, i.e.
//   the fail-batch protection is absent, and the run must stop.
//   The drill's authority/guarded tables are synthetic (`c1_rehearsal_*`)
//   owned by the drill; the real `platform_writer_authority` row in the
//   isolated D1 is never written. The production `verifyTarget` (D-5 v2:
//   three real tables + basis-hash comparison) is a separate, unbuilt piece;
//   the drill's `verifyTarget` below only reads the drill authority row.
//
// Op write guards (E9 v2 §4.2 A, §5.2 parameter arithmetic):
//   UPDATE: SET <non-pk cols> WHERE <all cols> IS ?   (params 23+24=47 max)
//   DELETE: WHERE <all cols> IS ?                     (params 24 max)
//   INSERT: INSERT ... SELECT ... WHERE NOT EXISTS (pk match)
//   `IS ?` is NULL-safe (`IS NULL` when the bound value is NULL).
//   Every statement asserts params <= 100 and SQL <= 100 KB, else
//   `delta_d1_limit_exceeded` (fail closed, never silently split).
//
// Checkpoint: target-D1 table `c1_delta_progress` (E9 v2 §7.2 option A,
// D-4), `id=1, plan_id, applied_seq`. Resume replays the local rule:
// plan must match, applied_seq in range, and the current target projection
// must equal applyExpected(baseline, ops[0..applied_seq]), else
// `delta_checkpoint_rows_mismatch`. One refinement over E9 v2 §4.1's
// literal checkpoint statement: the advance is conditional on the op's
// post-state (row equals `after`, or absent for DELETE) — see
// `checkpointStatement`. Without it, a 0-row op write would still advance
// the checkpoint inside the same committed batch (0-row UPDATE is not a
// batch error on D1), diverging data from checkpoint. A missing checkpoint
// row on a rerun after ops were applied cannot happen through this runner
// (init writes the row before any op); if the row is deleted or tampered
// with, the run stops — it never rebuilds the checkpoint automatically
// (E9 v2 §7.3).
//
// Evidence: the completed run builds the same five-segment delta evidence
// as the local runner and validates it with the shared `checkFinalDelta`
// (imported, not copied).
import {createHash} from 'node:crypto';
import {checkFinalDelta} from './c1-final-delta-evidence.mjs';
import {Q12_DIGEST_PARAMETERS} from './c1-d1-projection-digest.mjs';

const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const fail = code => { throw Object.assign(new Error(code), {code}); };
const safe = /^[a-z][a-z0-9_]{0,62}$/;
const quote = x => { if (!safe.test(x)) fail('delta_identifier_invalid'); return '"' + x + '"'; };

export const CHECKPOINT_TABLE = 'c1_delta_progress';

// Execution order + grouping, derived from the ops' own foreign-key
// references (C1 commit stop 2026-12-07, diag §4).
//
// Derivation rule (no op numbers, no table names, no hardcoded pairs):
// a column whose name is exactly another table's single-column primary
// key names a foreign-key reference to that table — the schema's own
// naming convention (wallet_ref, lot_ref, credit_origin_ref, ...). An
// op whose `after` row carries such a value depends on the INSERT op
// that produces the referenced row (if any); a reference to a row that
// no op in this run produces is already in the target and needs no
// edge. DELETEs have no outgoing edges (removing a row needs no
// parent) and are never producers; UPDATEs are never producers either
// (their row pre-exists).
//
// The dependency graph's strongly connected components are the groups:
// mutually referencing ops (the credit_origins <-> lots pair, whose two
// edges are DEFERRABLE INITIALLY DEFERRED) must land in ONE batch /
// one transaction, so the deferred checks see both rows at commit.
// Anything else is a singleton group. Groups are ordered topologically
// (Kahn), ties broken by the smallest original op index, so ops with no
// dependency keep their original relative order and the order is a pure
// deterministic function of (ops, map) — every invocation, including a
// resume, recomputes the identical sequence.
//
// Known limit: a reference whose column name differs from the
// referenced pk column name is not inferred (e.g. account_id ->
// platform_accounts(id), reward_lot_ref -> lots(lot_ref)); in this run
// those parents are already in the target, so no edge is needed. If a
// future delta needed one, the batch would fail closed on the FK error
// and the run would stop — never silently mis-order.
//
// Checkpoint semantics: applied_seq is a POSITION INDEX into this
// execution-ordered sequence (equivalently, the count of applied ops in
// that sequence), not a position in computeOps' enumeration order.
// Resume verifies target == applyExpected(baseline,
// executionOps.slice(0, applied_seq)), so the reorder's determinism is
// what keeps a checkpoint valid across invocations. For the live C1 run
// the reorder moves only ops within 39..46 (wallets before their
// consumers), so the existing checkpoint-33 prefix is untouched: no op
// in 1..33 depends on an op in 34..60, and Kahn over a
// dependency-closed prefix never moves an outside op before an inside
// one. A checkpoint written by the old one-op-per-batch code therefore
// still resumes correctly — provided no group straddles it, which the
// runners below fail closed on.
export function planOpExecution(ops, map) {
  if (!Array.isArray(ops)) fail('delta_mapping_invalid');
  const byName = new Map((map ?? []).map(x => [x?.name, x]));
  // Unambiguous pk-column-name -> owning table. A name claimed by two
  // tables is ambiguous and yields no edge (fail closed, never guess).
  const pkOwners = new Map();
  for (const tableDef of map ?? []) {
    if (!Array.isArray(tableDef?.pk) || tableDef.pk.length !== 1 || typeof tableDef.pk[0] !== 'string') continue;
    const owners = pkOwners.get(tableDef.pk[0]) ?? new Set();
    owners.add(tableDef.name);
    pkOwners.set(tableDef.pk[0], owners);
  }
  const pkOwner = new Map();
  for (const [column, owners] of pkOwners) {
    if (owners.size === 1) pkOwner.set(column, [...owners][0]);
  }
  // (table, key) -> producing INSERT op index.
  const producer = new Map();
  ops.forEach((op, i) => {
    if (op?.before === null) {
      const key = op.table + '\n' + op.key;
      if (!producer.has(key)) producer.set(key, i);
    }
  });
  // Consumer -> set of producers.
  const edges = new Map();
  ops.forEach((op, i) => {
    if (op?.after === null || op?.after === undefined) return;
    const tableDef = byName.get(op.table);
    if (!tableDef) fail('delta_mapping_invalid');
    const all = [...tableDef.pk, ...tableDef.columns];
    all.forEach((column, ci) => {
      if (tableDef.pk.includes(column)) return; // own pk value, not a reference
      const targetTable = pkOwner.get(column);
      if (!targetTable || targetTable === op.table) return;
      const value = op.after[ci];
      if (value === null || value === undefined) return;
      const j = producer.get(targetTable + '\n' + JSON.stringify([value]));
      if (j !== undefined && j !== i) {
        if (!edges.has(i)) edges.set(i, new Set());
        edges.get(i).add(j);
      }
    });
  });
  // Tarjan SCCs (recursive; n <= MAX_OPS_PER_INVOCATION, 385).
  const n = ops.length;
  const index = new Array(n).fill(-1), low = new Array(n).fill(0), onStack = new Array(n).fill(false);
  const stack = [];
  let counter = 0;
  const sccs = [];
  const strongconnect = v => {
    index[v] = low[v] = counter++;
    stack.push(v);
    onStack[v] = true;
    for (const w of edges.get(v) ?? []) {
      if (index[w] === -1) { strongconnect(w); low[v] = Math.min(low[v], low[w]); }
      else if (onStack[w]) low[v] = Math.min(low[v], index[w]);
    }
    if (low[v] === index[v]) {
      const component = [];
      let w;
      do { w = stack.pop(); onStack[w] = false; component.push(w); } while (w !== v);
      component.sort((a, b) => a - b);
      sccs.push(component);
    }
  };
  for (let v = 0; v < n; v++) if (index[v] === -1) strongconnect(v);
  // Kahn over the condensation DAG; ties by smallest original op index.
  const compOf = new Array(n);
  sccs.forEach((component, ci) => component.forEach(v => { compOf[v] = ci; }));
  const indegree = new Array(sccs.length).fill(0);
  const compEdges = sccs.map(() => new Set());
  for (const [i, producers] of edges) {
    for (const j of producers) {
      const ci = compOf[i], cj = compOf[j];
      if (ci !== cj && !compEdges[cj].has(ci)) { compEdges[cj].add(ci); indegree[ci]++; }
    }
  }
  const minIndex = c => sccs[c][0];
  const ready = [];
  for (let c = 0; c < sccs.length; c++) if (indegree[c] === 0) ready.push(c);
  const groups = [];
  while (ready.length) {
    ready.sort((a, b) => minIndex(a) - minIndex(b));
    const c = ready.shift();
    groups.push(sccs[c].map(v => ops[v]));
    for (const d of compEdges[c]) if (--indegree[d] === 0) ready.push(d);
  }
  if (groups.flat().length !== n) fail('delta_mapping_invalid');
  return groups;
}

export function computeOps(base, final) {
  const ops = [];
  for (let i = 0; i < base.length; i++) {
    const [table, baseRows] = base[i], before = new Map(baseRows), after = new Map(final[i][1]);
    for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
      const a = before.get(key) ?? null, b = after.get(key) ?? null;
      if (hash(a) !== hash(b)) ops.push({table, key, before: a, after: b});
    }
  }
  return ops;
}

export function applyExpectedProjection(base, ops) {
  const model = new Map(base.map(([name, rows]) => [name, new Map(rows)]));
  for (const {table, key, after} of ops) {
    const rows = model.get(table);
    if (after === null) rows.delete(key); else rows.set(key, after);
  }
  return [...model].map(([name, rows]) => [name, [...rows].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))]);
}

function guardFireStatement(guard) {
  // Statement 1 of every apply batch. Matches the guarded row only when
  // the authority row is NOT FROZEN at the expected epoch; the BEFORE
  // UPDATE trigger then RAISE(ABORT)s and the whole batch rolls back.
  return {
    sql: `UPDATE ${quote(guard.guardedTable)} SET ${quote(guard.guardedColumn)} = ${quote(guard.guardedColumn)} WHERE id = 1 AND NOT EXISTS (SELECT 1 FROM ${quote(guard.authorityTable)} WHERE singleton = 1 AND phase = 'FROZEN' AND epoch = ?)`,
    params: [guard.frozenEpoch],
  };
}

function opWriteStatement(op, tableDef) {
  const {pk, columns} = tableDef;
  const all = [...pk, ...columns];
  const key = JSON.parse(op.key);
  if (!Array.isArray(key) || key.length !== pk.length) fail('delta_mapping_invalid');
  if (op.after === null) {
    // DELETE with a full-row guard: every column IS the before value.
    const where = all.map(c => `${quote(c)} IS ?`).join(' AND ');
    return {sql: `DELETE FROM ${quote(op.table)} WHERE ${where}`, params: [...op.before]};
  }
  if (op.before === null) {
    const placeholders = all.map(() => '?').join(',');
    const pkWhere = pk.map(c => `${quote(c)} = ?`).join(' AND ');
    return {
      sql: `INSERT INTO ${quote(op.table)} (${all.map(quote).join(',')}) SELECT ${placeholders} WHERE NOT EXISTS (SELECT 1 FROM ${quote(op.table)} WHERE ${pkWhere})`,
      params: [...op.after, ...key],
    };
  }
  const setList = columns.map(c => `${quote(c)} = ?`).join(',');
  const where = all.map(c => `${quote(c)} IS ?`).join(' AND ');
  return {
    sql: `UPDATE ${quote(op.table)} SET ${setList} WHERE ${where}`,
    params: [...op.after.slice(pk.length), ...op.before],
  };
}

function checkpointStatement(op, tableDef, plan, i, guard) {
  // E9 v2 §4.1 writes the checkpoint as `... WHERE id=1 AND plan_id=?
  // AND applied_seq=?` and checks meta.changes. That literal form has a
  // D1-only hole the design does not close: a 0-row op write is NOT a
  // batch error (E9 v2 §1.3, D-5 v2 P1-2), so the batch would commit with
  // the op unapplied and the checkpoint advanced — data/checkpoint
  // divergence that only manual repair could fix (E9 v2 §7.3). The
  // checkpoint advance is therefore made conditional on the op's
  // post-state, in the same batch: the row must equal `after` (or be
  // absent, for DELETE) for the checkpoint to move. Either both the op
  // and the checkpoint land, or neither does; a resume then redoes the
  // op instead of tripping on a diverged checkpoint. As a side effect
  // this makes re-application idempotent when the row already equals
  // `after` (op write 0 rows, post-state true, checkpoint advances —
  // the resulting projection is exactly applyExpected's).
  const table = quote(op.table);
  if (op.after === null) {
    const pkWhere = tableDef.pk.map(c => `${quote(c)} = ?`).join(' AND ');
    return {
      sql: `UPDATE ${quote(CHECKPOINT_TABLE)} SET applied_seq = ? WHERE id = 1 AND plan_id = ? AND applied_seq = ? AND EXISTS (SELECT 1 FROM ${quote(guard.authorityTable)} WHERE singleton = 1 AND phase = 'FROZEN' AND epoch = ?) AND NOT EXISTS (SELECT 1 FROM ${table} WHERE ${pkWhere})`,
      params: [i + 1, plan, i, guard.frozenEpoch, ...JSON.parse(op.key)],
    };
  }
  const all = [...tableDef.pk, ...tableDef.columns];
  const postWhere = all.map(c => `${quote(c)} IS ?`).join(' AND ');
  return {
    sql: `UPDATE ${quote(CHECKPOINT_TABLE)} SET applied_seq = ? WHERE id = 1 AND plan_id = ? AND applied_seq = ? AND EXISTS (SELECT 1 FROM ${quote(guard.authorityTable)} WHERE singleton = 1 AND phase = 'FROZEN' AND epoch = ?) AND EXISTS (SELECT 1 FROM ${table} WHERE ${postWhere})`,
    params: [i + 1, plan, i, guard.frozenEpoch, ...op.after],
  };
}

function assertStatementLimits(statement) {
  if (Buffer.byteLength(statement.sql, 'utf8') > Q12_DIGEST_PARAMETERS.MAX_SQL_BYTES) fail('delta_d1_limit_exceeded');
  if (!Array.isArray(statement.params) || statement.params.length > Q12_DIGEST_PARAMETERS.MAX_PARAMS_PER_STATEMENT) {
    fail('delta_d1_limit_exceeded');
  }
}

export function createD1DeltaApplier({query, batch, now = () => new Date()} = {}) {
  if (typeof query !== 'function' || typeof batch !== 'function') fail('delta_transport_required');

  async function readTargetRow(tableDef, key) {
    const all = [...tableDef.pk, ...tableDef.columns];
    const where = tableDef.pk.map(c => `${quote(c)} = ?`).join(' AND ');
    const rows = await query(
      `SELECT ${all.map(quote).join(',')} FROM ${quote(tableDef.name)} WHERE ${where}`,
      [...key],
    );
    if (!Array.isArray(rows) || rows.length > 1) fail('delta_d1_invalid_result');
    if (rows.length === 0) return null;
    if (!all.every(c => Object.hasOwn(rows[0], c))) fail('delta_d1_invalid_result');
    return all.map(c => rows[0][c]);
  }

  async function readCheckpoint() {
    const rows = await query(`SELECT plan_id, applied_seq FROM ${quote(CHECKPOINT_TABLE)} WHERE id = 1`, []);
    if (!Array.isArray(rows) || rows.length > 1) fail('delta_d1_invalid_result');
    return rows.length === 0 ? null : rows[0];
  }

  async function verifyDrillTarget(guard) {
    // Drill-scoped target check: the drill's own synthetic authority row.
    // NOT the production verifyTarget (D-5 v2: three real tables + basis
    // hash); the drill never claims the isolated D1 is FROZEN.
    const rows = await query(
      `SELECT phase, epoch FROM ${quote(guard.authorityTable)} WHERE singleton = 1`, [],
    );
    if (!Array.isArray(rows) || rows.length !== 1) fail('delta_target_not_frozen_or_wrong');
    if (rows[0].phase !== 'FROZEN' || rows[0].epoch !== guard.frozenEpoch) {
      fail('delta_target_not_frozen_or_wrong');
    }
  }

  async function runD1Delta({
    map, baselineProjection, finalProjection, expected, guard,
    readTargetProjection, afterCommit,
    maxOps = Q12_DIGEST_PARAMETERS.MAX_OPS_PER_INVOCATION,
  }) {
    if (!Array.isArray(map) || !map.length) fail('delta_mapping_invalid');
    if (typeof readTargetProjection !== 'function') fail('delta_transport_required');
    if (!guard || !safe.test(guard.authorityTable) || !safe.test(guard.guardedTable) ||
      !safe.test(guard.guardedColumn) || !Number.isSafeInteger(guard.frozenEpoch)) {
      fail('delta_guard_invalid');
    }
    if (!Number.isSafeInteger(maxOps) || maxOps < 1) fail('delta_pagination_invalid');
    const {snapshotId, manifestDigest, freezeDigest, cutoff, targetUuid, workerVersion} = expected ?? {};
    if (typeof snapshotId !== 'string' ||
      ![manifestDigest, freezeDigest].every(x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)) ||
      !Number.isFinite(Date.parse(cutoff)) || !targetUuid || !workerVersion) fail('delta_context_invalid');
    const context = {snapshotId, manifestDigest, freezeDigest, cutoff};
    const destination = {...context, targetUuid, workerVersion};
    const byName = new Map(map.map(x => [x.name, x]));
    const ops = computeOps(baselineProjection, finalProjection);
    // Execution order: FK-derived reorder + grouping. The checkpoint is
    // a position index into this sequence (see planOpExecution), so the
    // resume check and the loop below both use it, never the enumerated
    // order. plan/journalDigest above still use `ops`, so the plan id is
    // unchanged by the reorder.
    const groups = planOpExecution(ops, map);
    const executionOps = groups.flat();
    const sourceDigest = hash(finalProjection);
    const journalDigest = hash([destination, expected.baseExportDigest, sourceDigest, map, ops]);
    const plan = hash([destination, journalDigest]);

    // Setup: verify target state, then init or resume the checkpoint.
    await verifyDrillTarget(guard);
    const existing = await readCheckpoint();
    let applied;
    if (!existing) {
      const targetProjection = await readTargetProjection();
      if (hash(targetProjection) !== hash(baselineProjection)) fail('delta_target_base_mismatch');
      const init = await batch([{
        sql: `INSERT INTO ${quote(CHECKPOINT_TABLE)} (id, plan_id, applied_seq) VALUES (1, ?, 0)`,
        params: [plan],
      }]);
      if (!Array.isArray(init) || init.length !== 1 || init[0].changes !== 1) fail('delta_checkpoint_mismatch');
      applied = 0;
    } else {
      if (existing.plan_id !== plan || !Number.isSafeInteger(existing.applied_seq) ||
        existing.applied_seq < 0 || existing.applied_seq > ops.length) {
        fail('delta_checkpoint_mismatch');
      }
      const targetProjection = await readTargetProjection();
      if (hash(targetProjection) !== hash(applyExpectedProjection(baselineProjection, executionOps.slice(0, existing.applied_seq)))) {
        fail('delta_checkpoint_rows_mismatch');
      }
      applied = existing.applied_seq;
    }

    // Apply in execution order, one GROUP per batch (a singleton group
    // is exactly the old one-op batch). A group's checkpoint statements
    // chain applied_seq through the group's consecutive positions, so
    // the whole group lands or none of it does. A group never splits
    // across the maxOps budget: if it does not fit, stop before it.
    let appliedSeq = applied;
    let pos = 0;
    for (const group of groups) {
      const groupStart = pos;
      pos += group.length;
      if (pos <= applied) continue; // whole group already applied
      if (groupStart < applied) fail('delta_checkpoint_mismatch'); // group straddles the checkpoint: fail closed, never half-apply
      if (group.length > Math.min(maxOps, executionOps.length - applied) - (appliedSeq - applied)) {
        break;
      }
      for (const op of group) {
        const tableDef = byName.get(op.table);
        if (!tableDef) fail('delta_mapping_invalid');
        const current = await readTargetRow(tableDef, JSON.parse(op.key));
        if (hash(current) !== hash(op.before)) fail('delta_unexpected_target_row');
      }
      const statements = [guardFireStatement(guard)];
      for (const op of group) statements.push(opWriteStatement(op, byName.get(op.table)));
      for (let k = 0; k < group.length; k++) {
        statements.push(checkpointStatement(group[k], byName.get(group[k].table), plan, groupStart + k, guard));
      }
      for (const statement of statements) assertStatementLimits(statement);
      const startedAt = Date.now();
      const results = await batch(statements);
      const batchMs = Date.now() - startedAt;
      if (!Array.isArray(results) || results.length !== 1 + 2 * group.length) fail('delta_d1_invalid_result');
      if (results[0].changes !== 0) fail('delta_target_not_frozen_or_wrong');
      for (let k = 1; k <= group.length; k++) if (results[k].changes !== 1) fail('delta_unexpected_target_row');
      for (let k = group.length + 1; k <= 2 * group.length; k++) if (results[k].changes !== 1) fail('delta_checkpoint_mismatch');
      if (batchMs > Q12_DIGEST_PARAMETERS.SINGLE_BATCH_BUDGET_MS) {
        fail('delta_d1_limit_exceeded');
      }
      appliedSeq = groupStart + group.length;
      if (afterCommit) {
        for (let k = 0; k < group.length; k++) await afterCommit(groupStart + k + 1);
      }
    }
    if (appliedSeq < ops.length) {
      return {completed: false, reason: 'max_ops_per_invocation', appliedSeq, opsTotal: ops.length, plan};
    }

    // Outcome: re-verify target state, re-read the final projection, emit
    // the same five-segment evidence as the local runner.
    await verifyDrillTarget(guard);
    const checkpoint = await readCheckpoint();
    if (checkpoint?.plan_id !== plan || checkpoint.applied_seq !== ops.length) fail('delta_checkpoint_mismatch');
    const targetProjection = await readTargetProjection();
    const targetDigest = hash(targetProjection);
    const completedAt = now().toISOString();
    const replay = {...destination, completed: true, journalDigest, journalHead: ops.length, appliedSeq: ops.length, completedAt};
    replay.receiptDigest = hash(replay);
    const observedAt = now().toISOString();
    const comparisonRows = finalProjection.map(([table, e], i) => ({
      table, match: hash(e) === hash(targetProjection[i][1]), rows: e.length,
    }));
    const failures = comparisonRows.filter(x => !x.match).length;
    const delta = {
      expected: {...destination, tableScope: map.map(x => x.name)},
      source: {...context, phase: 'FROZEN', enumerationComplete: true, exportDigest: sourceDigest, journalDigest, journalHead: ops.length},
      replay,
      target: {...destination, phase: 'FROZEN', appliedSeq: ops.length, replayReceiptDigest: replay.receiptDigest, exportDigest: targetDigest, observedAt},
      comparison: {...destination, sourceExportDigest: sourceDigest, targetExportDigest: targetDigest, verdict: failures ? 'FAIL' : 'PASS', unsanctioned: failures, tables: comparisonRows},
    };
    return {completed: true, appliedSeq: ops.length, opsTotal: ops.length, plan, gate: checkFinalDelta(delta), delta};
  }

  return Object.freeze({kind: 'd1-delta-applier', runD1Delta});
}
