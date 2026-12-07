import { createHash } from "node:crypto";

const TABLE = "d1_t6_source_return";
const MAX_EPOCH = 2147483647;
const AUTHORITY_TABLES = new Set(["platform_writer_authority", "platform_agent_writer_authority"]);
const isDigest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isIdentity = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(value);
const isReference = value => typeof value === "string" && value.length <= 512
  && value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
const sha256 = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

// The ordinary authority writer retains its original transition set. This
// additional guard admits one T6 only while its coordinator transaction is
// applying an independently confirmed target receipt. An ordinary writer
// never sees a committed 'applying' record.
export function configureT6WriterGuard(db, authorityTable, ordinaryTransitions) {
  if (!AUTHORITY_TABLES.has(authorityTable)) fail("freeze_t6_guard_unconfigured");
  const trigger = authorityTable + "_transition_guard";
  db.prepare("DROP TRIGGER main." + trigger).run();
  db.prepare(
    "CREATE TRIGGER main." + trigger + "\n" +
    "BEFORE UPDATE ON " + authorityTable + "\n" +
    "WHEN NEW.id IS NOT 1 OR typeof(NEW.epoch) != 'integer'\n" +
    "  OR NEW.epoch IS NOT OLD.epoch + 1 OR NEW.epoch > " + MAX_EPOCH + "\n" +
    "  OR (OLD.phase = 'RECOVERY' AND NEW.phase = 'D1_ACTIVE' AND EXISTS (\n" +
    "    SELECT 1 FROM " + TABLE + " WHERE writer_table = '" + authorityTable + "'\n" +
    "      AND recovery_epoch = OLD.epoch AND state IN ('pending', 'applying')\n" +
    "  ))\n" +
    "  OR NOT coalesce((" + ordinaryTransitions + ") OR (\n" +
    "    OLD.phase = 'RECOVERY' AND NEW.phase = 'BWH_ACTIVE' AND NEW.authority = 'BWH'\n" +
    "    AND EXISTS (SELECT 1 FROM " + TABLE + " WHERE writer_table = '" + authorityTable + "'\n" +
    "      AND recovery_epoch = OLD.epoch AND recovery_ref = OLD.receipt_ref\n" +
    "      AND state = 'applying' AND target_proof IS NOT NULL AND source_ref = NEW.receipt_ref)\n" +
    "  ), 0)\n" +
    "BEGIN SELECT raise(abort, 'writer_authority_transition_denied'); END"
  ).run();
}

const T6_JOURNAL_GUARDS = `
CREATE TRIGGER IF NOT EXISTS main.d1_t6_source_return_insert_guard
BEFORE INSERT ON d1_t6_source_return
WHEN NEW.state != 'pending' OR NEW.attempted != 0 OR NEW.expected_return_proof IS NOT NULL
  OR NEW.target_proof IS NOT NULL OR NEW.source_ref IS NOT NULL OR NEW.source_receipt_digest IS NOT NULL
  OR EXISTS (SELECT 1 FROM d1_t6_source_return
    WHERE writer_table = NEW.writer_table AND (recovery_epoch = NEW.recovery_epoch
      OR operation_id = NEW.operation_id OR (snapshot_id = NEW.snapshot_id AND rejection_proof = NEW.rejection_proof)))
BEGIN SELECT raise(abort, 't6_source_reservation_insert_denied'); END;
CREATE TRIGGER IF NOT EXISTS main.d1_t6_source_return_update_guard
BEFORE UPDATE ON d1_t6_source_return
WHEN NEW.writer_table IS NOT OLD.writer_table OR NEW.recovery_epoch IS NOT OLD.recovery_epoch
  OR NEW.recovery_ref IS NOT OLD.recovery_ref OR NEW.snapshot_id IS NOT OLD.snapshot_id
  OR NEW.rejection_proof IS NOT OLD.rejection_proof OR NEW.operation_id IS NOT OLD.operation_id
  OR NEW.reservation IS NOT OLD.reservation OR NOT coalesce((
    OLD.state = 'pending' AND OLD.attempted = 0 AND NEW.state = 'pending' AND NEW.attempted = 1
      AND NEW.expected_return_proof IS NOT NULL AND NEW.target_proof IS NULL
      AND NEW.source_ref IS NULL AND NEW.source_receipt_digest IS NULL
  ) OR (
    OLD.state = 'pending' AND OLD.attempted = 1 AND NEW.state = 'applying' AND NEW.attempted = 1
      AND NEW.expected_return_proof IS OLD.expected_return_proof AND NEW.target_proof = OLD.expected_return_proof
      AND NEW.source_ref IS NOT NULL AND NEW.source_receipt_digest IS NULL
  ) OR (
    OLD.state = 'applying' AND NEW.state = 'finalized' AND NEW.attempted = 1
      AND NEW.expected_return_proof IS OLD.expected_return_proof AND NEW.target_proof IS OLD.target_proof
      AND NEW.source_ref IS OLD.source_ref AND NEW.source_receipt_digest IS NOT NULL
  ), 0)
BEGIN SELECT raise(abort, 't6_source_reservation_update_denied'); END;
CREATE TRIGGER IF NOT EXISTS main.d1_t6_source_return_delete_guard
BEFORE DELETE ON d1_t6_source_return
BEGIN SELECT raise(abort, 't6_source_reservation_delete_denied'); END;
`;

