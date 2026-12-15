import {createEpochFencedD1} from "../epoch-fenced-d1.mjs";
import {WriterAuthorityRepository} from "../writer-authority.mjs";
const clock="strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const ref=/^[a-z][a-z0-9_]{2,95}$/;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hex=/^[0-9a-f]{64}$/;
const bytes=x=>Uint8Array.from(x.match(/../g),v=>parseInt(v,16));
const encode=new TextEncoder();
const proofDomain="plan50:isolated:receiver-drain:v1\0";
const first=(db,sql,...args)=>db.prepare(sql).bind(...args).first();

export async function coordinatePlan50HandoffIsolated({db,epoch,handoffId,receiverId,receiver,proofKeyHex}){
  if(!Number.isSafeInteger(epoch)||epoch<1||epoch>=2147483647||typeof handoffId!=="string"||
    !uuid.test(handoffId)||typeof receiverId!=="string"||!ref.test(receiverId)||
    typeof proofKeyHex!=="string"||!hex.test(proofKeyHex)||typeof receiver?.drain!=="function")
    throw new Error("plan50_handoff_invalid");
  const marker=await first(db,"SELECT mode FROM checkout_candidate_marker WHERE singleton=1");
  if(marker?.mode!=="synthetic_only")throw new Error("checkout_isolation_required");
  const authority=new WriterAuthorityRepository(db);
  const f=createEpochFencedD1(db,epoch),s=(sql,...args)=>f.prepare(sql).bind(...args);
  const currentRow=()=>first(db,"SELECT handoff_id,receiver_id FROM checkout_plan50_handoffs WHERE epoch=?",epoch);
  const replay=()=>first(db,`SELECT 1 FROM checkout_plan50_drain_receipts r
    JOIN platform_writer_authority a ON a.singleton=1 AND a.epoch=r.epoch+1 AND a.phase='RECOVERY'
    WHERE r.epoch=? AND r.handoff_id=? AND r.receiver_id=?`,epoch,handoffId,receiverId);
  if(await replay())return {status:"recovery",epoch:epoch+1,replayed:true};
  await authority.assertWritable(epoch);
  // Stop is a committed, immutable latch before contacting BWH.
  let row=await currentRow();
  if(!row){
    try{
      await s(`INSERT INTO checkout_plan50_handoffs(epoch,handoff_id,receiver_id,opened_at)
        VALUES(?,?,?,${clock}) ON CONFLICT(epoch) DO NOTHING`,epoch,handoffId,receiverId).run();
    }catch(e){if(!await currentRow())throw e;}
    row=await currentRow();
  }
  if(row?.handoff_id!==handoffId||row.receiver_id!==receiverId)throw new Error("plan50_handoff_identity_mismatch");
  const expected=crypto.randomUUID();
  const proof=await receiver.drain({epoch,handoffId,receiverId,challenge:expected});
  const body=proof?.body,signature=proof?.signature;
  if(typeof body!=="string"||body.length>1000||typeof signature!=="string"||!hex.test(signature))
    throw new Error("plan50_drain_proof_invalid");
  const key=await crypto.subtle.importKey("raw",bytes(proofKeyHex),{name:"HMAC",hash:"SHA-256"},false,["verify"]);
  if(!await crypto.subtle.verify("HMAC",key,bytes(signature),encode.encode(proofDomain+body)))
    throw new Error("plan50_drain_proof_invalid");
  let data;try{data=JSON.parse(body);}catch{throw new Error("plan50_drain_proof_invalid");}
  if(data?.handoffId!==handoffId||data.receiverId!==receiverId||data.epoch!==epoch||
    data.challenge!==expected||!Number.isSafeInteger(data.unresolved)||data.unresolved<0||
    !["draining","drained"].includes(data.phase))throw new Error("plan50_drain_proof_invalid");
  if(data.phase!=="drained"||data.unresolved!==0)return {status:"bwh_drain_pending",epoch,unresolved:data.unresolved};
  const unsettled=()=>first(db,"SELECT 1 FROM checkout_plan50_handoff_unsettled LIMIT 1");
  if(await unsettled())return {status:"d1_reconciliation_pending",epoch};
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",encode.encode(body))),b=>b.toString(16).padStart(2,"0")).join("");
  try{
    await f.batch([
      s(`INSERT INTO checkout_plan50_drain_receipts(epoch,handoff_id,receiver_id,proof_digest,recorded_at)
        VALUES(?,CASE WHEN EXISTS(SELECT 1 FROM checkout_plan50_handoffs
          WHERE epoch=? AND handoff_id=? AND receiver_id=?) AND NOT EXISTS(SELECT 1 FROM checkout_plan50_handoff_unsettled)
          THEN ? ELSE NULL END,?,?,${clock})`,epoch,epoch,handoffId,receiverId,handoffId,receiverId,digest),
      s("UPDATE platform_writer_authority SET phase='RECOVERY',epoch=? WHERE singleton=1 AND authority='D1' AND phase='D1_ACTIVE' AND epoch=?",epoch+1,epoch)
    ]);
  }catch(e){
    if(await replay())return {status:"recovery",epoch:epoch+1,replayed:true};
    if(await unsettled())return {status:"d1_reconciliation_pending",epoch};
    throw e;
  }
  if(!await replay())throw new Error("plan50_handoff_unconfirmed");
  return {status:"recovery",epoch:epoch+1,replayed:false};
}
