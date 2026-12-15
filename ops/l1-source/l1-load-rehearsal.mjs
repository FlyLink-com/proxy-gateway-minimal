import {createHash} from 'node:crypto';
import tables from './v03-source-tables.json' with {type:'json'};

export const MAPPING_SOURCE_SHA='9f5fb77c4ac7a526dcc6e85a3ecd48b4e1d0106b503555fc7b5f171a3e884f01';
const sha=x=>createHash('sha256').update(x).digest('hex');
const digest=x=>sha(JSON.stringify(x));
const hex=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const requireThat=(ok,code)=>{if(!ok)throw Error(code);};
const id=x=>{requireThat(typeof x==='string'&&/^[a-z][a-z0-9_]*$/.test(x),'invalid_identifier');return '"'+x+'"';};
const sql=(sql,params=[])=>({sql,params});
const scalar=x=>x===null||typeof x==='string'||(typeof x==='number'&&Number.isFinite(x)&&(!Number.isInteger(x)||Number.isSafeInteger(x)));
const sameKeys=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const compiled=new WeakSet();
const historical=new Set(['7b8837ff-3770-46c6-817d-5f2a510134cd','05732071-22a5-4e04-834c-f5dd4407a462','62030cd9-737b-47cc-9540-615e0b567b6f']);
const validConfig=c=>requireThat(compiled.has(c),'uncompiled_rehearsal');
const authorityCondition="(SELECT count(*) FROM platform_writer_authority)=1 AND EXISTS (SELECT 1 FROM platform_writer_authority WHERE singleton=1 AND authority='BWH' AND phase='BWH_ACTIVE' AND epoch=1) AND (SELECT count(*) FROM platform_writer_gate)=1 AND EXISTS (SELECT 1 FROM platform_writer_gate WHERE singleton=1 AND accepted_epoch=0)";
const targetMatch=(a,b)=>a&&b&&a.account===b.account&&a.name===b.name&&a.uuid===b.uuid;
export const rehearsalSchema=[
  "CREATE TABLE l1_rehearsal_binding (account TEXT NOT NULL,name TEXT NOT NULL,uuid TEXT NOT NULL,run_id TEXT PRIMARY KEY,manifest_sha TEXT NOT NULL)",
  "CREATE TABLE l1_rehearsal_guard (batch_id TEXT PRIMARY KEY, verified INTEGER NOT NULL CHECK(verified=1))",
  "CREATE TABLE l1_rehearsal_receipt (batch_id TEXT PRIMARY KEY,digest TEXT NOT NULL,n INTEGER NOT NULL CHECK(n>0))"
];

export function rehearsalBinding(config){
  validConfig(config);
  return sql('INSERT INTO l1_rehearsal_binding VALUES (?,?,?,?,?)',identity(config));
}
function identity(c){return [c.target.account,c.target.name,c.target.uuid,c.runId,c.manifestSha];}

