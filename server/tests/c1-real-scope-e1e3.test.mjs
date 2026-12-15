// E1 real-scope allowlist + E3 identifier check (Draft PR, E1+E3 only).
// - E1: the real profile (realShape) admits exactly the 30 tables of
//   ops/v03-reconcile/reconcile.mjs MAPPING, derived from that single
//   source by the generator (no hand-copied second list). The allowlist
//   carries a pinned SHA-256 digest; the executor verifies it before
//   every real-scope run and fail-closes on drift. Synthetic
//   (c1_rehearsal_*) and agent (publishMap) gates are untouched.
// - E3: all 30 real tables' pk+columns are fed to normalizeMap through
//   the full runLocalFinalDelta path; illegal identifiers are rejected
//   and the `safe` regex is never relaxed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {runLocalFinalDelta,runRealFinalDelta,localProjectionDigest,agentShape} from '../services/platform/c1/c1-final-delta-local.mjs';
import {realAllowlist,realShape,REAL_SCOPE_VERSION,REAL_SCOPE_SOURCE,REAL_SCOPE_SOURCE_DIGEST,REAL_ALLOWLIST_DIGEST,
  computeRealAllowlistDigest,verifyRealAllowlistDigest,verifyRealAllowlistAgainstMapping} from '../services/platform/c1/c1-real-table-scope.mjs';
import {publishMap} from '../services/platform/c1/c1-agent-table-scope.mjs';
import {extractReconcileMapping} from '../services/platform/c1/generate-real-table-scope.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const DB=createRequire(pathToFileURL(join(root,'package.json')))('better-sqlite3');
const safe=/^[a-z][a-z0-9_]{0,62}$/;
const iso='2026-12-04T00:00:00.000Z';
const hex64='a'.repeat(64);

function reconcileMapping(){
  return extractReconcileMapping(readFileSync(join(root,'ops/v03-reconcile/reconcile.mjs'),'utf8'));
}
function toAllowlist(mapping){
  return Object.fromEntries(Object.entries(mapping).map(([name,e])=>[name,{pk:[...e.pk],columns:[...e.compare]}]));
}
function quote(x){return '"'+x+'"';}
function createRealTables(db){
  for(const [name,{pk,columns}] of Object.entries(realAllowlist)){
    const all=[...pk,...columns];
    db.exec('CREATE TABLE '+quote(name)+' ('+all.map(c=>quote(c)+' TEXT').join(', ')+', PRIMARY KEY('+pk.map(quote).join(', ')+'))');
  }
}
function seedRealTables(db,suffix){
  for(const [name,{pk,columns}] of Object.entries(realAllowlist)){
    const all=[...pk,...columns];
    for(const k of ['k1','k2']){
      const row={}; for(const c of pk)row[c]=k; for(const c of columns)row[c]='v-'+c+'-'+suffix;
      db.prepare('INSERT INTO '+quote(name)+'('+all.map(quote).join(', ')+') VALUES('+all.map(()=>'?').join(', ')+')').run(...all.map(c=>row[c]));
    }
  }
}
function mutateFrozenSource(db){
  for(const [name,{pk,columns}] of Object.entries(realAllowlist)){
    const where=pk.map(k=>quote(k)+'=?').join(' AND ');
    db.prepare('UPDATE '+quote(name)+' SET '+quote(columns[0])+'=? WHERE '+where).run('v-updated',...pk.map(()=>'k1'));
    db.prepare('DELETE FROM '+quote(name)+' WHERE '+where).run(...pk.map(()=>'k2'));
    const all=[...pk,...columns], row={};
    for(const c of pk)row[c]='k3'; for(const c of columns)row[c]='v-'+c+'-new';
    db.prepare('INSERT INTO '+quote(name)+'('+all.map(quote).join(', ')+') VALUES('+all.map(()=>'?').join(', ')+')').run(...all.map(c=>row[c]));
  }
}
function realFixture(t){
  const baseline=new DB(':memory:'),frozenSource=new DB(':memory:'),target=new DB(':memory:');
  t.after(()=>{for(const db of [baseline,frozenSource,target])if(db.open)db.close();});
  for(const db of [baseline,frozenSource,target])createRealTables(db);
  seedRealTables(baseline,'base'); seedRealTables(frozenSource,'base'); seedRealTables(target,'base');
  const expected={snapshotId:'s2s-e1e3-fixture',manifestDigest:hex64,freezeDigest:'b'.repeat(64),cutoff:iso,
    targetUuid:'d1-e1e3-fixture',workerVersion:'worker-fixture',
    baseExportDigest:localProjectionDigest(baseline,realAllowlist,realShape)};
  const context={snapshotId:expected.snapshotId,manifestDigest:expected.manifestDigest,freezeDigest:expected.freezeDigest,cutoff:iso};
  return {baseline,frozenSource,target,expected,
    readFrozenSource:()=>({...context,phase:'FROZEN'}),
    readTarget:()=>({...context,targetUuid:expected.targetUuid,workerVersion:expected.workerVersion,phase:'FROZEN'}),
    now:()=>new Date(iso)};
}

