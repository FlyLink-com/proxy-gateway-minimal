import { execFileSync } from 'node:child_process';
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { readWindow, requireDatabaseAndRelease, readActive, unitDigest, recoveryUnit } from './l1-bwh-systemd-binding.mjs';
import { loadPinnedRelease } from './l1-bwh-t5-bound-adapter.mjs';
import { runBwhRecovery } from './l1-bwh-host-recovery.mjs';

try {
  if (!process.env.NOTIFY_SOCKET || !process.env.INVOCATION_ID) throw Error('l1_supervisor_required');
  const {policy:p,policySha} = readWindow();
  const identity = requireDatabaseAndRelease(p);
  if (process.cwd() !== p.releaseRoot || unitDigest(recoveryUnit) !== p.expectedRecoveryUnitSha)
    throw Error('l1_recovery_unit_mismatch');
  const api = await loadPinnedRelease(p.releaseRoot,p.coordinatorSha);
  // Do not re-bind a started recovery to a new application PID or a new round.
  // An application exit after T1 must not prevent restoration of this database.
  const result = await runBwhRecovery({
    round:p.round, dbPath:p.dbPath, runDir:p.runDir, api, expectedIdentity:identity,
    verifyInstance() {
      if (readWindow().policySha !== policySha || readActive(p).systemdSha !== p.expectedUnitSha)
        throw Error('l1_recovery_start_binding_mismatch');
    },
    verifyTakeover(w) {
      const f='/etc/flylink/l1-restart/state.json', s=lstatSync(f);
      if (readWindow().policySha!==policySha || realpathSync(f)!==f || !s.isFile() || s.uid!==0 || (s.mode&0o022)!==0)
        throw Error('l1_recovery_takeover_untrusted');
      const g=JSON.parse(readFileSync(f,'utf8'));
      if(g.kind!=='l1-restart-control-v1'||g.dbIdentity!==p.dbIdentity||g.round?.snapshotId!==p.round.snapshotId||
        g.round?.fromEpoch!==p.round.fromEpoch||!['arming','armed'].includes(g.mode)||(g.mode==='armed'&&g.round.freezeDigest!==w.freezeDigest))
        throw Error('l1_recovery_takeover_wrong_window');
    },
    verifyRecoveryBinding() { requireDatabaseAndRelease(p); },
    verifySealed(round,witness) {
      if (witness?.phase !== 'FROZEN' || witness.transitionId !== 'T1') return false;
      const s = JSON.parse(readFileSync(join(p.runDir,round.snapshotId+'.seal.json'),'utf8'));
      return s.kind === 'l1-snapshot-seal-v1' && s.transitionId === 'T1' &&
        s.snapshotId === round.snapshotId && s.epoch === witness.epoch && s.freezeDigest === witness.freezeDigest &&
        /^[a-f0-9]{64}$/.test(s.sqliteSha) && /^[a-f0-9]{64}$/.test(s.nativeFreezeSha);
    },
    ready() {
      if (readWindow().policySha !== policySha) throw Error('l1_round_changed_before_ready');
      execFileSync('/usr/bin/systemd-notify',['--ready','--status=l1-ready:'+policySha],{timeout:5000});
    }
  });
  console.log(JSON.stringify({action:result.action,utc:new Date().toISOString()}));
  if (!['restored','no-freeze'].includes(result.action)) process.exitCode=1;
} catch {
  console.error('l1_bwh_recovery_not_confirmed');
  process.exitCode=1;
}