// This candidate is restricted to synthetic rehearsals. Keep real inputs and live
// authorization out until the field dispositions, real receipt schema and signing are reviewed.
export function compileRehearsal({manifestBytes,trustedManifestSha,mappingBytes,planBytes,projectionBytes}){
  requireThat(hex(trustedManifestSha)&&sha(manifestBytes)===trustedManifestSha,'manifest_not_pinned');
  requireThat(sha(mappingBytes)===MAPPING_SOURCE_SHA,'mapping_not_pinned');
  const m=JSON.parse(manifestBytes), p=JSON.parse(projectionBytes), plan=JSON.parse(planBytes);
  requireThat(m.kind==='l1-load-synthetic-rehearsal-v1'&&/^synth-[a-z0-9-]+$/.test(m.runId)&&
    m.planSha===sha(planBytes)&&m.projectionSha===sha(projectionBytes),'plan_or_projection_not_pinned');
  requireThat(/^[0-9a-f]{32}$/.test(m.target?.account)&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(m.target?.uuid)&&
    /^flylink-l1-(?:integrated|all30)-synthetic-[0-9]{8}(?:-[a-z0-9]+)*$/.test(m.target?.name)&&!historical.has(m.target.uuid),'not_a_rehearsal_target');
  const start=Date.parse(m.starts),end=Date.parse(m.ends);
  requireThat(Number.isFinite(start)&&Number.isFinite(end)&&start<end,'invalid_window');
  const mapping=JSON.parse(mappingBytes.toString('utf8').match(/const MAPPING = (\{[\s\S]*?\n\});/)[1]);
  requireThat(Object.keys(mapping).length===30&&tables.every(t=>Object.hasOwn(mapping,t)),'mapping_scope_mismatch');
  requireThat(Array.isArray(p)&&p.length===30&&new Set(p.map(t=>t.table)).size===30&&
    tables.every(t=>p.some(x=>x.table===t)),'projection_scope_incomplete');
  requireThat(p.every(t=>Array.isArray(t.rows)),'invalid_projection');
  const seen=new Set(), universe=new Map();
  const key=(table,pk)=>JSON.stringify([table,...mapping[table].pk.map(k=>pk[k])]);
  for(const {table,rows} of p){
    const s=mapping[table],columns=[...s.pk,...s.compare];
    for(const row of rows){
      requireThat(sameKeys(row.pk,s.pk)&&sameKeys(row.fields,s.compare)&&s.pk.every(k=>scalar(row.pk[k])&&row.pk[k]!==null)&&
        s.compare.every(k=>scalar(row.fields[k])),'projection_fields_mismatch');
      const k=key(table,row.pk);
      requireThat(!universe.has(k),'duplicate_projection_key');
      universe.set(k,{table,columns,keys:s.pk,pk:s.pk.map(x=>row.pk[x]),values:columns.map(x=>Object.hasOwn(row.pk,x)?row.pk[x]:row.fields[x])});
    }
  }
  requireThat(Array.isArray(plan)&&plan.length>0&&new Set(plan.map(x=>x.id)).size===plan.length,'invalid_plan');
  const batches=plan.map(b=>{
    requireThat(typeof b.id==='string'&&/^synth-[a-z0-9-]+$/.test(b.id)&&Array.isArray(b.rows)&&b.rows.length>0&&b.rows.length<=40,'invalid_batch');
    const rows=b.rows.map(x=>{
      const s=mapping[x.table];
      requireThat(s&&sameKeys(x.pk,s.pk),'unknown_plan_key');
      const k=key(x.table,x.pk);
      requireThat(universe.has(k)&&!seen.has(k),'duplicate_or_unknown_plan_key');
      seen.add(k);return universe.get(k);
    });
    return {id:b.id,rows,digest:digest(rows.map(r=>[r.table,r.values]))};
  });
  requireThat(seen.size===universe.size,'plan_not_exhaustive');
  const freeze=x=>{if(x&&typeof x==='object'&&!Object.isFrozen(x)){Object.values(x).forEach(freeze);Object.freeze(x);}return x;};
  const config=freeze({manifestSha:trustedManifestSha,runId:m.runId,target:m.target,start,end,batches});
  compiled.add(config);return config;
}

