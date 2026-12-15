// Trusted host-side handoff. Never accept a ticket or path from the browser.
import { createHash } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const knownId = /^s2s-d1-freeze-\d{8}-[a-z0-9]{6,30}$/;
const hex = /^[a-f0-9]{64}$/;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fail = () => { throw new Error("freeze_host_handoff_unavailable"); };

function publishOnce(dir, name, bytes) {
  const temporary = join(dir, name + ".pending");
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try {
    linkSync(temporary, join(dir, name));
    if (process.platform !== "win32") {
      const d = openSync(dir, "r");
      try { fsyncSync(d); } finally { closeSync(d); }
    }
  } finally { unlinkSync(temporary); }
}

export function createD1FreezeHostHandoff({ runDir, ticket, inspectRecovery, inspectFrozen, clock = Date.now }) {
  const dir = realpathSync(runDir), st = lstatSync(dir);
  if (!st.isDirectory() || (process.platform !== "win32" && (st.uid !== process.geteuid() || (st.mode & 0o077) !== 0))
     || !knownId.test(ticket?.snapshotId ?? "") || !Number.isSafeInteger(ticket?.epoch) || ticket.epoch < 1
     || typeof ticket?.sessionRef !== "string" || !ticket.sessionRef || typeof ticket?.operatorRef !== "string" || !ticket.operatorRef
     || !Number.isSafeInteger(ticket.restoreBy) || !Number.isSafeInteger(ticket.verifyBy) || ticket.restoreBy >= ticket.verifyBy
     || typeof inspectRecovery !== "function" || typeof inspectFrozen !== "function") fail();
  const t = Object.freeze({ ...ticket });
  const attemptName = t.snapshotId + ".t1.attempt";
  const receiptName = t.snapshotId + ".t1.raw.json";
  const who = sha(JSON.stringify([t.operatorRef, t.sessionRef]));
  function claimed() {
    try { return JSON.parse(readFileSync(join(dir, attemptName))); }
    catch (e) { if (e.code === "ENOENT") return null; throw e; }
  }
  const matches = (p) => p?.sessionRef === t.sessionRef && p?.operatorRef === t.operatorRef
    && Date.parse(p.expiresAt) >= t.verifyBy;
  async function inspect({ authority, principal }) {
    if (!matches(principal) || authority?.authority !== "BWH" || authority.phase !== "BWH_ACTIVE" ||
       authority.epoch !== t.epoch || clock() >= t.restoreBy) return null;
    const p = await inspectRecovery(t);
    if (clock() >= t.restoreBy || p?.snapshotId !== t.snapshotId || p.epoch !== t.epoch ||
       p.restoreBy !== t.restoreBy || p.verifyBy !== t.verifyBy || p.alive !== true ||
       p.releasePinned !== true || p.databasePinned !== true || p.writeRecoveryArmed !== true ||
       p.safeUntil !== "until_outcome_known") return null;
    return {snapshotId:t.snapshotId,epoch:t.epoch,restoreBy:t.restoreBy,verifyBy:t.verifyBy,
      sessionRef:t.sessionRef,operatorRef:t.operatorRef,alive:true,releasePinned:true,databasePinned:true,
      writeRecoveryArmed:true,safeUntil:"until_outcome_known"};
  }
  return {
    async peek(input) { return claimed() ? null : inspect(input); },
    async claim(input) {
      if (input.snapshotId !== t.snapshotId || claimed()) return null;
      const ready = await inspect(input);
      if (!ready) return null;
      publishOnce(dir, attemptName, Buffer.from(JSON.stringify({
        kind:"t1",snapshotId:t.snapshotId,fromEpoch:t.epoch,principalDigest:who,utc:new Date(clock()).toISOString()
      })));
      return { ...ready, attemptRecorded:true };
    },
    async archive({ snapshotId, principal, bytes }) {
      if (snapshotId !== t.snapshotId || !matches(principal) || !Buffer.isBuffer(bytes) ||
          bytes.length < 1 || bytes.length > 4_000_000 || clock() >= t.restoreBy) fail();
      const marker = claimed();
      if (marker?.snapshotId !== snapshotId || marker.fromEpoch !== t.epoch || marker.principalDigest !== who) fail();
      const payload = JSON.parse(bytes.toString("utf8"));
      const digest = payload.freezeReceipt?.receiptDigest, coord = payload.coordinatorReceipt;
      const actual = await inspectFrozen(t);
      if (payload.schemaVersion !== "d1-freeze-execution/v1" || payload.transitionId !== "T1" ||
          payload.snapshotId !== snapshotId || coord?.snapshotId !== snapshotId || coord?.fromEpoch !== t.epoch ||
          coord?.toEpoch !== t.epoch+1 || payload.authority?.authority !== "BWH" ||
          payload.authority?.phase !== "FROZEN" || payload.authority?.epoch !== t.epoch+1 ||
          !hex.test(digest ?? "") || actual?.chainValid !== true || actual.identityPinned !== true ||
          actual.transitionId !== "T1" || actual.phase !== "FROZEN" || actual.snapshotId !== snapshotId ||
          actual.epoch !== t.epoch+1 || actual.freezeDigest !== digest || clock() >= t.restoreBy) fail();
      publishOnce(dir, receiptName, bytes);
      return { archived:true };
    }
  };
}
