// D1 REST write transport (route A, production).
//
// Speaks the D1 HTTP API directly (`POST /client/v4/accounts/{account}/
// d1/database/{db}/query`) from the BWH one-shot cutover runner. This is
// the production write transport that closes the runner's transport gate
// (route A; A1+A2 verified 2026-12-06): read replication is disabled on
// the target D1, so every REST call goes to the primary and the adapter's
// three properties (batch atomic, cross-call read-your-writes, sequential
// consistency) hold without a session.
//
// Endpoint shape (proven by the E9 drill on a real D1, NOT re-proven
// here): the endpoint takes a single `{sql, params}` object — an ARRAY
// body is rejected (http 400 "Invalid input: Expected object, received
// array") and `params` with multiple statements is rejected (http 400
// code 7400). A batch is therefore sent as ONE multi-statement SQL
// string with the caller's bind params inlined as literals at this
// boundary (see `inlineParams`). The values inlined here are exactly the
// delta adapter's value domain (null / string / safe integer — the same
// gate as `value()` in the delta adapter); anything else fails closed
// before sending. Atomicity of the multi-statement string form is the
// D-8 T4 proof (the trigger-form RAISE rolled back the whole batch) and
// was re-proven on a real D1 by the E9 drill guard test.
//
// This module never imports the drill fixture
// (`c1-d1-rest-transport.mjs`): the inlining and the call shape below are
// re-implemented here as production code against the endpoint contract.
// It also imports nothing from the repository (no `node:` imports at all:
// `fetch`, `Buffer` and `AbortSignal` are globals): the SELECT-only guard
// on `query()` is an inline duplicate of the production read client's
// `assertSelectOnly` (same predicate shape; the read client remains the
// reference implementation), kept local so this module stays a leaf.
//
// Failure semantics (fail closed, no retries anywhere in this module):
//   - Missing/empty token, account, or database at construction: throws
//     `d1_write_invalid_config` with a fixed message. The token env var
//     NAME is never interpolated into any message (CodeQL lesson, #984:
//     a log line carrying a token-env-derived value trips
//     `js/clear-text-logging`); this module takes the token value only
//     and never learns the env var name.
//   - HTTP 429: throws `d1_write_rate_limited` (httpStatus 429). No
//     retry, no token switch: the caller resumes via the checkpoint
//     after the window, or not at all.
//   - Call wall clock over 30 s (the D1 single-query budget, A2): throws
//     `d1_write_timeout`. The batch may have landed server-side: the
//     outcome is unknown and only a resume that re-reads the checkpoint
//     may decide what landed. Never retried here.
//   - Any other HTTP / network failure: throws `d1_write_http_error` /
//     `d1_write_network_error`. The D1 server error text is carried in
//     the thrown message (truncated) because the delta adapter maps a
//     trigger abort by matching `delta_target_not_frozen` in the message;
//     the token is never in a response and never appears in any message.
//   - Result over 50 MB: throws `d1_write_result_too_large` before
//     parsing (measured on raw response bytes).
//   - A batch whose per-statement results do not match the statement
//     count, or any statement with success !== true: throws
//     `d1_write_invalid_result` / `d1_write_statement_error`.
//
// The error codes above are new (O-5 table still draft); they are
// proposed here for review, like the runner's CUTOVER_CODES. The
// `delta_*` codes are the adapter's and are never produced here.

const D1_API_BASE = 'https://api.cloudflare.com/client/v4';

// D1 REST limits for this transport (A2, verified 2026-12-06 against the
// official limits pages): Client API per token 1200/5 minutes, per IP
// 200/second; single batch call 30 s; single result 50 MB. The per-token
// rate limit is enforced server-side (HTTP 429); this module does not
// count calls and does not queue — a 429 stops the run.
export const D1_WRITE_LIMITS = Object.freeze({
  callTimeoutMs: 30_000,
  maxResultBytes: 50_000_000,
});

function writeError(code, message) {
  const error = new Error(`D1 REST write transport: ${message}`);
  error.code = code;
  return error;
}

function serverErrorText(data) {
  if (!data) return '';
  const errs = Array.isArray(data.errors) ? data.errors : [];
  return errs
    .map(e => (e && e.message ? String(e.message) : ''))
    .filter(Boolean)
    .join('; ')
    .slice(0, 500);
}

// Statements a batch must never carry: transaction control would break
// the single-request atomicity, and PRAGMA must not ride along with a
// write batch.
const FORBIDDEN_IN_BATCH = /\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA)\b/i;

