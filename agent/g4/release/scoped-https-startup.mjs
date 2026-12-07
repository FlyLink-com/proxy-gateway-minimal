import {randomBytes,verify,sign} from 'node:crypto';
import {createAgentClient,WRITER_ERROR_CODES} from '../agent-client.mjs';
import {canonicalJson} from '../manifest.mjs';

const keyRef=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const hex=/^[a-f0-9]{64}$/;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const nonceRef=/^[A-Za-z0-9_-]{32}$/;
const fields=['type','origin','nodeRef','channelRef','targetId','workerVersion','commitDigest','epoch','phase','nonce','issuedAt','expiresAt'];
const maxAge=30000;
const maximumResponse=512*1024;
const fail=(code)=>{throw Object.assign(new Error(code),{code});};
const tokenPattern=/^\S{24,512}$/;

export function validateHttpsBinding(p) {
  let u;
  try {u=new URL(p?.origin);} catch {fail('c1_https_binding_invalid');}
  if(u.protocol!=='https:' || p.origin!==u.origin || u.username || u.password || u.port ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(u.hostname) ||
    /\.(?:invalid|local|localhost)$/.test(u.hostname) ||
    !keyRef.test(p.nodeRef??'') || !keyRef.test(p.channelRef??'') || !uuid.test(p.targetId??'') ||
    !uuid.test(p.workerVersion??'') || !hex.test(p.commitDigest??'') ||
    !Number.isInteger(p.epoch) || p.epoch<1 || p.epoch>2147483647) fail('c1_https_binding_invalid');
  return Object.freeze(Object.fromEntries(['origin','nodeRef','channelRef','targetId','workerVersion','commitDigest','epoch'].map(k=>[k,p[k]])));
}

function exactKeys(obj,keys){
  return obj!==null && typeof obj==='object' && !Array.isArray(obj) &&
    Object.keys(obj).length===keys.length && keys.every(k=>Object.hasOwn(obj,k));
}
function instant(s){
  const t=Date.parse(s);
  return typeof s==='string' && Number.isFinite(t) && new Date(t).toISOString()===s ? t : NaN;
}
export function verifyWriterReadback({proof,binding,nonce,publicKey,now}){
  if(!exactKeys(proof,['payload','signature']) || !exactKeys(proof.payload,fields) ||
    publicKey?.type!=='public' || publicKey.asymmetricKeyType!=='ed25519' ||
    typeof proof.signature!=='string' || !/^[A-Za-z0-9_-]{86}$/.test(proof.signature) ||
    !verify(null,Buffer.from(canonicalJson(proof.payload)),publicKey,Buffer.from(proof.signature,'base64url')))
    fail('c1_writer_signature_invalid');
  const p=proof.payload;
  if(p.type!=='flylink-c1-writer-readback-v1' || p.phase!=='D1_ACTIVE' || !nonceRef.test(nonce) || p.nonce!==nonce ||
     !Object.keys(binding).every(k=>p[k]===binding[k])) fail('c1_writer_binding_mismatch');
  const issued=instant(p.issuedAt), expires=instant(p.expiresAt);
  if(!Number.isSafeInteger(now) || !(issued<=now && expires>now && expires-issued<=maxAge && expires>issued))
      fail('c1_writer_proof_stale');
  return {epoch:p.epoch,expires};
}

// Signing boundary: host must supply a durable scoped authority reader that has
// read back both committed C1 records. No fallback to the global BWH epoch.
export async function makeWriterReadback({binding,nonce,key,readScopedAuthority,clock=Date.now}){
  binding=validateHttpsBinding(binding);
  if(!nonceRef.test(nonce??'') || key?.type!=='private' || key.asymmetricKeyType!=='ed25519' ||
    typeof readScopedAuthority!=='function') fail('c1_writer_issuer_invalid');
  const observed=await readScopedAuthority();
  if(observed?.sourceCommitted!==true || observed?.targetCommitted!==true || observed?.phase!=='D1_ACTIVE' ||
     !Object.keys(binding).every(k=>observed[k]===binding[k])) fail('c1_writer_not_committed');
  const now=clock();
  if(!Number.isSafeInteger(now))fail('c1_writer_proof_stale');
  const payload={type:'flylink-c1-writer-readback-v1',...binding,phase:'D1_ACTIVE',nonce,
    issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+maxAge).toISOString()};
  return {payload,signature:sign(null,Buffer.from(canonicalJson(payload)),key).toString('base64url')};
}

