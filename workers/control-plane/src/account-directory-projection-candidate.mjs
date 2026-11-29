// Candidate adapter: requires a caller-supplied, externally verified binding identity.
// There is no exposed write route. Only a trusted publisher may call this adapter.
export const ACCOUNT_PROJECTION_SCHEMA_SQL=`CREATE TABLE IF NOT EXISTS account_directory_projection_v1 (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 captured_ms INTEGER NOT NULL,
 payload TEXT NOT NULL
)`;
export const ACCOUNT_PROJECTION_READ_SQL="SELECT captured_ms, payload FROM account_directory_projection_v1 WHERE singleton=1";
const upsert=`INSERT INTO account_directory_projection_v1(singleton,captured_ms,payload) VALUES(1,?,?)
 ON CONFLICT(singleton) DO UPDATE SET captured_ms=excluded.captured_ms,payload=excluded.payload
 WHERE excluded.captured_ms>account_directory_projection_v1.captured_ms`;

export function createAccountProjectionD1Writer({db,expectedTarget,verifiedBinding,now=Date.now}={}){
  if(!expectedTarget||typeof db?.prepare!=="function"||typeof verifiedBinding!=="function")throw Error("account_projection_binding");
  return async ({target,captured,payload})=>{
    if(target!==expectedTarget||await verifiedBinding()!==expectedTarget)throw Error("account_projection_binding");
    if(!Number.isSafeInteger(captured)||captured<0||captured>now()||now()-captured>=60_000||
      typeof payload!=="string"||payload.length>100_000)throw Error("account_projection_input");
    const update=db.prepare(upsert).bind(captured,payload);
    let result;
    try{result=await update.run();}catch{
      // If commit status is unknown, read back the same row once; never resubmit here.
      const row=await db.prepare(ACCOUNT_PROJECTION_READ_SQL).first();
      if(row?.captured_ms===captured&&row.payload===payload)return "confirmed_after_unknown";
      throw Error("account_projection_result_unknown");
    }
    if(result?.success!==true)throw Error("account_projection_result_unknown");
    const row=await db.prepare(ACCOUNT_PROJECTION_READ_SQL).first();
    if(row?.captured_ms===captured&&row.payload===payload)return result.meta?.changes===1?"published":"unchanged";
    if(row?.captured_ms>captured)return "superseded";
    if(row?.captured_ms===captured)throw Error("account_projection_conflict");
    throw Error("account_projection_readback");
  };
}
