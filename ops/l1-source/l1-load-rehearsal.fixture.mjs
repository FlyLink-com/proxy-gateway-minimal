import {authorized,exactD1Request} from './l1-load-rehearsal-cli.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {mkdtempSync, readFileSync, writeFileSync, rmSync, rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {compileRehearsal, rehearseTransport, rehearsalSchema, rehearsalBinding, runRehearsalBatch} from './l1-load-rehearsal.mjs';
import {extractSnapshot} from './l1-snapshot-extract.mjs';

const [ddlFile,v03File,emitter]=process.argv.slice(2);
const sha=x=>createHash('sha256').update(x).digest('hex');
const bytes=x=>Buffer.from(JSON.stringify(x));
const ddl=readFileSync(ddlFile,'utf8'), mappingBytes=readFileSync(v03File);
assert.equal(sha(ddl),'aaf13ead47eb7f6a5a0365c44a562abf9b6969f4b8794f6bcef5f434c8fc0f84');
assert.equal(sha(readFileSync(emitter)),'721cd05a069aa1775ae77ff6ec64a2a42a6595af90c3f5ee88fb9bbda33ae8f7');
const produced=spawnSync(process.execPath,[emitter,ddlFile,v03File],{encoding:'utf8',maxBuffer:8*1024*1024});
assert.equal(produced.status,0,produced.stderr);
const fixture=JSON.parse(produced.stdout), specs=new Map(fixture.selects.map(s=>[s.table,s]));
const projected=new Map(fixture.source.map(t=>[t.table,t.rows]));
const keyOrder=(table,row)=>Object.fromEntries(specs.get(table).pk.map(k=>[k,row[k]]));
const plan=fixture.batches.map((b,i)=>({id:fixture.plan[i].id,rows:b.refs.map(x=>{
  const table=fixture.selects.find(s=>x.read.sql.includes(' FROM "'+s.table+'"')).table;
  const keys=specs.get(table).pk;
  return {table,pk:keyOrder(table,Object.fromEntries(keys.map((k,j)=>[k,x.read.params[j]])))};
})}));
const target={account:'a'.repeat(32),name:'flylink-l1-all30-synthetic-20261129-fixture',uuid:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'};
const runId='synth-load-integration';
const io=(p,compiledPlan=plan,targetOverride=target)=>{
  const projectionBytes=bytes(p),planBytes=bytes(compiledPlan), now=Date.now();
  const manifestBytes=bytes({kind:'l1-load-synthetic-rehearsal-v1',runId,target:targetOverride,
    projectionSha:sha(projectionBytes),planSha:sha(planBytes),starts:new Date(now-1000).toISOString(),ends:new Date(now+60000).toISOString()});
  return {manifestBytes,trustedManifestSha:sha(manifestBytes),mappingBytes,planBytes,projectionBytes};
};
const ident=k=>'"'+k+'"';
async function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'flylink-l1-load-'));
  let db;
  t.after(()=>{db?.close();for(const f of ['source.sqlite','target.sqlite','expected.json','readback.json'])rmSync(join(dir,f),{force:true});rmdirSync(dir);});
  const sourcePath=join(dir,'source.sqlite'),src=new DatabaseSync(sourcePath);
  try {
    src.exec("CREATE TABLE platform_writer_authority(phase TEXT,epoch INTEGER); INSERT INTO platform_writer_authority VALUES ('FROZEN',14)");
    for(const [table,{pk,compare}] of specs){
      const cols=[...pk,...compare];
      src.exec('CREATE TABLE '+ident(table)+' ('+cols.map(ident).join(',')+')');
      const add=src.prepare('INSERT INTO '+ident(table)+' VALUES ('+cols.map(()=>'?').join(',')+')');
      for(const r of projected.get(table))add.run(...pk.map(k=>r.pk[k]),...compare.map(k=>
        table==='platform_edge_registered_nodes'&&k==='metadata_json'?JSON.stringify({source:'synthetic'}):r.fields[k]));
    }
  } finally{src.close();}
  const freeze={snapshot_id:fixture.snapshot,snapshot_sha256:sha(readFileSync(sourcePath)),epoch:14,cutoff:fixture.ts};
  const counts=Object.fromEntries(fixture.source.map(t=>[t.table,t.rows.length]));
  const freezeReceiptBytes=bytes({...freeze,phase:'FROZEN',from_epoch:13}),hwmReceiptBytes=bytes({...freeze,counts});
  const manifestBytes=bytes({format:'l1-snapshot-cutoff-v1',snapshotId:freeze.snapshot_id,snapshotSha:freeze.snapshot_sha256,
    cutoff:freeze.cutoff,epoch:14,fromEpoch:13,counts,freezeReceiptSha:sha(freezeReceiptBytes),hwmReceiptSha:sha(hwmReceiptBytes)});
  const extracted=await extractSnapshot({path:sourcePath,manifestBytes,trustedManifestSha:sha(manifestBytes),v03Path:v03File,freezeReceiptBytes,hwmReceiptBytes});
  assert.equal(extracted.receipt.rows,36);
  const cfg=compileRehearsal(io(extracted.export.tables));
  const path=join(dir,'target.sqlite');db=new DatabaseSync(path,{enableForeignKeyConstraints:true});
  db.exec(ddl);
  for(const s of rehearsalSchema)db.exec(s);
  const bind=rehearsalBinding(cfg);db.prepare(bind.sql).run(...bind.params);
  let fault='',calls=0;
  const attempts=new Set();
  const journal={has:i=>attempts.has(i),claim:i=>{assert.ok(!attempts.has(i));attempts.add(i);}};
  const adapter=rehearseTransport(cfg,async o=>{
    if(o.method==='GET')return {success:true,result:fault==='wrong'?{...target,uuid:'wrong'}:target};
    assert.equal(o.path,'/accounts/'+target.account+'/d1/database/'+target.uuid+'/query');
    const write=o.body.batch.some(q=>q.sql.startsWith('INSERT'));
    if(write)calls++;
    const connection=write?db:new DatabaseSync(path,{readOnly:true});
    connection.exec('BEGIN');
    try{
      const result=o.body.batch.map(q=>({success:true,results:connection.prepare(q.sql).all(...q.params)}));
      if(write&&fault==='rollback')throw Error('fixture_before_commit');
      connection.exec('COMMIT');
      if(write&&fault==='ack')throw Error('fixture_ack_dropped');
      return {success:true,result};
    }catch(e){if(connection.isTransaction)connection.exec('ROLLBACK');throw e;}
    finally{if(!write)connection.close();}
  });
  return {dir,db,path,adapter,cfg,source:extracted.export,go:i=>runRehearsalBatch(cfg,i,{adapter,journal}),
    inject:x=>{fault=x;},calls:()=>calls};
}
test('sealed synthetic SQLite → 30 tables → atomic five-batch load → independent V-03',async t=>{
  const f=await setup(t);
  for(let i=0;i<5;i++)assert.equal(await f.go(i),'COMMITTED_DO_NOT_RETRY');
  const readback=new DatabaseSync(f.path,{readOnly:true});
  let scope;
  try { scope=fixture.selects.map(s=>({table:s.table,rows:readback.prepare(s.q.sql).all().map(row=>({
    pk:Object.fromEntries(s.pk.map(k=>[k,row[k]])),fields:Object.fromEntries(s.compare.map(k=>[k,row[k]]))}))}));
  assert.equal(readback.prepare('PRAGMA foreign_key_check').all().length,0);
  } finally { readback.close(); }
  const a=join(f.dir,'expected.json'),b=join(f.dir,'readback.json');
  writeFileSync(a,bytes(f.source));writeFileSync(b,bytes({...f.source,tables:scope}));
  const v=spawnSync(process.execPath,[v03File,'--formal','--bwh',a,'--e4',b],{encoding:'utf8'});
  assert.equal(v.status,0,v.stdout||v.stderr);
  const report=JSON.parse(v.stdout);assert.equal(report.verdict,'PASS');
  assert.equal(report.summary.tables_compared,30);assert.equal(report.summary.total_matched_rows,36);
  assert.equal(f.calls(),5);
});
test('lost acknowledgment is independently verified without a second write',async t=>{
  const f=await setup(t);await f.go(0);f.inject('ack');
  assert.equal(await f.go(1),'COMMITTED_DO_NOT_RETRY');assert.equal(await f.go(1),'COMMITTED_DO_NOT_RETRY');assert.equal(f.calls(),2);
});
test('rollback leaves neither rows nor marker; absence cannot resubmit itself',async t=>{
  const f=await setup(t);f.inject('rollback');
  assert.equal(await f.go(0),'ABSENT_REQUIRES_EXPLICIT_DECISION');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM platform_accounts').get().n,0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM l1_rehearsal_receipt').get().n,0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM l1_rehearsal_guard').get().n,0);
  f.inject('');assert.equal(await f.go(0),'ABSENT_REQUIRES_EXPLICIT_DECISION');assert.equal(f.calls(),1);
});
test('wrong Cloudflare witness and wrong plan produce zero writes',async t=>{
  const f=await setup(t);f.inject('wrong');await assert.rejects(f.go(0),/batch_unknown/);assert.equal(f.calls(),0);
  assert.throws(()=>compileRehearsal(io(f.source.tables,plan.slice(1))),/plan_not_exhaustive/);
  assert.throws(()=>compileRehearsal(io(f.source.tables,plan,{...target,name:'flylink-control-migration-l1-final'})),/not_a_rehearsal_target/);
});

