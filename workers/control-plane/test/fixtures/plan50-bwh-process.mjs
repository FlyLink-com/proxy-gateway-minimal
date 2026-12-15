import {createPlan50BwhHandler} from "../../../../server/services/platform/rehearsal/plan50-bwh-handler.mjs";
// No standalone launch, live DB path, external listening interfaces or secrets on disk.
import {createServer} from "node:http";
import {createServer as createTlsServer} from "node:https";
import {readFileSync} from "node:fs";
import {syntheticBwhRenewal} from "./checkout-plan50-bwh.mjs";
import {permitRoute} from "./plan50-wire-contract.mjs";
if(!process.send) throw new Error("requires isolated test parent");
const cleans=[];
let server;
let db, requestKey, receiptKey, permitKey, permitUrl, evidenceKey, drainKey, drainRequestKey;
process.on("message",m=>{
  if(m.kind==="initialize"&&!db){
    drainKey=Buffer.from(m.drainKey,"hex");
    drainRequestKey=Buffer.from(m.drainRequestKey,"hex");
    evidenceKey=Buffer.from(m.evidenceKey,"hex");
    requestKey=Buffer.from(m.requestKey,"hex");receiptKey=Buffer.from(m.receiptKey,"hex");
    if(!Number.isSafeInteger(m.permitPort)||m.permitPort<1||m.permitPort>65535)throw new Error("invalid permit port");
    const tls=m.useTls===true;
    const settings={requestTimeout:5000,headersTimeout:5000};
    permitKey=Buffer.from(m.permitKey,"hex");permitUrl=(tls?"https":"http")+"://127.0.0.1:"+m.permitPort+permitRoute;
    db=syntheticBwhRenewal({after:f=>cleans.push(f)},m.seed);
    const handle=createPlan50BwhHandler({db,receiverId:"receiver_fixture",entitlementId:"e1",requestKey,receiptKey,
      permitKey,permitUrl,evidenceKey,drainKey,drainRequestKey});
    server=tls?createTlsServer({...settings,minVersion:"TLSv1.2",key:readFileSync(process.env.PLAN50_TEST_TLS_KEY),
      cert:readFileSync(process.env.PLAN50_TEST_TLS_CERT)},handle):createServer(settings,handle);
    server.listen(0,"127.0.0.1",()=>process.send({kind:"ready",port:server.address().port}));
  }else if(m.kind==="state"){
    db.reopen();process.send({kind:"state",id:m.id,value:db.state()});
  }else if(m.kind==="receiver"){
    try{process.send({kind:"receiver",id:m.id,value:db.drain(m.action,m.epoch)});}
    catch{process.send({kind:"receiver",id:m.id,error:true});}
  }else if(m.kind==="stop"){server.closeAllConnections();server.close(()=>process.disconnect());}
});
process.on("disconnect",()=>{server?.closeAllConnections();server?.close();for(const f of cleans)f();process.exit(0);});
