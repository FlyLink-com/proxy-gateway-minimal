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

// ---------------------------------------------------------------------------
// V-5 freeze HWM gate (G2 / FL-005 B4-D4/B4-D5/B4-D6; PR-5).
//
// verifyV5FreezeHwm is the single shared verification function for both V-5
// checks. It re-reads the high-water mark from the database (or from a
// caller-supplied fresh read on the check #1 callback path) and compares
// it, field for field, with the T1 receipt's mark. It never writes to
// the database. It returns { passed: true, evidence } on success and
// throws a freeze_v5_* WriterAuthorityError on any failure — there is
// no "warn and pass": every failure class below is a refusal.
//
// Error-code map (G2 §3.5; detail carries only table names and
// row-count differences, never business data):
//   freeze_v5_hwm_mismatch            fresh HWM != T1 receipt HWM
//   freeze_v5_receipt_unavailable     no freeze receipt supplied
//   freeze_v5_receipt_invalid         receipt failed verifyFreezeReceipt
//   freeze_v5_evidence_missing        evidence object missing, malformed,
//                                     or of the wrong kind/observedBy
//   freeze_v5_hwm_definition_mismatch receipt definition != hwm-v2
//   freeze_v5_round_mismatch          snapshot / epoch / tip binding off
//   freeze_v5_report_mismatch         report V-5 does not cite the
//                                     supplied prepare evidence
//   freeze_v5_evidence_stale          observation predates T1 or is
//                                     outside the handoff window
//   freeze_v5_read_failed             the HWM (or a callback) could not
//                                     be read
//
// B4-F1 (epoch口径, G2 §3.1 as corrected by B-4 §4.3): the receipt
// records the PRE-freeze epoch (buildFreezeReceipt runs while phase is
// still BWH_ACTIVE), so frozenEpoch is receipt.epoch + 1. The caller
// supplies frozenEpoch as the FROZEN epoch — requirePhase(FROZEN).epoch
// on the coordinator path, basis.frozenEpoch on the handoff path — and
// this function requires receipt.epoch === frozenEpoch - 1. Reading
// receipt.epoch as the frozen epoch refuses every normal round.
//
// B4-D4 option A (evidence shape): the master side has no intent and
// no drain digest, so a master-kind evidence object omits both fields
// entirely. Supplying either for kind 'master' is refused, never
// defaulted to an empty string or a fabricated digest. The c1 side
// carries both when a basis / drain gate exists; when the caller has
// neither (drill harness), they are recorded as null, never invented.
// evidenceKind ('c1' | 'master') marks which configuration produced
// the evidence.
//
// B4-D6 option B (master precommit): the master side has no prepare
// step, so its check #2 input is a caller-produced precommit
// observation (observedBy 'v5-master-precommit'). That evidence is
// audit association only — the release decision is always this gate's
// own in-transaction re-read (verifyV5CommitGate below).
//
// B4-D5: the master side has no production caller today. Nothing in
// this module invents one; the gate is defensive and test-driven until
// a real production caller is determined.

export const V5_OBSERVED_BY = Object.freeze({
  PREPARE: "v5-prepare",
  COMMIT: "v5-commit",
  MASTER_PRECOMMIT: "v5-master-precommit",
  R1: "v5-r1",
});

const V5_DIGEST_RE = /^[0-9a-f]{64}$/;

function v5Error(code, message, detail) {
  // WriterAuthorityError only copies phase/epoch/from/to out of its
  // detail argument, so the count-difference detail is attached as a
  // plain property after construction.
  const error = new WriterAuthorityError(code, message);
  if (detail !== undefined) error.detail = detail;
  return error;
}

function sha256HexText(text) {
  return createHash("sha256").update(text).digest("hex");
}

function digestJson(value) {
  return sha256HexText(canonicalJson(value));
}

function resolveNowMs(now) {
  if (typeof now === "function") return resolveNowMs(now());
  if (now instanceof Date) return now.getTime();
  if (typeof now === "number") return now;
  return Date.now();
}

// Same comparison rule as d1-freeze-executor.mjs sameHighWaterMark:
// JSON.stringify full equality over the readHighWaterMark shape.
// Promoted here (G2 §3.2) so both receipt builders export one shared
// implementation instead of each keeping a second copy.
export function sameHighWaterMark(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// Recompute an evidence object's digest over all of its fields except
// evidenceDigest itself. A tampered field changes the digest.
export function recomputeV5EvidenceDigest(evidence) {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
    throw v5Error("freeze_v5_evidence_missing", "V-5 evidence must be an object");
  }
  const { evidenceDigest, ...unsigned } = evidence;
  return digestJson(unsigned);
}

