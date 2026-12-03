// D1 Stage 1B — BWH freeze receipt (non-executing freeze contract).
//
// buildFreezeReceipt observes a database and returns a signed/traceable
// receipt recording the preconditions for a coordinator-issued freeze:
// the durable authority is BWH_ACTIVE at a known epoch, and the durable
// high-water mark is recorded. It does NOT change the authority phase
// and it does NOT freeze anything: the coordinator transitions the phase
// to FROZEN separately (transitionWriterAuthority) after verifying the
// receipt. Nothing in this module runs against production; it is
// exercised only on synthetic databases in tests and on an explicit
// coordinator call.
//
// What the receipt actually proves: one BEGIN IMMEDIATE transaction
// was held for the whole snapshot read, so while it was held no other
// connection could hold a write lock and no business write could be in
// flight on another connection. That is the whole quiescence proof —
// it does NOT prove schedulers stopped, in-flight jobs drained, or that
// the listed outstanding jobs are complete: outstandingJobs is
// caller-asserted, and stopping schedulers is the coordinator's job at
// freeze time, not something this receipt observes.

import { createHash } from "node:crypto";

import {
  WRITER_PHASES,
  WriterAuthorityError,
  readWriterAuthority,
} from "../c1-agent-writer-authority.mjs";

export const FREEZE_RECEIPT_TYPE = "bwh_freeze_receipt";
export const FREEZE_RECEIPT_VERSION = 1;

// High-water-mark definition version (hwm-v2, G1/FL-005 D-1).
// The mark excludes seven tables, in alphabetical order: the two
// writer-authority tables (v1, retained), the two freeze/drain
// coordinator log tables (c1 + master variants), the two snapshot-gate
// log tables (c1 + master variants), and the scoped signed-basis table.
// The excluded tables carry no business-authority data and each has
// its own integrity protection (hash chain, or immutability triggers
// plus re-encode comparison for the basis table); see
// docs/D1_FREEZE_HWM_DEFINITION.md and G1 §3-§4. The delta journal
// (d1_delta_journal / d1_delta_checkpoint) is deliberately NOT
// excluded (FL-005 D-2): journal entries are business-change
// fingerprints, so any append or replay after T1 must move the HWM
// and fail V-5. Excluding a table in future requires a new HWM
// version, never an in-place edit of v2.
// The master and c1 receipt builders must carry the same definition,
// or the coordinator T1 byte-level HWM comparison refuses the freeze
// with freeze_t1_hwm_moved even when no write landed. The value is
// recorded on every receipt so a preparation bundle and a fresh
// receipt can be checked for definition agreement.
export const EXCLUDED_TABLES = Object.freeze([
  "c1_scoped_signed_basis",
  "d1_agent_freeze_drain_coordinator_log",
  "d1_agent_snapshot_gate_log",
  "d1_freeze_drain_coordinator_log",
  "d1_snapshot_gate_log",
  "platform_agent_writer_authority",
  "platform_writer_authority",
]);

// The frozen v2 definition string (G1 §6.1). Copy this value verbatim;
// never retype or reorder it. HWM_DEFINITION is derived from
// EXCLUDED_TABLES so the definition string and the SQL NOT IN list can
// never drift apart again (#969).
export const HWM_DEFINITION = `hwm-v2:exclude=${EXCLUDED_TABLES.join(",")}`;

// Legacy v1 definition, retained only so the historical verifier can
// recognise v1 receipts. It must never be used to build a receipt or
// to accept one on the operational path.
export const HWM_V1_DEFINITION =
  "hwm-v1:exclude=platform_writer_authority,platform_agent_writer_authority";

