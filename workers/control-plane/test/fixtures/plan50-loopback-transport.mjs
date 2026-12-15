import {createPlan50DrainClientIsolated,drainPath} from "../../src/commerce/checkout-plan50-drain-client.mjs";
import permitWorker from "../../src/commerce/checkout-plan50-permit-worker.mjs";
import {fork} from "node:child_process";
import {createServer} from "node:http";
import {createServer as createTlsServer} from "node:https";
import {readFileSync} from "node:fs";
import {once} from "node:events";
import {randomBytes,randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import {exact,matches,readBounded,requestDomain,responseDomain,route,sign,permitRequestDomain,permitResponseDomain,permitRoute,evidenceRoute,evidenceDomain,evidenceReplyDomain} from "./plan50-wire-contract.mjs";
export async function startPlan50Loopback(t,seed,{beforeDecision=()=>{},deliver=fetch,readEvidence=fetch,useTls=false,durableDb,afterDecision=()=>{},fetchDrain=fetch}={}){
  const requestKey=randomBytes(32),receiptKey=randomBytes(32),permitKey=randomBytes(32),evidenceKey=randomBytes(32),drainKey=randomBytes(32),drainRequestKey=randomBytes(32);
  const permits=new Map(),protocol=useTls?"https":"http";
  const env={};
  if(useTls)for(const key of ["NODE_EXTRA_CA_CERTS","PLAN50_TEST_TLS_KEY","PLAN50_TEST_TLS_CERT"]){
    if(!process.env[key])throw new Error("isolated_tls_fixture_required");
    env[key]=process.env[key];
  }
  const settings={requestTimeout:3500,headersTimeout:3500};
  const handle=async(req,res)=>{
    const end=status=>{res.writeHead(status,{"cache-control":"no-store"});res.end();};
    if(req.method!=="POST"||req.url!==permitRoute)return end(404);
    if(req.headers["content-type"]!=="application/json")return end(415);
    let body;try{body=await readBounded(req);}catch{return end(400);}
    if(durableDb){
      try{
        await beforeDecision();
        const reply=await permitWorker.fetch(new Request(protocol+"://127.0.0.1"+req.url,
          {method:"POST",headers:req.headers,body}),{CONTROL_DB:durableDb,
          PLAN50_ISOLATION_MODE:"synthetic_only",PLAN50_PERMIT_HMAC_HEX:permitKey.toString("hex")});
        if(reply.status===200&&await reply.clone().json().then(x=>x.ok===true))await afterDecision();
        res.writeHead(reply.status,Object.fromEntries(reply.headers));return res.end(await reply.text());
      }catch{return end(503);}
    }
    const digest=req.headers["x-plan50-signature"];
    if(!matches(sign(permitKey,permitRequestDomain,body),digest))return end(401);
    let msg;
    try{msg=JSON.parse(body);}catch{return end(400);}
    if(!exact(msg,["id","requestId","mac"])||typeof msg.id!=="string"||typeof msg.requestId!=="string")return end(400);
    let ok=false;
    const p=permits.get(msg.requestId);
    if(p&&matches(p.mac,msg.mac)){
      permits.delete(msg.requestId);
      try{await beforeDecision();ok=Date.now()<p.until&&await p.validate()===true&&Date.now()<p.until;}catch{}
    }
    const reply=JSON.stringify({ok});
    res.writeHead(200,{"content-type":"application/json","cache-control":"no-store",
      "x-plan50-decision":sign(permitKey,permitResponseDomain(digest),reply)});
    res.end(reply);
  };
  const permitServer=useTls?createTlsServer({...settings,minVersion:"TLSv1.2",
    key:readFileSync(env.PLAN50_TEST_TLS_KEY),cert:readFileSync(env.PLAN50_TEST_TLS_CERT)},handle):createServer(settings,handle);
  t.after(()=>{permitServer.closeAllConnections();return new Promise(resolve=>permitServer.close(resolve));});
  const listening=once(permitServer,"listening");
  permitServer.listen(0,"127.0.0.1");
  await listening;
  const permitPort=permitServer.address().port;
  const child=fork(fileURLToPath(new URL("./plan50-bwh-process.mjs",import.meta.url)),[],{
    execArgv:[],stdio:["ignore","ignore","inherit","ipc"],env,
  });
  const inbox=new Map();
  let port;
  t.after(async()=>{
    if(child.exitCode!==null||child.signalCode!==null)return;
    const exited=once(child,"exit");
    const kill=setTimeout(()=>child.kill("SIGKILL"),3000);
    if(child.connected)child.send({kind:"stop"},()=>{});
    try{await exited;}finally{clearTimeout(kill);}
  });
  child.on("message",msg=>{if(msg.kind==="state"||msg.kind==="receiver")inbox.get(msg.id)?.(msg.value,msg.error);});
  const ready=new Promise((resolve,reject)=>{
    function started(m){if(m.kind==="ready"){child.off("message",started);clearTimeout(timer);resolve(m.port);}}
    const timer=setTimeout(()=>{child.off("message",started);reject(new Error("wire_startup_timeout"));},5000);
    child.on("message",started);
  });
  child.send({kind:"initialize",drainRequestKey:drainRequestKey.toString("hex"),drainKey:drainKey.toString("hex"),requestKey:requestKey.toString("hex"),receiptKey:receiptKey.toString("hex"),evidenceKey:evidenceKey.toString("hex"),permitKey:permitKey.toString("hex"),permitPort,seed,useTls});
  port=await ready;
  const url=protocol+"://127.0.0.1:"+port+route;
  const evidenceUrl=protocol+"://127.0.0.1:"+port+evidenceRoute;
  const transport={url,testPermitKeyHex:permitKey.toString("hex"),evidenceUrl,async inspect(input){
    const body=JSON.stringify({id:randomUUID(),until:Date.now()+5000,input});
    const mac=sign(evidenceKey,evidenceDomain,body);
    const res=await readEvidence(evidenceUrl,{method:"POST",body,redirect:"error",signal:AbortSignal.timeout(5000),
      headers:{"content-type":"application/json","x-plan50-signature":mac}});
    if(res.status!==200){await res.body?.cancel();throw new Error("evidence_unavailable");}
    const result=await readBounded(res.body);
    if(!matches(sign(evidenceKey,evidenceReplyDomain(mac),result),res.headers.get("x-plan50-evidence")))
      throw new Error("evidence_invalid");
    return JSON.parse(result);
  },proofKeyHex:drainKey.toString("hex"),drainUrl:protocol+"://127.0.0.1:"+port+drainPath,
  ...createPlan50DrainClientIsolated({origin:protocol+"://127.0.0.1:"+port,keyHex:drainRequestKey.toString("hex"),
    allowLocalTestHttp:!useTls,fetcher:fetchDrain}),
  async receiver(action,epoch=3){
    const id=randomUUID();
    try{return await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error("receiver_timeout")),3000);
      inbox.set(id,(value,error)=>{clearTimeout(timer);if(error)reject(new Error("receiver_operation_denied"));else resolve(value);});
      child.send({kind:"receiver",id,action,epoch});
    });}finally{inbox.delete(id);}
  },permitUrl:protocol+"://127.0.0.1:"+permitPort+permitRoute,async state(){
    const id=randomUUID();
    try{return await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error("wire_state_timeout")),3000);
      inbox.set(id,value=>{clearTimeout(timer);resolve(value);});child.send({kind:"state",id});
    });}finally{inbox.delete(id);}
  },async executeScoped(input,fence,validate) {
    const id=randomUUID(),until=Date.now()+8000;
    const body=JSON.stringify({id,until,input,fence}),mac=sign(requestKey,requestDomain,body);
    if(durableDb)await validate({id,mac,until});
    else permits.set(id,{mac,until,validate});
    try{
      const res=await deliver(url,{method:"POST",headers:{"content-type":"application/json","x-plan50-signature":mac},
        body,redirect:"error",signal:AbortSignal.timeout(8000)});
      if(!res.ok){await res.body?.cancel();throw new Error("fulfillment_wire_rejected_"+res.status);}
      const result=await readBounded(res.body);
      if(!matches(sign(receiptKey,responseDomain(mac),result),res.headers.get("x-plan50-receipt")))
        throw new Error("fulfillment_wire_receipt_invalid");
      return JSON.parse(result);
    }finally{permits.delete(id);}
  }};
  if(durableDb)transport.executeDurable=transport.executeScoped;
  return transport;
}
