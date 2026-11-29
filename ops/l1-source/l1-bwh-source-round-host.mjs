import {createHash} from 'node:crypto';
import {readFileSync,lstatSync,realpathSync,openSync,closeSync,fsyncSync,writeFileSync,createReadStream} from 'node:fs';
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
import {normalizeNativeT1} from './l1-normalize-native-t1.mjs';
import {assertCredentialVersionTrackingInstalled,buildCredentialVersionManifest} from '../../server/services/platform/d1-stage2-credential-reconciliation.mjs';
import {planAppRecovery,planWatchdogLaunch,systemctlWasNotSpawned} from './l1-bwh-service-resume.mjs';
import tables from './v03-source-tables.json' with {type:'json'};

const invoke=promisify(execFile);
const ctl='/usr/bin/systemctl';
const guardDir='/etc/flylink/l1-restart';
const sha=x=>createHash('sha256').update(x).digest('hex');
const check=(ok,reason)=>{if(!ok)throw Error(reason);};
// This is the exact source version exercised with the credential-HWM seal in isolation.
// The incumbent #924 executor can restore T5, but cannot supply this seal evidence.
const testedSealerExecutors=new Set(['8e01ffab15ee83f35ee24093bff7ffa8c3b037512fa040e8c8f0479472295b3d']);
export function acceptsSealExecutor(bytes,approved){
  const actual=sha(bytes);
  return testedSealerExecutors.has(actual) ||
    (approved?.contract==='native-credential-hwm-seal-v1' && approved.executorSha256===actual &&
      /^[a-f0-9]{64}$/.test(approved?.verificationReceiptSha256??''));
}
const props=(unit,name)=>execFileSync(ctl,['show',unit,'-p',name,'--value'],{encoding:'utf8',timeout:3000}).trim();
const unitFacts=unit=>{
  const rows=execFileSync(ctl,['show',unit,'-p','MainPID,ActiveState,SubState,InvocationID,Job'],{encoding:'utf8',timeout:3000}).trimEnd().split('\n');
  return Object.fromEntries(rows.map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1)];}));
};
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