export function rehearseTransport(config,request){
  validConfig(config);
  const p='/accounts/'+config.target.account+'/d1/database/'+config.target.uuid;
  const match= 'EXISTS (SELECT 1 FROM l1_rehearsal_binding WHERE account=? AND name=? AND uuid=? AND run_id=? AND manifest_sha=?)';
  const readAuthority='SELECT authority,phase,epoch,(SELECT accepted_epoch FROM platform_writer_gate WHERE singleton=1) AS gate FROM platform_writer_authority';
  const prefix=Object.fromEntries(tables.map(n=>[n,0]));
  const all=config.batches.map((b,i)=>{
    const reads=b.rows.map(r=>sql('SELECT '+r.columns.map(id).join(',')+' FROM '+id(r.table)+' WHERE '+r.keys.map(k=>id(k)+' IS ?').join(' AND '),r.pk));
    const cond=['(SELECT count(*) FROM l1_rehearsal_binding)=1',match,authorityCondition,'(SELECT count(*) FROM l1_rehearsal_guard)=?',
      '(SELECT count(*) FROM l1_rehearsal_receipt)=?',...tables.map(t=>'(SELECT count(*) FROM '+id(t)+')=?')].join(' AND ');
    const guard=sql('INSERT INTO l1_rehearsal_guard VALUES (?,CASE WHEN '+cond+' THEN 1 ELSE 0 END)',[b.id,...identity(config),i,i,...tables.map(t=>prefix[t])]);
    const writes=b.rows.map(r=>sql('INSERT INTO '+id(r.table)+' ('+r.columns.map(id).join(',')+') VALUES ('+r.values.map(()=>'?').join(',')+')',r.values));
    for(const r of b.rows)prefix[r.table]++;
    return {reads,writes:[guard,...writes,sql('INSERT INTO l1_rehearsal_receipt VALUES (?,?,?)',[b.id,b.digest,b.rows.length])]};
  });
  async function witness(){
    const x=await request({method:'GET',path:p});
    requireThat(x?.success===true&&x.result?.name===config.target.name&&x.result?.uuid===config.target.uuid,'provider_target_mismatch');
  }
  async function query(batch){
    const x=await request({method:'POST',path:p+'/query',body:{batch}});
    requireThat(x?.success===true&&x.result?.length===batch.length&&
      x.result.every(y=>y?.success===true&&Array.isArray(y.results)),'d1_result_unknown');
    return x.result.map(y=>y.results);
  }
  async function observe(i){
    const b=config.batches[i]; if(!b) return 'STOP_UNKNOWN';
    try {
      await witness();
      const [binding,auth,receipt,marker,...rows]=await query([
        sql('SELECT account,name,uuid,run_id,manifest_sha FROM l1_rehearsal_binding'),sql(readAuthority),
        sql('SELECT batch_id,digest,n FROM l1_rehearsal_receipt WHERE batch_id=?',[b.id]),
        sql('SELECT verified FROM l1_rehearsal_guard WHERE batch_id=?',[b.id]),...all[i].reads]);
      const a=auth[0],t=binding[0],r=receipt[0];
      if(binding.length!==1||!targetMatch(t,config.target)||t.run_id!==config.runId||t.manifest_sha!==config.manifestSha||
        auth.length!==1||a.authority!=='BWH'||a.phase!=='BWH_ACTIVE'||a.epoch!==1||a.gate!==0)return 'STOP_UNKNOWN';
      if(receipt.length===0&&marker.length===0&&rows.every(x=>x.length===0))return 'ABSENT';
      if(receipt.length!==1||marker.length!==1||marker[0].verified!==1||
        r.batch_id!==b.id||r.digest!==b.digest||r.n!==b.rows.length||rows.some(x=>x.length!==1))return 'STOP_UNKNOWN';
      const actual=rows.map((x,j)=>[b.rows[j].table,b.rows[j].columns.map(k=>x[0][k])]);
      return digest(actual)===b.digest?'COMMITTED_DO_NOT_RETRY':'STOP_UNKNOWN';
    }catch{return 'STOP_UNKNOWN';}
  }
  return Object.freeze({observe,submit:async (i,canWrite)=>{await witness();requireThat(canWrite(),'window_inactive_after_witness');await query(all[i].writes);}});
}

export async function runRehearsalBatch(config,i,{adapter,journal,clock=Date.now}){
  validConfig(config);
  const valid=()=>{const n=clock();return Number.isFinite(n)&&n>=config.start&&n<config.end;};
  requireThat(Number.isInteger(i)&&config.batches[i]&&valid(),'batch_or_window_invalid');
  for(let j=0;j<i;j++)requireThat(await adapter.observe(j)==='COMMITTED_DO_NOT_RETRY','prefix_unknown');
  const before=await adapter.observe(i);
  if(before==='COMMITTED_DO_NOT_RETRY')return before;
  requireThat(before==='ABSENT','batch_unknown');
  if(await journal.has(i))return 'ABSENT_REQUIRES_EXPLICIT_DECISION';
  requireThat(valid(),'window_inactive');
  await journal.claim(i);
  requireThat(valid(),'window_inactive_after_attempt');
  try {await adapter.submit(i,valid);}catch{ /* independently read durable outcomes; never repeat */ }
  const result=await adapter.observe(i);
  return result==='ABSENT'?'ABSENT_REQUIRES_EXPLICIT_DECISION':result;
}
