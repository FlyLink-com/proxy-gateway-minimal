// Local-synthetic D1 repository for opaque external subject-to-account
// bindings (Auth0 'portal'/'admin' and AWS Cognito
// 'cognito-portal'/'cognito-admin').
// This slice stores no email, display name, password, provider token or digest.
//
// F-6 fencing (option A): on the Worker/D1 side this repository must be
// constructed with a fenced handle — `createEpochFencedD1(env.CONTROL_DB, epoch)`
// plus `{ authority: new WriterAuthorityRepository(fencedDb) }` — and every
// write goes through one gated batch whose first statement is the epoch gate
// (`gateStatement(epoch)`), with an `assertWritable(epoch)` preflight read
// fresh from the current authority on every write. A construction without
// the authority (raw handle, read-only call sites such as portal-auth) can
// still resolve, but any write attempt fails closed with
// `writer_unfenced_statement_denied`.
//
// The BWH/server side does NOT use this class: it uses the separate
// better-sqlite3 mirror (`server/services/platform/d1-identity-binding-repository.mjs`),
// whose fence is `runInTransaction` -> `guardedTransaction`. That side is
// untouched by this file.

import {
  createD1IdentityBindingRecord,
  planD1IdentityBinding,
  resolveD1IdentityBinding,
} from "../identity-boundary.mjs";
import { randomBase64Url } from "../digests.mjs";
import {
  MAX_WRITER_EPOCH,
  WriterAuthorityError,
  classifyAuthorityBatchFailure,
} from "../writer-authority.mjs";

const PROJECTION = "id, account_id, issuer_ref, subject_ref, status, created_at_ms, updated_at_ms, revoked_at_ms";
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/;
const ALLOWED_ISSUER_REFS = new Set(["portal", "admin", "cognito-portal", "cognito-admin"]);

function assertIssuerRef(issuerRef) {
  if (!ALLOWED_ISSUER_REFS.has(issuerRef)) {
    const error = new Error("identity_binding_issuer_invalid");
    error.code = "identity_binding_issuer_invalid";
    throw error;
  }
}

function fromRow(row) {
  return {
    accountRef: row.account_id,
    issuerRef: row.issuer_ref,
    subjectRef: row.subject_ref,
    status: row.status,
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
    revokedAtMs: row.revoked_at_ms === null ? null : Number(row.revoked_at_ms),
  };
}

function writeError() {
  const error = new Error("identity_binding_write_failed");
  error.code = "identity_binding_write_failed";
  return error;
}

// One gated write: the epoch gate is the first statement of the same D1
// batch as the business mutation, so the F-1 trigger validates the current
// authority atomically even when the phase flipped after the preflight.
// The preflight is the early read check (same shape as the challenge route
// in index.mjs); the trigger is authoritative. A trigger denial surfaces as
// `writer_epoch_stale` through classifyAuthorityBatchFailure — the same
// mapping the fenced adapter applies — while the D1-level cause remains
// `writer_authority_denied`.
//
// When the repository was constructed with a fenced handle, the adapter
// prepends its own gate statement, so the batch the D1 engine sees is
// [gate, gate, write]. The gate is an idempotent upsert
// (INSERT ... ON CONFLICT DO UPDATE) validated by the same trigger, so the
// duplicate is a no-op; the explicit gate statement is kept so the fence
// is visible and auditable at the repository layer (and so the repository
// stays gated when constructed with a raw handle plus authority, the
// challenge-repository pattern).
async function gatedWriteBatch(db, authority, epoch, statement) {
  if (!authority || typeof authority.gateStatement !== "function"
    || typeof authority.assertWritable !== "function") {
    throw new WriterAuthorityError("writer_unfenced_statement_denied");
  }
  if (!Number.isSafeInteger(epoch) || epoch < 1 || epoch > MAX_WRITER_EPOCH) {
    throw new WriterAuthorityError("writer_unfenced_statement_denied");
  }
  await authority.assertWritable(epoch);
  try {
    return await db.batch([authority.gateStatement(epoch), statement]);
  } catch (error) {
    throw classifyAuthorityBatchFailure(error) ?? error;
  }
}

export class IdentityBindingRepository {
  // Seam (i): the repository accepts an optional `authority` parameter,
  // passed only on D1 construction. Read-only call sites (portal-auth
  // `resolve`, BWH-style raw construction) omit it; writes then fail
  // closed instead of silently running unfenced. A thin D1-only subclass
  // was not used: the in-repo precedent is one repository class wired at
  // construction time (AgentRepository is constructed with a raw handle
  // for reads and with a fenced handle for writes).
  constructor(db, { authority } = {}) {
    if (!db || typeof db.prepare !== "function") {
      throw new TypeError("IdentityBindingRepository requires a D1Database binding");
    }
    if (authority !== undefined && authority !== null
      && (typeof authority.gateStatement !== "function"
        || typeof authority.assertWritable !== "function")) {
      throw new TypeError("IdentityBindingRepository authority must provide gateStatement and assertWritable");
    }
    this.db = db;
    this.authority = authority ?? null;
  }