function hwmMismatchDetail(fresh, receiptHwm) {
  const receiptByTable = new Map((receiptHwm?.tables ?? []).map((entry) => [entry.table, entry]));
  const freshByTable = new Map((fresh?.tables ?? []).map((entry) => [entry.table, entry]));
  const tables = [...new Set([...receiptByTable.keys(), ...freshByTable.keys()])].sort();
  const tableDiffs = [];
  for (const table of tables) {
    const receiptEntry = receiptByTable.get(table);
    const freshEntry = freshByTable.get(table);
    const receiptRowCount = receiptEntry?.rowCount ?? 0;
    const freshRowCount = freshEntry?.rowCount ?? 0;
    if (receiptEntry === undefined || freshEntry === undefined
      || receiptRowCount !== freshRowCount
      || (receiptEntry?.maxUpdatedAt ?? null) !== (freshEntry?.maxUpdatedAt ?? null)) {
      tableDiffs.push({ table, receiptRowCount, freshRowCount, rowCountDiff: freshRowCount - receiptRowCount });
    }
  }
  return { tableDiffs, totalRowsDiff: (fresh?.totalRows ?? 0) - (receiptHwm?.totalRows ?? 0) };
}

export function verifyV5FreezeHwm(db, {
  snapshotId,
  freezeReceipt,
  frozenEpoch,
  intent = null,
  drainDigest = null,
  observedBy,
  evidenceKind,
  freshHwm,
  now = () => new Date(),
  expiresAt,
  expectedReceiptDigest,
} = {}) {
  if (evidenceKind !== "c1" && evidenceKind !== "master") {
    throw v5Error("freeze_v5_evidence_missing", "V-5 verification requires evidenceKind 'c1' or 'master'");
  }
  // PR-6 adds the R1 observation to both kinds. Check #1/#2 callers
  // keep passing their own observedBy values; this only permits the
  // new "v5-r1" value, it changes no existing acceptance.
  const allowedObservedBy = evidenceKind === "c1"
    ? [V5_OBSERVED_BY.PREPARE, V5_OBSERVED_BY.COMMIT, V5_OBSERVED_BY.R1]
    : [V5_OBSERVED_BY.MASTER_PRECOMMIT, V5_OBSERVED_BY.COMMIT, V5_OBSERVED_BY.R1];
  if (!allowedObservedBy.includes(observedBy)) {
    throw v5Error("freeze_v5_evidence_missing", `V-5 evidence kind '${evidenceKind}' requires observedBy ${allowedObservedBy.join(" or ")}`);
  }
  if (evidenceKind === "master"
    && ((intent !== null && intent !== undefined) || (drainDigest !== null && drainDigest !== undefined))) {
    throw v5Error("freeze_v5_evidence_missing", "master-side V-5 evidence must not carry intent or drainDigest (B4-D4 option A)");
  }
  if (typeof snapshotId !== "string" || snapshotId.length === 0) {
    throw v5Error("freeze_v5_evidence_missing", "V-5 verification requires a non-empty snapshotId");
  }
  if (!Number.isInteger(frozenEpoch) || frozenEpoch < 1) {
    throw v5Error("freeze_v5_round_mismatch", "V-5 verification requires a positive integer frozenEpoch");
  }
  if (!freezeReceipt || typeof freezeReceipt !== "object" || Array.isArray(freezeReceipt)) {
    throw v5Error("freeze_v5_receipt_unavailable", "V-5 verification requires the T1 freeze receipt");
  }
  // Definition mismatch is reported as a definition mismatch, never
  // as a moved HWM and never via the generic receipt-invalid code: a
  // v1 receipt, an unknown definition, or a missing marker are all
  // refused here, before verifyFreezeReceipt runs (G2 §3.5 5.3).
  if (freezeReceipt.hwmDefinition !== HWM_DEFINITION) {
    throw v5Error("freeze_v5_hwm_definition_mismatch", `V-5 requires hwm definition ${HWM_DEFINITION}, got ${freezeReceipt.hwmDefinition}`);
  }
  try {
    verifyFreezeReceipt(freezeReceipt);
  } catch (error) {
    throw v5Error("freeze_v5_receipt_invalid", `V-5 freeze receipt failed verification: ${error?.message ?? "invalid receipt"}`);
  }
  if (freezeReceipt.snapshotId !== snapshotId) {
    throw v5Error("freeze_v5_round_mismatch", "V-5 freeze receipt snapshotId does not match this round");
  }
  if (expectedReceiptDigest !== undefined && freezeReceipt.receiptDigest !== expectedReceiptDigest) {
    throw v5Error("freeze_v5_round_mismatch", "V-5 freeze receipt digest does not match the current T1 tip");
  }
  // B4-F1: receipt.epoch is the pre-freeze epoch; frozenEpoch is one
  // higher. Never read receipt.epoch as the frozen epoch.
  if (freezeReceipt.epoch !== frozenEpoch - 1) {
    throw v5Error("freeze_v5_round_mismatch", `V-5 freeze receipt epoch ${freezeReceipt.epoch} does not precede frozenEpoch ${frozenEpoch}`);
  }
  const observedAt = resolveNowMs(now);
  const receiptTimestampMs = Date.parse(freezeReceipt.timestamp);
  if (Number.isNaN(receiptTimestampMs) || observedAt < receiptTimestampMs) {
    throw v5Error("freeze_v5_evidence_stale", "V-5 observation predates the T1 freeze receipt");
  }
  if (expiresAt !== undefined && observedAt >= expiresAt) {
    throw v5Error("freeze_v5_evidence_stale", "V-5 observation is outside the handoff window");
  }
  let fresh;
  if (freshHwm !== undefined) {
    // Check #1 callback path: the caller bound the read to the real
    // source database. The value is still validated and compared here;
    // only the read itself is delegated.
    if (!freshHwm || typeof freshHwm !== "object" || !Array.isArray(freshHwm.tables)
      || !Number.isInteger(freshHwm.totalRows)) {
      throw v5Error("freeze_v5_read_failed", "V-5 supplied fresh HWM is malformed");
    }
    fresh = freshHwm;
  } else {
    if (!db || typeof db.prepare !== "function") {
      throw v5Error("freeze_v5_read_failed", "V-5 verification requires a database handle or a supplied fresh HWM");
    }
    try {
      fresh = readHighWaterMark(db);
    } catch (error) {
      throw v5Error("freeze_v5_read_failed", `V-5 high-water-mark read failed: ${error?.message ?? "read error"}`);
    }
  }
  if (!sameHighWaterMark(fresh, freezeReceipt.highWaterMark)) {
    // R1 rejection receipt (H1 §2.2 S-1; PR-6 acceptance ④): the
    // refusal itself carries the out-of-band record — code, detail,
    // observedBy, both HWM digests and the observation timestamp —
    // so a caller that catches it can save the rejection verbatim
    // without re-deriving anything from a summary. Additive only:
    // checks #1/#2 read .code/.detail and are unaffected.
    const mismatch = v5Error("freeze_v5_hwm_mismatch", "fresh high-water mark does not match the T1 freeze receipt", hwmMismatchDetail(fresh, freezeReceipt.highWaterMark));
    mismatch.observedBy = observedBy;
    mismatch.freshHwmDigest = digestJson(fresh);
    mismatch.receiptHwmDigest = digestJson(freezeReceipt.highWaterMark);
    mismatch.observedAt = observedAt;
    mismatch.observedAtIso = new Date(observedAt).toISOString();
    throw mismatch;
  }
  // V5Evidence: pure data, never written to the source database. The
  // evidenceDigest covers every other field (canonicalJson + SHA-256,
  // the same algorithm as receiptDigest / reportDigest).
  const evidence = {
    evidenceKind,
    snapshotId,
    freezeReceiptDigest: freezeReceipt.receiptDigest,
    hwmDefinition: HWM_DEFINITION,
    frozenEpoch,
    ...(evidenceKind === "c1" ? { intent: intent ?? null, drainDigest: drainDigest ?? null } : {}),
    freshHwm: fresh,
    freshHwmDigest: digestJson(fresh),
    receiptHwmDigest: digestJson(freezeReceipt.highWaterMark),
    observedAt,
    observedAtIso: new Date(observedAt).toISOString(),
    observedBy,
  };
  return { passed: true, evidence: { ...evidence, evidenceDigest: digestJson(evidence) } };
}

