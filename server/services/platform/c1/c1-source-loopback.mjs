import {createServer} from "node:http";
import {timingSafeEqual} from "node:crypto";
import {createCommittedC1SourceRoute} from "./c1-committed-source-route.mjs";

const host="c1-source.internal";
const secretShape=/^[A-Za-z0-9_-]{43}$/;

export function listenCommittedC1Source({secret,port=18741,...routeOptions}){
 if(typeof secret!=="string"||!secretShape.test(secret)) throw new Error("invalid_source_transport_secret");
 const expected=Buffer.from(secret,"ascii");
 const route=createCommittedC1SourceRoute({...routeOptions,authorize:r=>{
  const value=r.headers.get("x-c1-source-key");
  return typeof value==="string"&&secretShape.test(value)&&timingSafeEqual(Buffer.from(value,"ascii"),expected);
 }});
 const server=createServer({maxHeaderSize:8192,requestTimeout:5000,headersTimeout:4000},async(req,res)=>{
  const respond=(status,error)=>{res.writeHead(status,{"cache-control":"no-store","content-type":"application/json","connection":"close"});res.end(JSON.stringify({error}));};
  try{
   if(req.headers.host!==host || !/^\/v1\/committed-c1(?:\?|$)/.test(req.url??"")) return respond(404,"not_found");
   if(req.headers["transfer-encoding"] || (req.headers["content-length"]&&req.headers["content-length"]!=="0")) return respond(400,"unexpected_body");
   const key=req.headersDistinct["x-c1-source-key"];
   const headers=new Headers();
   if(key?.length===1) headers.set("x-c1-source-key",key[0]);
   const response=await route(new Request("http://"+host+req.url,{method:req.method,headers}));
   res.writeHead(response.status, {...Object.fromEntries(response.headers),connection:"close"});
   res.end(Buffer.from(await response.arrayBuffer()));
  }catch{if(!res.headersSent)respond(503,"committed_source_unavailable");else res.destroy();}
 });
 return server.listen({host:"127.0.0.1",port,exclusive:true});
}
