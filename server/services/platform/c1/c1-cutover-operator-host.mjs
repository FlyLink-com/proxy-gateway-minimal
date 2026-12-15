import {createC1HostLock} from './c1-async-signed-stage.mjs';
import {createC1Operator} from './c1-cutover-operator.mjs';

// E4 D-7 (E4-IMPL-1): the operator's host lock, wired and pinned for the
// BWH one-shot cutover service.
//
// LOCK_PATH — pinned value (implementation pins it; use in production is
// subject to Yi's approval of this value — see the E4 implementation
// report). Parent verified live on BWH 2026-12-05:
//   /opt/proxy-gateway-minimal-candidate/protected
//     drwx------ proxy-gateway proxy-gateway (mode 0700, uid 999 — the
//     User= of the C1 one-shot services); a real directory, not a symlink.
//   The path itself is absolute and is not the root directory.
//   The stage lock path MUST be a different path: sharing one path would
//   make one side report `c1_lock_held` for the other's lock. The stage's
//   lockPath is caller-chosen (createC1ScopedHandoff({lockPath})); it must
//   never be set to this value.
//   Deployment requirement: the cutover service unit must allow writes to
//   the lock parent (e.g. ReadWritePaths under ProtectSystem=strict).
//   The pin is valid only while the candidate root above is the live BWH
//   layout — if the candidate root is rebuilt, the lock path must be
//   re-established before any cutover run, and any lock present before a
//   rebuild must first be resolved through the manual-release procedure.
export const CUTOVER_OPERATOR_LOCK_PATH='/opt/proxy-gateway-minimal-candidate/protected/c1-operator.lock';

// Default diagnose sink: one JSON line per event on stderr (the service
// log). Operator diagnose events carry the D-5 whitelist only — code,
// intent, target, where, status — never a signature, receipt, or proof.
// The `c1_operator_lock_held` event below is a second event class (D-7
// process identity): lockPath, pid, acquiredAt — likewise no receipt
// content.
export function createOperatorDiagnose(stream=process.stderr){
  return event=>{try{stream.write(JSON.stringify({ts:new Date().toISOString(),...event})+'\n');}catch{}};
}

// Build the operator with `createC1HostLock` as its `withOperatorLock`
// (E4 v2 §2.1 point 4). All other operator options pass through
// unchanged. `lockPath` defaults to the pinned value; callers that pass
// an explicit path (tests, rehearsal) get exactly that path instead —
// production composition must use the default.
export function createC1OperatorWithHostLock({lockPath=CUTOVER_OPERATOR_LOCK_PATH,diagnose,mode,source,target,pinned,now,readFinalDelta}={}){
  const log=diagnose??createOperatorDiagnose();
  const hostLock=createC1HostLock(lockPath);
  return createC1Operator({mode,source,target,pinned,now,readFinalDelta,diagnose:log,
    withOperatorLock:action=>hostLock(async ()=>{
      // Record the holding process the moment the lock is held (D-7 §3.1
      // item 3): pid + lock path + acquisition time. The run record
      // (basis + report) is the caller's; together they identify the
      // holder. This fires after mkdir succeeded, before the action runs.
      log({code:'c1_operator_lock_held',lockPath,pid:process.pid,acquiredAt:new Date().toISOString()});
      return action();
    })});
}
