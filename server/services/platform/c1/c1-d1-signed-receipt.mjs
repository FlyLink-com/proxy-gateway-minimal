// Transport boundary; the caller supplies a fixed-host, fixed-UUID D1 client.
import {checkSignedTargetReceipt} from './c1-target-offline.mjs';
const select="SELECT a.authority,a.phase,a.epoch,g.accepted_epoch,(SELECT proof FROM c1_target_event WHERE intent=? AND kind='prepare') AS prepared,(SELECT proof FROM c1_target_event WHERE intent=? AND kind='activate') AS activated,(SELECT proof FROM c1_target_event WHERE intent=? AND kind='abort') AS aborted,(SELECT count(*) FROM c1_target_event) AS event_count FROM platform_writer_authority a JOIN platform_writer_gate g ON a.singleton=g.singleton WHERE a.singleton=1";
const insert="INSERT INTO c1_target_event(intent,kind,basis,proof,source_proof,prior_epoch,next_epoch) SELECT ?,?,?,?,?,?,? WHERE CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER) < ?";
const fail=code=>{throw Object.assign(new Error(code),{code});};
const ref=/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
export function createD1SignedReceiptAdapter({pinned,publicKey,query,now=Date.now,assureIdentity}){
 if(publicKey?.type!=='public'||publicKey.asymmetricKeyType!=='ed25519'||typeof query!=='function'||typeof assureIdentity!=='function'||
   pinned?.scope!=='agent-only'||![pinned?.target,pinned?.version,pinned?.intent,pinned?.source].every(x=>typeof x==='string'&&ref.test(x)))fail('signed_target_unconfigured');
 pinned=Object.freeze({...pinned});
 async function read(intent){
   if(intent!==pinned.intent)fail('invalid_intent');
   if(await assureIdentity(pinned.target)!==true)fail('target_identity_unverified');
   const r=await query(select,[intent,intent,intent]);
   if(r.length!==1||r[0]?.success!==true||r[0].meta?.changes!==0||r[0].results?.length!==1)fail('target_readback_invalid');
   const row=r[0].results[0];
   const auth={BWH_ACTIVE:'BWH',FROZEN:'BWH',D1_ACTIVE:'D1',RECOVERY:'D1'};
   if(!Object.hasOwn(auth,row.phase)||row.authority!==auth[row.phase]||
     !Number.isSafeInteger(row.epoch)||row.epoch<1||!Number.isSafeInteger(row.accepted_epoch)||row.accepted_epoch<0||
     !Number.isSafeInteger(row.event_count)||row.event_count<0)fail('target_readback_invalid');
   return {target:pinned.target,version:pinned.version,intent,authority:row.authority,phase:row.phase,epoch:row.epoch,acceptedEpoch:row.accepted_epoch,
    eventCount:row.event_count,prepareProof:row.prepared,activationProof:row.activated,abortProof:row.aborted};
 }
 async function apply({record,signature}){
   if(record?.intent!==pinned.intent)fail('invalid_intent');
   const {proof,basis,previous}=checkSignedTargetReceipt(record,signature,{publicKey,pinned});
   const name={prepare:'prepareProof',activate:'activationProof',abort:'abortProof'}[record.kind];
   const old=await read(record.intent);
   if(old[name]&&old[name]!==proof)fail('conflicting_retry');
   if(old[name]===proof)return {status:old.phase===record.sourcePhase&&old.epoch===record.sourceEpoch?'already-recorded':'historical',writesAttempted:0,readback:old};
   const before=record.kind==='prepare'?'BWH_ACTIVE':'FROZEN';
   if(old.phase!==before||old.epoch!==previous||record.sourceEpoch!==previous+1||old.acceptedEpoch!==0||
     old.eventCount!==(record.kind==='prepare'?0:1))fail('target_state_mismatch');
   const when=now();
   if(!Number.isSafeInteger(when)||when>=record.expiresAt)fail('window_expired');
   let ack=true;
   try{const x=await query(insert,[record.intent,record.kind,basis,proof,record.sourceProof,previous,record.sourceEpoch,record.expiresAt]);ack=x?.length===1&&x[0]?.success===true&&x[0]?.meta?.changes===1;}catch{ack=false;}
   let seen;
   try{seen=await read(record.intent);}catch{return {status:'unknown',writesAttempted:1,ack};}
   if(seen[name]===proof&&seen.phase===record.sourcePhase&&seen.epoch===record.sourceEpoch)
    return {status:'confirmed',writesAttempted:1,ack,readback:seen};
   return {status:'unknown',writesAttempted:1,ack,readback:seen};
 }
 return {read,apply};
}