function ensureReturnJournal(db) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS main." + TABLE + " (\n" +
    "  writer_table TEXT NOT NULL CHECK (writer_table IN ('platform_writer_authority', 'platform_agent_writer_authority')),\n" +
    "  recovery_epoch INTEGER NOT NULL,\n" +
    "  recovery_ref TEXT NOT NULL,\n" +
    "  snapshot_id TEXT NOT NULL,\n" +
    "  rejection_proof TEXT NOT NULL,\n" +
    "  operation_id TEXT NOT NULL,\n" +
    "  reservation TEXT NOT NULL,\n" +
    "  state TEXT NOT NULL CHECK (state IN ('pending', 'applying', 'finalized')),\n" +
    "  attempted INTEGER NOT NULL DEFAULT 0 CHECK (attempted IN (0, 1)),\n" +
    "  expected_return_proof TEXT,\n" +
    "  target_proof TEXT,\n" +
    "  source_ref TEXT,\n" +
    "  source_receipt_digest TEXT,\n" +
    "  PRIMARY KEY (writer_table, recovery_epoch),\n" +
    "  UNIQUE (writer_table, operation_id),\n" +
    "  UNIQUE (writer_table, snapshot_id, rejection_proof)\n" +
    ") STRICT;"
  );
  db.exec(T6_JOURNAL_GUARDS);
}

function validateReturnInput(input) {
  const { intent, targetId, targetVersion, activationProof, returnExpiresAt, recoveryAcceptedEpoch,
    observedRecoveryEpoch, approvedRecoveryProof, yiApprovalRef, rejectionReceiptDigest, differenceExplanationsDigest,
    d1Disposition, credentialManifestDispositionRef } = input ?? {};
  if (![intent, targetId, targetVersion].every(isIdentity) || !isDigest(activationProof)
    || recoveryAcceptedEpoch !== 0 || !Number.isSafeInteger(returnExpiresAt) || returnExpiresAt <= 0
    || !Number.isSafeInteger(observedRecoveryEpoch) || observedRecoveryEpoch < 1 || observedRecoveryEpoch >= MAX_EPOCH) {
    fail("freeze_t6_binding_invalid");
  }
  if (!isDigest(approvedRecoveryProof) || !isReference(yiApprovalRef) || !isDigest(rejectionReceiptDigest)
    || !isDigest(differenceExplanationsDigest)
    || d1Disposition !== "flip-to-bwh" || !isReference(credentialManifestDispositionRef)) {
    fail("freeze_t6_gate_missing");
  }
  return { intent, targetId, targetVersion, activationProof, returnExpiresAt, recoveryAcceptedEpoch, observedRecoveryEpoch,
    approvedRecoveryProof, yiApprovalRef, rejectionReceiptDigest, differenceExplanationsDigest, d1Disposition, credentialManifestDispositionRef };
}