// --- E1: single source -------------------------------------------------
test('E1 allowlist is exactly the 30 tables of reconcile.mjs MAPPING, same pk+columns',t=>{
  const mapping=reconcileMapping();
  assert.equal(Object.keys(mapping).length,30);
  assert.deepEqual(toAllowlist(mapping),JSON.parse(JSON.stringify(realAllowlist)));
  assert.equal(Object.keys(realAllowlist).length,30);
  assert.equal(REAL_SCOPE_VERSION,'real-scope-v1');
  assert.equal(REAL_SCOPE_SOURCE,'ops/v03-reconcile/reconcile.mjs MAPPING (v1.3.0)');
  assert.equal(REAL_ALLOWLIST_DIGEST,REAL_SCOPE_SOURCE_DIGEST);
  assert.equal(computeRealAllowlistDigest(toAllowlist(mapping)),REAL_SCOPE_SOURCE_DIGEST);
  assert.equal(computeRealAllowlistDigest(realAllowlist),REAL_ALLOWLIST_DIGEST);
  verifyRealAllowlistDigest();
  verifyRealAllowlistAgainstMapping(mapping);
});

test('E1 drift: any change to MAPPING or the allowlist fails closed',t=>{
  const mapping=reconcileMapping();
  const drop={...mapping}; delete drop.platform_accounts;
  assert.throws(()=>verifyRealAllowlistAgainstMapping(drop),{code:'real_scope_allowlist_drift'});
  const add={...mapping,extra_table:{pk:['id'],compare:['v']}};
  assert.throws(()=>verifyRealAllowlistAgainstMapping(add),{code:'real_scope_allowlist_drift'});
  const changeCol=structuredClone(mapping); changeCol.platform_accounts.compare[0]='owner_ref_changed';
  assert.throws(()=>verifyRealAllowlistAgainstMapping(changeCol),{code:'real_scope_allowlist_drift'});
  const changePk=structuredClone(mapping); changePk.platform_accounts.pk=['owner_ref'];
  assert.throws(()=>verifyRealAllowlistAgainstMapping(changePk),{code:'real_scope_allowlist_drift'});
  assert.throws(()=>verifyRealAllowlistAgainstMapping(null),{code:'real_scope_allowlist_drift'});
  assert.notEqual(computeRealAllowlistDigest(drop),REAL_ALLOWLIST_DIGEST);
  assert.notEqual(computeRealAllowlistDigest(add),REAL_ALLOWLIST_DIGEST);
});

test('E1 credential and runtime-only agent tables are NOT in the real allowlist',t=>{
  for(const name of ['agent_api_credentials','agent_request_nonces','agent_manifest_claims','agent_apply_receipts','agent_credential_events'])
    assert.equal(Object.hasOwn(realAllowlist,name),false,name+' must never enter the real delta');
});

