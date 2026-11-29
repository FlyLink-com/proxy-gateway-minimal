import {createServer} from "node:https";
import {basename,isAbsolute,join} from "node:path";
import {lstatSync,mkdirSync,readFileSync,realpathSync,writeFileSync} from "node:fs";
import {openSyntheticPlan50Bwh} from "./plan50-bwh-synthetic-store.mjs";
import {createPlan50BwhHandler} from "./plan50-bwh-handler.mjs";
const env=process.env,action=process.argv[2],scope="synthetic_only";
const dir=env.PLAN50_STATE_DIR;
const fail=()=>{throw new Error("isolated_receiver_configuration_invalid");};
const iso=x=>typeof x==="string"&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
const file=name=>join(dir,name);
const privateDir=()=>{
  const stat=lstatSync(dir);
  if(realpathSync(dir)!==dir||!stat.isDirectory()||(stat.mode&0o077)||
    (typeof process.getuid==="function"&&stat.uid!==process.getuid()))fail();
};
try{
  process.umask(0o077);
  if(env.PLAN50_ISOLATION_MODE!==scope||typeof dir!=="string"||!isAbsolute(dir)||
    !/^plan50-isolated-[a-z0-9-]{2,52}$/.test(basename(dir))||process.argv.length!==3)fail();
  if(action==="init"){
    const validFrom=env.PLAN50_FIXTURE_VALID_FROM,validUntil=env.PLAN50_FIXTURE_VALID_UNTIL;
    const receiverEpoch=Number(env.PLAN50_RECEIVER_EPOCH),receiverId=env.PLAN50_RECEIVER_ID;
    if(!iso(validFrom)||!iso(validUntil)||validFrom>=validUntil||
      Date.parse(validUntil)-Date.parse(validFrom)>86400000||
      !Number.isSafeInteger(receiverEpoch)||receiverEpoch<1||receiverEpoch>=2147483647||
      typeof receiverId!=="string"||!/^[a-z][a-z0-9_]{2,95}$/.test(receiverId))fail();
    mkdirSync(dir,{mode:0o700});
    privateDir();
    const db=openSyntheticPlan50Bwh({directory:dir,initialize:true,validFrom,validUntil,receiverEpoch});
    db.close();
    // A failed initialization leaves no ready marker; serve cannot use partial state.
    writeFileSync(file("isolated-manifest.json"),JSON.stringify({scope,validFrom,validUntil,receiverEpoch,receiverId}),
      {flag:"wx",mode:0o600});
    console.log(JSON.stringify({status:"synthetic_receiver_initialized"}));
  }else if(action==="serve"){
    if(env.NODE_TLS_REJECT_UNAUTHORIZED==="0")fail();
    privateDir();
    for(const name of ["isolated-manifest.json","control.sqlite","runtime.sqlite","receiver.sqlite"]){
      const stat=lstatSync(file(name));
      if(!stat.isFile()||stat.nlink!==1||(stat.mode&0o077)||
        (typeof process.getuid==="function"&&stat.uid!==process.getuid()))fail();
    }
    const manifest=JSON.parse(readFileSync(file("isolated-manifest.json"),"utf8"));
    if(manifest.scope!==scope||!iso(manifest.validFrom)||!iso(manifest.validUntil)||
       !Number.isSafeInteger(manifest.receiverEpoch)||manifest.receiverEpoch<1||
       !/^[a-z][a-z0-9_]{2,95}$/.test(manifest.receiverId))fail();
    const origin=new URL(env.PLAN50_PERMIT_ORIGIN);
    if(origin.protocol!=="https:"||origin.pathname!=="/"||origin.search||origin.hash||origin.username||origin.password)fail();
    if(!/^\d{1,5}$/.test(env.PLAN50_BIND_PORT??""))fail();
    const port=Number(env.PLAN50_BIND_PORT);if(port>65535)fail();
    const keys={};
    for(const [key,name] of Object.entries({requestKey:"FULFILL_REQUEST",receiptKey:"FULFILL_PROOF",permitKey:"PERMIT",
      evidenceKey:"EVIDENCE",drainKey:"DRAIN_PROOF",drainRequestKey:"DRAIN_REQUEST"})){
      const value=env["PLAN50_"+name+"_HMAC_HEX"];
      if(!/^[0-9a-f]{64}$/.test(value??""))fail();
      keys[key]=Buffer.from(value,"hex");
    }
    if(new Set(Object.values(keys).map(v=>v.toString("hex"))).size!==6)fail();
    const key=readFileSync(env.PLAN50_TLS_KEY),cert=readFileSync(env.PLAN50_TLS_CERT);
    const db=openSyntheticPlan50Bwh({directory:dir,initialize:false,...manifest});
    try{
      const handler=createPlan50BwhHandler({db,receiverId:manifest.receiverId,entitlementId:"e1",...keys,
        permitUrl:new URL("/isolated/plan50/check-lease",origin).href});
      const https=createServer({key,cert,minVersion:"TLSv1.2",headersTimeout:5000,requestTimeout:5000},
        (req,res)=>{handler(req,res).catch(()=>{if(!res.headersSent)res.writeHead(503);res.end();});});
      https.on("error",()=>{process.stderr.write("isolated_receiver_start_failed\n");process.exitCode=1;db.close();});
      https.listen(port,"127.0.0.1",()=>console.log(JSON.stringify({status:"isolated_receiver_ready",port:https.address().port})));
      const stop=()=>{https.close(()=>db.close());https.closeIdleConnections();};
      process.once("SIGTERM",stop);process.once("SIGINT",stop);
    }catch(e){db.close();throw e;}
  }else fail();
}catch{
  process.stderr.write("isolated_receiver_configuration_invalid\n");
  process.exitCode=1;
}
