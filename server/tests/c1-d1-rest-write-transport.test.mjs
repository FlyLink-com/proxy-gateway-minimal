// Unit tests for the D1 REST write transport (route A).
//
// These tests run against a recording fake `fetchImpl` — they never call
// a real D1 and never use a real token. They prove the transport's
// contract: endpoint shape, value-domain inlining, the two limits
// (30 s wall clock, 50 MB result), the 429 fail-closed rule, and that
// trigger text propagates so the delta adapter can map it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createD1RestWriteTransport,
  D1_WRITE_LIMITS,
  inlineParams,
  sqlLiteral,
} from '../services/platform/c1/c1-d1-rest-write-transport.mjs';

const ENDPOINT =
  'https://api.cloudflare.com/client/v4/accounts/acct-1/d1/database/db-1/query';

// A recording fake fetch. `handler` returns either a body object (200,
// success true) or a full response shape {status, ok, body}. The fake
// records every call so the tests can assert the request shape and count.
function makeFake(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({url, init, body: JSON.parse(init.body)});
    const out = await handler(calls.length, JSON.parse(init.body));
    const status = out?.status ?? 200;
    const ok = out?.ok ?? (status >= 200 && status < 300);
    const data = out?.body ?? out;
    const buf = Buffer.from(JSON.stringify(data), 'utf8');
    return {
      ok,
      status,
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    };
  };
  return {fetchImpl, calls};
}

function okResult(results, meta = {}) {
  return {success: true, result: [{success: true, meta: {changes: 0, duration: 1, ...meta}, results}]};
}

function transport(fetchImpl) {
  return createD1RestWriteTransport({accountId: 'acct-1', databaseId: 'db-1', token: 'test-token', fetchImpl});
}

// W-1: query returns the rows of the single result, with the single
// {sql, params} object body and the Bearer header.
test('W-1 query posts one {sql, params} object and returns rows', async () => {
  const {fetchImpl, calls} = makeFake(() => okResult([{id: 'a', n: 1}]));
  const t = transport(fetchImpl);
  const rows = await t.query('SELECT id, n FROM t WHERE id = ?', ['a']);
  assert.deepEqual(rows, [{id: 'a', n: 1}]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, ENDPOINT);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer test-token');
  assert.deepEqual(calls[0].body, {sql: 'SELECT id, n FROM t WHERE id = ?', params: ['a']});
});

// W-2: queryRaw returns the raw result array (the receipt-adapter shape).
test('W-2 queryRaw returns the raw [{success, meta, results}] array', async () => {
  const {fetchImpl, calls} = makeFake(() =>
    okResult([{id: 'a'}], {changes: 0}));
  const t = transport(fetchImpl);
  const result = await t.queryRaw('INSERT INTO t (id) VALUES (?)', ['a']);
  assert.equal(result.length, 1);
  assert.equal(result[0].success, true);
  assert.deepEqual(calls[0].body, {sql: 'INSERT INTO t (id) VALUES (?)', params: ['a']});
});

