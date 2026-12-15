import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {preflight,classifyAfterDisconnect} from './l1-formal-load-preflight.mjs';
import tables from './v03-source-tables.json' with {type:'json'};
const b=x=>Buffer.from(JSON.stringify(x));
const sha=x=>createHash('sha256').update(x).digest('hex');
const canon=x=>x===null||typeof x!=='object'?JSON.stringify(x):Array.isArray(x)?'['+x.map(canon).join(',')+']':'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canon(x[k])).join(',')+'}';
const target={name:'flylink-control-migration-l1-final-test',uuid:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',account:'a'.repeat(32)};
const snapshotId='s2s-d1-freeze-20261129-synthetic';
const cutoff='2026-11-29T10:01:00Z';
const snapshot=Buffer.from('synthetic digest fixture, not a SQLite database');
function setup({destination=target,alterWitness=()=>{},alterNative=()=>{},alterSeal=()=>{},alterManifest=()=>{}}={}) {
  const mark={tables:tables.map(table=>({table,rowCount:1,maxUpdatedAt:null})),totalRows:30};
  const f={type:'bwh_freeze_receipt',version:1,authority:'BWH',phase:'BWH_ACTIVE',epoch:13,
    snapshotId,checkpointId:'synthetic-checkpoint',highWaterMark:mark,outstandingJobs:{count:0,jobs:[]},
    writerQuiescenceAsserted:true,timestamp:'2026-11-29T10:00:00Z'};
  const n={schemaVersion:'d1-freeze-execution/v1',snapshotId,transitionId:'T1',checkpointId:f.checkpointId,
    authority:{authority:'BWH',phase:'FROZEN',epoch:14},freezeReceipt:{...f,receiptDigest:sha(canon(f))},
    coordinatorReceipt:{type:'d1_freeze_drain_coordinator_receipt',from:'BWH_ACTIVE',to:'FROZEN',fromEpoch:13,toEpoch:14,snapshotId,transitionId:'T1'},
    coverageMatrix:{cutoverBlocked:false},readinessBundleHash:'a'.repeat(64),postFreezeAnomaly:false,
    executionEvidence:{steps:{a2Hwm:{first:structuredClone(mark),second:structuredClone(mark),
      credentialManifestHashes:{lock:'b'.repeat(64),first:'b'.repeat(64),second:'b'.repeat(64)}}}}};
  alterNative(n);
  const native=b(n), rawSeal={kind:'l1-snapshot-seal-v1',snapshotId,epoch:14,transitionId:'T1',
    nativeFreezeSha:sha(native),freezeDigest:n.freezeReceipt.receiptDigest,cutoff,sqliteSha:sha(snapshot)};
  alterSeal(rawSeal);
  const ddl=Buffer.from('synthetic ddl'), mapping=b({fixture:true}), plan=b({fixture:true});
  const witness={kind:'l1-target-witness-v1',runId:'l1-synthetic-test',target:structuredClone(destination),
    authority:'BWH',phase:'BWH_ACTIVE',epoch:1,gate:0,ddlSha:sha(ddl),counts:Object.fromEntries(tables.map(n=>[n,0]))};
  alterWitness(witness);
  const inputs={native,seal:b(rawSeal),ddl,mapping,plan,targetWitness:b(witness)};
  const manifest={kind:'l1-formal-preflight-v1',runId:witness.runId,target:destination,
    source:{snapshotId,cutoff,epoch:14},digests:Object.fromEntries(Object.entries(inputs).map(([k,v])=>[k,sha(v)]))};
  alterManifest(manifest);
  const manifestBytes=b(manifest);
  return {manifestBytes,trustedManifestSha:sha(manifestBytes),inputs,snapshotSha:sha(snapshot)};
}
test('same round and 30 empty tables verify inputs without granting writes',()=>{
  const x=preflight(setup()); assert.equal(x.status,'INPUTS_MATCH_ONLY'); assert.equal(x.scopeTables,30);
  assert.equal(x.snapshotId,snapshotId); assert.equal(x.writeAuthorized,false);
});
test('rejects both old L1 and E4 even with a new-target name',()=>{
  for(const uuid of ['7b8837ff-3770-46c6-817d-5f2a510134cd','05732071-22a5-4e04-834c-f5dd4407a462'])
    assert.throws(()=>preflight(setup({destination:{...target,uuid}})),/target_not_fresh_candidate/);
});
test('rejects wrong provider identity, nonempty table, unknown table and writer drift',()=>{
  for(const alterWitness of [w=>w.target.uuid='bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee',w=>w.counts[tables[0]]=1,
    w=>{delete w.counts[tables[0]]; w.counts.unknown=0;},w=>w.gate=1,w=>w.epoch=2,w=>w.phase='D1_ACTIVE'])
    assert.throws(()=>preflight(setup({alterWitness})),/target_witness_mismatch/);
});
test('rejects reconstructed T1 and dissimilar source cutoff or HWM',()=>{
  assert.throws(()=>preflight(setup({alterNative:n=>n._provenance={kind:'reconstructed'}})),/reconstructed_receipt_not_native/);
  assert.throws(()=>preflight(setup({alterNative:n=>n.executionEvidence.steps.a2Hwm.second.tables[0].maxUpdatedAt=cutoff})),/native_hwm_drift/);
  assert.throws(()=>preflight(setup({alterManifest:m=>m.source.cutoff='2026-11-29T10:02:00Z'})),/source_round_mismatch/);
});
test('rejects a seal not bound to the T1 receipt digest',()=>{
  assert.throws(()=>preflight(setup({alterSeal:s=>s.freezeDigest='f'.repeat(64)})),/seal_freeze_link_mismatch/);
});
test('rejects modified plan, manifest, or snapshot bytes',()=>{
  const x=setup();
  assert.throws(()=>preflight({...x,inputs:{...x.inputs,plan:b({unapproved:true})}}),/evidence_not_pinned:plan/);
  assert.throws(()=>preflight({...x,trustedManifestSha:'0'.repeat(64)}),/manifest_not_pinned/);
  assert.throws(()=>preflight({...x,snapshotSha:'0'.repeat(64)}),/source_round_mismatch/);
});
test('disconnect checks exact batch marker and data; never allows blind resume',()=>{
  const pin=preflight(setup()), attempt={id:'B-001',runId:pin.runId,manifestSha:pin.manifestSha,digest:'a'.repeat(64),count:2};
  const r={batchId:attempt.id,manifestSha:pin.manifestSha,digest:attempt.digest,count:2};
  const obs={batchId:attempt.id,manifestSha:pin.manifestSha,target:pin.target,runId:pin.runId,authority:'BWH',
    phase:'BWH_ACTIVE',epoch:1,gate:0,receipt:r,rowDigest:r.digest,count:2};
  const check=o=>classifyAfterDisconnect({pin,attempt,observation:o});
  assert.equal(check(obs),'COMMITTED_DO_NOT_RETRY');
  assert.equal(check({...obs,receipt:null,rowDigest:null,count:0,exactKeysetVerified:true}),'ABSENT_REQUIRES_EXPLICIT_DECISION');
  for(const o of [null,{...obs,count:1},{...obs,runId:'other'},{...obs,batchId:'B-002'},{...obs,receipt:null},
    {...obs,receipt:null,rowDigest:null,count:0},{...obs,receipt:{...r,digest:'b'.repeat(64)}}]) assert.equal(check(o),'STOP_UNKNOWN');
});
test('CLI reads local evidence only and returns nonzero on a changed snapshot',()=>{
  const d=mkdtempSync(join(tmpdir(),'l1-formal-preflight-'));
  try {
    const x=setup(), files={'manifest.json':x.manifestBytes,'snapshot.sqlite':snapshot,'native-freeze.json':x.inputs.native,
      'snapshot-seal.json':x.inputs.seal,'target.sql':x.inputs.ddl,'mapping.json':x.inputs.mapping,
      'plan.json':x.inputs.plan,'target-witness.json':x.inputs.targetWitness};
    for(const [name,data] of Object.entries(files)) writeFileSync(join(d,name),data);
    const run=()=>spawnSync(process.execPath,[fileURLToPath(new URL('./l1-formal-load-preflight.mjs',import.meta.url)),d,x.trustedManifestSha],{encoding:'utf8'});
    const ok=run(); assert.equal(ok.status,0,ok.stderr); assert.equal(JSON.parse(ok.stdout).writeAuthorized,false);
    writeFileSync(join(d,'snapshot.sqlite'),'different bytes');
    const no=run(); assert.equal(no.status,1); assert.equal(JSON.parse(no.stderr).code,'source_round_mismatch');
  } finally { rmSync(d,{recursive:true,force:true}); }
});
