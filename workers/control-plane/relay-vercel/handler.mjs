import {timingSafeEqual} from 'node:crypto';
const front='agent-control.flinkvpn.com';
const upstream='https://flylink-control-plane.gccltd-co2026.workers.dev';
const methods={'desired-state':'GET','writer-readback':'GET',receipts:'POST'};
const keys={'desired-state':['nodeRef','channelRefs'],'writer-readback':['nodeRef','channelRef','nonce'],receipts:[]};
const allowed=['authorization','x-agent-key-id','x-agent-node-ref','x-agent-nonce','x-agent-timestamp','x-writer-epoch','idempotency-key'];
const reply=(code,error)=>Response.json({error},{status:code,headers:{'cache-control':'no-store'}});
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
async function read(response,limit){
  if(!response.body)return Buffer.alloc(0);
  const reader=response.body.getReader(),chunks=[];let size=0;
  try{
    for(;;){
      const {done,value}=await reader.read();if(done)break;
      size+=value.byteLength;
      if(size>limit){await reader.cancel();throw new Error('body_too_large');}
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }finally{reader.releaseLock();}
}
export function makeHandler(route,{env=process.env,fetcher=globalThis.fetch}={}){
  return async req=>{
    const source=new URL(req.url);
    if(source.protocol!=='https:'||source.host!==front)return reply(404,'not_found');
    if(!Object.hasOwn(methods,route)||req.method!==methods[route])return reply(405,'method_not_allowed');
    const {AGENT_FRONT_SECRET,CF_ACCESS_CLIENT_ID,CF_ACCESS_CLIENT_SECRET}=env;
    if(!/^\S{32,256}$/.test(AGENT_FRONT_SECRET??'')||!/^\S{8,512}$/.test(CF_ACCESS_CLIENT_ID??'')||
       !/^\S{16,512}$/.test(CF_ACCESS_CLIENT_SECRET??''))return reply(503,'proxy_not_configured');
    if(!equal(req.headers.get('x-flylink-ingress-key'),AGENT_FRONT_SECRET))return reply(401,'unauthorized');
    const params=[...source.searchParams.keys()], permitted=keys[route];
    if(params.length!==permitted.length||!permitted.every(k=>source.searchParams.getAll(k).length===1&&
       /^[A-Za-z0-9._:-]{1,128}$/.test(source.searchParams.get(k))))return reply(400,'invalid_query');
    let body;
    if(route==='receipts'){
      if(!/^application\/json(?:;|$)/i.test(req.headers.get('content-type')??''))return reply(415,'json_required');
      try{body=await read(req,16*1024);}catch{return reply(413,'body_too_large');}
    }
    const url=new URL('/v1/agent/'+route,upstream);
    for(const k of permitted)url.searchParams.set(k,source.searchParams.get(k));
    const headers=new Headers({accept:'application/json','cf-access-client-id':CF_ACCESS_CLIENT_ID,'cf-access-client-secret':CF_ACCESS_CLIENT_SECRET});
    if(route!=='writer-readback')for(const k of allowed){const v=req.headers.get(k);if(v!==null)headers.set(k,v);}
    if(body)headers.set('content-type','application/json');
    try{
      const res=await fetcher(url,{method:req.method,headers,body,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000)});
      if(res.redirected||(res.url&&res.url!==url.href)||res.status>=300&&res.status<400){
        await res.body?.cancel();return reply(502,'upstream_redirect_refused');
      }
      if(!/^application\/json(?:;|$)/i.test(res.headers.get('content-type')??'')){
        await res.body?.cancel();return reply(502,'invalid_upstream_response');
      }
      return new Response(await read(res,512*1024),{status:res.status,headers:{'content-type':'application/json','cache-control':'no-store'}});
    }catch{return reply(502,'upstream_unavailable');}
  };
}
