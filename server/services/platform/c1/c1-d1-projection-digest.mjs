// Q12(a): cross-backend byte-identical projection digest.
//
// The same synthetic fixture data, digested on synthetic D1 and on local
// SQLite with the same algorithm, must produce byte-identical digests.
// Today `hash` and `localProjectionDigest` in `c1-final-delta-local.mjs`
// only digest on a single SQLite handle; nothing runs the same data on
// SQLite and on D1 and compares digests. This module is that implementation.
//
// Canonical form (identical to `c1-final-delta-local.mjs`, which this
// module must stay in sync with — see the equivalence tests in
// `server/tests/c1-d1-projection-digest.test.mjs`):
//   hash(x) = SHA-256(JSON.stringify(x))
//   row key = JSON.stringify(pk values)
//   rows sorted by key with JS `<` (`a<b?-1:a>b?1:0`)
//   values gated by value(): null / string / Number.isSafeInteger only
//
// The read path is transport-agnostic: the caller injects an async
// `query(sql, params)` function. The identical code therefore runs over a
// local SQLite shim (unit tests, drill baseline/frozen reads) and over D1
// (REST or Worker binding). Transport fidelity — not a second digest
// implementation — is what makes the two digests comparable.
//
// Pagination (E9 v2 §3, parameters per Yi's 2026-12-05 ruling):
//   PAGE_ROWS = 1,000, PAGE_BYTES = 8 MB, single-batch budget = 5 s,
//   MAX_OPS_PER_INVOCATION = 385 (the last two constrain the apply path,
//   see `c1-d1-delta-apply.mjs`; they are pinned here as the single source
//   of the ruled values).
// Keyset pagination (`WHERE (pk...) > (...) ORDER BY pk LIMIT ?`), never
// OFFSET. SQL ORDER BY is BINARY order, which can differ from JS `<` on
// non-ASCII keys, so pages are only used to enumerate rows exactly once;
// the canonical sort is always re-done in JS, exactly like the local
// `projection()`. A page that would exceed PAGE_BYTES is re-fetched with
// a halved limit from the same cursor (early close); a single row over
// PAGE_BYTES, or over the 2 MB row cap, fails closed.
//
// Scope: the caller supplies `allowedTables`. Every mapping key must be in
// it, or the run refuses. The drill passes the 30 real tables (from the
// V-03 MAPPING) or the `c1_rehearsal_*` synthetic tables; the module never
// invents a scope of its own.
import {createHash} from 'node:crypto';

export const Q12_DIGEST_PARAMETERS = Object.freeze({
  // Ruled values (Yi 2026-12-05 03:25 PST, four-parameter ruling; MAX_OPS_PER_INVOCATION re-ruled to 385 on 2026-12-05 07:07 PST).
  PAGE_ROWS: 1000,
  PAGE_BYTES: 8 * 1024 * 1024,
  SINGLE_BATCH_BUDGET_MS: 5000,
  MAX_OPS_PER_INVOCATION: 385,
  // D1 hard limits (E9 v2 §1.3, verified against the official limits page).
  MAX_SQL_BYTES: 100000,
  MAX_PARAMS_PER_STATEMENT: 100,
  MAX_ROW_BYTES: 2000000,
  MAX_RESULT_BYTES: 50000000,
});

const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const fail = code => { throw Object.assign(new Error(code), {code}); };
const safe = /^[a-z][a-z0-9_]{0,62}$/;
const value = x => x === null || typeof x === 'string' || Number.isSafeInteger(x);
const own = (x, k) => Object.hasOwn(x, k);
const quote = x => { if (!safe.test(x)) fail('delta_identifier_invalid'); return '"' + x + '"'; };
const compareKeys = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const rowJsonBytes = row => Buffer.byteLength(JSON.stringify(row ?? null), 'utf8');

export function normalizeDigestMap(mapping, allowedTables) {
  if (!Array.isArray(allowedTables) || !allowedTables.length) fail('delta_scope_required');
  const allowed = new Set(allowedTables);
  const names = Object.keys(mapping ?? {}).sort();
  if (!names.length) fail('delta_mapping_invalid');
  for (const name of names) {
    if (!safe.test(name) || !allowed.has(name)) fail('delta_table_not_allowed');
    const {pk, columns} = mapping[name];
    if (!Array.isArray(pk) || !pk.length || !Array.isArray(columns) || !columns.length ||
      [...pk, ...columns].some(c => typeof c !== 'string' || !safe.test(c)) ||
      new Set([...pk, ...columns]).size !== pk.length + columns.length) {
      fail('delta_mapping_invalid');
    }
  }
  return names.map(name => ({name, pk: mapping[name].pk, columns: mapping[name].columns}));
}

export function digestProjection(projection) {
  return hash(projection);
}

