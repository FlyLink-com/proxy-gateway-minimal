import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {resolve} from 'node:path';
import {planAppRecovery,planWatchdogLaunch,systemctlWasNotSpawned} from './l1-bwh-service-resume.mjs';

test('durable T5 and protected stopped app choose a start; queued/replacement app stays read-only',()=>{
  const before={active:true,pid:500,invocation:'original'};
  const x={guardMode:'armed',before,observed:{ActiveState:'inactive',SubState:'dead',MainPID:'0',Job:'0'}};
  assert.equal(planAppRecovery(x),'start');
  assert.equal(planAppRecovery({...x,guardMode:'idle'}),'observe');
  assert.equal(planAppRecovery({...x,observed:{...x.observed,Job:'217 /job/217'}}),'observe');
  assert.equal(planAppRecovery({...x,observed:{...x.observed,ActiveState:'activating'}}),'observe');
  const live={...x.observed,ActiveState:'active',SubState:'running',MainPID:'500',InvocationID:'original'};
  assert.equal(planAppRecovery({...x,observed:live}),'restart');
  assert.equal(planAppRecovery({...x,observed:{...live,InvocationID:'replacement'}}),'observe');
});
test('only one retry follows durable same-round proof that systemctl never spawned',async()=>{
  const p=resolve('nonexistent-bwh-systemctl-guarded-test');
  const run=promisify(execFile);
  await assert.rejects(run(p,[]),e=>systemctlWasNotSpawned(e,p));
  assert.equal(systemctlWasNotSpawned({path:p,code:1,syscall:'spawn '+p},p),false);
  assert.equal(systemctlWasNotSpawned({path:p,code:'ENOENT',syscall:'spawn '+p,killed:true},p),false);
  assert.equal(systemctlWasNotSpawned({path:p,code:'ENOENT',syscall:'open '+p},p),false);
  const mark={policySha:'a'.repeat(64),freezeDigest:'b'.repeat(64)};
  const first={...mark}, nonDispatch={...mark,kind:'systemctl_not_spawned'};
  assert.equal(planWatchdogLaunch(mark),'first');
  assert.equal(planWatchdogLaunch({...mark,first}),'stop');
  assert.equal(planWatchdogLaunch({...mark,first,nonDispatch}),'retry');
  assert.equal(planWatchdogLaunch({...mark,first,nonDispatch:{...nonDispatch,freezeDigest:'other'}}),'stop');
  assert.equal(planWatchdogLaunch({...mark,first,nonDispatch,retried:true}),'stop');
});