// Load-time self-check (G1 §6.2, fail-closed): the derived definition
// must equal the frozen v2 string. If this module is ever edited so
// the two disagree, it refuses to load at all, and verifyFreezeReceipt
// re-checks before every verification (see
// assertHwmDefinitionConsistent). The cross-module agreement of the
// two builders is additionally checked at load time by each freeze/
// drain coordinator, which imports both definitions and compares them.
if (HWM_DEFINITION !== "hwm-v2:exclude=c1_scoped_signed_basis,d1_agent_freeze_drain_coordinator_log,d1_agent_snapshot_gate_log,d1_freeze_drain_coordinator_log,d1_snapshot_gate_log,platform_agent_writer_authority,platform_writer_authority") {
  throw new WriterAuthorityError(
    "freeze_v5_hwm_definition_mismatch",
    `freeze receipt hwm definition drift: derived ${HWM_DEFINITION} does not match the frozen hwm-v2 definition`,
  );
}

function assertHwmDefinitionConsistent() {
  if (HWM_DEFINITION !== `hwm-v2:exclude=${EXCLUDED_TABLES.join(",")}`) {
    throw new WriterAuthorityError(
      "freeze_v5_hwm_definition_mismatch",
      "freeze receipt hwm definition mismatch: the builder definition no longer matches its excluded-table list",
    );
  }
}

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function freezeReceiptError(message) {
  return new WriterAuthorityError("freeze_receipt_invalid", message);
}

function assertNonEmptyString(value, field) {
  if (typeof value !== "string" || value.length === 0) {
    throw freezeReceiptError(`freeze receipt requires a non-empty ${field}`);
  }
  return value;
}

function assertOutstandingJobs(jobs) {
  if (!Array.isArray(jobs)) {
    throw freezeReceiptError("freeze receipt requires outstandingJobs as an array");
  }
  return jobs.map((job, index) => {
    if (!job || typeof job !== "object" || Array.isArray(job)) {
      throw freezeReceiptError(`outstanding job ${index} must be an object`);
    }
    if (typeof job.ref !== "string" || job.ref.length === 0) {
      throw freezeReceiptError(`outstanding job ${index} requires a non-empty ref`);
    }
    if (typeof job.kind !== "string" || job.kind.length === 0) {
      throw freezeReceiptError(`outstanding job ${index} requires a non-empty kind`);
    }
    return { ref: job.ref, kind: job.kind };
  });
}

// Durable high-water mark: per-table row count plus the newest
// updated_at where the table carries one. Tables are sorted by name so
// the mark is deterministic. The seven EXCLUDED_TABLES are excluded:
// the authority rows are recorded in the receipt's own phase/epoch
// fields, and the five log/basis tables are freeze-process audit
// records whose post-receipt growth must not read as a business write
// (hwm-v2). The master receipt builder excludes the same seven tables,
// so the two builders agree on one database (hwm-v2). The SQL
// exclusion list is derived from the same EXCLUDED_TABLES array as
// HWM_DEFINITION (parameterized placeholders) — never hand write a
// second list.
//
// Exported for the freeze executor (D1 Stage 2, D6 harness): the A2
// drain proof reads this twice, 60 s apart, and requires the two
// observations to be equal. Export only; no logic change.
export function readHighWaterMark(db) {
  assertHwmDefinitionConsistent();
  const tables = db
    .prepare(
      `select name from sqlite_master
        where type = 'table'
          and name not like 'sqlite_%'
          and name not in (${EXCLUDED_TABLES.map(() => "?").join(",")})
        order by name asc`,
    )
    .all(...EXCLUDED_TABLES)
    .map((row) => row.name);
  const marks = [];
  let totalRows = 0;
  for (const table of tables) {
    const columns = db.prepare(`pragma table_info(${table})`).all();
    const hasUpdatedAt = columns.some((column) => column.name === "updated_at");
    const rowCount = Number(db.prepare(`select count(*) as n from ${table}`).get().n);
    totalRows += rowCount;
    // The mark is a stability fingerprint: two observations agree when
    // the value agrees. Most tables carry updated_at as ISO text, but
    // the ads-conversion tables carry it as integer epoch millis
    // (ads-conversion-store.mjs schema), and verifyFreezeReceipt only
    // accepts a string or null. Normalize to a string here so a
    // production-shaped database (any confirmed order records an ads
    // claim row) can produce a verifiable freeze receipt at all; the
    // digest is computed over the normalized value, so build and verify
    // stay consistent and stability comparison still holds.
    const rawMaxUpdatedAt = hasUpdatedAt
      ? db.prepare(`select max(updated_at) as m from ${table}`).get().m ?? null
      : null;
    marks.push({
      table,
      rowCount,
      maxUpdatedAt: rawMaxUpdatedAt === null ? null : String(rawMaxUpdatedAt),
    });
  }
  return { tables: marks, totalRows };
}

