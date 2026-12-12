// C1 final-delta D1 data adapter (E9).
//
// Production entry for the C1 terminal increment: applies the diff between
// the baseline projection and the frozen-source projection to the target D1,
// one GROUP per atomic batch (planOpExecution: a singleton group is the old
// one-op batch; a mutually referencing group lands in one batch so its
// deferred foreign keys see all rows at commit), under the D-5 target
// verification (seven steps) and the D-5c trigger-form guard. The local
// synthetic runner (`c1-final-delta-local.mjs`) is untouched; this file only
// shares its pure helpers through the #982 modules below.
//
// Base: master 923aaa8f (#983 squash merge; single parent 61a44fdc).
// Rulings: D-1–D-9 (Yi 2026-12-04 21:13), D-5a–f (Yi 2026-12-04 23:12),
// D-8 four parameters (Yi 2026-12-05 03:25; MAX_OPS re-ruled to 385 on
// 2026-12-05 07:07, landed by #983).
//
// Red lines (see implementation plan §3.3):
//   - Never import `c1-d1-rest-transport.mjs` (drill fixture only).
//   - Never substitute the drill `verifyDrillTarget` for the production
//     `verifyTarget` below; the drill check is not used anywhere here.
//   - Never modify the #982 modules; the four ruled parameters and the D1
//     hard limits are referenced from `Q12_DIGEST_PARAMETERS`, never
//     redefined here. MAX_OPS_PER_INVOCATION is 385 (frozen, #983).
//   - `applyOpsChunk` (D-9, second stage) is not implemented, not stubbed,
//     and not reserved in any form.
//   - This file contains no DDL statement of any kind.
//
// Gate status at implementation time (see plan §1; open gates are recorded,
// not closed, and the code leaves placeholders + TODOs for them):
//   - G0 CLOSED: MAX_OPS 385 is frozen in the #982 module (merged by #983).
//   - G1 OPEN (hard gate): no production `afterCommit` callback exists
//     today, so its idempotency cannot be confirmed. This file only accepts
//     the callback, awaits it after every op, and states the contract
//     (plan §8.3). No production callback is invented here.
//   - G2 OPEN (O-7): DDL ownership for `c1_delta_progress`,
//     `c1_delta_guard` and its trigger is undecided. `initCheckpoint`
//     therefore writes no DDL; the place where the table-creation DDL would go is
//     marked TODO(G2/O-7) and the run fails closed if the table is absent.
//     The trigger DDL draft lives in the implementation plan §7.3 only.
//   - G3 OPEN (O-3): written confirmation from the E5 owner is still
//     missing. The four basis fields are contract inputs; a missing field
//     stops the run with `delta_missing_basis_input` (draft code, see below).
//   - G4 OPEN (O-6): whether the target side must check `cutoff` is
//     unconfirmed. `verifyTarget` deliberately does NOT check `cutoff`;
//     nothing here assumes "not checking is correct".
//   - G5/G6 passed at implementation time (base re-verified at 923aaa8f;
//     D1 limits premise re-read 2026-12-05, see the G0 re-ruling record).
//
// Error codes (O-5 draft table, plan §9.2 — DRAFT, pending Yi approval;
// the two codes marked "draft" below must be confirmed or renamed at
// sign-off, and must not be quoted as approved):
//   Alongside local codes: delta_unsupported_or_missing_value,
//   delta_duplicate_primary_key, delta_unexpected_target_row,
//   delta_checkpoint_mismatch, delta_checkpoint_rows_mismatch,
//   delta_target_base_mismatch, delta_target_not_frozen_or_wrong,
//   target_readback_invalid, delta_loaded_base_mismatch.
//   Q12 codes reused: delta_scope_required, delta_table_not_allowed,
//   delta_d1_limit_exceeded, delta_d1_invalid_result,
//   delta_transport_required, delta_mapping_invalid, delta_guard_invalid,
//   delta_context_invalid, delta_pagination_invalid,
//   delta_identifier_invalid.
//   Draft (pending Yi approval): delta_missing_basis_input (O-3 field
//   missing), delta_guard_missing (guard-fire matched a row, i.e. the
//   fail-batch trigger is absent), delta_status_table_write_forbidden
//   (attempted write to an authority/event table).
//   The trigger message text `delta_target_not_frozen` is the literal
//   raised inside the trigger program; the adapter maps it to
//   `delta_target_not_frozen_or_wrong` and never surfaces it as a final code.
//
// Session shape: `session` is a transport handle exposing async
// `query(sql, params) -> rows[]` and async `batch(statements) ->
// [{changes}]`, bound by the caller to one Worker D1 session
// (`withSession('first-primary')`) for the whole run and discarded after
// it. Tests inject the better-sqlite3 shim with the same shape.
import {createHash} from 'node:crypto';
import {checkFinalDelta} from './c1-final-delta-evidence.mjs';
import {
  Q12_DIGEST_PARAMETERS,
  createD1ProjectionDigest,
  digestProjection,
} from './c1-d1-projection-digest.mjs';
import {
  CHECKPOINT_TABLE,
  applyExpectedProjection,
  computeOps,
  planOpExecution,
} from './c1-d1-delta-apply.mjs';

const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const HEX64 = /^[a-f0-9]{64}$/;
const fail = (code, context = {}) => {
  const detail = typeof context.detail === 'string' ? `: ${context.detail}` : '';
  const {detail: _ignored, ...rest} = context;
  throw Object.assign(new Error(`${code}${detail}`), {code, ...rest});
};
const safe = /^[a-z][a-z0-9_]{0,62}$/;
const quote = x => { if (!safe.test(x)) fail('delta_identifier_invalid'); return '"' + x + '"'; };
// `value` gate, verbatim the same predicate as `c1-final-delta-local.mjs:10`
// and the #982 digest module. The three sites must stay in sync; if E2 ever
// relaxes this gate, all three change together.
const value = x => x === null || typeof x === 'string' || Number.isSafeInteger(x);

// Authority/phase pairing, identical to the receipt channel's hard check
// (`c1-d1-signed-receipt.mjs` readAuthority).
const AUTHORITY_BY_PHASE = Object.freeze({
  BWH_ACTIVE: 'BWH',
  FROZEN: 'BWH',
  D1_ACTIVE: 'D1',
  RECOVERY: 'D1',
});

// Tables the adapter must never write (D-5a; any write attempt fails
// closed with `delta_status_table_write_forbidden`, draft code).
const FORBIDDEN_WRITE_TABLES = Object.freeze([
  'platform_writer_authority',
  'platform_writer_gate',
  'platform_writer_authority_global',
  'platform_writer_gate_global',
  'c1_target_event',
  'c1_target_return',
]);

// D-5c trigger-form guard: table + trigger names (draft DDL in plan §7.3;
// DDL ownership is G2/O-7, undecided — no DDL is written or executed here).
const GUARD_TABLE = 'c1_delta_guard';
const GUARD_COLUMN = 'epoch_check';

// Bounded re-reads of S1 on transport failure. PROPOSED bound, not a ruled
// value (O-4): report with the D-8 parameters for Yi to approve; do not
// treat 3 as settled.
const VERIFY_TARGET_READ_ATTEMPTS = 3;

