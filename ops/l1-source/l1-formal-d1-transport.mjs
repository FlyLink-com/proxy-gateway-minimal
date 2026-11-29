import {formalBatchObservation} from './l1-formal-batch-runner.mjs';
import {createHash,createPublicKey,verify} from 'node:crypto';

const approvalBrand=new WeakSet();
const ok=(v,e)=>{if(!v)throw Error(e);};
const sha=b=>createHash('sha256').update(b).digest('hex');
const textOk=x=>typeof x==='string'&&/^[a-f\d]{64}$/.test(x);
const parseUTC=x=>typeof x==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(x)?Date.parse(x):NaN;
const equal=(a,b)=>!!a&&!!b&&['account','name','uuid'].every(k=>a[k]===b[k]);

// The trusted key digest is provided by a separately administered host trust policy,
// not by the signed plan or its caller-supplied environment. The host entry supplies that policy.
export function validateFormalApproval({pin,candidate,approvalBytes,signature,trustedKeyBytes,trustedKeySha,clock=Date.now}){
 ok(pin?.status==='INPUTS_MATCH_ONLY'&&candidate?.writeAuthorized===false&&equal(pin.target,candidate.target)&&
    textOk(candidate.identity)&&textOk(candidate.artifactDigest)&&textOk(pin.manifestSha)&&textOk(pin.freezeDigest)&&Number.isSafeInteger(pin.frozenEpoch)&&pin.frozenEpoch>=2,'unbound_formal_candidate');
 ok(Buffer.isBuffer(trustedKeyBytes)&&textOk(trustedKeySha)&&sha(trustedKeyBytes)===trustedKeySha,'operator_key_not_pinned');
 const pk=createPublicKey(trustedKeyBytes);
 ok(pk.asymmetricKeyType==='ed25519'&&Buffer.isBuffer(approvalBytes)&&Buffer.isBuffer(signature)&&signature.length===64&&
    verify(null,approvalBytes,pk,signature),'operator_signature_invalid');
 const a=JSON.parse(approvalBytes), start=parseUTC(a.validFrom),end=parseUTC(a.validUntil),now=clock();
 ok(a.kind==='L1_FORMAL_WRITE_V1'&&a.operation==='LOAD_ONLY_NO_CUTOVER'&&a.runId===pin.runId&&
    equal(a.target,pin.target)&&a.manifestSha===pin.manifestSha&&a.snapshotId===pin.snapshotId&&a.cutoff===pin.cutoff&&
    a.artifactDigest===candidate.artifactDigest&&a.identity===candidate.identity&&a.freezeDigest===pin.freezeDigest&&a.frozenEpoch===pin.frozenEpoch,'operator_scope_mismatch');
 ok(Number.isFinite(start)&&Number.isFinite(end)&&start<=now&&now<end&&end-start<=2*60*60*1000,'operator_window_inactive');
 const approved=Object.freeze({identity:candidate.identity,manifestSha:pin.manifestSha,
  target:Object.freeze({...pin.target}),snapshotId:pin.snapshotId,freezeDigest:pin.freezeDigest,frozenEpoch:pin.frozenEpoch,start,end,approvalSha:sha(approvalBytes)});
 approvalBrand.add(approved);
 return approved;
}

export function createFormalD1Transport({approved,candidate,token,journal,verifyBwhRestored,clock=Date.now,fetchFn=fetch}){
 ok(approvalBrand.has(approved)&&approved.identity===candidate?.identity&&equal(approved.target,candidate.target),'unbound_formal_transport');
 ok(typeof token==='string'&&token.length>10&&!/\s/.test(token),'formal_token_not_available');
 ok(typeof journal?.has==='function'&&typeof journal?.claim==='function'&&typeof verifyBwhRestored==='function','formal_host_guards_missing');
 const base='https://api.cloudflare.com/client/v4/accounts/'+approved.target.account+'/d1/database/'+approved.target.uuid;
 const active=()=>{const t=clock();return Number.isFinite(t)&&t>=approved.start&&t<approved.end;};
 const allowed=new WeakMap(candidate.batches.map(b=>[b.write,b.id]));
 const sent=new WeakSet();
 const reads=new Set(candidate.batches.map(b=>JSON.stringify(formalBatchObservation(candidate,b))));
 async function req(method,suffix,body){
  let r;try{r=await fetchFn(base+suffix,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
   body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(15000)});}catch{throw Error('formal_provider_transport_unknown');}
  ok(r.ok===true,'formal_provider_http_'+r.status);
  let v;try{v=await r.json();}catch{throw Error('formal_provider_reply_invalid');}
  ok(v?.success===true,'formal_provider_rejected');return v.result;
 }
 async function witness(){
  const v=await req('GET','');
  ok(v?.uuid===approved.target.uuid&&v?.name===approved.target.name,'formal_provider_witness_mismatch');
  return approved.target;
 }
 async function query(batch){
  const ans=await req('POST','/query',{batch});
  ok(Array.isArray(ans)&&ans.length===batch.length&&ans.every(x=>x?.success===true&&Array.isArray(x.results)),'formal_provider_batch_unknown');
  return ans.map(x=>x.results);
 }
 return Object.freeze({witness,
  read:async batch=>{ok(Array.isArray(batch)&&reads.has(JSON.stringify(batch)),'formal_non_read_query');return query(batch);},
  atomic:async batch=>{
   ok(allowed.has(batch)&&!sent.has(batch)&&active(),'formal_invalid_or_repeat_submission');
   const attempt=approved.identity+':'+allowed.get(batch);
   const rec=await verifyBwhRestored();
   ok(rec?.authority==='BWH'&&rec.phase==='BWH_ACTIVE'&&rec.transitionId==='T5'&&rec.exactT1Link===true&&rec.identityPinned===true&&rec.chainValid===true&&rec.snapshotId===approved.snapshotId&&rec.freezeDigest===approved.freezeDigest&&rec.epoch===approved.frozenEpoch+1,'formal_source_not_restored');
   await witness();ok(active()&&!sent.has(batch)&&!(await journal.has(attempt)),'formal_invalid_or_repeat_submission');
   sent.add(batch);await journal.claim(attempt);ok(active(),'formal_window_expired_after_claim');return query(batch);
  },
  active,
 });
}