// G2 check #2 (PR-5): the T2 commit gate. The coordinator calls this
// inside switchToD1, in the same BEGIN IMMEDIATE transaction as the
// state transition, with the frozen epoch read live from the authority
// row (B4-F1). Steps, in order:
//   1. the T1 receipt and the prepare evidence must both be present;
//   2. the prepare evidence must be the prepare/precommit observation
//      for this side, with a digest that recomputes;
//   3. the evidence must bind this round, this T1 tip, and this
//      frozen epoch (cross-round evidence never passes);
//   4. the evidence must not predate the T1 receipt;
//   5. the two-sided report's V-5 item must cite exactly this
//      evidence (detail === `v5:<evidenceDigest>`);
//   6. the HWM is re-read from this transaction and compared with
//      the T1 receipt — the authoritative step. The report and the
//      evidence agreeing with each other is never enough on its own.
// Returns { commitEvidence, prepareEvidenceDigest }. commitEvidence is
// the fresh in-transaction observation (observedBy 'v5-commit'); the
// caller records its freshHwmDigest in the T2 gateRefs.
export function verifyV5CommitGate(db, {
  snapshotId,
  frozenEpoch,
  freezeReceipt,
  v5PrepareEvidence,
  verificationReport,
  evidenceKind,
  expectedReceiptDigest,
  now = () => new Date(),
} = {}) {
  if (!freezeReceipt || typeof freezeReceipt !== "object" || Array.isArray(freezeReceipt)) {
    throw v5Error("freeze_v5_receipt_unavailable", "T2 requires the T1 freeze receipt");
  }
  if (!v5PrepareEvidence || typeof v5PrepareEvidence !== "object" || Array.isArray(v5PrepareEvidence)) {
    throw v5Error("freeze_v5_evidence_missing", "T2 requires the V-5 prepare evidence");
  }
  const expectedObservedBy = evidenceKind === "c1" ? V5_OBSERVED_BY.PREPARE : V5_OBSERVED_BY.MASTER_PRECOMMIT;
  if (v5PrepareEvidence.evidenceKind !== evidenceKind || v5PrepareEvidence.observedBy !== expectedObservedBy) {
    throw v5Error("freeze_v5_evidence_missing", `T2 requires ${expectedObservedBy} evidence for side '${evidenceKind}'`);
  }
  if (typeof v5PrepareEvidence.evidenceDigest !== "string" || !V5_DIGEST_RE.test(v5PrepareEvidence.evidenceDigest)
    || recomputeV5EvidenceDigest(v5PrepareEvidence) !== v5PrepareEvidence.evidenceDigest) {
    throw v5Error("freeze_v5_evidence_missing", "V-5 prepare evidence digest is missing or does not match its contents");
  }
  if (v5PrepareEvidence.snapshotId !== snapshotId
    || v5PrepareEvidence.freezeReceiptDigest !== freezeReceipt.receiptDigest
    || v5PrepareEvidence.frozenEpoch !== frozenEpoch
    || v5PrepareEvidence.hwmDefinition !== HWM_DEFINITION) {
    throw v5Error("freeze_v5_round_mismatch", "V-5 prepare evidence does not bind to this round");
  }
  if (expectedReceiptDigest !== undefined && freezeReceipt.receiptDigest !== expectedReceiptDigest) {
    throw v5Error("freeze_v5_round_mismatch", "V-5 freeze receipt digest does not match the current T1 tip");
  }
  const receiptTimestampMs = Date.parse(freezeReceipt.timestamp);
  if (typeof v5PrepareEvidence.observedAt !== "number" || Number.isNaN(receiptTimestampMs)
    || v5PrepareEvidence.observedAt < receiptTimestampMs) {
    throw v5Error("freeze_v5_evidence_stale", "V-5 prepare evidence predates the T1 freeze receipt");
  }
  const reported = verificationReport?.checks?.["V-5"];
  if (reported?.passed !== true || reported?.detail !== `v5:${v5PrepareEvidence.evidenceDigest}`) {
    throw v5Error("freeze_v5_report_mismatch", "two-sided verification report V-5 does not cite the supplied V-5 prepare evidence");
  }
  const { evidence: commitEvidence } = verifyV5FreezeHwm(db, {
    snapshotId,
    freezeReceipt,
    frozenEpoch,
    intent: v5PrepareEvidence.intent ?? null,
    drainDigest: v5PrepareEvidence.drainDigest ?? null,
    observedBy: V5_OBSERVED_BY.COMMIT,
    evidenceKind,
    now,
    expectedReceiptDigest,
  });
  return { commitEvidence, prepareEvidenceDigest: v5PrepareEvidence.evidenceDigest };
}

