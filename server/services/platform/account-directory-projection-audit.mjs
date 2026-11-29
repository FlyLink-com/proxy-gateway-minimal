import {createHash} from "node:crypto";
import {signAccountSnapshot} from "./account-directory-serving-candidate.mjs";
import {sqliteAccountProjectionSource} from "./account-directory-publisher-candidate.mjs";

// Run from an exclusive validation connection opened read-only. A changing
// SQLite data_version invalidates this evidence even if publication succeeded.
export async function verifyProjectionSameCutoff({db,transport,source,target,privateKey,now=Date.now}){
  const version=()=>db.prepare("PRAGMA data_version").get().data_version;
  const before=version(),captured=now();
  const rows=sqliteAccountProjectionSource(db)();
  const capturedAt=new Date(captured).toISOString();
  const snapshot=signAccountSnapshot({source,target,capturedAt,expiresAt:new Date(captured+60_000).toISOString(),rows,privateKey});
  const payload=JSON.stringify(snapshot);
  await transport.writeSnapshot({target,captured,payload});
  const got=await transport.readTarget();
  if(version()!==before)throw Error("projection_source_changed");
  // Hash the normative tuples, not JSON object property order.
  const tuples=s=>s.rows.map(r=>[r.id,r.status,r.createdAt,r.registrationSource]);
  const sha=r=>createHash("sha256").update(JSON.stringify(r)).digest("hex");
  const digest=sha(tuples(snapshot));
  if(got.capturedAt!==capturedAt||got.signature!==snapshot.signature||digest!==sha(tuples(got)))throw Error("projection_readback_mismatch");
  return {capturedAt,rows:rows.length,selfService:rows.filter(r=>r.registrationSource==="self_service_portal").length,digest};
}