// Statements the session `query()` will never send. Mirrors the
// production read client's `assertSelectOnly` (same predicate shape:
// leading comments stripped, SELECT/WITH start, no DML/DDL keyword
// anywhere). The delta adapter only ever sends SELECTs through `query()`;
// the receipt adapter's writes go through `queryRaw()`, which has no
// such guard.
const FORBIDDEN_STATEMENT_KEYWORDS =
  /\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|REPLACE|VACUUM|ATTACH|DETACH|PRAGMA)\b/i;
const PRAGMA_FOREIGN_KEYS_OFF = /PRAGMA\s+foreign_keys\s*=\s*OFF/i;

function assertSelectOnly(sql) {
  if (typeof sql !== 'string' || !sql.trim()) {
    throw writeError('d1_write_invalid_sql', 'SQL statement is required');
  }
  if (PRAGMA_FOREIGN_KEYS_OFF.test(sql)) {
    throw writeError(
      'd1_write_forbidden_statement',
      'PRAGMA foreign_keys = OFF is never sent by the D1 write transport',
    );
  }
  const stripped = sql
    .replace(/--[^\n]*\n/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim()
    .replace(/^\(+/, '');
  if (!/^SELECT\b/i.test(stripped) && !/^WITH\b/i.test(stripped)) {
    throw writeError(
      'd1_write_forbidden_statement',
      'the session query() only sends SELECT statements',
    );
  }
  if (FORBIDDEN_STATEMENT_KEYWORDS.test(stripped)) {
    throw writeError(
      'd1_write_forbidden_statement',
      'the session query() refuses DDL/DML statements',
    );
  }
  return true;
}

// SQLite literal for a bind value. Only the delta adapter's value domain
// is accepted (null / string / safe integer — the same gate as `value()`
// in the adapter and in `c1-final-delta-local.mjs`). Strings are
// quote-doubled; a NUL byte cannot appear in a SQL literal and fails
// closed.
export function sqlLiteral(value) {
  if (value === null) return 'NULL';
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string') {
    if (value.includes('\0')) throw writeError('d1_write_invalid_param', 'string value contains NUL');
    return `'${value.replaceAll("'", "''")}'`;
  }
  throw writeError('d1_write_invalid_param', 'batch params must be null, string, or safe integer');
}

// Substitute `?` placeholders with literals, tracking single-quote state
// so a `?` inside a quoted literal is never mistaken for a placeholder.
// The count must match exactly, or the call fails closed before sending.
export function inlineParams(sql, params) {
  if (!Array.isArray(params)) throw writeError('d1_write_invalid_params', 'params must be an array');
  let out = '';
  let index = 0;
  let inQuote = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'") {
      if (inQuote && sql[i + 1] === "'") { out += "''"; i += 1; continue; }
      inQuote = !inQuote;
      out += ch;
      continue;
    }
    if (ch === '?' && !inQuote) {
      if (index >= params.length) throw writeError('d1_write_invalid_params', 'fewer params than placeholders');
      out += sqlLiteral(params[index]);
      index += 1;
      continue;
    }
    out += ch;
  }
  if (inQuote) throw writeError('d1_write_invalid_sql', 'unterminated string literal in batch SQL');
  if (index !== params.length) throw writeError('d1_write_invalid_params', 'more params than placeholders');
  return out;
}

