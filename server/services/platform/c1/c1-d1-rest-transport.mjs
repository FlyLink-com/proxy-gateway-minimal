// D1 REST transport for the Q12(a) drill harness.
//
// Speaks the D1 HTTP API directly (`POST /client/v4/accounts/{account}/
// d1/database/{db}/query`). The endpoint takes a single `{sql, params}`
// object — nothing else:
//
// - An ARRAY body is rejected: http 400 "Invalid input: Expected object,
//   received array" (proven 2026-12-05, 5/5 attempts).
// - `params` with multiple statements is rejected: http 400 code 7400
//   "params with multiple statements is not supported" (proven 2026-12-05).
//
// So a batch is sent as ONE multi-statement SQL string, with the caller's
// bind params inlined as literals at this transport boundary (see
// `inlineParams`). The values inlined here are the drill's own synthetic
// fixture values; the applier above this transport still builds
// `{sql, params}` pairs, and the production Worker path keeps real bind
// params (E9 D-2 A) — inlining exists only in this drill harness.
// Atomicity of the multi-statement string form is the D-8 T4 proof:
// wrangler sends the same string form, and the trigger-form RAISE rolled
// back the whole batch there.
//
// Token hygiene: the token is held only in the caller's memory and sent
// only in the Authorization header of these HTTPS calls. It is never
// written to any log, receipt, or error message; error messages carry the
// HTTP status and the server's error text only. No retries on `batch`:
// a failed batch call has unknown commit state (E9 v2 §6.1 M-2), and only
// a resume that re-reads checkpoint + projection may decide what landed.
// `query` does not retry either; the caller wires reads through the D1
// read client when retries are wanted.
const D1_API_BASE = 'https://api.cloudflare.com/client/v4';

function restError(code, message) {
  const error = new Error(`D1 REST transport: ${message}`);
  error.code = code;
  return error;
}

function serverErrorText(data) {
  if (!data) return '';
  const errs = Array.isArray(data.errors) ? data.errors : [];
  return errs.map(e => (e && e.message ? String(e.message) : '')).filter(Boolean).join('; ').slice(0, 500);
}

const FORBIDDEN_IN_BATCH = /\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA)\b/i;

// SQLite literal for a bind value. Only the value domain the drill uses
// is accepted (null / string / safe integer — the same gate as
// `value()` in c1-final-delta-local.mjs). Strings are quote-doubled;
// a NUL byte cannot appear in a SQL literal and fails closed.
export function sqlLiteral(value) {
  if (value === null) return 'NULL';
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string') {
    if (value.includes('\0')) throw restError('d1_rest_invalid_param', 'string value contains NUL');
    return `'${value.replaceAll("'", "''")}'`;
  }
  throw restError('d1_rest_invalid_param', 'batch params must be null, string, or safe integer');
}

// Substitute `?` placeholders with literals, tracking single-quote state
// so a `?` inside a quoted literal is never mistaken for a placeholder.
// The count must match exactly, or the call fails closed before sending.
export function inlineParams(sql, params) {
  if (!Array.isArray(params)) throw restError('d1_rest_invalid_params', 'params must be an array');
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
      if (index >= params.length) throw restError('d1_rest_invalid_params', 'fewer params than placeholders');
      out += sqlLiteral(params[index]);
      index += 1;
      continue;
    }
    out += ch;
  }
  if (inQuote) throw restError('d1_rest_invalid_sql', 'unterminated string literal in batch SQL');
  if (index !== params.length) throw restError('d1_rest_invalid_params', 'more params than placeholders');
  return out;
}

export function createD1RestTransport({accountId, databaseId, token, fetchImpl = fetch} = {}) {
  if (typeof accountId !== 'string' || !accountId.trim()) throw restError('d1_rest_invalid_config', 'accountId is required');
  if (typeof databaseId !== 'string' || !databaseId.trim()) throw restError('d1_rest_invalid_config', 'databaseId is required');
  if (typeof token !== 'string' || !token.trim()) throw restError('d1_rest_invalid_config', 'token is required');
  if (typeof fetchImpl !== 'function') throw restError('d1_rest_invalid_config', 'fetchImpl is required');
  const endpoint = `${D1_API_BASE}/accounts/${accountId}/d1/database/${databaseId}/query`;

  async function post(body) {
    let res;
    try {
      res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      });
    } catch (error) {
      if (error?.name === 'TimeoutError') throw restError('d1_rest_timeout', 'D1 call timed out after 60 s');
      throw restError('d1_rest_network_error', 'D1 call network failure');
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.success !== true) {
      const error = restError('d1_rest_http_error', `D1 call failed http=${res.status}: ${serverErrorText(data)}`);
      error.httpStatus = res.status;
      throw error;
    }
    if (!Array.isArray(data.result)) throw restError('d1_rest_invalid_result', 'D1 response has no result array');
    return data.result;
  }

  async function query(sql, params = []) {
    if (typeof sql !== 'string' || !sql.trim()) throw restError('d1_rest_invalid_sql', 'SQL statement is required');
    if (!Array.isArray(params)) throw restError('d1_rest_invalid_params', 'params must be an array');
    const [first] = await post({sql, params});
    return Array.isArray(first?.results) ? first.results : [];
  }

  async function batch(statements) {
    if (!Array.isArray(statements) || statements.length === 0) throw restError('d1_rest_invalid_batch', 'batch needs at least one statement');
    const parts = [];
    for (const [index, statement] of statements.entries()) {
      if (!statement || typeof statement.sql !== 'string' || !statement.sql.trim()) {
        throw restError('d1_rest_invalid_sql', `batch statement ${index} has no SQL`);
      }
      if (!Array.isArray(statement.params)) throw restError('d1_rest_invalid_params', `batch statement ${index} params must be an array`);
      if (FORBIDDEN_IN_BATCH.test(statement.sql)) {
        throw restError('d1_rest_forbidden_statement', `batch statement ${index} uses transaction control or PRAGMA`);
      }
      parts.push(inlineParams(statement.sql, statement.params));
    }
    // One multi-statement string, no params key: the endpoint rejects both
    // array bodies and params with multiple statements (see header).
    const results = await post({sql: parts.join(';\n')});
    if (results.length !== statements.length) throw restError('d1_rest_invalid_result', 'D1 batch result count does not match the statement count');
    return results.map((entry, index) => {
      if (!entry || entry.success !== true) {
        const error = restError('d1_rest_statement_error', `batch statement ${index} failed: ${serverErrorText({errors: entry?.error ? [{message: entry.error}] : []}) || 'unknown error'}`);
        error.statementIndex = index;
        throw error;
      }
      return {changes: entry.meta?.changes ?? null, durationMs: entry.meta?.duration ?? null};
    });
  }

  return Object.freeze({kind: 'd1-rest-transport', accountId, databaseId, query, batch});
}