export function buildFreezeReceipt(
  db,
  { snapshotId, checkpointId, outstandingJobs = [], now = () => new Date() } = {},
) {
  assertHwmDefinitionConsistent();
  assertNonEmptyString(snapshotId, "snapshotId");
  assertNonEmptyString(checkpointId, "checkpointId");
  const jobs = assertOutstandingJobs(outstandingJobs);
  if (!db || typeof db.transaction !== "function") {
    throw freezeReceiptError("freeze receipt requires a database handle");
  }
  // One immediate transaction: the write lock is held for the authority
  // read and the whole high-water scan, which is the quiescence proof.
  const receipt = db.transaction(() => {
    const current = readWriterAuthority(db);
    if (!current) {
      throw new WriterAuthorityError("writer_authority_unavailable", "writer authority record is missing");
    }
    if (current.phase !== WRITER_PHASES.BWH_ACTIVE) {
      throw new WriterAuthorityError(
        "writer_authority_not_bwh",
        `freeze receipt requires phase BWH_ACTIVE, current phase is ${current.phase}`,
        { phase: current.phase, epoch: current.epoch },
      );
    }
    const highWaterMark = readHighWaterMark(db);
    const unsigned = {
      type: FREEZE_RECEIPT_TYPE,
      version: FREEZE_RECEIPT_VERSION,
      hwmDefinition: HWM_DEFINITION,
      authority: current.authority,
      phase: current.phase,
      epoch: current.epoch,
      snapshotId,
      checkpointId,
      highWaterMark,
      outstandingJobs: { count: jobs.length, jobs },
      timestamp: now().toISOString(),
      writerQuiescenceAsserted: true,
    };
    const receiptDigest = createHash("sha256").update(canonicalJson(unsigned)).digest("hex");
    return { ...unsigned, receiptDigest };
  }).immediate();
  return receipt;
}

// Recompute the digest and validate every field shape. Returns true on
// success; throws WriterAuthorityError (freeze_receipt_invalid) on any
// mismatch. This is the check the coordinator runs before issuing the
// FROZEN transition; it proves the receipt was not altered after it
// was built, not that the database is still in the same state.
//
// Operational path (verifyFreezeReceipt): only hwm-v2 receipts are
// accepted. A v1 receipt, a receipt with any other definition, and a
// receipt with no marker at all are all refused as a definition
// mismatch — never as a moved HWM, and never by silently re-reading
// the HWM under a different definition (G1 §8.2). The missing-marker
// tolerance that T07 left in the operational path is closed here: it
// now lives only in verifyFreezeReceiptHistorical, which is for audit
// tools only and is never called by the freeze/drain/T2 paths.
// A definition mismatch and a moved HWM are different failures and
// must never be reported as each other.
export function verifyFreezeReceipt(receipt) {
  return verifyFreezeReceiptInternal(receipt, { historical: false });
}

// Historical path (audit tools only): accepts a missing marker and
// the exact v1 definition string, and verifies the receipt's structure
// (field shapes, totals, digest recomputation) against its own
// recorded definition. A v1 receipt's HWM value is never recomputed
// under v2 — recomputing would change totalRows and invalidate the
// original digest. Unknown definitions are refused. This function
// must never be called by the freeze/drain/T2 operational paths.
export function verifyFreezeReceiptHistorical(receipt) {
  return verifyFreezeReceiptInternal(receipt, { historical: true });
}

