// Worker-side global single-writer epoch contract (worker fencing design
// 2026-12-11, §3.2; batch 2). This is the global domain's mirror of
// writer-authority.mjs: same structure and fail-closed semantics, but it
// reads ONLY the global tables created by migration 0020
// (platform_writer_authority_global / platform_writer_gate_global) and
// never touches the Agent domain (platform_writer_authority, epoch 3).
//
// The global table starts EMPTY (no seed row until the batch 3/5 takeover):
// an empty table means "not taken over yet", so every read path fails
// closed -- it never returns a default epoch and never guesses one.
// Callers get writer_authority_global_unavailable and must not write.
//
// This batch only adds the module. No caller is wired to it yet (wiring is
// batch 4: resolveMoneyWriteGate reads the global row); no public route
// can change authority through this module.
export const MAX_WRITER_GLOBAL_EPOCH = 2147483647;

export class WriterAuthorityGlobalError extends Error {
  constructor(code) {
    super(code);
    this.name = "WriterAuthorityGlobalError";
    this.code = code;
  }
}

export class WriterAuthorityGlobalRepository {
  constructor(db) {
    if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") {
      throw new TypeError("WriterAuthorityGlobalRepository requires a D1Database binding");
    }
    this.db = db;
  }

  async currentGlobal() {
    let row;
    try {
      row = await this.db.prepare(
        "SELECT authority, phase, epoch FROM platform_writer_authority_global WHERE singleton = 1"
      ).first();
    } catch {
      throw new WriterAuthorityGlobalError("writer_authority_global_unavailable");
    }
    // Empty table (takeover not done yet) is fail-closed, exactly like a
    // malformed row: no default epoch is ever returned.
    if (!row || !["BWH", "D1"].includes(row.authority) ||
        !["BWH_ACTIVE", "FROZEN", "D1_ACTIVE", "RECOVERY"].includes(row.phase) ||
        !Number.isSafeInteger(row.epoch) || row.epoch < 1 ||
        row.epoch > MAX_WRITER_GLOBAL_EPOCH) {
      throw new WriterAuthorityGlobalError("writer_authority_global_unavailable");
    }
    return { authority: row.authority, phase: row.phase, epoch: row.epoch };
  }

  // Same row as currentGlobal(), plus the durable receipt_ref. The
  // Admin transition route (batch 3) needs the receipt to cross-check the
  // coordinator receipt at the switch point (FROZEN -> D1_ACTIVE): the
  // seed row's receiptRef must equal the freeze digest carried by the
  // receipt. A separate reader (instead of widening currentGlobal())
  // keeps the batch 2 return shape -- and its tests -- untouched.
  async currentGlobalWithReceipt() {
    let row;
    try {
      row = await this.db.prepare(
        "SELECT authority, phase, epoch, receipt_ref FROM platform_writer_authority_global WHERE singleton = 1"
      ).first();
    } catch {
      throw new WriterAuthorityGlobalError("writer_authority_global_unavailable");
    }
    if (!row || typeof row.receipt_ref !== "string" ||
        !["BWH", "D1"].includes(row.authority) ||
        !["BWH_ACTIVE", "FROZEN", "D1_ACTIVE", "RECOVERY"].includes(row.phase) ||
        !Number.isSafeInteger(row.epoch) || row.epoch < 1 ||
        row.epoch > MAX_WRITER_GLOBAL_EPOCH) {
      throw new WriterAuthorityGlobalError("writer_authority_global_unavailable");
    }
    return { authority: row.authority, phase: row.phase, epoch: row.epoch, receiptRef: row.receipt_ref };
  }

  // Server-side epoch injection for the global domain (design §3.2):
  // money-write gates read the current global epoch from the D1 global
  // authority row instead of trusting a caller-supplied header.
  // Fails closed unless D1 is the active writer; the epoch-fenced
  // batch gate still re-checks atomically at write time, so an
  // authority change between this read and the batch aborts.
  async currentWritableGlobalEpoch() {
    const state = await this.currentGlobal();
    if (state.authority !== "D1" || state.phase !== "D1_ACTIVE") {
      throw new WriterAuthorityGlobalError("writer_authority_global_not_d1");
    }
    return state.epoch;
  }

  async assertWritableGlobal(epoch) {
    if (!Number.isSafeInteger(epoch) || epoch < 1 || epoch > MAX_WRITER_GLOBAL_EPOCH) {
      throw new WriterAuthorityGlobalError("writer_epoch_global_required");
    }
    const state = await this.currentGlobal();
    if (state.authority !== "D1" || state.phase !== "D1_ACTIVE") {
      throw new WriterAuthorityGlobalError("writer_authority_global_not_d1");
    }
    if (state.epoch !== epoch) {
      throw new WriterAuthorityGlobalError("writer_epoch_global_stale");
    }
    return state;
  }

  // Include this statement as the FIRST statement of the same D1 batch as
  // every guarded business mutation. The global gate trigger rejects a
  // stale epoch / BWH / frozen authority atomically even when the state
  // changed after assertWritableGlobal().
  gateStatementGlobal(epoch) {
    if (!Number.isSafeInteger(epoch) || epoch < 1 || epoch > MAX_WRITER_GLOBAL_EPOCH) {
      throw new WriterAuthorityGlobalError("writer_epoch_global_required");
    }
    return this.db.prepare(
      "INSERT INTO platform_writer_gate_global (singleton, accepted_epoch) VALUES (1, ?) " +
      "ON CONFLICT(singleton) DO UPDATE SET accepted_epoch = excluded.accepted_epoch"
    ).bind(epoch);
  }
}

export function classifyAuthorityGlobalBatchFailure(error) {
  const message = String(error?.message ?? "");
  if (message.includes("writer_authority_global_denied") ||
      message.includes("writer_authority_global_transition_denied")) {
    return new WriterAuthorityGlobalError("writer_epoch_global_stale");
  }
  if (message.includes("no such table: platform_writer_authority_global")) {
    return new WriterAuthorityGlobalError("writer_authority_global_unavailable");
  }
  return null;
}

export async function resolveServerGlobalEpoch(db) {
  if (!db || typeof db.prepare !== "function" || typeof db.batch !== "function") {
    throw new WriterAuthorityGlobalError("writer_authority_global_unavailable");
  }
  return new WriterAuthorityGlobalRepository(db).currentWritableGlobalEpoch();
}
