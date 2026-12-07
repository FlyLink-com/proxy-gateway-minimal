// Transport boundary; the caller supplies a fixed-host, fixed-UUID D1 client.
import {checkSignedTargetReceipt} from './c1-target-offline.mjs';

const select="SELECT a.authority,a.phase,a.epoch,g.accepted_epoch,(SELECT proof FROM c1_target_event WHERE intent=? AND kind='prepare') AS prepared,(SELECT proof FROM c1_target_event WHERE intent=? AND kind='activate') AS activated,(SELECT proof FROM c1_target_event WHERE intent=? AND kind='abort') AS aborted,(SELECT count(*) FROM c1_target_event) AS event_count FROM platform_writer_authority a JOIN platform_writer_gate g ON a.singleton=g.singleton WHERE a.singleton=1";
const selectReturn = [
  "SELECT a.authority,a.phase,a.epoch,g.accepted_epoch,",
  "(SELECT proof FROM c1_target_event WHERE intent=? AND kind='activate') AS activated,",
  "r.proof AS returned,r.source_proof,r.recovery_proof,r.prior_epoch AS recovery_epoch,r.accepted_epoch AS return_accepted_epoch",
  "FROM platform_writer_authority a JOIN platform_writer_gate g ON a.singleton=g.singleton",
  "LEFT JOIN c1_target_return r ON r.intent=? WHERE a.singleton=1",
].join(' ');
const deadlinePredicate="WHERE CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER) < ?";
const insert="INSERT INTO c1_target_event(intent,kind,basis,proof,source_proof,prior_epoch,next_epoch) SELECT ?,?,?,?,?,?,? "+deadlinePredicate;
const insertReturn="INSERT INTO c1_target_return(intent,basis,proof,source_proof,recovery_proof,activation_proof,prior_epoch,next_epoch,accepted_epoch) SELECT ?,?,?,?,?,?,?,?,? "+deadlinePredicate;
const fail=code=>{throw Object.assign(new Error(code),{code});};
const ref=/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);