export function createD1RestWriteTransport({accountId, databaseId, token, fetchImpl = fetch} = {}) {
  if (typeof accountId !== 'string' || !accountId.trim()) {
    throw writeError('d1_write_invalid_config', 'accountId is required');
  }
  if (typeof databaseId !== 'string' || !databaseId.trim()) {
    throw writeError('d1_write_invalid_config', 'databaseId is required');
  }
  if (typeof token !== 'string' || !token.trim()) {
    throw writeError('d1_write_invalid_config', 'token is required');
  }
  if (typeof fetchImpl !== 'function') {
    throw writeError('d1_write_invalid_config', 'fetchImpl is required');
  }
  const endpoint = `${D1_API_BASE}/accounts/${accountId}/d1/database/${databaseId}/query`;

  // One POST. No retries: a failed call has unknown commit state and only
  // a resume that re-reads the checkpoint may decide what landed.
  async function post(body) {
    let res;
    try {
      res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          // The token value is sent only here, over HTTPS, to the D1
          // endpoint. It is never logged or copied into any error.
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(D1_WRITE_LIMITS.callTimeoutMs),
      });
    } catch (error) {
      if (error?.name === 'TimeoutError') {
        throw writeError(
          'd1_write_timeout',
          'D1 call timed out after 30 s; the batch may have landed, only a checkpoint resume may decide',
        );
      }
      // Never include the token or the request body in the message.
      throw writeError('d1_write_network_error', 'D1 call network failure');
    }
    let buf;
    try {
      buf = await res.arrayBuffer();
    } catch {
      throw writeError('d1_write_network_error', 'D1 response body could not be read');
    }
    if (buf.byteLength > D1_WRITE_LIMITS.maxResultBytes) {
      throw writeError('d1_write_result_too_large', 'D1 result exceeds 50 MB');
    }
    let data;
    try {
      data = JSON.parse(Buffer.from(buf).toString('utf8'));
    } catch {
      throw writeError('d1_write_invalid_result', 'D1 response is not valid JSON');
    }
    if (res.status === 429) {
      // Fixed message only: no server text, no header values. No retry,
      // no token switch — the caller resumes via the checkpoint after the
      // window, or not at all.
      const error = writeError(
        'd1_write_rate_limited',
        'D1 write rate limited (HTTP 429); resume via checkpoint after the window',
      );
      error.httpStatus = 429;
      throw error;
    }
    if (!res.ok || !data || data.success !== true) {
      const error = writeError(
        'd1_write_http_error',
        `D1 call failed http=${res.status}: ${serverErrorText(data)}`,
      );
      error.httpStatus = res.status;
      throw error;
    }
    if (!Array.isArray(data.result) || data.result.length === 0) {
      throw writeError('d1_write_invalid_result', 'D1 response has no result array');
    }
    return data.result;
  }

  // Delta-adapter session `query`: one SELECT, rows only.
  async function query(sql, params = []) {
    assertSelectOnly(sql);
    if (!Array.isArray(params)) throw writeError('d1_write_invalid_params', 'params must be an array');
    const [first] = await post({sql, params});
    if (!first || first.success !== true) {
      throw writeError('d1_write_invalid_result', 'D1 query returned no successful result');
    }
    return Array.isArray(first.results) ? first.results : [];
  }

  // Receipt-adapter transport: the raw `[{success, meta, results}]`
  // array, exactly the `query`/`queryReturn` contract of
  // `createD1SignedReceiptAdapter`. No statement restriction here: the
  // receipt adapter sends its INSERT through this same function.
  async function queryRaw(sql, params = []) {
    if (typeof sql !== 'string' || !sql.trim()) {
      throw writeError('d1_write_invalid_sql', 'SQL statement is required');
    }
    if (!Array.isArray(params)) throw writeError('d1_write_invalid_params', 'params must be an array');
    return post({sql, params});
  }

  // Delta-adapter session `batch`: one multi-statement request, one
  // result per statement, in order. The single request is what makes
  // the batch atomic (D-8 T4): the trigger-form RAISE aborts the whole
  // request server-side, and this function never splits it into
  // per-statement calls.
  async function batch(statements) {
    if (!Array.isArray(statements) || statements.length === 0) {
      throw writeError('d1_write_invalid_batch', 'batch needs at least one statement');
    }
    const parts = [];
    for (const [index, statement] of statements.entries()) {
      if (!statement || typeof statement.sql !== 'string' || !statement.sql.trim()) {
        throw writeError('d1_write_invalid_sql', `batch statement ${index} has no SQL`);
      }
      if (!Array.isArray(statement.params)) {
        throw writeError('d1_write_invalid_params', `batch statement ${index} params must be an array`);
      }
      if (FORBIDDEN_IN_BATCH.test(statement.sql)) {
        throw writeError(
          'd1_write_forbidden_statement',
          `batch statement ${index} uses transaction control or PRAGMA`,
        );
      }
      parts.push(inlineParams(statement.sql, statement.params));
    }
    // One multi-statement string, no params key: the endpoint rejects
    // both array bodies and params with multiple statements.
    const results = await post({sql: parts.join(';\n')});
    if (results.length !== statements.length) {
      throw writeError(
        'd1_write_invalid_result',
        'D1 batch result count does not match the statement count',
      );
    }
    return results.map((entry, index) => {
      if (!entry || entry.success !== true) {
        // D1 returns the failing statement's error either as a string or
        // as {message}; either way it is carried in the thrown message so
        // a trigger abort is visible to the caller.
        const entryText = typeof entry?.error === 'string'
          ? entry.error
          : (typeof entry?.error?.message === 'string' ? entry.error.message : '');
        const error = writeError(
          'd1_write_statement_error',
          `batch statement ${index} failed: ${(entryText || 'unknown error').slice(0, 500)}`,
        );
        error.statementIndex = index;
        throw error;
      }
      return {changes: entry.meta?.changes ?? null, durationMs: entry.meta?.duration ?? null};
    });
  }

  return Object.freeze({
    kind: 'd1-rest-write-transport',
    accountId,
    databaseId,
    query,
    queryRaw,
    batch,
  });
}