export function createT6SourceReturn({
  db, authorityTable, snapshotId, now, readWriterAuthority, readVerifiedLog, installGuard, issueReceipt, readT6Target,
}) {
  function assertConfigured() {
    if (typeof readT6Target !== "function") fail("freeze_t6_target_unconfigured");
  }

  function journalExists() {
    return !!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?").get(TABLE);
  }

  function getRow(operationId) {
    if (!isDigest(operationId)) fail("freeze_t6_operation_invalid");
    if (!journalExists()) return undefined;
    const row = db.prepare("SELECT * FROM main." + TABLE + " WHERE writer_table = ? AND operation_id = ?")
      .get(authorityTable, operationId);
    if (row) {
      row.request = JSON.parse(row.reservation);
      if (sha256(row.request) !== operationId || row.request.writerTable !== authorityTable
        || row.request.snapshotId !== snapshotId || row.request.recoveryEpoch !== row.recovery_epoch
        || row.request.rejectionReceiptDigest !== row.rejection_proof
        || (row.attempted === 1) !== isDigest(row.expected_return_proof)) {
        fail("freeze_t6_durable_state_invalid");
      }
    }
    return row;
  }

  function assertLive(returnExpiresAt) {
    const time = now().getTime();
    if (!Number.isFinite(time) || time >= returnExpiresAt) fail("freeze_t6_window_expired");
  }

  function projection(row, sourceAuthority) {
    const { intent, targetId, targetVersion, activationProof, returnExpiresAt, recoveryAcceptedEpoch, recoveryProof } =
      row.request;
    if (row.state === "applying") fail("freeze_t6_durable_state_invalid");
    return {
      operationId: row.operation_id, intent, targetId, targetVersion, activationProof, returnExpiresAt, recoveryAcceptedEpoch,
      fromEpoch: row.recovery_epoch, toEpoch: row.recovery_epoch + 1, recoveryProof,
      status: row.state, attempted: row.attempted === 1, expectedReturnProof: row.expected_return_proof,
      sourceAuthority, sourceReceiptDigest: row.source_receipt_digest,
    };
  }

  function verifyRecovery(row, entries, current) {
    const recovery = entries.at(-1);
    if (current?.phase !== "RECOVERY" || current.epoch !== row.recovery_epoch
      || recovery?.transitionId !== "T3" || recovery.snapshotId !== snapshotId
      || recovery.receiptRef !== row.recovery_ref || recovery.receiptDigest !== row.request.recoveryProof) {
      fail("freeze_t6_recovery_changed");
    }
  }

  function readT6Return(operationId) {
    return db.transaction(() => {
      const row = getRow(operationId);
      if (!row) return null;
      const entries = readVerifiedLog();
      const authority = readWriterAuthority(db);
      if (row.state === "pending") verifyRecovery(row, entries, authority);
      if (row.state === "finalized" && !entries.some(entry =>
        entry.transitionId === "T6" && entry.gateRefs?.operationId === row.operation_id
        && entry.receiptDigest === row.source_receipt_digest && entry.receiptRef === row.source_ref
        && entry.gateRefs?.targetProof === row.target_proof && row.target_proof === row.expected_return_proof)) {
        fail("freeze_t6_durable_state_invalid");
      }
      return projection(row, authority);
    })();
  }

  function prepareT6Return(input) {
    assertConfigured();
    const request = validateReturnInput(input);
    return db.transaction(() => {
      const entries = readVerifiedLog();
      const current = readWriterAuthority(db);
      const recovery = entries.at(-1);
      if (current?.phase !== "RECOVERY" || current.epoch !== request.observedRecoveryEpoch
        || recovery?.transitionId !== "T3" || recovery.snapshotId !== snapshotId
        || recovery.receiptDigest !== request.approvedRecoveryProof) {
        fail("freeze_t6_recovery_changed");
      }
      if (current.epoch >= MAX_EPOCH) fail("freeze_t6_epoch_exhausted");
      const reservation = { ...request, snapshotId, recoveryProof: recovery.receiptDigest,
        recoveryEpoch: current.epoch, writerTable: authorityTable };
      const operationId = sha256(reservation);
      const existing = getRow(operationId);
      if (existing) return projection(existing, current);
      assertLive(request.returnExpiresAt);

      ensureReturnJournal(db);
      const collision = db.prepare(
        "SELECT 1 FROM main." + TABLE + " WHERE writer_table = ? AND (recovery_epoch = ? OR (snapshot_id = ? AND rejection_proof = ?))"
      ).get(authorityTable, current.epoch, snapshotId, request.rejectionReceiptDigest);
      if (collision) fail("freeze_t6_reservation_conflict");
      installGuard(db);
      db.prepare(
        "INSERT INTO main." + TABLE + " (writer_table, recovery_epoch, recovery_ref, snapshot_id, rejection_proof, operation_id, reservation, state)" +
        " VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')"
      ).run(authorityTable, current.epoch, recovery.receiptRef, snapshotId,
        request.rejectionReceiptDigest, operationId, JSON.stringify(reservation));
      return projection(getRow(operationId), current);
    }).immediate();
  }

  function claimT6ReturnAttempt(operationId, expectedReturnProof) {
    assertConfigured();
    if (!isDigest(expectedReturnProof)) fail("freeze_t6_target_proof_invalid");
    return db.transaction(() => {
      let row = getRow(operationId);
      if (!row) fail("freeze_t6_operation_missing");
      const entries = readVerifiedLog();
      const current = readWriterAuthority(db);
      if (row.state !== "pending" || (row.attempted && row.expected_return_proof !== expectedReturnProof)) {
        fail("freeze_t6_reservation_conflict");
      }
      verifyRecovery(row, entries, current);
      if (row.attempted) return { ...projection(row, current), claimed: false };
      assertLive(row.request.returnExpiresAt);
      const changed = db.prepare(
        "UPDATE main." + TABLE + " SET attempted = 1, expected_return_proof = ? " +
        "WHERE writer_table = ? AND operation_id = ? AND state = 'pending' AND attempted = 0"
      ).run(expectedReturnProof, authorityTable, operationId);
      if (changed.changes !== 1) fail("freeze_t6_reservation_conflict");
      row = getRow(operationId);
      return { ...projection(row, current), claimed: true };
    }).immediate();
  }

  async function finalizeT6Return(operationId) {
    assertConfigured();
    const operation = readT6Return(operationId);
    if (!operation) fail("freeze_t6_operation_missing");
    if (operation.status === "finalized") return operation;
    if (!operation.attempted) fail("freeze_t6_target_unconfirmed");
    assertLive(operation.returnExpiresAt);

    const target = await readT6Target(Object.freeze(operation));
    if (target?.intent !== operation.intent || target.target !== operation.targetId || target.version !== operation.targetVersion
      || target.authority !== "BWH" || target.phase !== "BWH_ACTIVE" || target.epoch !== operation.toEpoch
      || target.activationProof !== operation.activationProof || target.acceptedEpoch !== operation.recoveryAcceptedEpoch
      || target.returnSourceProof !== operationId || target.returnProof !== operation.expectedReturnProof) {
      fail("freeze_t6_target_unconfirmed");
    }
    const targetProof = target.returnProof;

    return db.transaction(() => {
      const row = getRow(operationId);
      const entries = readVerifiedLog();
      const current = readWriterAuthority(db);
      if (row?.state === "finalized") {
        if (row.target_proof !== targetProof) fail("freeze_t6_reservation_conflict");
        return projection(row, current);
      }
      if (!row || row.state !== "pending" || row.attempted !== 1 || row.expected_return_proof !== targetProof) {
        fail("freeze_t6_reservation_conflict");
      }
      verifyRecovery(row, entries, current);
      const reservation = row.request;
      const at = now();
      if (!Number.isFinite(at.getTime()) || at.getTime() >= reservation.returnExpiresAt) fail("freeze_t6_window_expired");
      const sourceRef = sha256({ operationId, targetProof });
      const armed = db.prepare(
        "UPDATE main." + TABLE + " SET state = 'applying', target_proof = ?, source_ref = ? " +
        "WHERE writer_table = ? AND operation_id = ? AND state = 'pending'"
      ).run(targetProof, sourceRef, authorityTable, operationId);
      const released = db.prepare(
        "UPDATE main." + authorityTable + " SET authority = 'BWH', phase = 'BWH_ACTIVE', epoch = ?, updated_at = ?, receipt_ref = ? " +
        "WHERE id = 1 AND phase = 'RECOVERY' AND epoch = ? AND receipt_ref = ?"
      ).run(operation.toEpoch, at.toISOString(), sourceRef, row.recovery_epoch, row.recovery_ref);
      if (armed.changes !== 1 || released.changes !== 1) fail("freeze_t6_recovery_changed");
      const receipt = issueReceipt({
        transitionId: "T6", from: "RECOVERY", to: "BWH_ACTIVE",
        fromEpoch: current.epoch, toEpoch: operation.toEpoch, snapshotId, receiptRef: sourceRef,
        gateRefs: {
          operationId, target: reservation.targetId, targetProof, recoveryReceiptDigest: reservation.recoveryProof,
          recoveryEpoch: current.epoch, yiApprovalRef: reservation.yiApprovalRef,
          rejectionReceiptDigest: reservation.rejectionReceiptDigest,
          differenceExplanationsDigest: reservation.differenceExplanationsDigest,
          d1Disposition: reservation.d1Disposition, credentialManifestDispositionRef: reservation.credentialManifestDispositionRef,
        },
        now: () => at,
      });
      const finalized = db.prepare(
        "UPDATE main." + TABLE + " SET state = 'finalized', source_receipt_digest = ? " +
        "WHERE writer_table = ? AND operation_id = ? AND state = 'applying'"
      ).run(receipt.receiptDigest, authorityTable, operationId);
      if (finalized.changes !== 1) fail("freeze_t6_durable_state_invalid");
      return readT6Return(operationId);
    }).immediate();
  }

  return { prepareT6Return, readT6Return, claimT6ReturnAttempt, finalizeT6Return };
}