export function createD1SignedReceiptAdapter({pinned,publicKey,query,queryReturn,now=Date.now,assureIdentity}){
 if(publicKey?.type!=='public'||publicKey.asymmetricKeyType!=='ed25519'||typeof query!=='function'||typeof assureIdentity!=='function'||
   pinned?.scope!=='agent-only'||![pinned?.target,pinned?.version,pinned?.intent,pinned?.source].every(x=>typeof x==='string'&&ref.test(x)))fail('signed_target_unconfigured');
 pinned=Object.freeze({...pinned});

 async function readAuthority(intent, transport, statement, params) {
   if(intent!==pinned.intent)fail('invalid_intent');
   if(typeof transport!=='function')fail('signed_return_target_unconfigured');
   if(await assureIdentity(pinned.target)!==true)fail('target_identity_unverified');
   const result=await transport(statement,params);
   if(result?.length!==1||result[0]?.success!==true||result[0].meta?.changes!==0||result[0].results?.length!==1)fail('target_readback_invalid');
   const row=result[0].results[0];
   const auth={BWH_ACTIVE:'BWH',FROZEN:'BWH',D1_ACTIVE:'D1',RECOVERY:'D1'};
   if(!Object.hasOwn(auth,row.phase)||row.authority!==auth[row.phase]||
     !Number.isSafeInteger(row.epoch)||row.epoch<1||!Number.isSafeInteger(row.accepted_epoch)||row.accepted_epoch<0)fail('target_readback_invalid');
   return row;
 }
 function identityAndAuthority(intent,row) {
   return {target:pinned.target,version:pinned.version,intent,authority:row.authority,phase:row.phase,epoch:row.epoch,acceptedEpoch:row.accepted_epoch};
 }
 async function read(intent){
   const row=await readAuthority(intent,query,select,[intent,intent,intent]);
   if(!Number.isSafeInteger(row.event_count)||row.event_count<0)fail('target_readback_invalid');
   // D-2 (E4 v2 §3.1): `verified:true` states that this readback passed
   // identity confirmation (assureIdentity) plus the structural checks in
   // readAuthority and the event_count check above. It is NOT a signature
   // verification and NOT a freshness claim; proof truth still rests on
   // the operator's matches() comparison against the locally signed record.
   return {...identityAndAuthority(intent,row),eventCount:row.event_count,prepareProof:row.prepared,activationProof:row.activated,abortProof:row.aborted,verified:true};
 }
 async function readReturn(intent) {
   const row=await readAuthority(intent,queryReturn,selectReturn,[intent,intent]);
   if(row.activated!==null&&!digest(row.activated))fail('target_readback_invalid');
   const returnFields=[row.source_proof,row.recovery_proof,row.recovery_epoch,row.return_accepted_epoch];
   const validReturn=row.returned===null?returnFields.every(field=>field===null):
     digest(row.returned)&&digest(row.source_proof)&&digest(row.recovery_proof)&&row.activated!==null&&
     Number.isSafeInteger(row.recovery_epoch)&&row.recovery_epoch>=1&&row.return_accepted_epoch===0;
   if(!validReturn)fail('target_readback_invalid');
   // D-2 (E4 v2 §3.1): same `verified` meaning as read() — identity +
   // structural checks passed, including the return-field checks above.
   return {...identityAndAuthority(intent,row),activationProof:row.activated,returnProof:row.returned,
     returnSourceProof:row.source_proof,returnRecoveryProof:row.recovery_proof,returnRecoveryEpoch:row.recovery_epoch,
     returnAcceptedEpoch:row.return_accepted_epoch,verified:true};
 }
 async function apply({record,signature}){
   record=Object.freeze({...record});
   if(record?.intent!==pinned.intent)fail('invalid_intent');
   const {proof,basis,previous}=checkSignedTargetReceipt(record,signature,{publicKey,pinned});
   const returning=record.kind==='return';
   const readBack=returning?readReturn:read;
   const name={prepare:'prepareProof',activate:'activationProof',abort:'abortProof',return:'returnProof'}[record.kind];
   const nextPhase=returning?'BWH_ACTIVE':record.sourcePhase;
   const nextEpoch=returning?previous+1:record.sourceEpoch;
   const matches=x=>x[name]===proof&&x.phase===nextPhase&&x.epoch===nextEpoch&&(!returning||
     (x.activationProof===record.activationProof&&x.returnSourceProof===record.sourceProof&&x.returnRecoveryProof===record.recoveryProof&&
      x.returnRecoveryEpoch===record.recoveryEpoch&&x.returnAcceptedEpoch===record.recoveryAcceptedEpoch&&x.acceptedEpoch===record.recoveryAcceptedEpoch));
   const old=await readBack(record.intent);
   if(old[name]&&old[name]!==proof)fail('conflicting_retry');
   if(old[name]===proof)return {status:matches(old)?'already-recorded':'historical',writesAttempted:0,readback:old};
   const expiresAt=returning?record.returnExpiresAt:record.expiresAt;
   if(returning) {
     if(old.phase!=='RECOVERY'||old.epoch!==previous||old.acceptedEpoch!==record.recoveryAcceptedEpoch||
       old.activationProof!==record.activationProof)fail('target_state_mismatch');
   } else {
     const before=record.kind==='prepare'?'BWH_ACTIVE':'FROZEN';
     if(old.phase!==before||old.epoch!==previous||nextEpoch!==previous+1||old.acceptedEpoch!==0||
       old.eventCount!==(record.kind==='prepare'?0:1))fail('target_state_mismatch');
   }
   const when=now();
   if(!Number.isSafeInteger(when)||when>=expiresAt)fail('window_expired');
   const params=returning
     ?[record.intent,basis,proof,record.sourceProof,record.recoveryProof,record.activationProof,previous,nextEpoch,record.recoveryAcceptedEpoch,expiresAt]
     :[record.intent,record.kind,basis,proof,record.sourceProof,previous,nextEpoch,expiresAt];
   // ACK: D1's meta.changes counts every row the statement changed,
   // INCLUDING rows changed by triggers. The c1_apply_event /
   // c1_apply_return AFTER INSERT triggers each UPDATE one authority row,
   // so a landed write reports changes=2 on a real D1, not 1 (probe-ack
   // receipt 2026-12-06: 2 with the trigger, 1 without). A strict ===1
   // check is therefore false for every landed write. >=1 is exact
   // here: the INSERT targets a single event/return row, and triggers
   // fire only per-row of that INSERT, so changes>=1 holds iff the row
   // landed; a 0-row insert (deadline predicate false) still reports 0.
   let ack=true;
   const transport=returning?queryReturn:query;
   try{const x=await transport(returning?insertReturn:insert,params);ack=x?.length===1&&x[0]?.success===true&&Number.isSafeInteger(x[0]?.meta?.changes)&&x[0].meta.changes>=1;}catch{ack=false;}
   let seen;
   try{seen=await readBack(record.intent);}catch{return {status:'unknown',writesAttempted:1,ack};}
   if(matches(seen))return {status:'confirmed',writesAttempted:1,ack,readback:seen};
   return {status:'unknown',writesAttempted:1,ack,readback:seen};
 }
 return {read,readReturn,apply};
}
