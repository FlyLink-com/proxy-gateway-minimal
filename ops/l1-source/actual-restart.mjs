import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {statSync,readFileSync,writeFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import Database from '../node_modules/better-sqlite3/lib/index.js';
import * as coord from '../server/services/platform/d1-card9-freeze-drain-coordinator.mjs';
import {readWriterAuthority,transitionWriterAuthority} from '../server/services/platform/single-writer-authority.mjs';
import {decideHostStart} from './l1-bwh-restart-condition.mjs';
import {observeBoundRound,recover} from './l1-bwh-t5-bound-adapter.mjs';
const [mode,root]=process.argv.slice(2);
assert.match(root,/^\/var\/tmp\/flylink-cli-app-isolated\.[a-zA-Z0-9]+$/);
assert.ok(import.meta.url.startsWith('file://'+root+'/source/ops/'));
const path=join(root,'runtime','subscription-control.sqlite'),statePath=join(root,'restart-state.json');
const expectedIdentity=statSync(path,{bigint:true}),dbIdentity=expectedIdentity.dev+':'+expectedIdentity.ino;
const api={Database,readWriterAuthority,...coord};
const snapshotId='s2s-d1-freeze-20261129-restartactual';
const freezeDigest=createHash('sha256').update(snapshotId+'-synthetic').digest('hex');
const round={snapshotId,fromEpoch:1,frozenEpoch:2,freezeDigest};
const event=name=>appendFileSync(join(root,'restart-events.jsonl'),JSON.stringify({event:name,at:new Date().toISOString()})+'\n');
const watch=()=>observeBoundRound({dbPath:path,api,expectedIdentity,snapshotId,fromEpoch:1});
const idle=()=>{const d=new Database(path,{readonly:true});try{return {...readWriterAuthority(d),chainValid:coord.verifyCoordinatorLog(d).valid,identityPinned:true};}finally{d.close();}};
const state=mode=>writeFileSync(statePath,JSON.stringify({kind:'l1-restart-control-v1',mode,dbIdentity,round}),{flush:true,mode:0o600});
if(mode==='idle'){
 assert.equal(idle().epoch,1);state('idle');
}else if(mode==='t1-fixture'){
 state('armed');
 const d=new Database(path,{fileMustExist:true});
 try{d.pragma('synchronous=FULL');d.transaction(()=>{
   const ref='isolated-restart-proof-t1';
   transitionWriterAuthority(d,{to:'FROZEN',expectedEpoch:1,receiptRef:ref});
   coord.issueCoordinatorReceipt(d,{transitionId:'T1',from:'BWH_ACTIVE',to:'FROZEN',fromEpoch:1,toEpoch:2,
    snapshotId,receiptRef:ref,gateRefs:{freezeReceiptDigest:freezeDigest}});
 })();}finally{d.close();}
 assert.equal(watch().phase,'FROZEN');event('durable_fixture_T1');
}else if(mode==='t5'){
 const r=recover({dbPath:path,api,run:round,apply:true,expectedIdentity});
 assert.equal(r.epoch,3);assert.equal(watch().exactT1Link,true);event('durable_real_adapter_T5');
}else if(mode==='gate'){
 try{
   const state=JSON.parse(readFileSync(statePath,'utf8'));
   const a=decideHostStart({state,dbIdentity,observe:watch,idleAuthority:idle});
   event(a);process.exit(a.startsWith('ALLOW')?0:1);
 }catch{process.exit(1);}
}else throw Error('unsupported_fixture_mode');