function verifyFreezeReceiptInternal(receipt, { historical }) {
  assertHwmDefinitionConsistent();
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    throw freezeReceiptError("freeze receipt must be an object");
  }
  if (receipt.type !== FREEZE_RECEIPT_TYPE) {
    throw freezeReceiptError(`freeze receipt type must be ${FREEZE_RECEIPT_TYPE}`);
  }
  if (receipt.version !== FREEZE_RECEIPT_VERSION) {
    throw freezeReceiptError(`freeze receipt version must be ${FREEZE_RECEIPT_VERSION}`);
  }
  // The definition marker is recorded on every receipt built after the
  // hwm-v2 landing. Operational path: the marker must equal this
  // module's hwm-v2 definition exactly. Historical path: a missing
  // marker (pre-T07 receipts) or the exact v1 string still verifies
  // structurally; any other value is an unknown definition and is
  // refused. Either way a definition mismatch is reported as a
  // definition mismatch, not as a moved HWM.
  if (historical) {
    if (receipt.hwmDefinition !== undefined
      && receipt.hwmDefinition !== HWM_V1_DEFINITION
      && receipt.hwmDefinition !== HWM_DEFINITION) {
      throw freezeReceiptError(
        `freeze receipt hwm definition mismatch: unknown historical definition ${receipt.hwmDefinition}`,
      );
    }
  } else if (receipt.hwmDefinition !== HWM_DEFINITION) {
    throw freezeReceiptError(
      `freeze receipt hwm definition mismatch: expected ${HWM_DEFINITION}, got ${receipt.hwmDefinition}`,
    );
  }
  if (receipt.authority !== "BWH") {
    throw freezeReceiptError("freeze receipt authority must be BWH");
  }
  if (receipt.phase !== WRITER_PHASES.BWH_ACTIVE) {
    throw freezeReceiptError("freeze receipt phase must be BWH_ACTIVE");
  }
  if (
    !Number.isInteger(receipt.epoch)
    || receipt.epoch < 1
    || receipt.epoch > 2147483647
  ) {
    throw freezeReceiptError("freeze receipt epoch must be an integer in 1..2147483647");
  }
  assertNonEmptyString(receipt.snapshotId, "snapshotId");
  assertNonEmptyString(receipt.checkpointId, "checkpointId");
  if (typeof receipt.timestamp !== "string" || Number.isNaN(Date.parse(receipt.timestamp))) {
    throw freezeReceiptError("freeze receipt timestamp must be an ISO date string");
  }
  if (receipt.writerQuiescenceAsserted !== true) {
    throw freezeReceiptError("freeze receipt must assert writer quiescence");
  }
  const marks = receipt.highWaterMark;
  if (!marks || typeof marks !== "object" || !Array.isArray(marks.tables)
    || !Number.isInteger(marks.totalRows) || marks.totalRows < 0) {
    throw freezeReceiptError("freeze receipt high-water mark is malformed");
  }
  const summed = marks.tables.reduce((sum, entry) => {
    if (typeof entry.table !== "string" || entry.table.length === 0
      || !Number.isInteger(entry.rowCount) || entry.rowCount < 0
      || (entry.maxUpdatedAt !== null && typeof entry.maxUpdatedAt !== "string")) {
      throw freezeReceiptError("freeze receipt high-water mark entry is malformed");
    }
    return sum + entry.rowCount;
  }, 0);
  if (summed !== marks.totalRows) {
    throw freezeReceiptError("freeze receipt high-water mark total does not match its tables");
  }
  const jobs = assertOutstandingJobs(receipt.outstandingJobs?.jobs ?? []);
  if (receipt.outstandingJobs?.count !== jobs.length) {
    throw freezeReceiptError("freeze receipt outstanding-job count does not match its jobs");
  }
  if (typeof receipt.receiptDigest !== "string" || !/^[0-9a-f]{64}$/.test(receipt.receiptDigest)) {
    throw freezeReceiptError("freeze receipt digest must be a SHA-256 hex digest");
  }
  const { receiptDigest, ...unsigned } = receipt;
  const expected = createHash("sha256").update(canonicalJson(unsigned)).digest("hex");
  if (expected !== receiptDigest) {
    throw freezeReceiptError("freeze receipt digest does not match its contents");
  }
  return true;
}
