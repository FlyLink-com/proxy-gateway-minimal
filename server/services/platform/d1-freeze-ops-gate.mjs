// Boundary between the administrator UI and the host-owned one-shot journal.
// Browser input is never evidence that a recovery process exists.
const snapshotPattern = /^s2s-d1-freeze-\d{8}-[a-z0-9]{6,30}$/;
const unavailable = () => new Error("freeze_recovery_not_ready");
function validate(witness, authority, principal, now) {
  const expires = Date.parse(principal?.expiresAt);
  if (!principal?.sessionRef || !principal?.operatorRef || !Number.isSafeInteger(now) ||
      authority?.authority !== "BWH" || authority.phase !== "BWH_ACTIVE" ||
      !Number.isSafeInteger(authority.epoch) || !witness || witness.alive !== true ||
      witness.releasePinned !== true || witness.databasePinned !== true ||
      witness.writeRecoveryArmed !== true || witness.epoch !== authority.epoch ||
      witness.operatorRef !== principal.operatorRef || witness.sessionRef !== principal.sessionRef ||
      !snapshotPattern.test(witness.snapshotId ?? "") ||
      !Number.isSafeInteger(witness.restoreBy) || !Number.isSafeInteger(witness.verifyBy) ||
      !(now < witness.restoreBy && witness.restoreBy < witness.verifyBy && witness.verifyBy <= expires) ||
      (witness.safeUntil !== "until_outcome_known" &&
        (!Number.isSafeInteger(witness.safeUntil) || witness.safeUntil < witness.verifyBy))) throw unavailable();
  return {ready:true,snapshotId:witness.snapshotId,epoch:witness.epoch};
}

export async function getD1FreezeOpsStatus({driver,authority,principal,clock=Date.now}) {
  if (typeof driver?.peek !== "function" || typeof driver?.claim !== "function" || typeof driver?.archive !== "function") return {ready:false};
  try {
    return validate(await driver.peek({authority,principal}),authority,principal,clock());
  } catch { return {ready:false}; }
}

export async function claimD1FreezeOpsRound({driver,readAuthority,principal,snapshotId,clock=Date.now}) {
  if (!snapshotPattern.test(snapshotId ?? "") || typeof driver?.peek !== "function" ||
      typeof driver?.claim !== "function" || typeof driver?.archive !== "function" || typeof readAuthority !== "function") throw unavailable();
  const authority = readAuthority();
  const before = validate(await driver.peek({authority,principal}),authority,principal,clock());
  if (before.snapshotId !== snapshotId) throw unavailable();
  // The driver must atomically consume this host-owned ticket and record the
  // T1 intent before it returns. Unknown outcomes are not eligible for retry.
  const claimed = await driver.claim({authority,principal,snapshotId});
  if (claimed?.attemptRecorded !== true) throw unavailable();
  const after = validate(claimed, readAuthority(), principal, clock());
  if (after.snapshotId !== snapshotId || after.epoch !== before.epoch) throw unavailable();
  return after;
}