export function createHost(exactBwhWitness){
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
  const readEvidence=(r,suffix,uid,size=4_000_000)=>{
    const p=join(b.p.runDir,r.snapshotId+'.'+suffix), s=lstatSync(p);
    check(realpathSync(p)===p&&s.uid===uid&&s.isFile()&&(s.mode&0o077)===0&&s.size<=size,'untrusted_round_evidence');
    return readFileSync(p);
  };
  const existingSeal=async(r,w,deadline=r.verifyBy)=>{
    const flags=statusFlags(b.p.runDir,r.snapshotId);
    if(!flags['seal.json'])return {status:'not_captured'};
    const nativeBytes=readEvidence(r,'t1.raw.json',b.uid), sealBytes=readEvidence(r,'seal.json',b.uid);
    const seal=JSON.parse(sealBytes);
    check(seal.freezeDigest===w.freezeDigest&&seal.epoch===r.fromEpoch+1&&w.snapshotId===r.snapshotId,'existing_seal_wrong_round');
    normalizeNativeT1({nativeBytes,nativeTrustedSha:sha(nativeBytes),sealBytes,sealTrustedSha:sha(sealBytes),tables});
    const f=join(b.p.runDir,r.snapshotId+'.sqlite'), s=lstatSync(f);
    check(realpathSync(f)===f&&s.uid===b.uid&&s.isFile()&&(s.mode&0o077)===0,'untrusted_sealed_copy');
    const hash=createHash('sha256');
    for await(const c of createReadStream(f)){
      check(Date.now()<deadline,'seal_verification_deadline');
      hash.update(c);
    }
    const a=lstatSync(f);
    check(a.ino===s.ino&&a.size===s.size&&a.mtimeMs===s.mtimeMs&&hash.digest('hex')===seal.sqliteSha,'existing_seal_hash_mismatch');
    return {status:'source_sealed',seal:{snapshotSha:seal.sqliteSha}};
  };
  const confirm=(r,w,recovered=false)=>{
    scoped(r);
    check(openRun(b.p.runDir,r.snapshotId).attempted('t1'),'missing_t1_attempt');
    const g=rootGuard(),s=g.read();
    check(s.dbIdentity===b.p.dbIdentity,'restart_hold_db_changed');
    if(s.mode==='idle'&&recovered)return; // read health only in restoreApplication; never issue another restart
    check(s.round?.snapshotId===r.snapshotId&&s.round.fromEpoch===r.fromEpoch,'restart_hold_round_changed');
    if(s.mode==='armed'){
      check(s.round.freezeDigest===w.freezeDigest,'restart_hold_digest_changed');
      return;
    }
    g.apply({expectedDigest:digest(s),inputs:{action:recovered?'confirm-recovered-t1':'confirm-t1',dbIdentity:b.p.dbIdentity,round:r,witness:w,attempted:true}});
  };
  return {
    async preflight(){
      try {
        root(); b=await resolveRound();
        const {p}=b, r=p.round;
        const executor=join(p.releaseRoot,'server/services/platform/d1-freeze-executor.mjs');
        if(!acceptsSealExecutor(readFileSync(executor),p.sealCompatibility))return {state:'STOP',reason:'executor_lacks_verified_native_seal_evidence'};
        if(!(Date.now()<r.restoreBy&&r.restoreBy<r.verifyBy))return {state:'STOP',reason:'window_not_live'};
        const ro=new b.api.Database(p.dbPath,{readonly:true,fileMustExist:true,timeout:3000});
        try{
          ro.transaction(()=>{assertCredentialVersionTrackingInstalled(ro);buildCredentialVersionManifest(ro,{snapshotId:r.snapshotId});})();
        }catch{return {state:'STOP',reason:'credential_version_tracking_or_baseline_not_ready'};}
        finally{ro.close();}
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
    async resumePreflight(){
      try{
        root(); check(typeof exactBwhWitness==='function','missing_exact_witness_check'); b=await resolveRound();
        const {p}=b, r=p.round, flags=statusFlags(p.runDir,r.snapshotId);
        const w=witness(b);
        if(!flags['cli-run']||!flags['t1.attempt']||(!exactBwhWitness(r,w,'T1')&&!exactBwhWitness(r,w,'T5')))
          return {state:'OUTCOME_UNKNOWN',reason:'no_exact_durable_transition',retry:false};
        const start=JSON.parse(readEvidence(r,'cli-run',0,4096));
        check(start.policySha===b.policySha&&start.snapshotId===r.snapshotId&&start.fromEpoch===r.fromEpoch&&
          start.before?.active===true&&Number.isSafeInteger(start.before.pid)&&start.before.pid>1&&
          /^[a-f0-9]{32}$/.test(start.before.invocation),'original_invocation_not_persisted');
        before=start.before;
        check(unitDigest(appUnit)===p.expectedUnitSha,'application_release_changed');
        if(flags['cli-result.json']&&exactBwhWitness(r,w,'T5')){
          const receipt=JSON.parse(readEvidence(r,'cli-result.json',0,16384));
          check(receipt.snapshotId===r.snapshotId&&receipt.epoch===w.epoch&&receipt.applicationRestored===true,'receipt_round_mismatch');
          return {...receipt,receiptPersisted:true,resumed:true};
        }
        if(Date.now()>=r.verifyBy) {
          if(exactBwhWitness(r,w,'T5'))return {ready:true,round:r,lateEvidenceOnly:true};
          return {state:'STOP',reason:'window_elapsed_t5_not_proved',retry:false};
        }
        if(exactBwhWitness(r,w,'T1')){
          let alive=false;
          try{alive=readRecovery(p,b.policySha).pid!==before.pid;}catch{}
          if(!alive){
            if(flags['t5.attempt'])return {state:'OUTCOME_UNKNOWN',reason:'t5_attempt_exists_read_status',retry:false};
            const active=props(recoveryUnit,'ActiveState');
            check(['inactive','failed'].includes(active)&&props(recoveryUnit,'MainPID')==='0'&&
              ['','0','0 /'].includes(props(recoveryUnit,'Job'))&&unitDigest(recoveryUnit)===p.expectedRecoveryUnitSha,'watchdog_not_safe_to_replace');
            validatePolicy();
            const again=witness(b);
            check(exactBwhWitness(r,again,'T1')&&again.freezeDigest===w.freezeDigest&&
              !openRun(p.runDir,r.snapshotId).attempted('t5')&&Date.now()<r.verifyBy,'takeover_state_changed');
            const getMark=suffix=>{
              try{return JSON.parse(readEvidence(r,suffix,0,4096));}
              catch(e){if(e.code==='ENOENT')return null;throw e;}
            };
            const mark={policySha:b.policySha,freezeDigest:again.freezeDigest};
            const launch=planWatchdogLaunch({...mark,first:getMark('watchdog-takeover'),
              nonDispatch:getMark('watchdog-not-dispatched'),retried:getMark('watchdog-takeover-retry')});
            if(launch==='stop')return {state:'OUTCOME_UNKNOWN',reason:'watchdog_launch_outcome_unverified',retry:false};
            writeOnce(p.runDir,r.snapshotId+(launch==='first'?'.watchdog-takeover':'.watchdog-takeover-retry'),
              {...mark,utc:new Date().toISOString()});
            try{
              await invoke(ctl,['--job-mode=fail','start',recoveryUnit],{timeout:Math.min(8000,Math.max(1,r.verifyBy-Date.now()))});
            }catch(e){
              if(launch==='first'&&systemctlWasNotSpawned(e,ctl)){
                writeOnce(p.runDir,r.snapshotId+'.watchdog-not-dispatched',{...mark,kind:'systemctl_not_spawned',utc:new Date().toISOString()});
                return {state:'STOP',reason:'watchdog_not_dispatched_fix_then_resume',retry:false};
              }
            }
            const after=witness(b);
            if(!exactBwhWitness(r,after,'T5'))
              check(readRecovery(p,b.policySha).pid!==before.pid,'independent_recovery_takeover_unverified');
          }
        }
        return {ready:true,round:r};
      }catch{return {state:'STOP',reason:'resume_window_evidence_or_recovery_not_ready',retry:false};}
    },
    async completeLateEvidence(r){
      scoped(r);
      const p=b.p, w=witness(b);
      const result={snapshotId:r.snapshotId,retry:false,loadAuthorized:false,lateEvidenceOnly:true,restartHoldUnchanged:true};
      if(!exactBwhWitness(r,w,'T5'))return {...result,state:'STOP',reason:'late_evidence_t5_unverified'};
      const health=createBwhHealthProbe({releaseRoot:p.releaseRoot,startSha:sha(readFileSync(join(p.releaseRoot,'server/start.mjs'))),before});
      let c={status:'not_captured'};
      try{c=await existingSeal(r,w,Date.now()+20_000);}catch{
        return {...result,state:'T5_VERIFIED_SEAL_UNVERIFIED',epoch:w.epoch};
      }
      try{await health({deadline:Date.now()+6_000});}
      catch{return {...result,state:'T5_VERIFIED_APP_RESTORE_UNVERIFIED',epoch:w.epoch};}
      const after=witness(b);
      if(!exactBwhWitness(r,after,'T5')||after.freezeDigest!==w.freezeDigest)
        return {...result,state:'STOP',reason:'late_evidence_t5_changed'};
      const out={...result,state:c.status==='source_sealed'?'SOURCE_COMPLETE':'RESTORED_WITHOUT_SNAPSHOT',
        epoch:w.epoch,applicationRestored:true,sourceSealed:c.status==='source_sealed'};
      if(out.sourceSealed)out.snapshotSha=c.seal.snapshotSha;
      try{writeOnce(p.runDir,r.snapshotId+'.cli-result.json',out);}catch{return {...out,receiptPersisted:false};}
      return {...out,receiptPersisted:true};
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
    claim(r){scoped(r);validatePolicy();writeOnce(b.p.runDir,r.snapshotId+'.cli-run',{utc:new Date().toISOString(),policySha:b.policySha,snapshotId:r.snapshotId,fromEpoch:r.fromEpoch,before});},
    async submit(r){scoped(r);validatePolicy();return child('submit',Math.max(1,r.restoreBy-Date.now())+1000);},
    observe(r){scoped(r);return witness(b);},
    proveNoAttempt(r,w){scoped(r);return w?.phase==='BWH_ACTIVE'&&w.chainValid===true&&w.authority==='BWH'&&w.epoch===r.fromEpoch&&!openRun(b.p.runDir,r.snapshotId).attempted('t1');},
    confirmT1(r,w){return confirm(r,w);},
    confirmRecoveredT1(r,w){return confirm(r,w,true);},
    readExistingSeal(r,w){scoped(r);return existingSeal(r,w);},
    async resumeCapture(r,w){
      scoped(r);
      const c=await existingSeal(r,w);
      if(c.status==='source_sealed')return c;
      for(const suffix of ['partial.sqlite','sqlite','seal.json.pending']){
        try{lstatSync(join(b.p.runDir,r.snapshotId+'.'+suffix));return {status:'partial_preserved'};}
        catch(e){if(e.code!=='ENOENT')throw e;}
      }
      return this.capture(r);
    },
    capture(r){scoped(r);return child('capture',Math.max(1,r.restoreBy-Date.now())+1000);},
    async restoreApplication(r,w){
      scoped(r);
      const p=b.p,g=rootGuard(),s=g.read();
      check(s.dbIdentity===p.dbIdentity&&(s.mode==='idle'||(s.mode==='armed'&&s.round?.freezeDigest===w.freezeDigest&&s.round?.snapshotId===r.snapshotId)),'restart_hold_unverified');
      const health=createBwhHealthProbe({releaseRoot:p.releaseRoot,startSha:sha(readFileSync(join(p.releaseRoot,'server/start.mjs'))),before});
      const action=()=>planAppRecovery({guardMode:s.mode,before,observed:unitFacts(appUnit)});
      const first=action();
      const exact=()=>{
        const live=witness(b), guard=g.read();
        check(exactBwhWitness(r,live,'T5')&&live.freezeDigest===w.freezeDigest&&digest(guard)===digest(s)&&
          unitDigest(appUnit)===p.expectedUnitSha,'application_recovery_binding_changed');
        return live;
      };
      exact();
      const receipt=first!=='observe' ? await restartOnce({journal:openRun(p.runDir,r.snapshotId),...r,deadline:r.verifyBy,observe:exact,health,
        requestRestart:({unit})=>{
          // A replacement or queued systemd job is observed, never restarted.
          if(action()===first){
            exact();
            if(Date.now()<r.verifyBy&&action()===first)
              return invoke(ctl,['--job-mode=fail',first,unit],{timeout:Math.max(1,r.verifyBy-Date.now())});
          }
        }})
        : {restored:(await health({deadline:r.verifyBy})).newInstance===true};
      const fresh=witness(b);
      if(s.mode==='armed')g.apply({expectedDigest:digest(s),inputs:{action:'finish-after-recovery',dbIdentity:p.dbIdentity,round:r,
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
