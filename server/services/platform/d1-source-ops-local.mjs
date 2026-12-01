// Scoped, same-user Linux Unix-socket transport for host-side D1 operations.
import { createServer, request } from "node:http";
import { lstatSync, realpathSync, chmodSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { claimD1FreezeOpsRound, getD1FreezeOpsStatus } from "./d1-freeze-ops-gate.mjs";

const route = "/source-round";
const id = /^s2s-d1-freeze-\d{8}-[a-z0-9]{6,30}$/;
const stop = code => { throw new Error(code); };
function validateDir(socketPath) {
  if (process.platform !== "linux" || !isAbsolute(socketPath) || Buffer.byteLength(socketPath) > 100)
    stop("private_linux_socket_required");
  const parent = dirname(socketPath), st = lstatSync(parent);
  if (realpathSync(parent) !== parent || !st.isDirectory() || st.uid !== process.geteuid() || (st.mode & 0o077) !== 0)
    stop("private_socket_directory_required");
}
function socketWitness(path) {
  validateDir(path);
  const s = lstatSync(path);
  if (!s.isSocket() || s.uid !== process.geteuid() || (s.mode & 0o077) !== 0)
    stop("private_socket_owner_mismatch");
}
function reply(res, status, value) {
  res.writeHead(status, { "Content-Type":"application/json", "Cache-Control":"no-store", Connection:"close" });
  res.end(JSON.stringify(value));
}
async function parse(req, limit = 2048) {
  const chunks=[]; let total=0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total>limit) stop("invalid_round_request");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}
// The OS account authorizes access to the socket. The configured principal
// is bound to a host-owned grant, never supplied by a request or caller flags.
export function createD1SourceOpsLocalHandler({ driver, principal, readAuthority, executeFreeze }) {
  if (typeof readAuthority !== "function" || typeof executeFreeze !== "function" ||
      !principal?.operatorRef || !principal?.sessionRef) stop("local_runner_not_configured");
  return async (req,res) => {
    if (req.url !== route || !["GET","POST"].includes(req.method)) return reply(res,404,{error:"not_found"});
    if (req.method === "GET") {
      try {
        const status=await getD1FreezeOpsStatus({driver,authority:readAuthority(),principal});
        return reply(res,200,status);
      } catch {return reply(res,200,{ready:false});}
    }
    let v;
    try {v=await parse(req);} catch {return reply(res,400,{error:"invalid_round_request"});}
    if (!v || Object.keys(v).length!==2 || !id.test(v.snapshotId??"") || !Number.isSafeInteger(v.epoch) || v.epoch<1)
      return reply(res,400,{error:"invalid_round_request"});
    try{
      const guarded=()=>{const a=readAuthority();if(a?.epoch!==v.epoch)stop("epoch_mismatch");return a;};
      await claimD1FreezeOpsRound({driver,principal,snapshotId:v.snapshotId,readAuthority:guarded});
    }catch{return reply(res,409,{error:"source_round_not_started"});}
    try{
      const result=await executeFreeze({snapshotId:v.snapshotId});
      const receipt=Buffer.from(JSON.stringify(result));
      if((await driver.archive({snapshotId:v.snapshotId,principal,bytes:receipt}))?.archived!==true)
        return reply(res,503,{error:"source_round_outcome_unverified"});
      return reply(res,202,{submitted:true,recoveryVerified:false});
    }catch{return reply(res,503,{error:"source_round_outcome_unverified"});}
  };
}
export async function listenD1SourceOpsLocal({socketPath,...options}) {
  validateDir(socketPath);
  const server=createServer(createD1SourceOpsLocalHandler(options));
  server.headersTimeout=10000;
  server.requestTimeout=15000;
  await new Promise((resolve,reject)=>{
    server.once("error",reject);
    server.listen(socketPath,()=>{
      try{chmodSync(socketPath,0o600);socketWitness(socketPath);resolve();}
      catch(e){server.close();reject(e);}
    });
  });
  return server;
}
export function callD1SourceOpsLocal(socketPath, method, value, {timeoutMs=10000}={}) {
  socketWitness(socketPath);
  const raw=value===undefined?undefined:Buffer.from(JSON.stringify(value));
  return new Promise((resolve,reject)=>{
    const req=request({socketPath,path:route,method,agent:false,signal:AbortSignal.timeout(timeoutMs),
      headers: raw ? {"Content-Type":"application/json","Content-Length":raw.length} : undefined},res=>{
      parse(res).then(body=>resolve({status:res.statusCode,body}),reject);
    });
    req.once("error",reject);
    req.end(raw);
  });
}