test('CLI approval is scoped to exact target and HTTP transport cannot switch target',async()=>{
  const c=compileRehearsal(io(fixture.source));
  const app=bytes({kind:'l1-explicit-nonproduction-rehearsal-v1',operation:'BATCHES_ONLY',runId:c.runId,
    target:c.target,manifestSha:c.manifestSha,ddlSha:sha(ddl)});
  assert.equal(authorized(c,app,sha(app)),true);
  assert.throws(()=>authorized(c,app,'0'.repeat(64)),/approval_not_pinned/);
  const wrong=bytes({...JSON.parse(app),target:{...c.target,uuid:'00000000-0000-0000-0000-000000000000'}});
  assert.throws(()=>authorized(c,wrong,sha(wrong)),/approval_scope_mismatch/);
  const calls=[];
  const req=exactD1Request({target:c.target,token:'fake-fixture-token',fetchFn:async (url,opts)=>{
    calls.push([url,opts.method,opts.redirect]);return {ok:true,json:async()=>({success:true})};
  }});
  const path='/accounts/'+c.target.account+'/d1/database/'+c.target.uuid;
  await req({method:'GET',path});
  await assert.rejects(req({method:'POST',path:'/different-database/query',body:{batch:[]}}),/unexpected_provider_operation/);
  assert.deepEqual(calls,[['https://api.cloudflare.com/client/v4'+path,'GET','error']]);
});
