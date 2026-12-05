// Q12(a) drill harness: D1 REST transport over a fake fetch. The token
// must never appear in any error, log, or receipt produced here.
//
// The /query endpoint takes a single {sql, params} object: array bodies
// are rejected (400 "Expected object, received array") and params with
// multiple statements are rejected (400 code 7400) — both proven against
// the live endpoint 2026-12-05. A batch is therefore one multi-statement
// string with params inlined as literals at the transport boundary.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createD1RestTransport, inlineParams, sqlLiteral} from '../services/platform/c1/c1-d1-rest-transport.mjs';

const TOKEN = 'test-token-value-that-must-never-leak';

function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({url, options});
    return handler(JSON.parse(options.body));
  };
  return {fetchImpl, calls};
}

test('REST transport: query returns rows; batch sends one multi-statement string with literals inlined', async () => {
  const {fetchImpl, calls} = fakeFetch(body => {
    assert.equal(Array.isArray(body), false, 'body must be an object, never an array');
    if (typeof body.sql === 'string' && body.sql.includes(';')) {
      const count = body.sql.split(';').length;
      return {ok: true, json: async () => ({success: true, result: Array.from({length: count}, () => ({success: true, meta: {changes: 1, duration: 2}, results: []}))})};
    }
    return {ok: true, json: async () => ({success: true, result: [{success: true, meta: {duration: 1}, results: [{id: 'a'}]}]})};
  });
  const transport = createD1RestTransport({accountId: 'acct', databaseId: 'db', token: TOKEN, fetchImpl});
  const rows = await transport.query('SELECT "id" FROM "t"', []);
  assert.deepEqual(rows, [{id: 'a'}]);
  const changes = await transport.batch([
    {sql: 'UPDATE "t" SET "v"=? WHERE "id"=?', params: ["o'clock", 'a']},
    {sql: 'UPDATE "c" SET "s"=? WHERE "id"=1', params: [2]},
  ]);
  assert.deepEqual(changes, [{changes: 1, durationMs: 2}, {changes: 1, durationMs: 2}]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://api.cloudflare.com/client/v4/accounts/acct/d1/database/db/query');
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${TOKEN}`);
  const batchBody = JSON.parse(calls[1].options.body);
  assert.equal('params' in batchBody, false, 'multi-statement batch must not carry a params key');
  assert.equal(batchBody.sql, `UPDATE "t" SET "v"='o''clock' WHERE "id"='a';\nUPDATE "c" SET "s"=2 WHERE "id"=1`);
});

test('REST transport: literal inlining is exact and fails closed', () => {
  assert.equal(sqlLiteral(null), 'NULL');
  assert.equal(sqlLiteral(0), '0');
  assert.equal(sqlLiteral(-7), '-7');
  assert.equal(sqlLiteral(9007199254740991), '9007199254740991');
  assert.equal(sqlLiteral("plain"), "'plain'");
  assert.equal(sqlLiteral("o'clock"), "'o''clock'");
  assert.equal(sqlLiteral('中文🎉'), "'中文🎉'");
  assert.equal(sqlLiteral("line\nbreak"), "'line\nbreak'");
  assert.throws(() => sqlLiteral("nul\0byte"), e => e.code === 'd1_rest_invalid_param');
  assert.throws(() => sqlLiteral(1.5), e => e.code === 'd1_rest_invalid_param');
  assert.throws(() => sqlLiteral(true), e => e.code === 'd1_rest_invalid_param');
  assert.throws(() => sqlLiteral({}), e => e.code === 'd1_rest_invalid_param');
  assert.equal(inlineParams('SELECT ? AS a, ? AS b', [1, 'x']), "SELECT 1 AS a, 'x' AS b");
  assert.equal(inlineParams("SELECT '?' AS q, ? AS v", [9]), "SELECT '?' AS q, 9 AS v");
  assert.equal(inlineParams("SELECT 'it''s ?' AS q, ? AS v", [9]), "SELECT 'it''s ?' AS q, 9 AS v");
  assert.throws(() => inlineParams('SELECT ?', []), e => e.code === 'd1_rest_invalid_params');
  assert.throws(() => inlineParams('SELECT 1', [1]), e => e.code === 'd1_rest_invalid_params');
  assert.throws(() => inlineParams("SELECT 'unterminated", []), e => e.code === 'd1_rest_invalid_sql');
});

test('REST transport: server failure carries status, never the token', async () => {
  const {fetchImpl} = fakeFetch(() => ({
    ok: false, status: 400,
    json: async () => ({success: false, errors: [{message: 'SQLITE_ERROR: no such table'}]}),
  }));
  const transport = createD1RestTransport({accountId: 'acct', databaseId: 'db', token: TOKEN, fetchImpl});
  await assert.rejects(() => transport.batch([{sql: 'UPDATE "t" SET "v"=1', params: []}]),
    e => e.code === 'd1_rest_http_error' && e.httpStatus === 400 && !e.message.includes(TOKEN));
});

test('REST transport: a failing statement in the batch throws with its index', async () => {
  const {fetchImpl} = fakeFetch(() => ({
    ok: true,
    json: async () => ({success: true, result: [
      {success: true, meta: {changes: 1, duration: 1}, results: []},
      {success: false, error: 'SQLITE_CONSTRAINT_TRIGGER', meta: {changes: 0, duration: 1}, results: []},
    ]}),
  }));
  const transport = createD1RestTransport({accountId: 'acct', databaseId: 'db', token: TOKEN, fetchImpl});
  await assert.rejects(() => transport.batch([
    {sql: 'UPDATE "t" SET "v"=1', params: []},
    {sql: 'UPDATE "g" SET "x"=1', params: []},
  ]), e => e.code === 'd1_rest_statement_error' && e.statementIndex === 1 && !e.message.includes(TOKEN));
});

test('REST transport: transaction control and empty batches are refused before any call', async () => {
  let called = 0;
  const fetchImpl = async () => { called += 1; return {ok: true, json: async () => ({success: true, result: []})}; };
  const transport = createD1RestTransport({accountId: 'acct', databaseId: 'db', token: TOKEN, fetchImpl});
  await assert.rejects(() => transport.batch([{sql: 'BEGIN', params: []}]), e => e.code === 'd1_rest_forbidden_statement');
  await assert.rejects(() => transport.batch([]), e => e.code === 'd1_rest_invalid_batch');
  await assert.rejects(() => transport.query('', []), e => e.code === 'd1_rest_invalid_sql');
  assert.equal(called, 0);
});

test('REST transport: missing config fails closed', () => {
  assert.throws(() => createD1RestTransport({accountId: '', databaseId: 'db', token: TOKEN}), e => e.code === 'd1_rest_invalid_config');
  assert.throws(() => createD1RestTransport({accountId: 'a', databaseId: 'db', token: ' '}), e => e.code === 'd1_rest_invalid_config');
});