// W-3: batch joins the statements into one multi-statement string with
// params inlined as literals, and returns per-statement changes.
test('W-3 batch sends one multi-statement string and returns per-statement changes', async () => {
  const {fetchImpl, calls} = makeFake(() => ({
    success: true,
    result: [
      {success: true, meta: {changes: 0, duration: 2}, results: []},
      {success: true, meta: {changes: 1, duration: 3}, results: []},
      {success: true, meta: {changes: 1, duration: 1}, results: []},
    ],
  }));
  const t = transport(fetchImpl);
  const out = await t.batch([
    {sql: 'UPDATE g SET x = ? WHERE id = ?', params: [1, 1]},
    {sql: 'UPDATE t SET v = ? WHERE id = ?', params: ["o'brien", 'a']},
    {sql: 'UPDATE p SET s = ? WHERE id = ?', params: [7, 1]},
  ]);
  assert.deepEqual(out, [
    {changes: 0, durationMs: 2},
    {changes: 1, durationMs: 3},
    {changes: 1, durationMs: 1},
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.sql, "UPDATE g SET x = 1 WHERE id = 1;\nUPDATE t SET v = 'o''brien' WHERE id = 'a';\nUPDATE p SET s = 7 WHERE id = 1");
  assert.equal('params' in calls[0].body, false);
});

// W-4: inlining — quote-doubling, NULL, safe integers, a `?` inside a
// literal is not a placeholder, and the count must match.
test('W-4 inlineParams handles literals, NULL, integers, and count mismatches', () => {
  assert.equal(inlineParams("SELECT ? AS a, '?' AS b, ? AS c", [null, 42]), "SELECT NULL AS a, '?' AS b, 42 AS c");
  assert.equal(inlineParams('SELECT ?', ["o'brien"]), "SELECT 'o''brien'");
  assert.equal(sqlLiteral(null), 'NULL');
  assert.equal(sqlLiteral(9007199254740991), '9007199254740991');
  assert.throws(() => inlineParams('SELECT ?', []), e => e.code === 'd1_write_invalid_params');
  assert.throws(() => inlineParams('SELECT 1', ['x']), e => e.code === 'd1_write_invalid_params');
  assert.throws(() => inlineParams('SELECT ?', ['a\0b']), e => e.code === 'd1_write_invalid_param');
  assert.throws(() => inlineParams('SELECT ?', [1.5]), e => e.code === 'd1_write_invalid_param');
  assert.throws(() => inlineParams('SELECT ?', [{}]), e => e.code === 'd1_write_invalid_param');
});

// W-5: the batch guard refuses transaction control and PRAGMA, and
// rejects an empty batch.
test('W-5 batch refuses transaction control, PRAGMA, and empty batches', async () => {
  const {fetchImpl, calls} = makeFake(() => okResult([]));
  const t = transport(fetchImpl);
  await assert.rejects(t.batch([{sql: 'BEGIN', params: []}]), e => e.code === 'd1_write_forbidden_statement');
  await assert.rejects(t.batch([{sql: 'COMMIT', params: []}]), e => e.code === 'd1_write_forbidden_statement');
  await assert.rejects(t.batch([{sql: 'PRAGMA foreign_keys = ON', params: []}]), e => e.code === 'd1_write_forbidden_statement');
  await assert.rejects(t.batch([]), e => e.code === 'd1_write_invalid_batch');
  assert.equal(calls.length, 0);
});

// W-6: query is SELECT-only; a write through it is refused before any
// fetch happens.
test('W-6 query refuses INSERT/UPDATE/DROP and PRAGMA foreign_keys = OFF', async () => {
  const {fetchImpl, calls} = makeFake(() => okResult([]));
  const t = transport(fetchImpl);
  await assert.rejects(t.query('INSERT INTO t (id) VALUES (?)', ['a']), e => e.code === 'd1_write_forbidden_statement');
  await assert.rejects(t.query('DELETE FROM t', []), e => e.code === 'd1_write_forbidden_statement');
  await assert.rejects(t.query('PRAGMA foreign_keys = OFF', []), e => e.code === 'd1_write_forbidden_statement');
  assert.equal(calls.length, 0);
});

// W-7: missing token/account/database at construction throws a fixed
// code; the token env var name is never part of any message.
test('W-7 construction refuses a missing token without naming any env var', () => {
  assert.throws(() => createD1RestWriteTransport({accountId: 'a', databaseId: 'd', token: ''}),
    e => e.code === 'd1_write_invalid_config' && !/CLOUDFLARE|env/i.test(e.message));
  assert.throws(() => createD1RestWriteTransport({accountId: '', databaseId: 'd', token: 't'}),
    e => e.code === 'd1_write_invalid_config');
  assert.throws(() => createD1RestWriteTransport({accountId: 'a', databaseId: '  ', token: 't'}),
    e => e.code === 'd1_write_invalid_config');
});

// W-8: HTTP 429 throws `d1_write_rate_limited` with httpStatus 429 and
// is issued exactly once — no retry, no second call.
test('W-8 HTTP 429 stops the run with one call and no retry', async () => {
  const {fetchImpl, calls} = makeFake(() => ({status: 429, ok: false, body: {success: false, errors: [{message: 'Rate limit exceeded'}]}}));
  const t = transport(fetchImpl);
  await assert.rejects(t.query('SELECT 1', []), e => e.code === 'd1_write_rate_limited' && e.httpStatus === 429);
  assert.equal(calls.length, 1);
});

// W-9: the trigger text propagates in the thrown message, top-level
// (whole batch rejected) and per-statement (one statement failed).
test('W-9 trigger text propagates in the thrown message', async () => {
  const trigger = 'delta_target_not_frozen';
  const top = makeFake(() => ({status: 400, ok: false, body: {success: false, errors: [{message: trigger}]}}));
  const t1 = transport(top.fetchImpl);
  await assert.rejects(t1.batch([{sql: 'UPDATE t SET v = ? WHERE id = ?', params: ['x', 'a']}]),
    e => e.code === 'd1_write_http_error' && e.message.includes(trigger));
  const per = makeFake(() => ({
    success: true,
    result: [
      {success: true, meta: {changes: 0, duration: 1}, results: []},
      {success: false, meta: {changes: 0, duration: 1}, results: [], error: trigger},
    ],
  }));
  const t2 = transport(per.fetchImpl);
  await assert.rejects(t2.batch([
    {sql: 'UPDATE g SET x = ? WHERE id = ?', params: [1, 1]},
    {sql: 'UPDATE t SET v = ? WHERE id = ?', params: ['x', 'a']},
  ]), e => e.code === 'd1_write_statement_error' && e.message.includes(trigger) && e.statementIndex === 1);
});

// W-10: a result over 50 MB is refused before parsing (the fake returns
// a body whose raw bytes exceed the cap).
test('W-10 a result over 50 MB is refused before parsing', async () => {
  const huge = 'x'.repeat(D1_WRITE_LIMITS.maxResultBytes + 1);
  const {fetchImpl, calls} = makeFake(() => ({success: true, result: [{success: true, meta: {changes: 0}, results: [{blob: huge}]}]}));
  const t = transport(fetchImpl);
  await assert.rejects(t.query('SELECT * FROM t', []), e => e.code === 'd1_write_result_too_large');
  assert.equal(calls.length, 1);
});

// W-11: the 30 s single-call wall clock is the exported constant and a
// TimeoutError from fetch surfaces as `d1_write_timeout`.
test('W-11 the 30 s call budget is pinned and a TimeoutError becomes d1_write_timeout', async () => {
  assert.equal(D1_WRITE_LIMITS.callTimeoutMs, 30_000);
  const fetchImpl = async () => {
    const error = new Error('The operation timed out.');
    error.name = 'TimeoutError';
    throw error;
  };
  const t = transport(fetchImpl);
  await assert.rejects(t.query('SELECT 1', []), e => e.code === 'd1_write_timeout');
});

// W-12: the transport is stateless after a 429 — a fresh call works, and
// the failed call did not mutate anything locally.
test('W-12 the transport is stateless after a 429: the next call works', async () => {
  let n = 0;
  const {fetchImpl, calls} = makeFake(() => {
    n += 1;
    if (n === 1) return {status: 429, ok: false, body: {success: false, errors: [{message: 'Rate limit exceeded'}]}};
    return okResult([{id: 'a'}]);
  });
  const t = transport(fetchImpl);
  await assert.rejects(t.query('SELECT 1', []), e => e.code === 'd1_write_rate_limited');
  const rows = await t.query('SELECT id FROM t WHERE id = ?', ['a']);
  assert.deepEqual(rows, [{id: 'a'}]);
  assert.equal(calls.length, 2);
});

// W-13: a network failure throws once and is not retried; the thrown
// message carries no token and no request body.
test('W-13 a network failure throws once with no token and no body in the message', async () => {
  const fetchImpl = async () => { throw new Error('socket hang up'); };
  const t = transport(fetchImpl);
  let calls = 0;
  const counting = createD1RestWriteTransport({
    accountId: 'acct-1', databaseId: 'db-1', token: 'test-token',
    fetchImpl: async (...args) => { calls += 1; return fetchImpl(...args); },
  });
  await assert.rejects(counting.query('SELECT 1', []),
    e => e.code === 'd1_write_network_error' && !e.message.includes('test-token') && !e.message.includes('SELECT'));
  assert.equal(calls, 1);
});
