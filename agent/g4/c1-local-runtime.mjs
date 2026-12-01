import {createHash,verify} from 'node:crypto';
import {chmod,lstat,mkdtemp,open,readFile,realpath,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {runConfiguredCycle} from './configured-cycle.mjs';
import {validateBaseUrl} from './run-once.mjs';
import {createHysteria2ExplicitRestartAdapter} from '../../server/services/edge/hysteria2-runtime-adapter.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');
const ref=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const hex=/^[0-9a-f]{64}$/;
const stagedBundles=new WeakSet();
const runtimeStages=new WeakMap();
const safeFileRef=value=>typeof value==='string' && ref.test(value) && !value.includes('..') &&
  !value.endsWith('.') && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
const safeChannel=value=>typeof value==='string' && ref.test(value);
function stop(code){throw Object.assign(new Error(code),{code});}
const sameSet=(a,b)=>Array.isArray(a) && Array.isArray(b) && a.length===b.length &&
  new Set(a).size===a.length && new Set(b).size===b.length && a.every(x=>b.includes(x));

export async function stageLocalAgentMaterials({mode,root,bundle,publicKey,expected,materialStore,now}){
  if(mode!=='local-rehearsal') stop('c1_runtime_local_only');
  const {payload,digest,signature}=bundle ?? {};
  const encoded=Buffer.from(JSON.stringify(payload ?? null));
  if(publicKey?.type!=='public' || publicKey.asymmetricKeyType!=='ed25519' || digest!==sha(encoded) ||
    typeof signature!=='string' || !verify(null,encoded,publicKey,Buffer.from(signature,'base64url')))
    stop('c1_material_signature_invalid');
  const rows=payload?.rows, states=rows?.agent_desired_states, materials=rows?.agent_desired_state_materials;
  const ts=Date.parse(now);
  if(payload?.kind!=='c1-agent-publication-v1' || payload.mode!==mode || payload.source!=='BWH' || payload.phase!=='FROZEN' ||
    !expected || !['epoch','targetRef','cutoff','releaseDigest','snapshotId','snapshotDigest'].every(
      k=>expected[k]!==undefined && payload[k]===expected[k]) ||
    !Array.isArray(states) || states.length!==1 || states[0]?.node_ref!==expected.nodeRef ||
    states[0].status!=='active' || !safeChannel(states[0].generation) || !safeChannel(states[0].desired_state_ref) ||
    !Number.isFinite(ts) || Date.parse(states[0].issued_at)!==Date.parse(payload.cutoff) ||
    !(Date.parse(states[0].issued_at)<=ts && ts<Date.parse(states[0].expires_at)) ||
    !Array.isArray(rows.agent_node_channels) || rows.agent_node_channels.some(r=>r?.node_ref!==expected.nodeRef || r.status!=='active') ||
    !sameSet(rows.agent_node_channels.map(r=>r.channel_ref),expected.channelRefs) ||
    !Array.isArray(materials) || !materials.length || typeof materialStore?.resolve!=='function')
    stop('c1_material_basis_mismatch');
  if(materials.some(m=>!m || m.desired_state_ref!==states[0].desired_state_ref || !safeFileRef(m.edge_credential_ref) ||
    !expected.channelRefs.includes(m.channel_ref) || !hex.test(m.digest)) ||
    new Set(materials.map(m=>m.edge_credential_ref.toLowerCase())).size!==materials.length ||
    !sameSet([...new Set(materials.map(m=>m.channel_ref))],expected.channelRefs)) stop('c1_material_scope_mismatch');

  const base=resolve(root);
  const info=await lstat(base);
  if(!info.isDirectory() || info.isSymbolicLink() || await realpath(base)!==base ||
    (process.platform!=='win32' && ((info.mode&0o077)!==0 || info.uid!==process.getuid())))
    stop('c1_material_root_untrusted');
  const folder=await mkdtemp(join(base,'c1-generation-'));
  try {
    await chmod(folder,0o700);
    for(const row of materials){
      let bytes;
      try{
        bytes=await materialStore.resolve(row.edge_credential_ref);
        if(!Buffer.isBuffer(bytes) || sha(bytes)!==row.digest) stop('c1_material_digest_mismatch');
        const handle=await open(join(folder,row.edge_credential_ref),'wx',0o600);
        try {await handle.writeFile(bytes);await handle.sync();} finally {await handle.close();}
        if(sha(await readFile(join(folder,row.edge_credential_ref)))!==row.digest) stop('c1_material_digest_mismatch');
      } finally {if(Buffer.isBuffer(bytes)) bytes.fill(0);}
    }
    const staged=Object.freeze({directory:folder,nodeRef:expected.nodeRef,channelRefs:Object.freeze([...expected.channelRefs]),
      generation:states[0].generation,desiredStateRef:states[0].desired_state_ref,
      materialDigests:Object.freeze(materials.map(m=>Object.freeze({
        channelRef:m.channel_ref,edgeCredentialRef:m.edge_credential_ref,digest:m.digest
      }))),
      async dispose(){stagedBundles.delete(staged);await rm(folder,{recursive:true,force:true});}});
    stagedBundles.add(staged);
    return staged;
  } catch(error){
    await rm(folder,{recursive:true,force:true});
    throw error;
  }
}