// --- E1: three-scope parameterised matrix ------------------------------
function stubDbs(t){
  const dbs=[new DB(':memory:'),new DB(':memory:'),new DB(':memory:')];
  t.after(()=>{for(const db of dbs)if(db.open)db.close();});
  return dbs;
}
const SCOPE_CASES=[
  {label:'synthetic',profile:undefined,valid:{c1_rehearsal_rows:{pk:['id'],columns:['value']}},
   outOfScope:{platform_accounts:{pk:['id'],columns:['owner_ref']}}},
  {label:'agent',profile:agentShape,valid:null,
   outOfScope:{agent_api_credentials:{pk:['id'],columns:['x']}}},
  {label:'real',profile:realShape,valid:null,
   outOfScope:{agent_api_credentials:{pk:['id'],columns:['x']}}},
];
test('E1 scope matrix: out-of-scope table, empty mapping and duplicate column are rejected per scope',t=>{
  for(const {label,profile,outOfScope} of SCOPE_CASES){
    const [baseline,frozenSource,target]=stubDbs(t);
    const base={baseline,frozenSource,target,expected:{snapshotId:'x',manifestDigest:hex64,freezeDigest:hex64,cutoff:iso,targetUuid:'t',workerVersion:'w',baseExportDigest:hex64},
      readFrozenSource:()=>({phase:'FROZEN'}),readTarget:()=>({phase:'FROZEN'}),now:()=>new Date(iso)};
    const run=mapping=>()=>runLocalFinalDelta({...base,mapping,profile});
    assert.throws(run(outOfScope),{code:'delta_synthetic_scope_required'},label+': out-of-scope table');
    assert.throws(run({}),{code:'delta_synthetic_scope_required'},label+': empty mapping');
    const dupTable=label==='synthetic'?'c1_rehearsal_rows':label==='agent'?'agent_nodes':'platform_accounts';
    const dupPk=label==='agent'?['node_ref']:['id'];
    assert.throws(run({[dupTable]:{pk:dupPk,columns:[dupPk[0]]}}),{code:'delta_mapping_invalid'},label+': pk/column overlap');
    assert.throws(run({[dupTable]:{pk:dupPk,columns:['v','v']}}),{code:'delta_mapping_invalid'},label+': duplicate column');
  }
  // The real scope also rejects the synthetic prefix: rehearsal tables are not real tables.
  const [baseline,frozenSource,target]=stubDbs(t);
  assert.throws(()=>runLocalFinalDelta({baseline,frozenSource,target,
    mapping:{c1_rehearsal_rows:{pk:['id'],columns:['value']}},profile:realShape,
    expected:{snapshotId:'x',manifestDigest:hex64,freezeDigest:hex64,cutoff:iso,targetUuid:'t',workerVersion:'w',baseExportDigest:hex64},
    readFrozenSource:()=>({phase:'FROZEN'}),readTarget:()=>({phase:'FROZEN'}),now:()=>new Date(iso)}),
    {code:'delta_synthetic_scope_required'},'real: c1_rehearsal_* is out of scope');
});

test('E1 localProjectionDigest accepts each scope profile',t=>{
  const db=new DB(':memory:'); t.after(()=>db.close());
  db.exec("CREATE TABLE c1_rehearsal_rows (id TEXT PRIMARY KEY, value TEXT); INSERT INTO c1_rehearsal_rows VALUES('a','before');");
  assert.match(localProjectionDigest(db,{c1_rehearsal_rows:{pk:['id'],columns:['value']}}),/^[a-f0-9]{64}$/);
  const agentDb=new DB(':memory:'); t.after(()=>agentDb.close());
  for(const [name,{pk,columns}] of Object.entries(publishMap)){
    const all=[...pk,...columns];
    agentDb.exec('CREATE TABLE '+quote(name)+' ('+all.map(c=>quote(c)+' TEXT').join(', ')+', PRIMARY KEY('+pk.map(quote).join(', ')+'))');
  }
  assert.match(localProjectionDigest(agentDb,publishMap,agentShape),/^[a-f0-9]{64}$/,'agent map with the agent profile passes the publishMap gate');
  const realDb=new DB(':memory:'); t.after(()=>realDb.close());
  createRealTables(realDb); seedRealTables(realDb,'base');
  assert.match(localProjectionDigest(realDb,realAllowlist,realShape),/^[a-f0-9]{64}$/,'real allowlist with the real profile passes');
});