// S1 (D-5f (i), plan §7.4 — verbatim; seven `?`, all bound to the pinned
// intent). This text is exported so the D-5f regression test can pin it
// against the receipt channel's `read()` on the same database state: the two
// SELECT texts must be maintained in sync, and this export is the anchor
// that makes a drift observable.
export const C1_DELTA_TARGET_S1_SQL = [
  'SELECT a.authority, a.phase, a.epoch, g.accepted_epoch,',
  "(SELECT proof FROM c1_target_event WHERE intent = ? AND kind = 'prepare') AS prepared,",
  "(SELECT basis FROM c1_target_event WHERE intent = ? AND kind = 'prepare') AS prepare_basis,",
  "(SELECT proof FROM c1_target_event WHERE intent = ? AND kind = 'activate') AS activated,",
  "(SELECT proof FROM c1_target_event WHERE intent = ? AND kind = 'abort') AS aborted,",
  "(SELECT source_proof FROM c1_target_event WHERE intent = ? AND kind = 'prepare') AS prepare_source_proof,",
  "(SELECT prior_epoch FROM c1_target_event WHERE intent = ? AND kind = 'prepare') AS prepare_prior_epoch,",
  "(SELECT next_epoch FROM c1_target_event WHERE intent = ? AND kind = 'prepare') AS prepare_next_epoch,",
  '(SELECT count(*) FROM c1_target_event) AS event_count,',
  '(SELECT count(*) FROM c1_target_return) AS return_count',
  'FROM platform_writer_authority a',
  'JOIN platform_writer_gate g ON a.singleton = g.singleton',
  'WHERE a.singleton = 1',
].join(' ');

function validateTableDef(tableDef) {
  const {name, pk, columns} = tableDef ?? {};
  if (typeof name !== 'string' || !safe.test(name) || !Array.isArray(pk) || !pk.length ||
    !Array.isArray(columns) || !columns.length ||
    [...pk, ...columns].some(c => typeof c !== 'string' || !safe.test(c)) ||
    new Set([...pk, ...columns]).size !== pk.length + columns.length) {
    fail('delta_mapping_invalid');
  }
  return tableDef;
}

function validateMap(map) {
  if (!Array.isArray(map) || !map.length) fail('delta_mapping_invalid');
  for (const tableDef of map) validateTableDef(tableDef);
  return map;
}

function validateGuard(guard) {
  const {authorityTable, guardedTable, guardedColumn, frozenEpoch} = guard ?? {};
  if (!safe.test(authorityTable) || !safe.test(guardedTable) || !safe.test(guardedColumn) ||
    !Number.isSafeInteger(frozenEpoch)) {
    fail('delta_guard_invalid');
  }
  return guard;
}

// Batch statement 1 of every applyOp: the D-5c trigger-form guard-fire.
// Same shape as `c1-d1-delta-apply.mjs` guardFireStatement (:101, the
// drill-proven form: self-assignment, one `frozenEpoch` parameter). Note:
// plan §7.3 transcribes this statement as `SET epoch_check = ?` with two
// parameters; the referenced #982 implementation is the self-assignment
// form with one parameter, and this file follows the proven implementation.
// When the authority row is NOT FROZEN at the expected epoch, NOT EXISTS is
// true, the UPDATE matches the guard row, and the BEFORE UPDATE trigger
// aborts the whole batch. When healthy it matches 0 rows (changes === 0).
function guardFireStatement(guard) {
  return {
    sql: `UPDATE ${quote(guard.guardedTable)} SET ${quote(guard.guardedColumn)} = ${quote(guard.guardedColumn)} WHERE id = 1 AND NOT EXISTS (SELECT 1 FROM ${quote(guard.authorityTable)} WHERE singleton = 1 AND phase = 'FROZEN' AND epoch = ?)`,
    params: [guard.frozenEpoch],
  };
}