export function createD1ProjectionDigest({
  query,
  pageRows = Q12_DIGEST_PARAMETERS.PAGE_ROWS,
  pageBytes = Q12_DIGEST_PARAMETERS.PAGE_BYTES,
} = {}) {
  if (typeof query !== 'function') fail('delta_transport_required');
  if (!Number.isSafeInteger(pageRows) || pageRows < 1) fail('delta_pagination_invalid');
  if (!Number.isSafeInteger(pageBytes) || pageBytes < 1) fail('delta_pagination_invalid');

  async function readTablePage(table, limit, cursor) {
    const {pk, columns} = table;
    const all = [...pk, ...columns];
    const selectList = all.map(quote).join(',');
    const orderBy = pk.map(quote).join(',');
    let sql;
    let params;
    if (cursor === null) {
      sql = `SELECT ${selectList} FROM ${quote(table.name)} ORDER BY ${orderBy} LIMIT ?`;
      params = [limit];
    } else if (pk.length === 1) {
      sql = `SELECT ${selectList} FROM ${quote(table.name)} WHERE ${quote(pk[0])} > ? ORDER BY ${orderBy} LIMIT ?`;
      params = [cursor[0], limit];
    } else {
      const tuple = `(${pk.map(quote).join(',')})`;
      sql = `SELECT ${selectList} FROM ${quote(table.name)} WHERE ${tuple} > (${pk.map(() => '?').join(',')}) ORDER BY ${orderBy} LIMIT ?`;
      params = [...cursor, limit];
    }
    if (Buffer.byteLength(sql, 'utf8') > Q12_DIGEST_PARAMETERS.MAX_SQL_BYTES) fail('delta_d1_limit_exceeded');
    if (params.length > Q12_DIGEST_PARAMETERS.MAX_PARAMS_PER_STATEMENT) fail('delta_d1_limit_exceeded');
    const rows = await query(sql, params);
    if (!Array.isArray(rows)) fail('delta_d1_invalid_result');
    if (rows.length > limit) fail('delta_d1_invalid_result');
    return rows;
  }

  function canonicalizeRows(table, rows) {
    const {pk, columns} = table;
    const all = [...pk, ...columns];
    const index = new Map();
    for (const row of rows) {
      if (!row || typeof row !== 'object') fail('delta_d1_invalid_result');
      if (!all.every(c => own(row, c) && value(row[c])) || pk.some(c => row[c] === null)) {
        fail('delta_unsupported_or_missing_value');
      }
      if (rowJsonBytes(row) > Q12_DIGEST_PARAMETERS.MAX_ROW_BYTES) fail('delta_d1_limit_exceeded');
      const key = JSON.stringify(pk.map(c => row[c]));
      if (index.has(key)) fail('delta_duplicate_primary_key');
      index.set(key, all.map(c => row[c]));
    }
    return index;
  }

  async function readTable(table) {
    const index = new Map();
    let cursor = null;
    let limit = pageRows;
    let pages = 0;
    for (;;) {
      pages += 1;
      if (pages > 100000) fail('delta_d1_limit_exceeded');
      const rows = await readTablePage(table, limit, cursor);
      let bytes = 0;
      for (const row of rows) bytes += rowJsonBytes(row);
      if (bytes > pageBytes && limit > 1) {
        // Early close: re-fetch the same cursor range with a halved limit.
        // Rows are not consumed until a page fits the byte budget.
        limit = Math.max(1, Math.floor(limit / 2));
        pages -= 1;
        continue;
      }
      if (bytes > pageBytes) fail('delta_d1_limit_exceeded');
      const pageIndex = canonicalizeRows(table, rows);
      for (const [key, values] of pageIndex) {
        if (index.has(key)) fail('delta_duplicate_primary_key');
        index.set(key, values);
      }
      if (rows.length < limit) break;
      const lastRow = rows[rows.length - 1];
      cursor = table.pk.map(c => lastRow[c]);
      // A full page at limit 1 still advances: the next fetch uses the
      // new cursor, so the loop cannot spin on the same row.
    }
    const sorted = [...index].sort(([a], [b]) => compareKeys(a, b));
    return {rows: sorted, pages};
  }

  async function readProjection(map) {
    const projection = [];
    let pages = 0;
    for (const table of map) {
      const {rows, pages: tablePages} = await readTable(table);
      pages += tablePages;
      projection.push([table.name, rows]);
    }
    return {projection, pages};
  }

  async function projectionDigest(mapping, allowedTables) {
    const map = normalizeDigestMap(mapping, allowedTables);
    const {projection, pages} = await readProjection(map);
    const tableRows = {};
    for (const [name, rows] of projection) tableRows[name] = rows.length;
    return {projection, digest: hash(projection), pages, tableRows};
  }

  return Object.freeze({kind: 'd1-projection-digest', readProjection, projectionDigest});
}
