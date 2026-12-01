import {readFileSync,openSync,closeSync,fsyncSync,writeFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {compileRehearsal,rehearseTransport,runRehearsalBatch} from './l1-load-rehearsal.mjs';

const sha=x=>createHash('sha256').update(x).digest('hex');
const hex=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const ensure=(v,e)=>{if(!v)throw Error(e);};
const DDL_SHA='aaf13ead47eb7f6a5a0365c44a562abf9b6969f4b8794f6bcef5f434c8fc0f84';

export function authorized(config,bytes,pin){
  ensure(hex(pin)&&sha(bytes)===pin,'approval_not_pinned');
  const x=JSON.parse(bytes);
  ensure(x.kind==='l1-explicit-nonproduction-rehearsal-v1'&&x.operation==='BATCHES_ONLY'&&
    x.manifestSha===config.manifestSha&&x.runId===config.runId&&x.ddlSha===DDL_SHA&&
    x.target?.account===config.target.account&&x.target?.uuid===config.target.uuid&&x.target?.name===config.target.name,
    'approval_scope_mismatch');
  return true;
}

export function exactD1Request({target,token,fetchFn=fetch}){
  ensure(typeof token==='string'&&token.length>0,'missing_rehearsal_token');
  const base='/accounts/'+target.account+'/d1/database/'+target.uuid;
  return async ({method,path,body})=>{
    ensure((method==='GET'&&path===base&&body===undefined)||
      (method==='POST'&&path===base+'/query'&&Array.isArray(body?.batch)),'unexpected_provider_operation');
    let r;
    try{
      r=await fetchFn('https://api.cloudflare.com/client/v4'+path,{
        method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
        body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(15000)
      });
    }catch{throw Error('provider_transport_unknown');}
    ensure(r.ok===true,'provider_http_'+r.status);
    try{return await r.json();}catch{throw Error('provider_reply_invalid');}
  };
}

async function main(args){
  ensure(args.length===4&&args[0]==='--apply-approved-rehearsal'&&hex(args[2])&&hex(args[3]),
    'usage: --apply-approved-rehearsal <bundle-dir> <manifest-sha> <approval-sha>');
  const root=resolve(args[1]), file=n=>readFileSync(join(root,n));
  const config=compileRehearsal({manifestBytes:file('manifest.json'),trustedManifestSha:args[2],
    mappingBytes:file('reconcile.mjs'),planBytes:file('plan.json'),projectionBytes:file('projection.json')});
  authorized(config,file('approval.json'),args[3]);
  ensure(Date.now()>=config.start&&Date.now()<config.end,'window_inactive');
  const adapter=rehearseTransport(config,exactD1Request({target:config.target,token:process.env.CLOUDFLARE_REHEARSAL_TOKEN}));
  const attempt=i=>join(root,config.manifestSha+'.'+i+'.attempt');
  const journal={has:i=>existsSync(attempt(i)),claim:i=>{
    const fd=openSync(attempt(i),'wx',0o600);
    try{writeFileSync(fd,JSON.stringify({at:new Date().toISOString(),runId:config.runId,batch:i}));fsyncSync(fd);}
    finally{closeSync(fd);}
  }};
  for(let i=0;i<config.batches.length;i++){
    const state=await runRehearsalBatch(config,i,{adapter,journal});
    console.log(JSON.stringify({runId:config.runId,batch:config.batches[i].id,state,at:new Date().toISOString()}));
    ensure(state==='COMMITTED_DO_NOT_RETRY','rehearsal_stopped');
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{await main(process.argv.slice(2));}
  catch(e){console.error(JSON.stringify({status:'STOP',code:e.code??e.message}));process.exitCode=1;}
}