// G2 check #3 (PR-6): the R1 resume gate. The coordinator calls this
// inside resumeToD1, in the same BEGIN IMMEDIATE transaction as the
// state transition, with the frozen epoch read from the T1 log entry
// (B4-F1: the T1 entry's toEpoch is the FROZEN epoch; the receipt's
// epoch is one lower). Steps, in order:
//   1. the T1 receipt and the caller's R1 evidence must both be present;
//   2. the R1 evidence must be the "v5-r1" observation for this side,
//      with a digest that recomputes;
//   3. the evidence must bind this round, this T1 tip, and this
//      frozen epoch (cross-round evidence never passes);
//   4. the evidence must not predate the T1 receipt;
//   5. the two-sided reverification report's V-5 item must cite
//      exactly this evidence (detail === `v5:<evidenceDigest>`);
//   6. the HWM is re-read from this transaction and compared with
//      the T1 receipt — the authoritative step. The report and the
//      evidence agreeing with each other is never enough on its own.
// Returns { r1Evidence, r1EvidenceDigest }. r1Evidence is the fresh
// in-transaction observation (observedBy 'v5-r1'); the caller records
// its freshHwmDigest in the R1 gateRefs. r1EvidenceDigest is the
// caller's pre-evidence digest, kept for audit association only.
export function verifyV5ResumeGate(db, {
  snapshotId,
  frozenEpoch,
  freezeReceipt,
  v5R1Evidence,
  reverificationReport,
  evidenceKind,
  expectedReceiptDigest,
  now = () => new Date(),
} = {}) {
  if (!freezeReceipt || typeof freezeReceipt !== "object" || Array.isArray(freezeReceipt)) {
    throw v5Error("freeze_v5_receipt_unavailable", "R1 requires the T1 freeze receipt");
  }
  if (!v5R1Evidence || typeof v5R1Evidence !== "object" || Array.isArray(v5R1Evidence)) {
    throw v5Error("freeze_v5_evidence_missing", "R1 requires the V-5 R1 evidence");
  }
  if (v5R1Evidence.evidenceKind !== evidenceKind || v5R1Evidence.observedBy !== V5_OBSERVED_BY.R1) {
    throw v5Error("freeze_v5_evidence_missing", `R1 requires ${V5_OBSERVED_BY.R1} evidence for side '${evidenceKind}'`);
  }
  if (typeof v5R1Evidence.evidenceDigest !== "string" || !V5_DIGEST_RE.test(v5R1Evidence.evidenceDigest)
    || recomputeV5EvidenceDigest(v5R1Evidence) !== v5R1Evidence.evidenceDigest) {
    throw v5Error("freeze_v5_evidence_missing", "V-5 R1 evidence digest is missing or does not match its contents");
  }
  if (v5R1Evidence.snapshotId !== snapshotId
    || v5R1Evidence.freezeReceiptDigest !== freezeReceipt.receiptDigest
    || v5R1Evidence.frozenEpoch !== frozenEpoch
    || v5R1Evidence.hwmDefinition !== HWM_DEFINITION) {
    throw v5Error("freeze_v5_round_mismatch", "V-5 R1 evidence does not bind to this round");
  }
  if (expectedReceiptDigest !== undefined && freezeReceipt.receiptDigest !== expectedReceiptDigest) {
    throw v5Error("freeze_v5_round_mismatch", "V-5 freeze receipt digest does not match the current T1 tip");
  }
  const receiptTimestampMs = Date.parse(freezeReceipt.timestamp);
  if (typeof v5R1Evidence.observedAt !== "number" || Number.isNaN(receiptTimestampMs)
    || v5R1Evidence.observedAt < receiptTimestampMs) {
    throw v5Error("freeze_v5_evidence_stale", "V-5 R1 evidence predates the T1 freeze receipt");
  }
  const reported = reverificationReport?.checks?.["V-5"];
  if (reported?.passed !== true || reported?.detail !== `v5:${v5R1Evidence.evidenceDigest}`) {
    throw v5Error("freeze_v5_report_mismatch", "two-sided reverification report V-5 does not cite the supplied V-5 R1 evidence");
  }
  const { evidence: r1Evidence } = verifyV5FreezeHwm(db, {
    snapshotId,
    freezeReceipt,
    frozenEpoch,
    intent: v5R1Evidence.intent ?? null,
    drainDigest: v5R1Evidence.drainDigest ?? null,
    observedBy: V5_OBSERVED_BY.R1,
    evidenceKind,
    now,
    expectedReceiptDigest,
  });
  return { r1Evidence, r1EvidenceDigest: v5R1Evidence.evidenceDigest };
}
