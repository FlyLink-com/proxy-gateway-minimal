import {createHash} from 'node:crypto';
import {readFileSync,lstatSync,realpathSync,openSync,closeSync,fsyncSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {execFile,execFileSync} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {readWindow,readRecovery,unitDigest,appUnit,recoveryUnit} from './l1-bwh-systemd-binding.mjs';
import {loadPinnedRelease,observeBoundRound} from './l1-bwh-t5-bound-adapter.mjs';
import {digest,openRootGuard} from './l1-restart-state-control.mjs';
import {openRun,restartOnce} from './l1-source-journal.mjs';
import {createBwhHealthProbe,readBwhInstance} from './l1-bwh-recovery-health.mjs';
import {sealFrozenSnapshot} from './l1-bwh-snapshot-seal.mjs';
import {consumeD1FreezeHostReceipt} from '../../server/services/platform/d1-freeze-host-receipt.mjs';
import {callD1SourceOpsLocal} from '../../server/services/platform/d1-source-ops-local.mjs';
import {runD1SourceCli} from '../d1-source-cli.mjs';
import tables from './v03-source-tables.json' with {type:'json'};

const invoke=promisify(execFile);
const ctl='/usr/bin/systemctl';
const guardDir='/etc/flylink/l1-restart';
const sha=x=>createHash('sha256').update(x).digest('hex');
const check=(ok,reason)=>{if(!ok)throw Error(reason);};
// This is the exact source version exercised with the credential-HWM seal in isolation.
// The incumbent #924 executor can restore T5, but cannot supply this seal evidence.
const testedSealerExecutors=new Set(['8e01ffab15ee83f35ee24093bff7ffa8c3b037512fa040e8c8f0479472295b3d']);
export function acceptsSealExecutor(bytes){return testedSealerExecutors.has(sha(bytes));}
const props=(unit,name)=>execFileSync(ctl,['show',unit,'-p',name,'--value'],{encoding:'utf8',timeout:3000}).trim();
function directory(path,owner,privateMode=false){
  const s=lstatSync(path);
  check(realpathSync(path)===path&&s.isDirectory()&&s.uid===owner&&(s.mode&(privateMode?0o077:0o022))===0,'untrusted_execution_directory');
}
function pin(p,appUid) {
  for(const x of ['/opt','/opt/proxy-gateway-minimal-candidate',dirname(p.releaseRoot),p.releaseRoot,dirname(p.runDir)])directory(x,0);
  directory(p.runDir,appUid,true);
  const db=lstatSync(p.dbPath,{bigint:true});
  check(realpathSync(p.dbPath)===p.dbPath&&db.isFile()&&p.dbIdentity===db.dev+':'+db.ino,'untrusted_db_identity');
  return db;
}
function writeOnce(dir, name, payload){
  const f=openSync(join(dir,name),'wx',0o600);
  try{writeFileSync(f,JSON.stringify(payload)+'\n');fsyncSync(f);}finally{closeSync(f);}
  const d=openSync(dir,'r');try{fsyncSync(d);}finally{closeSync(d);}
}
const appUid=()=>Number(execFileSync('/usr/bin/id',['-u','proxy-gateway'],{encoding:'utf8',timeout:3000}).trim());
const statusFlags=(dir,id)=>Object.fromEntries(['cli-run','t1.attempt','t1.raw.json','seal.json','t5.attempt','restart.attempt','cli-result.json'].map(f=>{
  try{return [f,lstatSync(join(dir,id+'.'+f)).isFile()];}
  catch(e){if(e.code==='ENOENT')return [f,false];throw e;}
}));

async function resolveRound(){
  const {policy:p,policySha}=readWindow();
  const uid=appUid();
  check(Number.isSafeInteger(uid)&&uid>0,'unknown_service_uid');
  const identity=pin(p,uid), api=await loadPinnedRelease(p.releaseRoot,p.coordinatorSha);
  return {p,policySha,identity,api,uid};
}
function witness(bound){
  const {p,identity,api,uid}=bound;
  pin(p,uid);
  return observeBoundRound({dbPath:p.dbPath,api,expectedIdentity:identity,snapshotId:p.round.snapshotId,fromEpoch:p.round.fromEpoch});
}

export function createHost(){
  let b, before;
  const root=()=>check(process.platform==='linux'&&process.geteuid()===0,'local_root_required');
  const rootGuard=()=>openRootGuard(guardDir);
  const validatePolicy=()=>check(readWindow().policySha===b.policySha,'window_policy_changed');
  const scoped=r=>check(b?.p.round.snapshotId===r.snapshotId&&b.p.round.fromEpoch===r.fromEpoch,'wrong_bound_round');
  const child=async(command,timeout)=>{
    const script=fileURLToPath(new URL('./bwh-source-round.mjs',import.meta.url));
    check(realpathSync(script)===join(b.p.releaseRoot,'ops/l1-source/bwh-source-round.mjs'),'cli_not_from_bound_release');
    const {stdout}=await invoke('/usr/sbin/runuser',['-u','proxy-gateway','--','/usr/bin/node',script,'_private',command,b.policySha],{timeout,maxBuffer:16384});
    return JSON.parse(stdout);
  };
  return {
    async preflight(){
      try {
        root(); b=await resolveRound();
        const {p}=b, r=p.round;
        const executor=join(p.releaseRoot,'server/services/platform/d1-freeze-executor.mjs');
        if(!acceptsSealExecutor(readFileSync(executor)))return {state:'STOP',reason:'executor_lacks_verified_native_seal_evidence'};
        if(!(Date.now()<r.restoreBy&&r.restoreBy<r.verifyBy))return {state:'STOP',reason:'window_not_live'};
        before=readBwhInstance();
        check(before.active&&realpathSync('/proc/'+before.pid+'/cwd')===p.releaseRoot&&unitDigest(appUnit)===p.expectedUnitSha,
          'application_release_mismatch');
        check(props(appUnit,'ExecCondition').includes(join(p.releaseRoot,'ops/l1-source/l1-bwh-restart-condition.mjs')),'restart_gate_not_installed');
        const g=rootGuard().read(), w=witness(b);
        check(g.mode==='arming'&&g.dbIdentity===p.dbIdentity&&g.round?.snapshotId===r.snapshotId&&g.round.fromEpoch===r.fromEpoch&&
          w.phase==='BWH_ACTIVE'&&w.authority==='BWH'&&w.chainValid===true&&w.epoch===r.fromEpoch,'source_or_restart_guard_not_armed');
        check(!Object.values(statusFlags(p.runDir,r.snapshotId)).some(Boolean),'already_attempted');
        const recovery=readRecovery(p,b.policySha);
        check(recovery.pid!==before.pid&&props(recoveryUnit,'ActiveState')==='active','recovery_not_independent');
        const seen=await child('socket-status',8000);
        check(seen.ready===true&&seen.snapshotId===r.snapshotId&&seen.epoch===r.fromEpoch,'private_socket_not_ready');
        validatePolicy();
        return {ready:true,round:r};
      }catch{return {state:'STOP',reason:'host_window_restart_guard_or_recovery_not_ready'};}
    },
    async status(){
      try{
        root(); const x=await resolveRound(), r=x.p.round, w=witness(x);
        const flags=statusFlags(x.p.runDir,r.snapshotId);
        const exact=w.identityPinned===true&&w.chainValid===true&&w.snapshotId===r.snapshotId;
        return {state:'STATUS',snapshotId:r.snapshotId,phase:w.phase,epoch:w.epoch,exactRound:exact,
          sameRoundT5:exact&&w.transitionId==='T5'&&w.exactT1Link===true,flags,retry:false};
      }catch{return {state:'STATUS_UNAVAILABLE',retry:false};}
    },
    claim(r){scoped(r);validatePolicy();writeOnce(b.p.runDir,r.snapshotId+'.cli-run',{utc:new Date().toISOString()});},
    async submit(r){scoped(r);validatePolicy();return child('submit',Math.max(1,r.restoreBy-Date.now())+1000);},
    observe(r){scoped(r);return witness(b);},
    proveNoAttempt(r,w){scoped(r);return w?.phase==='BWH_ACTIVE'&&w.chainValid===true&&w.authority==='BWH'&&w.epoch===r.fromEpoch&&!openRun(b.p.runDir,r.snapshotId).attempted('t1');},
    confirmT1(r,w){
      scoped(r);
      check(openRun(b.p.runDir,r.snapshotId).attempted('t1'),'missing_t1_attempt');
      const g=rootGuard(),s=g.read();
      g.apply({expectedDigest:digest(s),inputs:{action:'confirm-t1',dbIdentity:b.p.dbIdentity,round:r,witness:w,attempted:true}});
    },
    capture(r){scoped(r);return child('capture',Math.max(1,r.restoreBy-Date.now())+1000);},
    async restoreApplication(r,w){
      scoped(r);
      const p=b.p,g=rootGuard(),s=g.read();
      check(s.mode==='armed'&&s.dbIdentity===p.dbIdentity&&s.round?.freezeDigest===w.freezeDigest&&s.round?.snapshotId===r.snapshotId,'restart_hold_unverified');
      const health=createBwhHealthProbe({releaseRoot:p.releaseRoot,startSha:sha(readFileSync(join(p.releaseRoot,'server/start.mjs'))),before});
      const current=readBwhInstance();
      const sameActive=()=>{const x=readBwhInstance();return x.active&&x.pid===before.pid&&x.invocation===before.invocation;};
      const receipt=current.active&&current.pid===before.pid&&current.invocation===before.invocation ? await restartOnce({journal:openRun(p.runDir,r.snapshotId),...r,deadline:r.verifyBy,observe:()=>witness(b),health,
        requestRestart:({unit})=>{if(sameActive())return invoke(ctl,['restart',unit],{timeout:Math.max(1,r.verifyBy-Date.now())});}})
        : {restored:(await health({deadline:r.verifyBy})).newInstance===true};
      const fresh=witness(b);
      g.apply({expectedDigest:digest(s),inputs:{action:'finish-after-recovery',dbIdentity:p.dbIdentity,round:r,
        witness:{...fresh,applicationRestored:true},attempted:true}});
      return receipt;
    },
    record(out){writeOnce(b.p.runDir,out.snapshotId+'.cli-result.json',out);}
  };
}

export async function runPrivateChild([action,expectedSha,...extra]){
  check(extra.length===0&&process.platform==='linux'&&process.geteuid()===appUid(),'private_worker_identity_required');
  const b=await resolveRound(), {p,api,identity}=b;
  check(b.policySha===expectedSha,'private_worker_policy_changed');
  const r=p.round, left=r.restoreBy-Date.now();
  const send=(m,v)=>callD1SourceOpsLocal(p.socketPath,m,v,{timeoutMs:Math.max(1,r.restoreBy-Date.now())});
  let result;
  if(action==='socket-status')result=await runD1SourceCli(['status'],send);
  else {
    check(left>0&&openRun(p.runDir,r.snapshotId)&&statusFlags(p.runDir,r.snapshotId)['cli-run'],'private_worker_round_not_claimed');
    if(action==='submit')result=await runD1SourceCli(['start','--snapshot-id',r.snapshotId,'--epoch',String(r.fromEpoch)],send);
    else if(action==='capture'){
      result=await consumeD1FreezeHostReceipt({runDir:p.runDir,round:r,observe:()=>witness(b),
        capture:input=>sealFrozenSnapshot({...input,runDir:p.runDir,dbPath:p.dbPath,expectedIdentity:identity,api,tables,observe:()=>witness(b)})});
    }else throw Error('private_worker_command');
  }
  console.log(JSON.stringify(result));
}