// Exercise the existing Hysteria2 config renderer in a scoped candidate.
// Operations must be synchronous, bounded and use the same service/config slot.
export function createLocalHysteria2Apply({mode,staged,channelRef,listener,ops}){
  if(mode!=='local-rehearsal') stop('c1_runtime_local_only');
  if(!stagedBundles.has(staged) || !safeChannel(channelRef) || !sameSet(staged.channelRefs,[channelRef]) ||
    !['read','preflight','backup','replaceIfMatch','restart','probe'].every(k=>typeof ops?.[k]==='function'))
    stop('c1_runtime_scope_invalid');
  const apply=async ({manifest,materials})=>{
    if(!stagedBundles.has(staged) || manifest?.nodeRef!==staged.nodeRef || manifest.generation!==staged.generation ||
       manifest.desiredStateRef!==staged.desiredStateRef || !sameSet(manifest.channelRefs,[channelRef]) ||
       !Array.isArray(materials) || !sameSet(materials.map(m=>m.edgeCredentialRef),staged.materialDigests.map(m=>m.edgeCredentialRef)))
      stop('c1_runtime_scope_invalid');
    const users=new Map();
    for(const m of materials){
      const expected=staged.materialDigests.find(x=>x.edgeCredentialRef===m.edgeCredentialRef);
      if(m.channelRef!==channelRef || !expected || expected.digest!==m.digest || !Buffer.isBuffer(m.bytes) ||
         sha(m.bytes)!==expected.digest) stop('c1_material_digest_mismatch');
      let value;
      try {value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(m.bytes));}
      catch {stop('c1_material_digest_mismatch');}
      if(typeof value?.password!=='string' || !value.password || value.password.trim()!==value.password)
        stop('c1_material_digest_mismatch');
      users.set(m.edgeCredentialRef,value);
    }
    const original=ops.read();
    if(typeof original!=='string' || !original.length ||
       ops.probe({phase:'baseline',configDigest:sha(original)})!==true) stop('c1_runtime_baseline_unverified');
    const prior=sha(original);
    let candidate, candidateDigest, armed=false;
    const adapter=createHysteria2ExplicitRestartAdapter({
      listener, resolveCredentialMaterial:ref=>users.get(ref),
      writeCandidateConfig(value){candidate=value;candidateDigest=sha(candidate);},
      runConfigTest(){
        const checked=ops.preflight(candidate);
        return {exitCode:checked?.ok===true && checked?.skipped===false ? 0:1};
      },
      backupActiveConfig(){
        const result=ops.backup(original,prior);
        if(result?.ok!==true || result.digest!==prior) stop('c1_runtime_backup_unverified');
        return {};
      },
      replaceActiveConfig(){
        if(sha(ops.read())!==prior) stop('c1_runtime_config_drift');
        // A callback may throw after writing. Once armed, inspect readback
        // and restore only if the config is still our candidate.
        armed=true;
        if(ops.replaceIfMatch(prior,candidate)!==true) stop('c1_runtime_config_drift');
      },
      restartService(){return {ok:ops.restart()===true};},
      validateService(){return {active:sha(ops.read())===candidateDigest};},
      validateListener(){return {udp443:ops.probe({phase:'candidate',configDigest:candidateDigest,credentials:users})===true};},
    });
    try{
      const receipt=adapter.applyCredentialReconciliation({runtime:'hysteria2',activationSurface:'explicit-restart',
        actions:[...users.keys()].map(credentialRef=>({action:'unchanged',credentialRef}))});
      if(receipt.status!=='applied' || receipt.configTest?.ok!==true || receipt.configTest.skipped ||
         receipt.service?.restarted!==true || receipt.listener?.udp443!==true || sha(ops.read())!==candidateDigest) stop('c1_runtime_apply_unverified');
    }catch(error){
      if(!armed) throw error;
      let verified=false;
      try{
        const actual=sha(ops.read());
        if(actual===candidateDigest && actual!==prior)
          verified=ops.replaceIfMatch(candidateDigest,original)===true && ops.restart()===true;
        else if(actual===prior) verified=true;
        verified=verified && sha(ops.read())===prior && ops.probe({phase:'restored',configDigest:prior})===true;
      }catch{/* Never turn recovery failure into an applied receipt. */}
      stop(verified?'c1_runtime_rolled_back':'c1_runtime_recovery_unverified');
    }
  };
  runtimeStages.set(apply,staged);
  return apply;
}

export async function runLocalC1AgentStartup({mode,staged,epochReader,apply}){
  if(mode!=='local-rehearsal' || typeof epochReader!=='function' || typeof apply!=='function')
    stop('c1_runtime_local_only');
  if(!stagedBundles.has(staged) || runtimeStages.get(apply)!==staged || process.env.GCCGW_G4_NODE_REF!==staged.nodeRef ||
      !sameSet(process.env.GCCGW_G4_CHANNEL_REFS?.split(',').map(v=>v.trim()),staged.channelRefs))
    stop('c1_runtime_scope_invalid');
  return runConfiguredCycle({validateBaseUrl,stagedAdapter:epochReader,
    stagedMaterialsDir:staged.directory, stagedRuntimeApply:apply});
}
