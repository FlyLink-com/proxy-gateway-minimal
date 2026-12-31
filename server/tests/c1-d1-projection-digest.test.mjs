// Q12(a) regression: the D1 projection digest is deterministic on the
// same fixture data across independent readers and page sizes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createD1ProjectionDigest, Q12_DIGEST_PARAMETERS} from '../services/platform/c1/c1-d1-projection-digest.mjs';

const DB = createRequire(import.meta.url)('better-sqlite3');

const MAPPING = {
  c1_rehearsal_rows: {pk: ['id'], columns: ['value', 'n']},
  c1_rehearsal_multi: {pk: ['a', 'b'], columns: ['v']},
};
const ALLOWED = Object.keys(MAPPING);

function sqliteQuery(db) {
  return async (sql, params = []) => db.prepare(sql).all(...params);
}

function seedFixture(db) {
  db.exec(`CREATE TABLE c1_rehearsal_rows (id TEXT PRIMARY KEY, value TEXT, n INTEGER);
    CREATE TABLE c1_rehearsal_multi (a TEXT NOT NULL, b INTEGER NOT NULL, v TEXT, PRIMARY KEY (a, b));`);
  const rows = db.prepare('INSERT INTO c1_rehearsal_rows VALUES (?, ?, ?)');
  rows.run('a', 'before', 1);
  rows.run('b', 'obsolete', 2);
  rows.run('c', null, 0);
  rows.run('d', 'emoji \u{1F389} \u4E2D\u6587', 9007199254740991);
  rows.run('e', '', -5);
  const multi = db.prepare('INSERT INTO c1_rehearsal_multi VALUES (?, ?, ?)');
  multi.run('x', 1, 'one');
  multi.run('x', 2, 'two');
  multi.run('y', 1, 'three');
  // JS `<` (UTF-16 code units) and SQLite BINARY order (UTF-8 bytes)
  // disagree on these two keys: U+FFFF sorts after U+10000 in UTF-16
  // order but before it in UTF-8 order. The canonical sort must be the
  // JS one, exactly like the local projection().
  multi.run('\uFFFF', 1, 'high-bmp');
  multi.run('\u{10000}', 1, 'astral');
}

function twoDbs() {
  const left = new DB(':memory:');
  const right = new DB(':memory:');
  seedFixture(left);
  seedFixture(right);
  return {left, right};
}

test('Q12(a): D1 digest is identical across independent readers on identical fixture data', async () => {
  const {left, right} = twoDbs();
  const local = (await createD1ProjectionDigest({query: sqliteQuery(left)}).projectionDigest(MAPPING, ALLOWED)).digest;
  const reader = createD1ProjectionDigest({query: sqliteQuery(right)});
  const {digest, tableRows, pages} = await reader.projectionDigest(MAPPING, ALLOWED);
  assert.equal(digest, local);
  assert.deepEqual(tableRows, {c1_rehearsal_rows: 5, c1_rehearsal_multi: 5});
  assert.equal(pages, 2);
});

test('Q12(a): keyset pagination with small pages yields the same digest', async () => {
  const {left, right} = twoDbs();
  const local = (await createD1ProjectionDigest({query: sqliteQuery(left)}).projectionDigest(MAPPING, ALLOWED)).digest;
  const reader = createD1ProjectionDigest({query: sqliteQuery(right), pageRows: 3});
  const {digest, pages} = await reader.projectionDigest(MAPPING, ALLOWED);
  assert.equal(digest, local);
  assert.ok(pages > 2);
});

test('Q12(a): a page over the byte budget is re-fetched smaller, digest unchanged', async () => {
  const {left, right} = twoDbs();
  const local = (await createD1ProjectionDigest({query: sqliteQuery(left)}).projectionDigest(MAPPING, ALLOWED)).digest;
  // 40 bytes forces several halvings (pageRows 10 -> 5 -> 2 -> 1).
  // 120 bytes fits every single row (~60 bytes max) but not a full
  // 5-row page (~184 bytes), so pages are re-fetched smaller.
  const reader = createD1ProjectionDigest({query: sqliteQuery(right), pageRows: 10, pageBytes: 120});
  const {digest} = await reader.projectionDigest(MAPPING, ALLOWED);
  assert.equal(digest, local);
});

