import {lstatSync,realpathSync,readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {prepareFormalRound} from './l1-formal-round.mjs';
import {validateFormalApproval,createFormalD1Transport} from './l1-formal-d1-transport.mjs';
import {openFormalAttemptJournal} from './l1-formal-attempt-journal.mjs';
import {observeFormalBatch} from './l1-formal-batch-runner.mjs';
import {loadPinnedRelease,observeBoundRound} from './l1-bwh-t5-bound-adapter.mjs';

const must=(v,e)=>{if(!v)throw Error(e);};
export async function runFormalLoad({prepared,approval,journal,token,verifyBwhRestored,fetchFn=fetch,clock=Date.now,report=()=>{}}){
 const {pin,candidate}=prepared;
 must(prepared.status==='FORMAL_CANDIDATE_ASSEMBLED_OFFLINE'&&candidate.batches.length>0,'unverified_load_assembly');
 const approved=validateFormalApproval({...approval,pin,candidate,clock});
 const transport=createFormalD1Transport({approved,candidate,token,journal,verifyBwhRestored,fetchFn,clock});
 const result=[];
 for(const batch of candidate.batches){
  let status=await observeFormalBatch(candidate,batch,transport);
  if(status==='ABSENT'){
   if(await journal.has(approved.identity+':'+batch.id))status='ABSENT_REQUIRES_EXPLICIT_DECISION';
   else {
    try{await transport.atomic(batch.write);}catch{/* independently read exact outcomes */ }
    status=await observeFormalBatch(candidate,batch,transport);
    if(status==='ABSENT')status='ABSENT_REQUIRES_EXPLICIT_DECISION';
   }
  }
  const r={batch:batch.id,rows:batch.n,state:status,at:new Date(clock()).toISOString()};
  report(r);result.push(r);
  if(status!=='COMMITTED_DO_NOT_RETRY')return {status:'STOP',result,productionGo:false,v03Complete:false};
 }
 return {status:'LOAD_VERIFIED_V03_REQUIRED',batches:result.length,rows:candidate.writeRows,productionGo:false,v03Complete:false};
}

// This must be launched on BWH under a separately installed, root-owned policy.
// No dynamic provider endpoint, no fallback target, no key in caller-supplied artifacts.
function checkTrusted(path,{dir=false}={}){
 must(realpathSync(path)===path,'host_policy_symlink');
 const st=lstatSync(path);
 must((dir?st.isDirectory():st.isFile())&&st.uid===0&&(st.mode&0o022)===0,'host_policy_not_root_controlled');
}
function rootFile(path){
 let d=dirname(path);for(;;){checkTrusted(d,{dir:true});const up=dirname(d);if(up===d)break;d=up;}
 checkTrusted(path);
 return readFileSync(path);
}
async function main(){
 must(process.platform==='linux'&&process.argv.length===3&&process.argv[2]==='--apply-signed-l1','explicit_linux_host_mode_required');
 const conf=JSON.parse(rootFile('/etc/flylink/l1-load/host-policy.json'));
 must(conf.kind==='l1-bwh-root-policy-v1'&&conf.enabled===true&&conf.bwhAnchor==='/var/lib/flylink/l1-load'&&
  /^l1-[a-z0-9-]{6,64}$/.test(conf.runId??''),'formal_host_not_enabled');
 const root=join(conf.bwhAnchor,conf.runId);
 const file=n=>rootFile(join(root,n));
 const inputs=Object.fromEntries(Object.entries({native:'native-freeze.json',seal:'snapshot-seal.json',ddl:'target.sql',
  mapping:'reconcile.mjs',plan:'plan.json',targetWitness:'target-witness.json'}).map(([k,v])=>[k,file(v)]));
 const prepared=await prepareFormalRound({manifestBytes:file('manifest.json'),trustedManifestSha:conf.manifestSha,inputs,
  snapshotPath:join(root,'snapshot.sqlite'),mappingPath:join(root,'reconcile.mjs'),decisionBytes:file('decision.json'),trustedDecisionSha:conf.decisionSha});
 must(prepared.pin.runId===conf.runId,'formal_run_policy_mismatch');
 const dbPath=conf.bwhDatabasePath;
 must(typeof dbPath==='string'&&realpathSync(dbPath)===dbPath&&/^\d+$/.test(conf.dbDev??'')&&/^\d+$/.test(conf.dbIno??''),'formal_db_not_pinned');
 const expectedIdentity={dev:BigInt(conf.dbDev),ino:BigInt(conf.dbIno)};
 const api=await loadPinnedRelease(conf.releaseRoot,conf.coordinatorSha);
 const verifyBwhRestored=()=>observeBoundRound({dbPath,api,expectedIdentity,fromEpoch:prepared.pin.frozenEpoch-1,snapshotId:prepared.pin.snapshotId});
 const journal=openFormalAttemptJournal(join('/var/lib/flylink/l1-load-attempts',conf.runId));
 const expectedT5=verifyBwhRestored();
 must(expectedT5.exactT1Link===true&&expectedT5.freezeDigest===prepared.pin.freezeDigest,'formal_source_not_restored');
 return runFormalLoad({prepared,approval:{approvalBytes:file('approval.json'),signature:file('approval.sig'),
  trustedKeyBytes:rootFile('/etc/flylink/l1-load/operator-ed25519.pub'),trustedKeySha:conf.operatorKeySha},
  journal,token:process.env.CLOUDFLARE_L1_LOAD_TOKEN,verifyBwhRestored,report:v=>console.log(JSON.stringify(v))});
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 try {const r=await main();console.log(JSON.stringify({status:r.status,batches:r.batches,rows:r.rows,productionGo:false,v03Complete:false}));if(r.status==='STOP')process.exitCode=1;}
 catch(e){const m=e?.message??'';console.error(JSON.stringify({status:'STOP',code:/^[a-z0-9_]+$/.test(m)?m:'formal_launch_failed'}));process.exitCode=1;}
}