// --- E3: full 30-table run ---------------------------------------------
test('E3 all 30 real tables run a non-empty real-scope delta end to end',t=>{
  const f=realFixture(t);
  mutateFrozenSource(f.frozenSource);
  const {gate,delta}=runRealFinalDelta(f);
  assert.deepEqual(gate,{verdict:'PASS',scope:30,replayHead:90});
  assert.equal(delta.comparison.verdict,'PASS');
  assert.equal(delta.comparison.unsanctioned,0);
  assert.equal(delta.comparison.tables.length,30);
  assert.equal(delta.expected.tableScope.length,30);
  assert.equal(localProjectionDigest(f.target,realAllowlist,realShape),
    localProjectionDigest(f.frozenSource,realAllowlist,realShape));
  // Resume is a no-op success: the checkpoint already sits at the head.
  const again=runRealFinalDelta(f);
  assert.deepEqual(again.gate,{verdict:'PASS',scope:30,replayHead:90});
});

test('E3 all 30 real tables run an empty real-scope delta (0 ops) end to end',t=>{
  const f=realFixture(t);
  const {gate,delta}=runRealFinalDelta(f);
  assert.deepEqual(gate,{verdict:'PASS',scope:30,replayHead:0});
  assert.equal(delta.comparison.verdict,'PASS');
});

test('E3 every real pk+column identifier conforms to the safe regex',t=>{
  const mapping=reconcileMapping();
  for(const [table,entry] of Object.entries(mapping)){
    assert.ok(safe.test(table),table);
    for(const col of [...entry.pk,...entry.compare])assert.ok(safe.test(col),table+'.'+col);
  }
  assert.equal(Math.max(...Object.keys(mapping).map(n=>n.length)),43);
  assert.equal(Math.max(...Object.values(mapping).flatMap(e=>[...e.pk,...e.compare]).map(c=>c.length)),29);
});

test('E3 illegal identifiers are rejected; the safe regex is not relaxed',t=>{
  const [baseline,frozenSource,target]=stubDbs(t);
  const base={baseline,frozenSource,target,
    expected:{snapshotId:'x',manifestDigest:hex64,freezeDigest:hex64,cutoff:iso,targetUuid:'t',workerVersion:'w',baseExportDigest:hex64},
    readFrozenSource:()=>({phase:'FROZEN'}),readTarget:()=>({phase:'FROZEN'}),now:()=>new Date(iso)};
  // Illegal table names (real profile): uppercase, hyphen, quote, overlong.
  for(const bad of ['Platform_accounts','platform-accounts','platform_accounts"','p'.repeat(64),'']){
    assert.throws(()=>runLocalFinalDelta({...base,mapping:{[bad]:{pk:['id'],columns:['v']}},profile:realShape}),
      {code:'delta_synthetic_scope_required'},'table '+JSON.stringify(bad));
  }
  // Illegal column names on an in-scope real table.
  const db=new DB(':memory:'); t.after(()=>db.close());
  createRealTables(db);
  for(const [label,mapping] of [
    ['uppercase column',{platform_accounts:{pk:['ID'],columns:['owner_ref']}}],
    ['hyphen column',{platform_accounts:{pk:['id'],columns:['owner-ref']}}],
    ['quote column',{platform_accounts:{pk:['id'],columns:['owner"x']}}],
    ['overlong column',{platform_accounts:{pk:['id'],columns:['c'.repeat(64)]}}],
    ['empty column',{platform_accounts:{pk:['id'],columns:['']}}],
    ['non-string column',{platform_accounts:{pk:['id'],columns:[123]}}],
    ['empty pk',{platform_accounts:{pk:[],columns:['owner_ref']}}],
    ['empty columns',{platform_accounts:{pk:['id'],columns:[]}}],
  ])assert.throws(()=>localProjectionDigest(db,mapping,realShape),{code:'delta_mapping_invalid'},label);
});