  async findCandidates({ issuerRef, subjectRef, accountRef }) {
    const { results } = await this.db
      .prepare(
        `SELECT ${PROJECTION}
           FROM platform_identity_bindings
          WHERE status = 'active'
            AND ((issuer_ref = ? AND subject_ref = ?) OR account_id = ?)`,
      )
      .bind(issuerRef, subjectRef, accountRef)
      .all();
    return results.map(fromRow);
  }

  async resolve({ issuerRef, subjectRef, expectedAccountRef } = {}) {
    assertIssuerRef(issuerRef);
    const { results } = await this.db
      .prepare(
        `SELECT ${PROJECTION}
           FROM platform_identity_bindings
          WHERE issuer_ref = ? AND subject_ref = ?`,
      )
      .bind(issuerRef, subjectRef)
      .all();
    const resolved = resolveD1IdentityBinding({
      bindings: results.map(fromRow),
      issuerRef,
      subjectRef,
      ...(expectedAccountRef === undefined ? {} : { expectedAccountRef }),
    });
    if (resolved.outcome !== "resolved") return resolved;
    const activeRow = results.find((row) => row.status === "active");
    if (!activeRow || typeof activeRow.id !== "string") return { outcome: "ambiguous" };
    return { ...resolved, bindingId: activeRow.id };
  }

  // This is an internal repository operation for a separately authorized
  // import/link workflow. No public route creates or rebinds identities.
  // D1-side callers must supply the current epoch (freshly read from the
  // authority on every operation, never cached across requests); the
  // repository preflights it and executes the insert in a gated batch.
  async createActive(input, { epoch } = {}) {
    const record = createD1IdentityBindingRecord(input);
    assertIssuerRef(record.issuerRef);
    if (record.status !== "active") {
      const error = new Error("identity_binding_new_record_must_be_active");
      error.code = "identity_binding_new_record_must_be_active";
      throw error;
    }
    const plan = planD1IdentityBinding({
      existingBindings: await this.findCandidates(record),
      incomingRecord: record,
    });
    if (plan.outcome !== "create") return plan;

    const id = `idb_${randomBase64Url(24)}`;
    try {
      await gatedWriteBatch(
        this.db,
        this.authority,
        epoch,
        this.db
          .prepare(
            `INSERT INTO platform_identity_bindings
               (id, account_id, issuer_ref, subject_ref, status,
                created_at_ms, updated_at_ms, revoked_at_ms)
             VALUES (?, ?, ?, ?, 'active', ?, ?, NULL)`,
          )
          .bind(
            id,
            record.accountRef,
            record.issuerRef,
            record.subjectRef,
            record.createdAtMs,
            record.updatedAtMs,
          ),
      );
    } catch (error) {
      // Never reinterpret a fencing rejection as a planner conflict: an
      // epoch/authority refusal must surface with its own code, not as a
      // duplicate-binding outcome or a generic write failure.
      if (error instanceof WriterAuthorityError) throw error;
      // The partial unique indexes are the final race-safe guard. Re-read
      // after a conflict so callers get the same fail-closed outcome as
      // the preflight planner rather than a raw SQLite error.
      const retry = planD1IdentityBinding({
        existingBindings: await this.findCandidates(record),
        incomingRecord: record,
      });
      if (retry.outcome !== "create") return retry;
      throw writeError();
    }
    return { outcome: "created", id, binding: record };
  }

  // Dormant write entry (zero production callers): fenced together with
  // createActive. Revocation goes through the same gated batch.
  async revoke({ id, revokedAtMs } = {}, { epoch } = {}) {
    if (typeof id !== "string" || !ID_PATTERN.test(id)
      || !Number.isSafeInteger(revokedAtMs) || revokedAtMs < 0) {
      const error = new Error("identity_binding_revoke_invalid");
      error.code = "identity_binding_revoke_invalid";
      throw error;
    }
    const row = await this.db
      .prepare(`SELECT created_at_ms FROM platform_identity_bindings WHERE id = ? AND status = 'active'`)
      .bind(id)
      .first();
    if (!row) return false;
    if (revokedAtMs < Number(row.created_at_ms)) {
      const error = new Error("identity_binding_timestamp_invalid");
      error.code = "identity_binding_timestamp_invalid";
      throw error;
    }
    const results = await gatedWriteBatch(
      this.db,
      this.authority,
      epoch,
      this.db
        .prepare(
          `UPDATE platform_identity_bindings
              SET status = 'revoked', updated_at_ms = ?, revoked_at_ms = ?
            WHERE id = ? AND status = 'active'`,
        )
        .bind(revokedAtMs, revokedAtMs, id),
    );
    // results[1] is the business UPDATE in both constructions: the fenced
    // adapter strips its own prepended gate, and a raw handle returns
    // [gate, write] as issued.
    return Number(results[1]?.meta?.changes ?? 0) === 1;
  }
}
