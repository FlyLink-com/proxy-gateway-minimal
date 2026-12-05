// Q12(a) drill harness: D1 REST transport over a fake fetch. The token
// must never appear in any error, log, or receipt produced here.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createD1RestTransport} from '../services/platform/c1/c1-d1-rest-transport.mjs';

const TOKEN = 'test-token-value-that-must-never-leak';

function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({url, options});
    return handler(JSON.parse(options.body));
  };
  return {fetchImpl, calls};
}

test('REST transport: query returns rows; batch returns per-statement changes', async () => {
  const {fetchImpl, calls} = fakeFetch(body => ({
    ok: true,
    json: async () => Array.isArray(body)
      ? {success: true, result: body.map(() => ({success: true, meta: {changes: 1, duration: 2}, results: []}))}
      : {success: true, result: [{success: true, meta: {duration: 1}, results: [{id: 'a'}]}]},
  }));
  const transport = createD1RestTransport({accountId: 'acct', databaseId: 'db', token: TOKEN, fetchImpl});
  const rows = await transport.query('SELECT "id" FROM "t"', []);
  assert.deepEqual(rows, [{id: 'a'}]);
  const changes = await transport.batch([
    {sql: 'UPDATE "t" SET "v"=? WHERE "id"=?', params: ['x', 'a']},
    {sql: 'UPDATE "c" SET "s"=? WHERE "id"=1', params: [2]},
  ]);
  assert.deepEqual(changes, [{changes: 1, durationMs: 2}, {changes: 1, durationMs: 2}]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://api.cloudflare.com/client/v4/accounts/acct/d1/database/db/query');
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${TOKEN}`);
});

test('REST transport: server failure carries status and statement index, never the token', async () => {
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
