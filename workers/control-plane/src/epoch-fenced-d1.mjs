// Transaction-fenced D1 adapter for the G4 Agent HTTP request boundary.
// (Money domain: see createEpochFencedD1Global below -- the Agent
// boundary keeps the Agent singleton row/gate, the money domain fences
// on the global row/gate. The two adapters are never mixed: an Agent
// epoch (3) must never be fed to the global adapter, and a global
// epoch (21 after takeover) must never be fed to this one.)
//
// Every mutation issued through this adapter starts a *single* D1 batch with
// the epoch gate as its first statement. It does not rely on a stale
// request-time check alone and does not mutate Worker-wide state.
//
// This adapter intentionally does not implement exec(), sessions, or arbitrary
// D1 extensions; newly introduced mutation APIs must be reviewed rather
// than silently bypassing the fence.
import {
  WriterAuthorityRepository,
  WriterAuthorityError,
  classifyAuthorityBatchFailure,
} from "./writer-authority.mjs";
import {
  WriterAuthorityGlobalRepository,
  WriterAuthorityGlobalError,
  classifyAuthorityGlobalBatchFailure,
} from "./writer-authority-global.mjs";

const PREPARED = Symbol("fenced-d1-prepared");

function isPlainSelect(sql) {
  if (typeof sql !== "string") return false;
  const trimmed = sql.trim();
  // Fail closed on CTE/DML/PRAGMA, comments or compound SQL. Agent routes use
  // ordinary SELECT reads, and D1 prepare() should get one statement only.
  return /^SELECT(?:\s|$)/iu.test(trimmed) && !/;/u.test(trimmed);
}

export function createEpochFencedD1(db, epoch) {
  const authority = new WriterAuthorityRepository(db);
  // This validates numeric format but does NOT enable the writer. The caller
  // must do the per-request authority preflight separately; the DB trigger is
  // authoritative when the actual write transaction begins.
  authority.gateStatement(epoch);

  async function gatedBatch(statements) {
    if (!Array.isArray(statements) || statements.length === 0) {
      throw new WriterAuthorityError("writer_batch_invalid");
    }
    const values = [];
    let mutation = false;
    for (const statement of statements) {
      const meta = statement?.[PREPARED];
      if (!meta || meta.owner !== db) {
        throw new WriterAuthorityError("writer_unfenced_statement_denied");
      }
      values.push(meta.statement);
      if (!meta.readOnly) mutation = true;
    }
    if (!mutation) return db.batch(values);
    try {
      const results = await db.batch([authority.gateStatement(epoch), ...values]);
      return results.slice(1);
    } catch (error) {
      throw classifyAuthorityBatchFailure(error) ?? error;
    }
  }

  function wrappedPrepared(statement, sql) {
    const readOnly = isPlainSelect(sql);
    const prepared = {
      [PREPARED]: { owner: db, statement, readOnly },
      bind(...values) {
        return wrappedPrepared(statement.bind(...values), sql);
      },
      async run() {
        if (readOnly) return statement.run();
        const result = await gatedBatch([this]);
        return result[0];
      },
      all() {
        if (!readOnly) throw new WriterAuthorityError("writer_query_method_denied");
        return statement.all();
      },
      first(column) {
        if (!readOnly) throw new WriterAuthorityError("writer_query_method_denied");
        return column === undefined ? statement.first() : statement.first(column);
      },
      raw() {
        if (!readOnly) throw new WriterAuthorityError("writer_query_method_denied");
        return statement.raw();
      },
    };
    return prepared;
  }

  return {
    prepare(sql) {
      if (typeof sql !== "string" || !sql.trim()) {
        throw new WriterAuthorityError("writer_statement_invalid");
      }
      return wrappedPrepared(db.prepare(sql), sql);
    },
    batch: gatedBatch,
    exec() {
      throw new WriterAuthorityError("writer_unfenced_exec_denied");
    },
  };
}

// Global-domain mirror of createEpochFencedD1 (worker fencing batch 4,
// design §3.2): every money-domain mutation issued through this adapter
// starts a single D1 batch with the GLOBAL epoch gate
// (platform_writer_gate_global, gateStatementGlobal) as its first
// statement. The epoch must come from resolveMoneyWriteGate, which
// reads the global authority row -- never from a caller header and
// never the Agent epoch. The Agent boundary (agent-protocol.mjs,
// G3 second-factor-challenges) keeps createEpochFencedD1 and the
// Agent singleton row; this adapter is money-domain only.
export function createEpochFencedD1Global(db, epoch) {
  const authority = new WriterAuthorityGlobalRepository(db);
  // This validates numeric format but does NOT enable the writer. The caller
  // must do the per-request authority preflight separately; the DB trigger is
  // authoritative when the actual write transaction begins.
  authority.gateStatementGlobal(epoch);

  async function gatedBatch(statements) {
    if (!Array.isArray(statements) || statements.length === 0) {
      throw new WriterAuthorityGlobalError("writer_batch_invalid");
    }
    const values = [];
    let mutation = false;
    for (const statement of statements) {
      const meta = statement?.[PREPARED];
      if (!meta || meta.owner !== db) {
        throw new WriterAuthorityGlobalError("writer_unfenced_statement_denied");
      }
      values.push(meta.statement);
      if (!meta.readOnly) mutation = true;
    }
    if (!mutation) return db.batch(values);
    try {
      const results = await db.batch([authority.gateStatementGlobal(epoch), ...values]);
      return results.slice(1);
    } catch (error) {
      throw classifyAuthorityGlobalBatchFailure(error) ?? error;
    }
  }

  function wrappedPrepared(statement, sql) {
    const readOnly = isPlainSelect(sql);
    const prepared = {
      [PREPARED]: { owner: db, statement, readOnly },
      bind(...values) {
        return wrappedPrepared(statement.bind(...values), sql);
      },
      async run() {
        if (readOnly) return statement.run();
        const result = await gatedBatch([this]);
        return result[0];
      },
      all() {
        if (!readOnly) throw new WriterAuthorityGlobalError("writer_query_method_denied");
        return statement.all();
      },
      first(column) {
        if (!readOnly) throw new WriterAuthorityGlobalError("writer_query_method_denied");
        return column === undefined ? statement.first() : statement.first(column);
      },
      raw() {
        if (!readOnly) throw new WriterAuthorityGlobalError("writer_query_method_denied");
        return statement.raw();
      },
    };
    return prepared;
  }

  return {
    prepare(sql) {
      if (!sql || typeof sql !== "string" || !sql.trim()) {
        throw new WriterAuthorityGlobalError("writer_statement_invalid");
      }
      return wrappedPrepared(db.prepare(sql), sql);
    },
    batch: gatedBatch,
    exec() {
      throw new WriterAuthorityGlobalError("writer_unfenced_exec_denied");
    },
  };
}
