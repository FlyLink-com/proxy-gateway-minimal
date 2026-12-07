import {checkSignedTargetReceipt} from './c1-target-offline.mjs';

const sha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const stopped = code => ({status:'stopped',code,trafficOpened:false});
const pending = operationId => ({status:'return_pending',operationId,trafficOpened:false});

export function pinC1ReturnWindow(window, pinned) {
  if (window === undefined) return undefined;
  const {intent,target,version,scope,notBefore,expiresAt} = window ?? {};
  if (intent !== pinned.intent || target !== pinned.target || version !== pinned.version
      || scope !== pinned.scope || !Number.isSafeInteger(notBefore)
      || !Number.isSafeInteger(expiresAt) || notBefore >= expiresAt) {
    throw new Error('c1_return_window_invalid');
  }
  return Object.freeze({intent,target,version,scope,notBefore,expiresAt});
}

export function c1ReturnWindowIsLive(window, now) {
  const observed = now();
  return !!window && Number.isSafeInteger(observed)
    && observed >= window.notBefore && observed < window.expiresAt;
}

// The BWH coordinator uses a durable reservation/CAS as the serialization
// boundary. The target is independently read every time, including after an
// ambiguous submission or a process restart.
export function createC1ReturnStage({source,target,pinned,publicKey,returnWindow,readReturnApproval,now=Date.now}) {
  const window = pinC1ReturnWindow(returnWindow,pinned);
  if (!window || typeof readReturnApproval !== 'function'
      || typeof target?.readReturn !== 'function' || typeof target?.apply !== 'function'
      || typeof source?.prepareT6Return !== 'function' || typeof source?.readT6Return !== 'function'
      || typeof source?.signT6Return !== 'function' || typeof source?.claimT6ReturnAttempt !== 'function'
      || typeof source?.finalizeT6Return !== 'function') {
    throw new Error('c1_return_unconfigured');
  }
  pinned = Object.freeze({...pinned});
  const matchesOperation = (observed,operation) => observed?.intent === operation.intent
    && observed.target === operation.targetId
    && observed.version === operation.targetVersion
    && observed.returnSourceProof === operation.operationId
    && observed.returnProof === operation.expectedReturnProof
    && observed.activationProof === operation.activationProof
    && observed.returnRecoveryProof === operation.recoveryProof
    && observed.returnRecoveryEpoch === operation.fromEpoch
    && observed.returnAcceptedEpoch === operation.recoveryAcceptedEpoch
    && observed.acceptedEpoch === operation.recoveryAcceptedEpoch
    && observed.authority === 'BWH' && observed.phase === 'BWH_ACTIVE'
    && observed.epoch === operation.toEpoch;

  return async rawBasis => {
    const basis = Object.freeze({...rawBasis});
    if (!Object.entries(pinned).every(([key,value]) => basis[key] === value)) return stopped('c1_return_binding_mismatch');

    let observed;
    try { observed = await target.readReturn(basis.intent); }
    catch { return stopped('c1_return_target_unverified'); }
    if (observed?.intent !== basis.intent || observed.target !== pinned.target
        || observed.version !== pinned.version || !sha256(observed.activationProof)) {
      return stopped('c1_return_target_unverified');
    }

    let operation;
    try {
      if (observed.returnProof) {
        if (!sha256(observed.returnSourceProof)) return stopped('c1_return_target_unverified');
        operation = source.readT6Return(observed.returnSourceProof,basis);
        if (!operation || !matchesOperation(observed,operation)) return stopped('c1_return_target_unverified');
        if (operation.status !== 'finalized' && !c1ReturnWindowIsLive(window,now)) return pending(operation.operationId);
      } else {
        if (!c1ReturnWindowIsLive(window,now)) return stopped('c1_return_window_expired');
        if (observed.authority !== 'D1' || observed.phase !== 'RECOVERY') return stopped('c1_return_target_not_in_recovery');
        // The current checkout has no scoped reverse-replay evidence verifier.
        if (observed.acceptedEpoch !== 0) return stopped('c1_return_reverse_reconciliation_required');
        const approval = await readReturnApproval(basis);
        if (!approval) return stopped('c1_return_approval_unavailable');
        operation = source.prepareT6Return(basis,{
          ...approval,
          activationProof:observed.activationProof,
          recoveryAcceptedEpoch:observed.acceptedEpoch,
          observedRecoveryEpoch:observed.epoch,
          returnExpiresAt:window.expiresAt,
        });
        if (operation.fromEpoch !== observed.epoch) return stopped('c1_return_target_epoch_mismatch');
        const receipt = source.signT6Return(operation.operationId,basis);
        const {proof} = checkSignedTargetReceipt(receipt.record,receipt.signature,{pinned,publicKey});
        if (!c1ReturnWindowIsLive(window,now)) return pending(operation.operationId);
        operation = source.claimT6ReturnAttempt(operation.operationId,proof);
        // A primary read at entry established the same RECOVERY epoch
        // and no committed return receipt. The target adapter deduplicates
        // this exact signed request, including a concurrent late commit.
        if (operation.expectedReturnProof !== proof) return pending(operation.operationId);
        try { await target.apply(receipt); }
        catch { /* Acknowledgment cannot establish whether D1 committed. */ }
        try { observed = await target.readReturn(basis.intent); }
        catch { return pending(operation.operationId); }
        if (!matchesOperation(observed,operation) || !c1ReturnWindowIsLive(window,now)) return pending(operation.operationId);
      }

      if (operation.status !== 'finalized') await source.finalizeT6Return(operation.operationId);
      // Read the source's durable receipt after commit, rather than
      // treating the return from the commit call as completion.
      const sourceReadback = source.readT6Return(operation.operationId,basis);
      if (sourceReadback?.status !== 'finalized' || !sha256(sourceReadback.sourceReceiptDigest)
          || sourceReadback.sourceAuthority?.authority !== 'BWH'
          || sourceReadback.sourceAuthority.phase !== 'BWH_ACTIVE'
          || sourceReadback.sourceAuthority.epoch !== operation.toEpoch
          || !matchesOperation(observed,sourceReadback)) return pending(operation.operationId);
      return {
        status:'returned',
        operationId:operation.operationId,
        epoch:operation.toEpoch,
        sourceReceiptDigest:sourceReadback.sourceReceiptDigest,
        targetReceiptDigest:observed.returnProof,
        trafficOpened:false,
      };
    } catch (error) {
      if (operation?.attempted) return pending(operation.operationId);
      return stopped(error?.code ?? 'c1_return_unverified');
    }
  };
}
