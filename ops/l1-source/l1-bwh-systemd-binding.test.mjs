import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { attachBwhSourceAtStartup } from './l1-bwh-systemd-binding.mjs';

test('default startup never reads or mounts L1', async () => {
  const handle = { stop() {} };
  const bad = () => assert.fail('default startup touched L1');
  assert.equal(attachBwhSourceAtStartup(handle,{loadWindow:bad,validate:bad,mount:bad}),handle);
  await delay(15);
});

test('no active window leaves service available and stop cancels waiting', async () => {
  let checked = 0, closed = 0, mounted = 0;
  const h = attachBwhSourceAtStartup({ stop() { closed++; } },{
    enabled:true, interval:5, loadWindow() { checked++; throw Error('no policy'); },
    mount() { mounted++; }
  });
  await delay(30);
  assert.ok(checked > 0);
  await h.stop();
  const n=checked;
  await delay(20);
  assert.equal(checked,n);
  assert.equal(mounted,0);
  assert.equal(closed,1);
});

test('explicit wiring forwards the same window and cleans up with the application', async () => {
  const p={dbPath:'expected-db',runDir:'run',principal:{operatorRef:'ref'}};
  let policySha='pinned', opts;
  const closed=[];
  const h=attachBwhSourceAtStartup({state:{app:true},stop(){closed.push('application')}},{
    enabled:true,loadWindow:()=>({policy:p,policySha}),validate:()=>({dev:5n,ino:8n}),
    active:()=>({pid:1}),recovery:(p,sha)=>({p,sha}),guard:()=>({mode:'arming'}),
    mount:async args=>{opts=args;return {close(cb){closed.push('socket');cb()}};},
    logger:{},precheck() {}
  });
  for (let i=0;!opts&&i<20;i++) await delay(5);
  assert.equal(opts.state.app,true);
  assert.equal(opts.dbPath,p.dbPath);
  assert.deepEqual(opts.expectedIdentity,{dev:5n,ino:8n});
  assert.equal(opts.readRecovery().sha,'pinned');
  assert.equal(opts.readGuard().mode,'arming');
  assert.equal(opts.readPolicy(),p);
  policySha='changed';
  assert.throws(opts.readPolicy,/l1_policy_changed/);
  await h.stop();
  assert.deepEqual(closed,['socket','application']);
});

test('recovery unit is explicitly launched and does not stop or restart with the app', () => {
  const unit=readFileSync(new URL('./flylink-l1-bwh-recovery.service',import.meta.url),'utf8');
  assert.doesNotMatch(unit,/^(PartOf|BindsTo|Requires|Wants|WantedBy|RequiredBy|Also)\s*=/m);
  assert.match(unit,/^Type=notify$/m);
  assert.match(unit,/^Restart=no$/m);
  assert.match(unit,/^RestrictAddressFamilies=AF_UNIX$/m);
});

test('an attempted socket mount is never retried automatically', async () => {
  let attempted=0;
  const p={dbPath:'db',runDir:'run'};
  const h=attachBwhSourceAtStartup({stop(){}},{
    enabled:true,interval:5,loadWindow:()=>({policy:p,policySha:'s'}),validate:()=>({}),
    active:()=>({}), recovery:()=>({}),guard:()=>({}),precheck(){},logger:{},
    mount(){attempted++;throw Error('occupied socket');}
  });
  await delay(35);
  await h.stop();
  assert.equal(attempted,1);
});