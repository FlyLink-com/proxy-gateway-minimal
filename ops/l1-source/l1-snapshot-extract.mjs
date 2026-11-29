import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createReadStream,existsSync,readFileSync,lstatSync} from 'node:fs';
import {resolve} from 'node:path';
const sha=b=>createHash('sha256').update(b).digest('hex');
const hex=/^[a-f0-9]{64}$/;
const fail=code=>{throw new Error(code);};
export const V03='9f5fb77c4ac7a526dcc6e85a3ecd48b4e1d0106b503555fc7b5f171a3e884f01';
const name=s=>{if(!/^[a-z][a-z0-9_]*$/.test(s))fail('invalid_identifier');return '"'+s+'"';};
const nodeKeys=new Set(['source','registrationMode','poolRef','receiptGateRequired','protectedRefSet','keyDigestRefsReviewed','nodeAuthDigestPresent','noRuntimeMaterialStored']);
const forbidden=/(passw|secret|token|private|credential|api[_-]?key|auth|session|cookie)/i;
function canonical(v,depth,node){
 if(depth>10)fail('metadata_depth');
 if(typeof v==='string'&&(/^(?:https?:\/\/|wss?:\/\/|ftp:\/\/|bearer\s)|-----BEGIN /i.test(v)||/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(v)))fail('metadata_unsafe_value');
 if(v===null||typeof v!=='object')return JSON.stringify(v);
 if(node&&Array.isArray(v))fail('node_metadata_non_scalar');
 if(Array.isArray(v))return '['+v.map(x=>canonical(x,depth+1,false)).join(',')+']';
 return '{'+Object.keys(v).sort().map(k=>{
  if(node?!nodeKeys.has(k):forbidden.test(k))fail('metadata_unsafe_key');
  if(node&&v[k]!==null&&typeof v[k]!=='string'&&typeof v[k]!=='boolean')fail('node_metadata_non_scalar');
  return JSON.stringify(k)+':'+canonical(v[k],depth+1,false);
 }).join(',')+'}';
}
function projectValue(column,v,metadata,node){
 if(v===null)return null;
 if(typeof v==='bigint'){
  if(v>9007199254740991n||v< -9007199254740991n)fail('unsafe_integer');
  return Number(v);
 }
 if(typeof v!=='string'&&(typeof v!=='number'||!Number.isFinite(v)))fail('unsupported_sqlite_type');
 if(!metadata)return v;
 if(typeof v!=='string')fail('metadata_not_text');
 let parsed;try{parsed=JSON.parse(v);}catch{fail('metadata_invalid_json');}
 if(node&&(parsed===null||Array.isArray(parsed)||typeof parsed!=='object'))fail('node_metadata_invalid_shape');
 const out=canonical(parsed,0,node);
 if(Buffer.byteLength(out)>100000)fail('metadata_too_large');
 return out;
}
async function digestSnapshot(path){
 const h=createHash('sha256');
 for await(const segment of createReadStream(path))h.update(segment);
 return h.digest('hex');
}
const sidecar=path=>['-wal','-shm','-journal'].some(s=>existsSync(path+s));
// Caller must supply a sealed copy and separate trusted manifest digest.
// This code validates consistency, not the authenticity of an operator approval.
export async function extractSnapshot({path,manifestBytes,trustedManifestSha,v03Path,freezeReceiptBytes,hwmReceiptBytes}){
 if(!hex.test(trustedManifestSha??'')||sha(manifestBytes)!==trustedManifestSha)fail('manifest_not_pinned');
 const m=JSON.parse(manifestBytes);
 if(m.format!=='l1-snapshot-cutoff-v1'||!/^s2s-d1-freeze-\d{8}-[A-Za-z0-9-]+$/.test(m.snapshotId??'')||
  !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(m.cutoff??'')||!Number.isFinite(Date.parse(m.cutoff))||
  !Number.isSafeInteger(m.epoch)||m.epoch<2||m.epoch!==m.fromEpoch+1||
  ![m.snapshotSha,m.freezeReceiptSha,m.hwmReceiptSha].every(x=>hex.test(x??'')))fail('invalid_cutoff_evidence');
 const v03=readFileSync(v03Path);
 if(sha(v03)!==V03)fail('v03_not_pinned');
 const mapping=JSON.parse(v03.toString('utf8').match(/const MAPPING = (\{[\s\S]*?\n\});/)[1]);
 const tables=Object.keys(mapping);
 if(tables.length!==30||Object.keys(m.counts??{}).length!==30||!tables.every(t=>Number.isSafeInteger(m.counts[t])&&m.counts[t]>=0))fail('invalid_table_evidence');
 if(!Buffer.isBuffer(freezeReceiptBytes)||!Buffer.isBuffer(hwmReceiptBytes)||sha(freezeReceiptBytes)!==m.freezeReceiptSha||sha(hwmReceiptBytes)!==m.hwmReceiptSha)fail('receipt_sha_mismatch');
 for(const evidence of [freezeReceiptBytes,hwmReceiptBytes]){
  const x=JSON.parse(evidence);
  if(x.snapshot_id!==m.snapshotId||x.snapshot_sha256!==m.snapshotSha||x.epoch!==m.epoch||x.cutoff!==m.cutoff)fail('receipt_identity_mismatch');
 }
 const hwm=JSON.parse(hwmReceiptBytes), freeze=JSON.parse(freezeReceiptBytes);
 if(freeze.phase!=='FROZEN'||freeze.from_epoch!==m.fromEpoch||Object.keys(hwm.counts??{}).length!==30||!tables.every(t=>hwm.counts[t]===m.counts[t]))fail('receipt_evidence_mismatch');
 const full=resolve(path);
 if(!lstatSync(full).isFile()||sidecar(full)||await digestSnapshot(full)!==m.snapshotSha)fail('snapshot_not_sealed');
 const db=new DatabaseSync(full,{readOnly:true,enableForeignKeyConstraints:true});
 let rows;
 try{
  db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN');
  const auth=db.prepare('SELECT phase,epoch FROM platform_writer_authority LIMIT 2').all();
  if(auth.length!==1||auth[0].phase!=='FROZEN'||auth[0].epoch!==m.epoch)fail('snapshot_authority_mismatch');
  rows=tables.map(table=>{
   const spec=mapping[table], cols=[...spec.pk,...spec.compare];
   if(db.prepare("SELECT type FROM sqlite_schema WHERE name=?").get(table)?.type!=='table')fail('snapshot_table_missing');
   const colsFound=new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(x=>x.name));
   if(!cols.every(c=>colsFound.has(c)))fail('snapshot_column_missing');
   const st=db.prepare('SELECT '+cols.map(name).join(',')+' FROM '+name(table)+' ORDER BY '+spec.pk.map(name).join(','));
   st.setReadBigInts(true);
   const seen=new Set();
   const result=[];
   for(const rec of st.iterate()){
    const tuple=spec.pk.map(k=>projectValue(k,rec[k],false,false)), key=JSON.stringify(tuple);
    if(tuple.includes(null)||seen.has(key))fail('snapshot_pk_invalid');
    seen.add(key);
    result.push({pk:Object.fromEntries(spec.pk.map((k,i)=>[k,tuple[i]])),fields:Object.fromEntries(spec.compare.map(k=>[k,projectValue(k,rec[k],spec.transform.includes(k),table==='platform_edge_registered_nodes')]))});
   }
   if(result.length!==m.counts[table])fail('snapshot_hwm_count_mismatch');
   return {table,rows:result};
  });
 }finally{db.close();}
 if(sidecar(full)||await digestSnapshot(full)!==m.snapshotSha)fail('snapshot_changed');
 return {export:{cutoff:m.cutoff,cutoff_evidence:{kind:'snapshot',snapshot_id:m.snapshotId},tables:rows},receipt:{snapshotSha:m.snapshotSha,manifestSha:trustedManifestSha,tables:30,rows:rows.reduce((a,b)=>a+b.rows.length,0)}};
}
