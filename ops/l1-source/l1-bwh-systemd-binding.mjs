import { createHash } from 'node:crypto';
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { mountNativeSourceWindow, verifyNativeBinding } from './l1-native-source-change.mjs';

export const appUnit = 'proxy-gateway-candidate.service';
export const recoveryUnit = 'flylink-l1-bwh-recovery.service';
const systemctl = '/usr/bin/systemctl';
const root = '/etc/flylink/l1-restart';
const hex = /^[a-f0-9]{64}$/;
const id = /^s2s-d1-freeze-\d{8}-[a-z0-9]{6,30}$/;
function check(ok, message) { if (!ok) throw Error(message); }
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function trusted(path, directory = false) {
  check(realpathSync(path) === path, 'l1_indirect_trusted_path');
  const s = lstatSync(path);
  check((directory ? s.isDirectory() : s.isFile()) && s.uid === 0 && (s.mode & 0o022) === 0, 'l1_untrusted_path');
}
function readRoot(name) {
  for (const dir of ['/etc', '/etc/flylink', root]) trusted(dir, true);
  const path = join(root, name);
  trusted(path);
  return readFileSync(path);
}
export function readWindow() {
  check(process.platform === 'linux', 'l1_linux_only');
  const bytes = readRoot('source-window.json');
  const policy = JSON.parse(bytes);
  const { round, principal, releaseRoot, dbPath, runDir } = policy;
  check(policy.kind === 'l1-source-window-v1' && policy.enableNativeSource === true &&
    policy.unit === appUnit && policy.serviceUser === 'proxy-gateway' &&
    policy.socketPath === '/run/flylink-d1-source/ops.sock' &&
    hex.test(policy.releaseSha) && hex.test(policy.coordinatorSha) &&
    hex.test(policy.expectedUnitSha) && hex.test(policy.expectedRecoveryUnitSha) &&
    /^\/opt\/proxy-gateway-minimal-candidate\/releases\/[a-zA-Z0-9._-]+$/.test(releaseRoot) &&
    dbPath === '/opt/proxy-gateway-minimal-candidate/shared/state/subscription-control.sqlite' &&
    id.test(round?.snapshotId) && runDir === '/var/lib/flylink-l1-source/' + round.snapshotId &&
    Number.isSafeInteger(round.fromEpoch) && round.fromEpoch > 0 &&
    Number.isSafeInteger(round.restoreBy) && Number.isSafeInteger(round.verifyBy) && round.verifyBy > round.restoreBy &&
    typeof principal?.operatorRef === 'string' && principal.operatorRef.length > 0 &&
    typeof principal?.sessionRef === 'string' && principal.sessionRef.length > 0 &&
    Date.parse(principal.expiresAt) >= round.verifyBy, 'l1_invalid_window');
  return { policy, policySha: sha(bytes) };
}
export function requireDatabaseAndRelease(p) {
  for (const dir of ['/opt','/opt/proxy-gateway-minimal-candidate',dirname(p.releaseRoot),p.releaseRoot,dirname(p.runDir)]) trusted(dir,true);
  const coordinator = join(p.releaseRoot, 'server/services/platform/d1-card9-freeze-drain-coordinator.mjs');
  trusted(coordinator);
  check(sha(readFileSync(coordinator)) === p.coordinatorSha, 'l1_release_file_mismatch');
  check(realpathSync(p.dbPath) === p.dbPath && realpathSync(p.runDir) === p.runDir, 'l1_db_or_journal_indirect');
  const db = lstatSync(p.dbPath, { bigint: true }), dir = lstatSync(p.runDir);
  check(db.isFile() && dir.isDirectory() && dir.uid === process.geteuid() && (dir.mode & 0o077) === 0 &&
    p.dbIdentity === db.dev + ':' + db.ino, 'l1_db_or_journal_mismatch');
  return db;
}
const opts = { timeout: 2000, env: { PATH:'/usr/bin:/bin', LANG:'C', SYSTEMD_COLORS:'0' } };
function unitState(unit) {
  const out = execFileSync(systemctl, ['show','--no-pager','-p','MainPID,ActiveState,SubState,StatusText,InvocationID,User',unit],opts);
  return Object.fromEntries(out.toString().trimEnd().split('\n').map(line => {
    const i=line.indexOf('=');
    return [line.slice(0,i),line.slice(i+1)];
  }));
}
export function unitDigest(unit) {
  return sha(execFileSync(systemctl,['cat','--no-pager',unit],opts));
}
function pinnedProcess(u,p) {
  const pid = Number(u.MainPID);
  check(Number.isSafeInteger(pid) && pid > 1 && /^[0-9a-f]{32}$/.test(u.InvocationID) &&
    u.User === p.serviceUser && u.ActiveState === 'active' && u.SubState === 'running' &&
    realpathSync('/proc/' + pid + '/cwd') === p.releaseRoot, 'l1_unpinned_unit_process');
  return pid;
}
export function readActive(p) {
  const u = unitState(appUnit), pid = pinnedProcess(u,p);
  const systemdSha = unitDigest(appUnit);
  requireDatabaseAndRelease(p);
  check(JSON.stringify(unitState(appUnit)) === JSON.stringify(u), 'l1_application_changed');
  return { pid, invocation:u.InvocationID, unit:appUnit, active:true, systemdSha, releaseSha:p.releaseSha,
    dbIdentity:p.dbIdentity, user:u.User };
}
export function readRecovery(p,policySha) {
  const u = unitState(recoveryUnit), pid = pinnedProcess(u,p);
  check(u.StatusText === 'l1-ready:' + policySha && unitDigest(recoveryUnit) === p.expectedRecoveryUnitSha &&
    JSON.stringify(unitState(recoveryUnit)) === JSON.stringify(u), 'l1_recovery_not_ready');
  return { pid, alive:true, independent:true, releasePinned:true, databasePinned:true, writeRecoveryArmed:true,
    snapshotId:p.round.snapshotId, epoch:p.round.fromEpoch, dbIdentity:p.dbIdentity, restoreBy:p.round.restoreBy,
    verifyBy:p.round.verifyBy, safeUntil:'until_outcome_known' };
}
export function attachBwhSourceAtStartup(handle, { enabled = false, logger = console, interval = 1000,
  loadWindow = readWindow, validate = requireDatabaseAndRelease, active = readActive, recovery = readRecovery,
  guard = () => JSON.parse(readRoot('state.json')), mount = mountNativeSourceWindow, precheck = verifyNativeBinding } = {}) {
  if (!enabled) return handle;
  let timer, listener, pending, stopped = false;
  const tick = async () => {
    let attemptedMount = false;
    try {
      const { policy:p, policySha } = loadWindow();
      const db = validate(p);
      precheck({policy:p,active:active(p),guardState:guard(),ready:recovery(p,policySha)});
      attemptedMount = true;
      listener = await mount({
        state:handle.state, dbPath:p.dbPath, expectedIdentity:db, runDir:p.runDir, principal:p.principal,
        readPolicy:() => {
          const v = loadWindow();
          check(v.policySha === policySha, 'l1_policy_changed');
          return v.policy;
        },
        readActive:() => active(p), readGuard:guard, readRecovery:() => recovery(p,policySha)
      });
      logger.info?.('[l1-source] private socket mounted');
    } catch {
      if (attemptedMount) logger.warn?.('[l1-source] socket mount failed; no automatic retry');
      else if (!stopped) timer = setTimeout(poll,interval).unref();
    }
  };
  function poll() { if (!stopped) pending = tick(); }
  timer = setTimeout(poll,0).unref();
  return { ...handle, async stop(...args) {
    stopped = true;
    clearTimeout(timer);
    await pending;
    try {
      if (listener) await new Promise((resolve,reject) => listener.close(e=>e?reject(e):resolve()));
    } finally { await handle.stop(...args); }
  } };
}