// Guarded op write (D-3 approach A), same shape as `c1-d1-delta-apply.mjs`
// opWriteStatement: UPDATE sets non-pk columns with a full-row `IS ?`
// guard; DELETE guards on every column; INSERT uses SELECT ... WHERE NOT
// EXISTS (pk match). `IS ?` is NULL-safe.
function opWriteStatement(op, tableDef) {
  const {pk, columns} = tableDef;
  const all = [...pk, ...columns];
  const key = JSON.parse(op.key);
  if (!Array.isArray(key) || key.length !== pk.length) fail('delta_mapping_invalid');
  if (op.after === null) {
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

// Checkpoint advance (same shape as `c1-d1-delta-apply.mjs`
// checkpointStatement): conditional on the op's post-state — the row must
// equal `after` (or be absent, for DELETE) — so a 0-row op write can never
// advance the checkpoint inside the same committed batch. Also requires the
// authority row to still be FROZEN at the expected epoch.
function checkpointStatement(op, tableDef, plan, i, guard) {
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
  if (Buffer.byteLength(statement.sql, 'utf8') > Q12_DIGEST_PARAMETERS.MAX_SQL_BYTES) {
    fail('delta_d1_limit_exceeded', {limit: 'MAX_SQL_BYTES', measured: Buffer.byteLength(statement.sql, 'utf8')});
  }
  if (!Array.isArray(statement.params) || statement.params.length > Q12_DIGEST_PARAMETERS.MAX_PARAMS_PER_STATEMENT) {
    fail('delta_d1_limit_exceeded', {limit: 'MAX_PARAMS_PER_STATEMENT', measured: statement.params?.length});
  }
}

export function createD1DataDeltaAdapter({session, pinned, now = () => new Date(), pageRows, pageBytes} = {}) {
  const query = session?.query;
  const batch = session?.batch;
  if (typeof query !== 'function' || typeof batch !== 'function') fail('delta_transport_required');
  if (!pinned || !['target', 'version', 'intent', 'source', 'scope'].every(k => typeof pinned[k] === 'string' && pinned[k].length > 0)) {
    fail('delta_context_invalid');
  }
  if (typeof now !== 'function') fail('delta_context_invalid');
  // `pinned` is echo only for target/version: they are never presented as
  // values read back from the target database (D-5f §4.4).
  const frozenPinned = Object.freeze({...pinned});
  const digestReader = createD1ProjectionDigest({
    query,
    ...(pageRows !== undefined ? {pageRows} : {}),
    ...(pageBytes !== undefined ? {pageBytes} : {}),
  });

  // Read a full projection over the (already normalized) map, keyset-paged
  // by the #982 digest module. Returns the `[tableName, sortedRows]` array
  // isomorphic to the local `projection()`. No per-page re-verification
  // (cost); the outcome re-verifies via `readFinalProjection`.
  async function readProjection(map) {
    const valid = validateMap(map);
    const {projection} = await digestReader.readProjection(valid);
    return projection;
  }

  // Op pre-point-check (D-3 A): read one row by primary key, same session.
  // Returns the row's values in `[pk..., columns...]` order, or null when
  // the row is absent. (Signature note: the plan's `(table, pk, keys)`
  // plural form cannot order the returned values without the column list,
  // so the single-key form with the table definition is used; it is the
  // operation `applyOp` actually performs.)
  async function readRowsByKey(tableDef, key) {
    validateTableDef(tableDef);
    const {name, pk, columns} = tableDef;
    if (!Array.isArray(key) || key.length !== pk.length) fail('delta_mapping_invalid');
    const all = [...pk, ...columns];
    const where = pk.map(c => `${quote(c)} = ?`).join(' AND ');
    const rows = await query(
      `SELECT ${all.map(quote).join(',')} FROM ${quote(name)} WHERE ${where}`,
      [...key],
    );
    if (!Array.isArray(rows) || rows.length > 1) fail('delta_d1_invalid_result');
    if (rows.length === 0) return null;
    if (!all.every(c => Object.hasOwn(rows[0], c))) fail('delta_d1_invalid_result');
    return all.map(c => rows[0][c]);
  }

  // One GROUP + checkpoint advances, one atomic batch. Never auto-retries
  // the batch: a failed call is M-2 (unknown), and the resume re-reads the
  // checkpoint and the projection to decide whether the op landed.
  // `checkpoint.applied_seq` is the execution position of groupOps[0]
  // (planOpExecution: applied_seq is a position index into the
  // execution-ordered sequence); the group's checkpoint statements chain
  // through its consecutive positions. A singleton group is exactly the
  // old applyOp batch.
  async function applyOpGroup(groupOps, tableDefs, checkpoint, guard) {
    if (!Array.isArray(groupOps) || !groupOps.length || !Array.isArray(tableDefs) ||
      tableDefs.length !== groupOps.length) {
      fail('delta_mapping_invalid');
    }
    if (!checkpoint || typeof checkpoint.plan_id !== 'string' || !Number.isSafeInteger(checkpoint.applied_seq)) {
      fail('delta_checkpoint_mismatch');
    }
    const start = checkpoint.applied_seq;
    validateGuard(guard);
    // Guard-trigger preflight (before any write in this group): the
    // guard-fire UPDATE matches 0 rows while the authority is FROZEN
    // whether or not the fail-batch trigger exists, so a missing
    // trigger was previously only detected post-commit, in the batch
    // that exposed it. Prove the trigger is installed, on the guarded
    // table, with the abort form, before the batch is built; absent
    // or malformed is delta_guard_missing with nothing written.
    {
      let triggerRows;
      try {
        triggerRows = await query(
          "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?",
          [guard.guardedTable],
        );
      } catch {
        fail('delta_guard_missing', {table: groupOps[0]?.table, op: start, detail: 'guard trigger could not be verified before write'});
      }
      const normalized = (Array.isArray(triggerRows) ? triggerRows : [])
        .map(row => String(row?.sql ?? '').toLowerCase().replace(/\s+/g, ' '));
      // Substring checks alone accept a trigger that can never fire
      // for the guard-fire UPDATE: a WHEN clause (e.g. WHEN 0), or
      // BEFORE UPDATE OF <other column>. Require the exact firing
      // shape: BEFORE UPDATE [OF <guardedColumn>] ON <guardedTable>
      // with no WHEN between the table and BEGIN, aborting with the
      // guard message. (#985 residual hardening.)
      const table = guard.guardedTable.toLowerCase();
      const column = guard.guardedColumn.toLowerCase();
      const firingShape = new RegExp(
        'before update(?: of ' + column + ')? on "?\\[?' + table +
        '"?\\]? begin\\b[^;]*raise\\(abort,\\s*.delta_target_not_frozen.\\)');
      const installed = normalized.some(sql => firingShape.test(sql));
      if (!installed) {
        fail('delta_guard_missing', {table: groupOps[0]?.table, op: start, detail: 'fail-batch guard trigger absent or malformed; refused before write'});
      }
    }
    for (let k = 0; k < groupOps.length; k++) {
      const op = groupOps[k];
      const tableDef = tableDefs[k];
      const {table, key, before} = op ?? {};
      validateTableDef(tableDef);
      if (table !== tableDef.name) fail('delta_mapping_invalid');
      if (FORBIDDEN_WRITE_TABLES.includes(table)) {
        fail('delta_status_table_write_forbidden', {table, detail: 'adapter must never write authority/event tables'});
      }
      let keyArray;
      try {
        keyArray = JSON.parse(key);
      } catch {
        fail('delta_mapping_invalid');
      }
      if (!Array.isArray(keyArray) || keyArray.length !== tableDef.pk.length) fail('delta_mapping_invalid');
      // D-3 A: batch-external point check; JS hash compare against op.before.
      const current = await readRowsByKey(tableDef, keyArray);
      if (hash(current) !== hash(before)) fail('delta_unexpected_target_row', {table, op: start + k});
    }
    const statements = [guardFireStatement(guard)];
    for (let k = 0; k < groupOps.length; k++) statements.push(opWriteStatement(groupOps[k], tableDefs[k]));
    for (let k = 0; k < groupOps.length; k++) {
      statements.push(checkpointStatement(groupOps[k], tableDefs[k], checkpoint.plan_id, start + k, guard));
    }
    for (const statement of statements) assertStatementLimits(statement);
    const startedAt = Date.now();
    let results;
    try {
      results = await batch(statements);
    } catch (e) {
      // D-5c guard trigger: the trigger program aborts the batch with the
      // trigger message text; map it to the adapter code and stop the run.
      // Any other batch failure propagates unchanged (M-2: unknown — the
      // resume, not this catch, decides whether the op landed).
      if (typeof e?.message === 'string' && e.message.includes('delta_target_not_frozen')) {
        fail('delta_target_not_frozen_or_wrong', {table: groupOps[0]?.table, op: start, detail: 'guard trigger aborted the batch'});
      }
      throw e;
    }
    const batchMs = Date.now() - startedAt;
    if (!Array.isArray(results) || results.length !== 1 + 2 * groupOps.length) {
      fail('delta_d1_invalid_result', {table: groupOps[0]?.table, op: start});
    }
    // Guard-fire must match 0 rows. A value of 1 means the UPDATE actually
    // landed, i.e. the fail-batch trigger is absent: stop at once.
    if (results[0].changes !== 0) fail('delta_guard_missing', {table: groupOps[0]?.table, op: start, detail: 'guard-fire matched a row; fail-batch trigger absent (draft code, pending Yi approval)'});
    for (let k = 0; k < groupOps.length; k++) {
      if (results[1 + k].changes !== 1) fail('delta_unexpected_target_row', {table: groupOps[k]?.table, op: start + k});
    }
    for (let k = 0; k < groupOps.length; k++) {
      if (results[1 + groupOps.length + k].changes !== 1) fail('delta_checkpoint_mismatch', {table: groupOps[k]?.table, op: start + k});
    }
    if (batchMs > Q12_DIGEST_PARAMETERS.SINGLE_BATCH_BUDGET_MS) {
      fail('delta_d1_limit_exceeded', {limit: 'SINGLE_BATCH_BUDGET_MS', measured: batchMs});
    }
    return {appliedSeq: start + groupOps.length};
  }

  // Single-op apply: a singleton group. Kept for direct callers and the
  // existing tests; runD1FinalDelta below uses applyOpGroup.
  async function applyOp(op, tableDef, checkpoint, guard) {
    return applyOpGroup([op], [tableDef], checkpoint, guard);
  }

  // Read the checkpoint row; absent row is null (never auto-rebuilt).
  async function readCheckpoint() {
    let rows;
    try {
      rows = await query(`SELECT plan_id, applied_seq FROM ${quote(CHECKPOINT_TABLE)} WHERE id = 1`, []);
    } catch (e) {
      // The checkpoint table itself is absent (DDL pending, G2/O-7):
      // fail closed with the checkpoint code, do not create anything.
      if (/no such table/i.test(e?.message ?? '')) {
        fail('delta_checkpoint_mismatch', {detail: 'checkpoint table absent; DDL ownership pending (G2/O-7)'});
      }
      throw e;
    }
    if (!Array.isArray(rows) || rows.length > 1) fail('delta_d1_invalid_result');
    return rows.length === 0 ? null : rows[0];
  }

  // First-run checkpoint row (plan_id, applied_seq 0). Re-entrant: an
  // existing row takes the resume branch (its applied_seq is returned, the
  // row is never rewritten here).
  // TODO(G2/O-7): the DDL statement that would create the checkpoint table
  // belongs to the DDL-ownership ruling, which is undecided. Do NOT add DDL
  // here until Yi rules; until then a missing table fails closed in
  // `readCheckpoint` above.
  async function initCheckpoint(plan) {
    if (typeof plan !== 'string' || !plan) fail('delta_checkpoint_mismatch');
    const existing = await readCheckpoint();
    if (existing) return existing.applied_seq;
    let result;
    try {
      result = await batch([{
        sql: `INSERT INTO ${quote(CHECKPOINT_TABLE)} (id, plan_id, applied_seq) VALUES (1, ?, 0)`,
        params: [plan],
      }]);
    } catch (e) {
      if (/no such table/i.test(e?.message ?? '')) {
        fail('delta_checkpoint_mismatch', {detail: 'checkpoint table absent; DDL ownership pending (G2/O-7)'});
      }
      throw e;
    }
    if (!Array.isArray(result) || result.length !== 1 || result[0].changes !== 1) fail('delta_checkpoint_mismatch');
    return 0;
  }

  // D-5 seven-step target verification (plan §7.4). Reads only the three
  // existing tables (authority / gate / event) plus the return table; never
  // writes. Returns void on success. `verified: true` is attached by the
  // execution-entry layer afterwards (D-5d), never here.
  // NOTE (G4/O-6, open): `cutoff` is NOT checked here — the target side has
  // no cutoff field, and whether "the target side does not check cutoff" is
  // correct is unconfirmed. Nothing in this function assumes it is.
  async function verifyTarget(destination, basis) {
    const {frozenEpoch, initialEpoch, basisHash, prepareProof} = basis ?? {};
    if (!Number.isSafeInteger(frozenEpoch) || !Number.isSafeInteger(initialEpoch) ||
      typeof basisHash !== 'string' || !HEX64.test(basisHash) ||
      typeof prepareProof !== 'string' || !HEX64.test(prepareProof)) {
      fail('delta_missing_basis_input', {detail: 'O-3 basis input missing or malformed (draft code, pending O-5 table approval; G3 closed 2026-12-06)'});
    }
    const freezeDigest = destination?.freezeDigest;
    if (typeof freezeDigest !== 'string' || !HEX64.test(freezeDigest)) fail('delta_context_invalid');

    // Step 1: read state (S1). Transport failure retries the same session's
    // S1 a bounded number of times; still failing stops the run — never
    // "unknown, therefore proceed".
    const params = Array(7).fill(frozenPinned.intent);
    let rows;
    let lastError = null;
    for (let attempt = 1; attempt <= VERIFY_TARGET_READ_ATTEMPTS; attempt++) {
      try {
        rows = await query(C1_DELTA_TARGET_S1_SQL, params);
        lastError = null;
        break;
      } catch (e) {
        lastError = e;
      }
    }
    if (lastError) {
      fail('delta_target_not_frozen_or_wrong', {step: 1, detail: 'target read failed after bounded re-read'});
    }
    // Step 1 (shape): exactly one row, paired authority/phase, safe
    // integers in range, proofs well-formed, no self-contradiction.
    // Shape errors are `target_readback_invalid`; value mismatches below
    // are `delta_target_not_frozen_or_wrong`. Never conflate the two.
    const shape = detail => fail('target_readback_invalid', {step: 1, detail});
    if (!Array.isArray(rows) || rows.length !== 1) shape('row count is not 1');
    const row = rows[0];
    if (typeof row !== 'object' || row === null) shape('row is not an object');
    if (!Object.hasOwn(AUTHORITY_BY_PHASE, row.phase) || row.authority !== AUTHORITY_BY_PHASE[row.phase]) {
      shape('authority/phase pairing');
    }
    if (!Number.isSafeInteger(row.epoch) || row.epoch < 1) shape('epoch');
    if (!Number.isSafeInteger(row.accepted_epoch) || row.accepted_epoch < 0) shape('accepted_epoch');
    if (!Number.isSafeInteger(row.event_count) || row.event_count < 0) shape('event_count');
    if (!Number.isSafeInteger(row.return_count) || row.return_count < 0) shape('return_count');
    if (!(row.prepared === null || (typeof row.prepared === 'string' && HEX64.test(row.prepared)))) shape('prepared');
    if (!(row.prepare_basis === null || (typeof row.prepare_basis === 'string' && row.prepare_basis.length > 0))) shape('prepare_basis');
    if (!(row.activated === null || (typeof row.activated === 'string' && HEX64.test(row.activated)))) shape('activated');
    if (!(row.aborted === null || (typeof row.aborted === 'string' && HEX64.test(row.aborted)))) shape('aborted');
    if (!(row.prepare_source_proof === null || (typeof row.prepare_source_proof === 'string' && row.prepare_source_proof.length > 0))) shape('prepare_source_proof');
    if (!(row.prepare_prior_epoch === null || Number.isSafeInteger(row.prepare_prior_epoch))) shape('prepare_prior_epoch');
    if (!(row.prepare_next_epoch === null || Number.isSafeInteger(row.prepare_next_epoch))) shape('prepare_next_epoch');
    if (row.event_count === 0 && (row.prepared !== null || row.activated !== null || row.aborted !== null)) {
      shape('event_count contradicts proofs');
    }
    if (row.event_count === 1 && (row.activated !== null || row.aborted !== null)) {
      shape('event_count contradicts proofs');
    }

    // Step 2: hard value assertions (D-5e: eventCount === 1 and
    // acceptedEpoch === 0 are hard conditions; relaxing them needs a written
    // case from the proposer and a change to these assertions).
    const wrong = (step, detail) => fail('delta_target_not_frozen_or_wrong', {step, detail});
    if (row.phase !== 'FROZEN') {
      if (row.phase === 'D1_ACTIVE') wrong(2, 'phase is D1_ACTIVE: 切流已发生，delta 不得重跑');
      wrong(2, 'phase');
    }
    if (row.authority !== 'BWH') wrong(2, 'authority');
    if (row.epoch !== frozenEpoch) wrong(2, 'epoch');
    if (row.accepted_epoch !== 0) wrong(2, 'accepted_epoch');
    if (row.event_count !== 1) wrong(2, 'event_count');
    if (row.return_count !== 0) wrong(2, 'return_count');
    if (row.activated !== null) wrong(2, 'activationProof');
    if (row.aborted !== null) wrong(2, 'abortProof');
    // Step 3: the prepare row must exist (a missing prepare row means the
    // target was never frozen).
    if (row.prepared === null || row.prepare_basis === null || row.prepare_basis === '') {
      wrong(3, 'prepare row missing');
    }
    // Step 4: compare the operator-supplied basis hash — never recompute it.
    // A wrong hash from the operator can only stop the run, never pass it.
    if (row.prepare_basis !== basisHash) wrong(4, 'basis');
    // Step 5: the prepare proof, as recomputed by the operator.
    if (row.prepared !== prepareProof) wrong(5, 'prepareProof');
    // Step 6: cross-check source proof, next epoch, prior epoch. The
    // source proof is a third cross-check only; it never replaces the step
    // 4 basis comparison.
    if (row.prepare_source_proof !== freezeDigest ||
      row.prepare_next_epoch !== frozenEpoch ||
      row.prepare_prior_epoch !== initialEpoch) {
      wrong(6, 'source_proof/next_epoch/prior_epoch');
    }
    // Step 7: all steps passed; return void. The caller (execution-entry
    // layer) attaches `verified: true` afterwards (D-5d).
  }

  // Final-state check: re-run the full seven-step verification, then
  // re-read the whole projection and digest it. A verification failure here
  // yields no `completed: true`, no `target.exportDigest`, no PASS evidence.
  // (Signature note: the plan lists `readFinalProjection(map)`; the
  // destination and the O-3 basis are required to re-run the verification,
  // so they are explicit parameters.)
  async function readFinalProjection(map, destination, basis) {
    await verifyTarget(destination, basis);
    const {projection} = await digestReader.readProjection(validateMap(map));
    return {rows: projection, digest: digestProjection(projection)};
  }

  return Object.freeze({
    kind: 'd1-data-delta-adapter',
    now,
    readProjection,
    readRowsByKey,
    applyOp,
    applyOpGroup,
    readCheckpoint,
    initCheckpoint,
    verifyTarget,
    readFinalProjection,
  });
}

// Global takeover mode (Worker fencing design 2026-12-11, §3.3 path 1 /
// §3.5; batch 3). This is a SEPARATE adapter from the Agent-domain
// createD1DataDeltaAdapter above: `verifyTarget` is the Agent round's
// safety cornerstone and is NOT touched here -- the takeover never calls
// it, because its "brand-new target" preconditions (FROZEN/0/1/0) cannot
// hold for a global row that already lived in BWH at epoch 19.
//
// The takeover carries the BWH global row 19 -> 20 -> 21 under one
// coordinator receipt (route B, Yi 2026-12-12: RECOVERY is the freeze
// equivalent -- D1_ACTIVE -> FROZEN is illegal in the state machine and
// FROZEN's authority BWH would contradict the no-switch-back rule, so
// the freeze step is the existing legal T3 transition):
//   freeze (server-side, T3): BWH D1_ACTIVE/19 -> RECOVERY/20 (authority
//     stays D1), receipt_ref set to the freeze receipt ref;
//   seed: INSERT the D1/RECOVERY/20 row into the new global table with
//     receipt_ref = freezeDigest (the 0020 insert-guard exactly-once
//     exception: table empty + non-empty receipt_ref, first row only;
//     the guard does not restrict the seed phase, and the table CHECK
//     admits D1/RECOVERY);
//   activate: standard RECOVERY -> D1_ACTIVE transition to 21, through
//     the 0020 transition trigger, then re-read to prove it landed.
//
// `source` is a transport bound to the BWH SQLite (query only); `target`
// is a transport bound to the target D1 (query + atomic batch). Tests
// inject the better-sqlite3 shim with the same shape as the delta
// adapter tests. Nothing here writes BWH, and nothing here touches the
// Agent domain tables. The takeover performs no transition on a live
// database by itself in production: runTakeover is only invoked by the
// takeover run under its own receipt and approval (batch 5).
//
// Receipt shape (all fields required; nothing is derived from another
// field):
//   transitionId: coordinator receipt id (REF pattern)
//   approver: the coordinator operator ref
//   freezeReceiptRef: the freeze receipt ref recorded on the source BWH
//     row (T3 transitionWriterAuthority receiptRef) -- "the freeze
//     receipt is in place" means the source row carries exactly this ref.
//   freezeDigest: hex64 digest of the freeze receipt, from the durable
//     coordinator log; the seed row's receipt_ref is set to exactly this
//     value, so the digest is pinned on the target row and the Admin
//     transition route can cross-check it at activation.
//   snapshotDigest: hex64 digest of the BWH global-row snapshot.
//   frozenEpoch: the frozen (RECOVERY) source epoch (20 in the real
//     takeover: 19 -> 20 -> 21); initialEpoch must be frozenEpoch - 1.
//     Field names keep the freeze vocabulary of the receipt.
//
// Preconditions (verifyTakeoverPreconditions, read-only):
//   1. source BWH global row is D1/RECOVERY/frozenEpoch, receipt_ref
//      non-empty and equal to freezeReceiptRef;
//   2. target global table exists, holds NO row (exactly-once: a second
//      run refuses with takeover_already_seeded), and its gate row is at
//      the initial accepted_epoch 0 (a fresh 0020 target);
//   3. the seed receiptRef equals the freeze digest (checked by re-read
//      after the seed insert: the row must carry freezeDigest).
// After the seed, runTakeover immediately runs the standard
// RECOVERY -> D1_ACTIVE transition (trigger-enforced) and re-reads the
// row to verify D1/D1_ACTIVE/(frozenEpoch+1) with receipt_ref still
// equal to the freeze digest. A failure at any step stops the run; a
// seed that landed but whose activation is refused leaves the RECOVERY
// seed row in
// place for the operator to inspect -- it is never silently re-seeded
// (the exactly-once guard refuses a second seed).

// Source/target SELECT texts, exported so regression tests can pin them
// the same way C1_DELTA_TARGET_S1_SQL pins the delta read.
export const GLOBAL_TAKEOVER_SOURCE_SQL =
  'SELECT authority, phase, epoch, receipt_ref FROM platform_writer_authority WHERE id = 1';
export const GLOBAL_TAKEOVER_TARGET_SQL =
  'SELECT authority, phase, epoch, receipt_ref FROM platform_writer_authority_global WHERE singleton = 1';

export function createGlobalTakeoverAdapter({ source, target, now = () => new Date() } = {}) {
  const sourceQuery = source?.query;
  const targetQuery = target?.query;
  const targetBatch = target?.batch;
  if (typeof sourceQuery !== 'function' || typeof targetQuery !== 'function' ||
      typeof targetBatch !== 'function') fail('delta_transport_required');
  if (typeof now !== 'function') fail('delta_context_invalid');

  const REF = /^[A-Za-z0-9._:-]{1,128}$/;
  const APPROVER = /^[^\u0000-\u001f\u007f]{1,128}$/;

  function validateReceipt(receipt) {
    const { transitionId, approver, freezeReceiptRef, freezeDigest,
      snapshotDigest, frozenEpoch, initialEpoch } = receipt ?? {};
    if (typeof transitionId !== 'string' || !REF.test(transitionId) ||
        typeof approver !== 'string' || !APPROVER.test(approver) ||
        typeof freezeReceiptRef !== 'string' || freezeReceiptRef.length === 0 ||
        freezeReceiptRef.length > 128 ||
        typeof freezeDigest !== 'string' || !HEX64.test(freezeDigest) ||
        typeof snapshotDigest !== 'string' || !HEX64.test(snapshotDigest) ||
        !Number.isSafeInteger(frozenEpoch) || frozenEpoch < 1 ||
        !Number.isSafeInteger(initialEpoch) || initialEpoch < 1 ||
        frozenEpoch !== initialEpoch + 1) {
      fail('takeover_receipt_invalid', { detail: 'takeover receipt missing or malformed' });
    }
    return { transitionId, approver, freezeReceiptRef, freezeDigest,
      snapshotDigest, frozenEpoch, initialEpoch };
  }

  async function readSourceRow() {
    let rows;
    try {
      rows = await sourceQuery(GLOBAL_TAKEOVER_SOURCE_SQL, []);
    } catch {
      fail('takeover_source_unavailable', { detail: 'BWH global authority row could not be read' });
    }
    if (!Array.isArray(rows) || rows.length !== 1) {
      fail('takeover_source_unavailable', { detail: 'BWH global authority row count is not 1' });
    }
    const row = rows[0];
    if (typeof row !== 'object' || row === null ||
        !Object.hasOwn(AUTHORITY_BY_PHASE, row.phase) ||
        row.authority !== AUTHORITY_BY_PHASE[row.phase] ||
        !Number.isSafeInteger(row.epoch) || row.epoch < 1 ||
        typeof row.receipt_ref !== 'string') {
      fail('takeover_source_unavailable', { detail: 'BWH global authority row is malformed' });
    }
    return { authority: row.authority, phase: row.phase, epoch: row.epoch, receiptRef: row.receipt_ref };
  }

  async function readTargetState() {
    let countRows;
    try {
      countRows = await targetQuery('SELECT COUNT(*) AS n FROM platform_writer_authority_global', []);
    } catch (e) {
      if (/no such table/i.test(e?.message ?? '')) {
        fail('takeover_target_unavailable', { detail: 'global authority table is absent; migration 0020 not applied' });
      }
      throw e;
    }
    if (!Array.isArray(countRows) || countRows.length !== 1 ||
        !Number.isSafeInteger(countRows[0].n)) {
      fail('takeover_target_unavailable', { detail: 'target global row count could not be read' });
    }
    let gateRows;
    try {
      gateRows = await targetQuery(
        'SELECT accepted_epoch FROM platform_writer_gate_global WHERE singleton = 1', []);
    } catch (e) {
      if (/no such table/i.test(e?.message ?? '')) {
        fail('takeover_target_unavailable', { detail: 'global gate table is absent; migration 0020 not applied' });
      }
      throw e;
    }
    if (!Array.isArray(gateRows) || gateRows.length !== 1 ||
        !Number.isSafeInteger(gateRows[0].accepted_epoch)) {
      fail('takeover_target_not_fresh', { detail: 'target global gate row is missing or malformed' });
    }
    return { count: countRows[0].n, gateAcceptedEpoch: gateRows[0].accepted_epoch };
  }

  // Steps 1-2, read-only: source in RECOVERY at the receipt epoch with
  // the freeze receipt in place; target fresh and exactly-once empty.
  async function verifyTakeoverPreconditions(receiptInput) {
    const receipt = validateReceipt(receiptInput);
    const source = await readSourceRow();
    if (source.authority !== 'D1' || source.phase !== 'RECOVERY' ||
        source.epoch !== receipt.frozenEpoch) {
      fail('takeover_source_not_recovery', { step: 1, detail: 'source BWH global row is not D1/RECOVERY at the receipt epoch' });
    }
    if (!source.receiptRef || source.receiptRef !== receipt.freezeReceiptRef) {
      fail('takeover_freeze_receipt_mismatch', { step: 1, detail: 'freeze receipt is not in place on the source row' });
    }
    const target = await readTargetState();
    if (target.count !== 0) {
      fail('takeover_already_seeded', { step: 2, detail: 'target global table already holds a seed row; takeover is exactly-once' });
    }
    if (target.gateAcceptedEpoch !== 0) {
      fail('takeover_target_not_fresh', { step: 2, detail: 'target global gate is not at its initial 0' });
    }
    return { receipt, source, target };
  }

  // Full takeover run: preconditions, seed (step 3, 0020 insert-guard
  // exception), then the standard RECOVERY -> D1_ACTIVE transition (step 4,
  // trigger-enforced) with a re-read proving the activated row and its
  // receiptRef. Returns the transition evidence; throws (and writes
  // nothing further) on any failed step.
  async function runTakeover(receiptInput) {
    const { receipt } = await verifyTakeoverPreconditions(receiptInput);
    const toEpoch = receipt.frozenEpoch + 1;
    const seedAt = now().toISOString();
    const seed = {
      sql: 'INSERT INTO platform_writer_authority_global (singleton, authority, phase, epoch, changed_at, receipt_ref) VALUES (1, \'D1\', \'RECOVERY\', ?, ?, ?)',
      params: [receipt.frozenEpoch, seedAt, receipt.freezeDigest],
    };
    let results;
    try {
      results = await targetBatch([seed]);
    } catch (e) {
      if (typeof e?.message === 'string' && e.message.includes('writer_authority_global_insert_denied')) {
        fail('takeover_seed_denied', { step: 3, detail: '0020 insert guard refused the seed row' });
      }
      throw e;
    }
    if (!Array.isArray(results) || results.length !== 1 || results[0].changes !== 1) {
      fail('takeover_seed_denied', { step: 3, detail: 'seed insert did not land exactly one row' });
    }
    const transition = {
      sql: 'UPDATE platform_writer_authority_global SET authority = \'D1\', phase = \'D1_ACTIVE\', epoch = ?, changed_at = ? WHERE singleton = 1 AND authority = \'D1\' AND phase = \'RECOVERY\' AND epoch = ?',
      params: [toEpoch, now().toISOString(), receipt.frozenEpoch],
    };
    try {
      results = await targetBatch([transition]);
    } catch (e) {
      if (typeof e?.message === 'string' && e.message.includes('writer_authority_global_transition_denied')) {
        fail('takeover_transition_denied', { step: 4, detail: 'trigger refused the RECOVERY -> D1_ACTIVE transition' });
      }
      throw e;
    }
    if (!Array.isArray(results) || results.length !== 1 || results[0].changes !== 1) {
      fail('takeover_transition_denied', { step: 4, detail: 'transition did not move exactly one row' });
    }
    const rows = await targetQuery(GLOBAL_TAKEOVER_TARGET_SQL, []);
    if (!Array.isArray(rows) || rows.length !== 1 ||
        rows[0].authority !== 'D1' || rows[0].phase !== 'D1_ACTIVE' ||
        rows[0].epoch !== toEpoch || rows[0].receipt_ref !== receipt.freezeDigest) {
      fail('takeover_verification_failed', { step: 4, detail: 'activated target row does not read back as D1/D1_ACTIVE with the freeze digest receipt' });
    }
    return Object.freeze({
      transitionId: receipt.transitionId,
      approver: receipt.approver,
      from: Object.freeze({ authority: 'D1', phase: 'RECOVERY', epoch: receipt.frozenEpoch }),
      to: Object.freeze({ authority: 'D1', phase: 'D1_ACTIVE', epoch: toEpoch }),
      receiptRef: receipt.freezeDigest,
      freezeReceiptRef: receipt.freezeReceiptRef,
      snapshotDigest: receipt.snapshotDigest,
      verifiedAt: now().toISOString(),
    });
  }

  return Object.freeze({
    kind: 'global-takeover-adapter',
    now,
    verifyTakeoverPreconditions,
    runTakeover,
  });
}

async function resolveProjection(source) {
  if (Array.isArray(source)) return source;
  if (typeof source === 'function') {
    const out = await source();
    if (!Array.isArray(out)) fail('delta_mapping_invalid');
    return out;
  }
  fail('delta_context_invalid');
}

// Execution entry (D-1): runs the full final delta — setup (production
// verifyTarget, then checkpoint init/resume), one op per batch up to
// MAX_OPS_PER_INVOCATION, outcome (re-verify, final projection, five
// segments of evidence, checkFinalDelta). Returns the same shape as the
// local runner and the #982 applier.
//
// Input contract (plan §6.1; a missing required field stops the run —
// nothing is derived from another field):
//   adapter | (session + pinned): the adapter instance, or the parts to
//     build one. `now` governs evidence timestamps for the whole run.
//   map: the normalized map array (`normalizeMap` output).
//   destination: {snapshotId, manifestDigest, freezeDigest, cutoff,
//     targetUuid, workerVersion}.
//   baseExportDigest (optional): when given, the baseline projection's
//     digest must equal it (`delta_loaded_base_mismatch` otherwise).
//   baseline: baseline projection array, or a thunk returning one.
//   frozenSource: frozen-source projection array, or a thunk returning one.
//   frozenEpoch, initialEpoch, basisHash, prepareProof: the O-3 four
//     fields (G3 closed 2026-12-06 — Yi confirmed the four fields are
//     supplied by the handover channel; missing or malformed stops the
//     run with `delta_missing_basis_input`, draft code).
//   afterCommit (optional): `async (appliedSeq) => void`, awaited after
//     every committed op. Contract (plan §8.3, verbatim): "`afterCommit`
//     须为幂等回调：同一 `appliedSeq` 重复调用时，副作用恰好生效一次。
//     非幂等回调不得传入；传入方须保证幂等性已按 D-7 确认流程确认。"
//     G1 OPEN: no production callback exists today and its idempotency is
//     therefore unconfirmed; this entry only accepts and awaits it.
//     Boundary (G1 step 1 — the definition, landed 2026-12-06; settled
//     by Muse, accepted by Yi): the production callback defaults to
//     absent — no per-op production side effect is required (the
//     checkpoint advance happens inside the batch and progress lands
//     in the target D1's `c1_delta_progress` table; neither goes
//     through the callback). An absent callback is skipped (`if
//     (afterCommit)` below), exactly like the local runner. If a
//     caller supplies a callback, that caller owns its side effects
//     and the §8.3 contract above applies to it. With no side
//     effects, plan §8.4 steps 2-4 converge on "no side effects".
//   maxOps (optional): per-invocation op cap, default
//     Q12_DIGEST_PARAMETERS.MAX_OPS_PER_INVOCATION (385, frozen).
//   guard (optional): overrides for the guard table names only; the guard
//     epoch is always the O-3 `frozenEpoch` (a different supplied epoch is
//     rejected with `delta_guard_invalid`).
//
// `journalDigest` is the digest of the op sequence enumerated in THIS run,
// not an external journal's digest.
export async function runD1FinalDelta(input = {}) {
  const {
    adapter: givenAdapter, session, pinned, map: rawMap, destination,
    baseExportDigest, baseline, frozenSource,
    frozenEpoch, initialEpoch, basisHash, prepareProof,
    afterCommit, maxOps = Q12_DIGEST_PARAMETERS.MAX_OPS_PER_INVOCATION,
    guard: inputGuard, now: inputNow,
  } = input;
  const adapter = givenAdapter ??
    (session && pinned
      ? createD1DataDeltaAdapter({session, pinned, ...(inputNow ? {now: inputNow} : {})})
      : null);
  if (!adapter || typeof adapter.verifyTarget !== 'function' || typeof adapter.applyOpGroup !== 'function') {
    fail('delta_transport_required');
  }
  const now = typeof adapter.now === 'function'
    ? adapter.now
    : (typeof inputNow === 'function' ? inputNow : () => new Date());

  const {snapshotId, manifestDigest, freezeDigest, cutoff, targetUuid, workerVersion} = destination ?? {};
  if (typeof snapshotId !== 'string' ||
    ![manifestDigest, freezeDigest].every(x => typeof x === 'string' && HEX64.test(x)) ||
    !Number.isFinite(Date.parse(cutoff)) || !targetUuid || !workerVersion) {
    fail('delta_context_invalid');
  }
  const context = {snapshotId, manifestDigest, freezeDigest, cutoff};
  const dest = {...context, targetUuid, workerVersion};
  if (!Number.isSafeInteger(frozenEpoch) || !Number.isSafeInteger(initialEpoch) ||
    typeof basisHash !== 'string' || !HEX64.test(basisHash) ||
    typeof prepareProof !== 'string' || !HEX64.test(prepareProof)) {
    fail('delta_missing_basis_input', {detail: 'O-3 basis input missing or malformed (draft code, pending O-5 table approval; G3 closed 2026-12-06)'});
  }
  const basis = {frozenEpoch, initialEpoch, basisHash, prepareProof};
  const map = validateMap(rawMap);
  const byName = new Map(map.map(x => [x.name, x]));
  const guard = {
    authorityTable: 'platform_writer_authority',
    guardedTable: GUARD_TABLE,
    guardedColumn: GUARD_COLUMN,
    ...(inputGuard ?? {}),
  };
  if (inputGuard?.frozenEpoch !== undefined && inputGuard.frozenEpoch !== frozenEpoch) {
    fail('delta_guard_invalid');
  }
  guard.frozenEpoch = frozenEpoch;
  validateGuard(guard);
  if (!Number.isSafeInteger(maxOps) || maxOps < 1) fail('delta_pagination_invalid');
  if (afterCommit !== undefined && typeof afterCommit !== 'function') fail('delta_context_invalid');

  // Step 1: baseline + frozen-source projections, diff, journal, plan.
  const baselineProjection = await resolveProjection(baseline);
  const finalProjection = await resolveProjection(frozenSource);
  for (const projection of [baselineProjection, finalProjection]) {
    if (projection.length !== map.length ||
      projection.some(([name], i) => name !== map[i].name)) {
      fail('delta_mapping_invalid');
    }
  }
  if (baseExportDigest !== undefined && baseExportDigest !== null) {
    if (typeof baseExportDigest !== 'string' || !HEX64.test(baseExportDigest)) fail('delta_context_invalid');
    if (digestProjection(baselineProjection) !== baseExportDigest) fail('delta_loaded_base_mismatch');
  }
  const ops = computeOps(baselineProjection, finalProjection);
  // Execution order: FK-derived reorder + grouping. The checkpoint is a
  // position index into this sequence (see planOpExecution), so the
  // resume check and the loop below both use it, never the enumerated
  // order. journalDigest/plan above still use `ops`, so the plan id is
  // unchanged by the reorder and a checkpoint written by the old
  // one-op-per-batch code still resumes.
  const groups = planOpExecution(ops, map);
  const executionOps = groups.flat();
  const sourceDigest = digestProjection(finalProjection);
  const journalDigest = hash([dest, baseExportDigest ?? null, sourceDigest, map, ops]);
  const plan = hash([dest, journalDigest]);

  // Step 2: setup — production verifyTarget FIRST, then checkpoint
  // init/resume. A failed verification reads no checkpoint, builds no
  // table, compares no baseline projection.
  await adapter.verifyTarget(dest, basis);
  const existing = await adapter.readCheckpoint();
  let applied;
  if (!existing) {
    const targetProjection = await adapter.readProjection(map);
    if (digestProjection(targetProjection) !== digestProjection(baselineProjection)) {
      fail('delta_target_base_mismatch');
    }
    applied = await adapter.initCheckpoint(plan);
  } else {
    if (existing.plan_id !== plan || !Number.isSafeInteger(existing.applied_seq) ||
      existing.applied_seq < 0 || existing.applied_seq > ops.length) {
      fail('delta_checkpoint_mismatch');
    }
    const targetProjection = await adapter.readProjection(map);
    if (digestProjection(targetProjection) !==
      digestProjection(applyExpectedProjection(baselineProjection, executionOps.slice(0, existing.applied_seq)))) {
      fail('delta_checkpoint_rows_mismatch');
    }
    applied = existing.applied_seq;
  }

  // Step 3: one GROUP per batch, at most maxOps per invocation. A group
  // never splits across the budget: if it does not fit, stop before it.
  // Over the cap the call stops and the resume continues it — never
  // silently truncated.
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
    const tableDefs = group.map(op => {
      const tableDef = byName.get(op.table);
      if (!tableDef) fail('delta_mapping_invalid');
      return tableDef;
    });
    const {appliedSeq: next} = await adapter.applyOpGroup(group, tableDefs, {plan_id: plan, applied_seq: groupStart}, guard);
    if (next !== groupStart + group.length) fail('delta_checkpoint_mismatch');
    appliedSeq = next;
    if (afterCommit) {
      for (let k = 0; k < group.length; k++) await afterCommit(groupStart + k + 1);
    }
  }
  if (appliedSeq < ops.length) {
    return {completed: false, reason: 'max_ops_per_invocation', appliedSeq, opsTotal: ops.length, plan};
  }

  // Step 4: outcome — re-verify the target, confirm the checkpoint, then
  // the final projection (which re-verifies once more by contract) and the
  // five-segment evidence. `verified: true` is attached here, at the
  // execution-entry layer (D-5d), only after verification has passed.
  await adapter.verifyTarget(dest, basis);
  const checkpoint = await adapter.readCheckpoint();
  if (checkpoint?.plan_id !== plan || checkpoint.applied_seq !== ops.length) fail('delta_checkpoint_mismatch');
  const {rows: targetProjection, digest: targetDigest} = await adapter.readFinalProjection(map, dest, basis);
  const completedAt = now().toISOString();
  const replay = {...dest, completed: true, journalDigest, journalHead: ops.length, appliedSeq: ops.length, completedAt};
  replay.receiptDigest = hash(replay);
  let observedAt = now().toISOString();
  if (observedAt < completedAt) observedAt = completedAt;
  const comparisonRows = finalProjection.map(([table, e], i) => ({
    table, match: hash(e) === hash(targetProjection[i][1]), rows: e.length,
  }));
  const failures = comparisonRows.filter(x => !x.match).length;
  const delta = {
    expected: {...dest, tableScope: map.map(x => x.name)},
    source: {...context, phase: 'FROZEN', enumerationComplete: true, exportDigest: sourceDigest, journalDigest, journalHead: ops.length},
    replay,
    target: {...dest, phase: 'FROZEN', appliedSeq: ops.length, replayReceiptDigest: replay.receiptDigest, exportDigest: targetDigest, observedAt},
    comparison: {...dest, sourceExportDigest: sourceDigest, targetExportDigest: targetDigest, verdict: failures ? 'FAIL' : 'PASS', unsanctioned: failures, tables: comparisonRows},
  };
  return {completed: true, appliedSeq: ops.length, opsTotal: ops.length, plan, gate: checkFinalDelta(delta), delta, verified: true};
}

// G1 wiring (landed 2026-12-06): the operator's `readFinalDelta` backed
// by `runD1FinalDelta`. The operator passes the basis plus the four O-3
// fields (plan §9.1; G3 closed by Yi 2026-12-06 — the four fields are
// supplied by the handover channel). This factory never derives the four
// fields from `destination` or from the basis: a missing or malformed
// field stops the run with `delta_missing_basis_input` inside
// `runD1FinalDelta`. `destination`, `map`, `baseline` and `frozenSource`
// are deployment inputs supplied here (the operator's basis carries no
// `cutoff`, so the destination cannot be built from the basis).
// `afterCommit` defaults to absent (G1 boundary: no per-op production
// side effect is required); a caller-supplied callback is passed through
// and the §8.3 contract applies to it. The five-segment delta is
// returned (the operator's commit checks `final.expected` and runs
// `checkFinalDelta(final)` on it). A run that stops at MAX_OPS is
// resumed here until complete — never silently truncated; a resume that
// makes no progress stops the run.
export function createD1ReadFinalDelta({destination, map, baseline, frozenSource, adapter, session, pinned, maxOps, afterCommit, now} = {}) {
  return async (basis, basisInput = {}) => {
    const {frozenEpoch, initialEpoch, basisHash, prepareProof} = basisInput ?? {};
    const input = {adapter, session, pinned, map, destination, baseline, frozenSource,
      frozenEpoch, initialEpoch, basisHash, prepareProof,
      ...(afterCommit !== undefined ? {afterCommit} : {}),
      ...(maxOps !== undefined ? {maxOps} : {}),
      ...(now !== undefined ? {now} : {})};
    let result = await runD1FinalDelta(input);
    let lastApplied = result.appliedSeq ?? 0;
    while (!result.completed) {
      result = await runD1FinalDelta(input);
      if (!result.completed && (result.appliedSeq ?? 0) <= lastApplied) {
        fail('delta_checkpoint_mismatch', {detail: 'resume made no progress'});
      }
      lastApplied = result.appliedSeq ?? lastApplied;
    }
    return result.delta;
  };
}
