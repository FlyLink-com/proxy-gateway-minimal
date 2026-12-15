// Detached recovery decision engine. The host runner supplies a protected
// journal, a fresh read-only witness, and the transaction-bound T5 adapter.
const id = /^s2s-d1-freeze-\d{8}-[a-z0-9]{6,30}$/;
const digest = /^[a-f0-9]{64}$/;
export function evaluateRecovery({round, witness, now, sourceSealed=false}) {
  if (!round || !id.test(round.snapshotId) || !Number.isSafeInteger(round.fromEpoch) ||
      round.fromEpoch < 1 || !Number.isSafeInteger(round.restoreBy) ||
      !Number.isSafeInteger(now)) throw Error('invalid_watchdog_round');
  if (!witness) return {action:'wait', reason:'read_unavailable'};
  if (witness.chainValid !== true || witness.identityPinned !== true || witness.authority !== 'BWH')
    return {action:'stop', reason:'untrusted_authority_witness'};
  const sameRound = witness.snapshotId === round.snapshotId &&
    witness.fromEpoch === round.fromEpoch && digest.test(witness.freezeDigest ?? '');
  if (witness.phase === 'BWH_ACTIVE' && witness.epoch === round.fromEpoch &&
      witness.afterSubmissionTerminal !== true) return {action:'wait', reason:'t1_may_still_commit'};
  if (witness.phase === 'BWH_ACTIVE' && witness.epoch === round.fromEpoch &&
      witness.afterSubmissionTerminal === true && witness.schedulerHealthy === true)
    return {action:'no-freeze', reason:'terminal_and_healthy'};
  if (sameRound && witness.phase === 'BWH_ACTIVE' && witness.epoch === round.fromEpoch + 2 &&
      witness.transitionId === 'T5' && witness.exactT1Link === true)
    return {action:'restored'};
  if (!sameRound || witness.phase !== 'FROZEN' || witness.epoch !== round.fromEpoch + 1 ||
      witness.transitionId !== 'T1') return {action:'stop', reason:'different_or_unknown_round'};
  if (sourceSealed !== true && now < round.restoreBy) return {action:'wait', reason:'capture_in_progress'};
  return {action:'recover', run:{snapshotId:round.snapshotId, fromEpoch:round.fromEpoch,
    frozenEpoch:witness.epoch, freezeDigest:witness.freezeDigest}};
}
export async function watchRecovery({round, hasAttempt, observe, sealed, claimRecovery, recover, clock=Date.now, sleep, interval=1000, signal}) {
  if (typeof claimRecovery!=='function') throw Error('missing_durable_recovery_claim');
  if (!Number.isSafeInteger(interval) || interval < 1) throw Error('invalid_poll_interval');
  while (!signal?.aborted) {
    if (await hasAttempt()) {
      let witness;
      try { witness=await observe(); } catch {}
      let sourceSealed=false;
      try { sourceSealed=(await sealed(witness))===true; } catch {}
      const decision=evaluateRecovery({round,witness,now:clock(),sourceSealed});
      if (decision.action==='recover') {
        // T5 adapter rechecks exact T1 inside an immediate transaction.
        // Never automatically retry an attempted mutation whose outcome is unknown.
        // The host must exclusively create and fsync an attempt marker here.
        if ((await claimRecovery(decision.run))!==true) throw Error('t5_already_attempted_do_not_retry');
        try { await recover(decision.run); } catch {}
        let after;
        try { after=await observe(); } catch {}
        const proof=evaluateRecovery({round,witness:after,now:clock()});
        if (proof.action!=='restored' || after.freezeDigest!==decision.run.freezeDigest)
          throw Error('t5_outcome_unverified_do_not_retry');
        return proof;
      }
      if (decision.action!=='wait') return decision;
    }
    // Reaching restoreBy is not proof of refusal: keep observing a potential late T1.
    await sleep(interval);
  }
  return {action:'stopped-unknown'};
}