async function readBoundedJson(response){
  const contentType=response.headers?.get('content-type')??'';
  if(!/^application\/json(?:;|$)/i.test(contentType) || !response.body)fail('c1_https_response_invalid');
  const rdr=response.body.getReader(), chunks=[];
  let size=0;
  try{
    while(true){
      const {done,value}=await rdr.read();
      if(done) break;
      size+=value.byteLength;
      if(size>maximumResponse)fail('c1_https_response_too_large');
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch(e){try{await rdr.cancel();}catch{} fail(e.code??'c1_https_response_invalid');}
  finally{rdr.releaseLock();}
}

export function createC1HttpsSession({pinned,writerPublicKey,request=globalThis.fetch,clock=Date.now}){
  const binding=validateHttpsBinding(pinned);
  if(writerPublicKey?.type!=='public' || writerPublicKey.asymmetricKeyType!=='ed25519')
    fail('c1_writer_signature_invalid');
  const wireEpoch=String(binding.epoch);
  let observation=null;
  async function send(path,params,init){
    const url=new URL(path,binding.origin);
    for(const [k,v] of Object.entries(params))url.searchParams.set(k,v);
    const response=await request(url,{...init,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000)});
    if(response.redirected || (response.url && response.url!==url.href) || response.status>=300 && response.status<400){
      await response.body?.cancel();
      fail('c1_https_redirect_refused');
    }
    return response;
  }
  const fresh=async()=>{
    observation=null;
    const nonce=randomBytes(24).toString('base64url');
    const response=await send('/v1/agent/writer-readback',{nonce,nodeRef:binding.nodeRef,channelRef:binding.channelRef},
      {method:'GET',headers:{accept:'application/json'}});
    if(response.status!==200){await response.body?.cancel();fail('c1_writer_proof_unavailable');}
    observation=verifyWriterReadback({proof:await readBoundedJson(response),binding,nonce,publicKey:writerPublicKey,now:clock()});
    return observation.epoch;
  };
  const attachEpoch=async (headers)=>{
    if(headers?.['x-writer-epoch']!==wireEpoch)fail('writer_epoch_stale');
    await fresh();
    return headers;
  };
  async function dataResponse(response,expected){
    if(!expected.includes(response.status)){
      let body;
      try {body=await readBoundedJson(response);} catch {}
      // Preserve the claim-expiry signal: agent-client clears the persisted
      // claim key only on code 'claim_expired' or statusCode 410. Collapsing
      // it to c1_https_request_failed would retry the same expired claim key
      // forever (every cycle gets 410 again). All other errors collapse as before.
      if(body?.error?.code==='claim_expired' || response.status===410){
        throw Object.assign(new Error('claim_expired'),{code:'claim_expired',statusCode:410});
      }
      fail(WRITER_ERROR_CODES.has(body?.error?.code)?body.error.code:'c1_https_request_failed');
    }
    return readBoundedJson(response);
  }
  return {binding,fresh,
    epochProvider:()=>observation && observation.expires>clock()?observation.epoch:null,
    transport:{
      async fetchDesiredState({nodeRef,channelRefs,headers,idempotencyKey}){
        if(nodeRef!==binding.nodeRef || channelRefs?.length!==1 || channelRefs[0]!==binding.channelRef)
          fail('c1_https_scope_mismatch');
        return dataResponse(await send('/v1/agent/desired-state',{nodeRef,channelRefs:channelRefs[0]},
          {method:'GET',headers:{...await attachEpoch(headers),'idempotency-key':idempotencyKey}}),[200]);
      },
      async submitReceipt(receipt,{headers}){
        if(receipt.nodeRef!==binding.nodeRef || receipt.channelRef!==binding.channelRef)fail('c1_https_scope_mismatch');
        await dataResponse(await send('/v1/agent/receipts',{},
          {method:'POST',headers:{...await attachEpoch(headers),'content-type':'application/json',
          'idempotency-key':receipt.idempotencyKey},body:JSON.stringify(receipt)}),[200,201]);
      }
    }
  };
}

// Candidate composition only. The operator's actual service/runner and durable
// source+target readback issuer must be pinned before deployment.
export async function runC1HttpsStartup({mode,pinned,writerPublicKey,request,clock,auth,verifier,stateStore,lock,materialStore,apply}){
  if(mode!=='scoped-https-candidate' || !tokenPattern.test(auth?.token??'') || !keyRef.test(auth?.keyId??'') ||
    stateStore?.durable!==true || typeof apply!=='function')fail('c1_https_startup_not_configured');
  const session=createC1HttpsSession({pinned,writerPublicKey,request,clock});
  await session.fresh();
  return createAgentClient({
    nodeRef:session.binding.nodeRef,channelRefs:[session.binding.channelRef],auth,verifier,stateStore,lock,materialStore,
    transport:session.transport,epochProvider:session.epochProvider,writerEpochForwarding:true,
    config:{dryRun:false,applyEnabled:true,applyIntentEnabled:true},
    apply:async (input)=>{await session.fresh();await apply(input);}
  }).runOnce();
}