test('Q12(a): value gate rejects REAL, BLOB, unsafe integers, null pk, duplicate pk', async () => {
  const cases = [
    {setup: db => db.prepare(`INSERT INTO c1_rehearsal_rows VALUES ('z', 'v', 1.5)`).run(), code: 'delta_unsupported_or_missing_value'},
    {setup: db => db.prepare(`INSERT INTO c1_rehearsal_rows VALUES ('z', x'30', 1)`).run(), code: 'delta_unsupported_or_missing_value'},
    {setup: db => db.prepare(`INSERT INTO c1_rehearsal_rows VALUES ('z', 'v', 9007199254740992)`).run(), code: 'delta_unsupported_or_missing_value'},
    {setup: db => db.exec(`CREATE TABLE c1_rehearsal_nullpk (id TEXT, value TEXT); INSERT INTO c1_rehearsal_nullpk VALUES (NULL, 'v')`), code: 'delta_unsupported_or_missing_value', extra: {c1_rehearsal_nullpk: {pk: ['id'], columns: ['value']}}},
  ];
  for (const {setup, code, extra} of cases) {
    const db = new DB(':memory:');
    seedFixture(db);
    setup(db);
    const mapping = {...MAPPING, ...(extra ?? {})};
    const reader = createD1ProjectionDigest({query: sqliteQuery(db)});
    await assert.rejects(() => reader.projectionDigest(mapping, Object.keys(mapping)), e => e.code === code);
  }
  // Duplicate pk cannot be inserted through the pk constraint; simulate it
  // at the transport level instead.
  const db = new DB(':memory:');
  seedFixture(db);
  const rows = await sqliteQuery(db)('SELECT "id", "value", "n" FROM "c1_rehearsal_rows" ORDER BY "id" LIMIT ?', [10]);
  const dupQuery = async (sql, params = []) => {
    const out = await sqliteQuery(db)(sql, params);
    if (sql.includes('c1_rehearsal_rows')) return [...out, {...out[0]}];
    return out;
  };
  const reader = createD1ProjectionDigest({query: dupQuery});
  await assert.rejects(() => reader.projectionDigest(MAPPING, ALLOWED), e => e.code === 'delta_duplicate_primary_key');
});

test('Q12(a): scope is fail-closed (unknown table, bad identifier, no allowlist)', async () => {
  const {right} = twoDbs();
  const reader = createD1ProjectionDigest({query: sqliteQuery(right)});
  await assert.rejects(() => reader.projectionDigest({nope: {pk: ['id'], columns: ['v']}}, ALLOWED), e => e.code === 'delta_table_not_allowed');
  await assert.rejects(() => reader.projectionDigest({'Bad-Name': {pk: ['id'], columns: ['v']}}, ['Bad-Name']), e => e.code === 'delta_table_not_allowed');
  await assert.rejects(() => reader.projectionDigest(MAPPING, []), e => e.code === 'delta_scope_required');
  await assert.rejects(() => reader.projectionDigest(MAPPING, null), e => e.code === 'delta_scope_required');
});

test('Q12(a): non-array transport result fails closed', async () => {
  const reader = createD1ProjectionDigest({query: async () => null});
  await assert.rejects(() => reader.projectionDigest(MAPPING, ALLOWED), e => e.code === 'delta_d1_invalid_result');
});

test('Q12(a): empty tables digest identically', async () => {
  const left = new DB(':memory:');
  const right = new DB(':memory:');
  for (const db of [left, right]) {
    db.exec(`CREATE TABLE c1_rehearsal_rows (id TEXT PRIMARY KEY, value TEXT, n INTEGER);
      CREATE TABLE c1_rehearsal_multi (a TEXT NOT NULL, b INTEGER NOT NULL, v TEXT, PRIMARY KEY (a, b));`);
  }
  const local = (await createD1ProjectionDigest({query: sqliteQuery(left)}).projectionDigest(MAPPING, ALLOWED)).digest;
  const reader = createD1ProjectionDigest({query: sqliteQuery(right)});
  const {digest} = await reader.projectionDigest(MAPPING, ALLOWED);
  assert.equal(digest, local);
});

test('Q12(a): ruled parameters are the pinned values', () => {
  assert.deepEqual(
    {rows: Q12_DIGEST_PARAMETERS.PAGE_ROWS, bytes: Q12_DIGEST_PARAMETERS.PAGE_BYTES,
     batchMs: Q12_DIGEST_PARAMETERS.SINGLE_BATCH_BUDGET_MS, maxOps: Q12_DIGEST_PARAMETERS.MAX_OPS_PER_INVOCATION},
    {rows: 1000, bytes: 8 * 1024 * 1024, batchMs: 5000, maxOps: 385},
  );
});
