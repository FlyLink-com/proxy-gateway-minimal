import {createHash, verify} from 'node:crypto';
import {createFileMaterialStore} from '../../../../agent/g4/agent-client.mjs';
import {publishMap,verifyAgentPublicationSchema} from './c1-agent-table-scope.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const ref = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const hex = /^[0-9a-f]{64}$/;
function stop(code) { throw Object.assign(new Error(code),{code}); }

// Local synthetic bridge: validates an explicit JSON fixture encoding. This is
// not a production credential exporter or a new deployed material format.
export async function prepareSyntheticMaterialAttestations({mode,rootDir,evidence}) {
  if (mode !== 'local-rehearsal') stop('publication_local_only');
  const materialStore=createFileMaterialStore(rootDir);
  const records=new Map();
  for (const input of evidence) {
    const {nodeRef,channelRef,edgeCredentialRef,sourceDigest,snapshotDigest}=input;
    if (!ref.test(edgeCredentialRef) || edgeCredentialRef.includes('..') || records.has(edgeCredentialRef))
      stop('publication_material_unverified');
    let bytes, material;
    try {
      bytes=await materialStore.resolve(edgeCredentialRef);
      material=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    } catch { stop('publication_material_unverified'); }
    if (!material || !same(Object.keys(material).sort(),['password','uuid']) ||
        typeof material.uuid!=='string' || !material.uuid || material.uuid.includes('\0') ||
        typeof material.password!=='string' || !material.password || material.password.includes('\0') ||
        sourceDigest!=='sha256:'+hash(material.uuid+'\0'+material.password))
      stop('publication_material_unverified');
    records.set(edgeCredentialRef,Object.freeze({nodeRef,channelRef,edgeCredentialRef,sourceDigest,snapshotDigest,g4Digest:hash(bytes)}));
  }
  return ({edgeCredentialRef})=>records.get(edgeCredentialRef);
}

// Apply signed fixture bundles to in-memory SQLite only. The expected predecessor
// must be pinned even if expired; its materials and channel assignment are retained.
export function applyLocalAgentGeneration({mode,db,bundle,publicKey,expected,priorRef,now}) {
  if (mode!=='local-rehearsal' || db?.memory!==true || db.name!==':memory:') stop('publication_local_only');
  const {payload,digest,signature}=bundle ?? {};
  const bytes=Buffer.from(JSON.stringify(payload ?? null));
  if (publicKey?.type!=='public' || publicKey.asymmetricKeyType!=='ed25519' || !hex.test(digest ?? '') ||
      digest!==hash(bytes) || typeof signature!=='string' ||
      !verify(null,bytes,publicKey,Buffer.from(signature,'base64url'))) stop('publication_bad_signature');
  if (payload.kind!=='c1-agent-publication-v1' || payload.mode!==mode || payload.source!=='BWH' || payload.phase!=='FROZEN' ||
      !expected || !['epoch','snapshotId','snapshotDigest','releaseDigest','cutoff','targetRef'].every(
        field=>expected[field]!==undefined && expected[field]===payload[field]))
    stop('publication_basis_mismatch');
  verifyAgentPublicationSchema(db);
  const {rows}=payload;
  if (!rows || !same(Object.keys(rows),Object.keys(publishMap)) || (priorRef!==null && typeof priorRef!=='string'))
    stop('publication_scope_drift');
  for (const [table,{pk,columns}] of Object.entries(publishMap)) {
    const keys=[...pk,...columns].sort();
    if (!Array.isArray(rows[table]) || !rows[table].length ||
        rows[table].some(row=>!row || !same(Object.keys(row).sort(),keys))) stop('publication_scope_drift');
  }
  const [node]=rows.agent_nodes;
  const [state]=rows.agent_desired_states;
  const channels=rows.agent_node_channels.map(x=>x.channel_ref).sort();
  const counts=new Map(channels.map(x=>[x,0]));
  for (const x of rows.agent_desired_state_materials) {
    if (x.desired_state_ref!==state.desired_state_ref || !counts.has(x.channel_ref) || !hex.test(x.digest))
      stop('publication_scope_drift');
    counts.set(x.channel_ref,counts.get(x.channel_ref)+1);
  }
  if (rows.agent_nodes.length!==1 || rows.agent_desired_states.length!==1 ||
      node.status!=='active' || state.status!=='active' || state.node_ref!==node.node_ref ||
      state.issued_at!==payload.cutoff || !Number.isFinite(Date.parse(now)) ||
      !(Date.parse(state.issued_at)<=Date.parse(now) && Date.parse(now)<Date.parse(state.expires_at)) ||
      new Set(channels).size!==channels.length ||
      rows.agent_node_channels.some(x=>x.node_ref!==node.node_ref || x.status!=='active') ||
      [...counts.values()].some(n=>n<1 || n>32)) stop('publication_scope_drift');

  const insert=(table,row)=>{
    const {pk,columns}=publishMap[table], keys=[...pk,...columns];
    db.prepare('INSERT INTO '+table+' ('+keys.join(',')+') VALUES ('+keys.map(()=>'?').join(',')+')')
      .run(...keys.map(k=>row[k]));
  };
  return db.transaction(()=>{
    const existing=db.prepare('SELECT * FROM agent_nodes WHERE node_ref=?').get(node.node_ref);
    const prior=db.prepare("SELECT * FROM agent_desired_states WHERE node_ref=? AND status='active'").get(node.node_ref);
    const activeRef=prior?.desired_state_ref ?? null;
    if (activeRef!==priorRef || (prior && !(Date.parse(prior.issued_at)<Date.parse(state.issued_at))))
      stop('publication_predecessor_mismatch');
    if (existing) {
      const assigned=db.prepare('SELECT channel_ref,status FROM agent_node_channels WHERE node_ref=? ORDER BY channel_ref').all(node.node_ref);
      if (existing.status!=='active' || existing.created_at!==node.created_at ||
          Date.parse(existing.updated_at)>Date.parse(node.updated_at) ||
          assigned.some(x=>x.status!=='active') || !same(assigned.map(x=>x.channel_ref),channels))
        stop('publication_target_assignment_mismatch');
      db.prepare('UPDATE agent_nodes SET updated_at=? WHERE node_ref=?').run(node.updated_at,node.node_ref);
    } else {
      insert('agent_nodes',node);
      for (const row of rows.agent_node_channels) insert('agent_node_channels',row);
    }
    if (prior) db.prepare("UPDATE agent_desired_states SET status='superseded' WHERE desired_state_ref=? AND status='active'").run(priorRef);
    insert('agent_desired_states',state);
    for (const row of rows.agent_desired_state_materials) insert('agent_desired_state_materials',row);
    return {activeRef:state.desired_state_ref, supersededRef:priorRef};
  }).immediate();
}
