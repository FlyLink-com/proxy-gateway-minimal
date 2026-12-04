import {browserPath,browserLogin,browserBearer} from './browser-login.mjs';
import {generateClashProxyProvider,generateClashSubscription} from '../../../server/services/clash-subscription.mjs';
import {decorateThirdPartyServers} from '../../../server/services/platform/third-party-subscription-render.mjs';

const TARGET='6619fbd7-cefb-4c52-a349-ae1e72e79a13';
const enc=new TextEncoder();
const sha=async b=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),n=>n.toString(16).padStart(2,'0')).join('');
const decode=s=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
const json=b=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(b));
const h={'cache-control':'private, no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff'};
const fail=(status,error)=>Response.json({error},{status,headers:h});
const bound=1048576;
const cleanHex=/^[a-f0-9]{64}$/;
const issuerPattern=/^https:\/\/cognito-idp\.ap-northeast-1\.amazonaws\.com\/ap-northeast-1_[A-Za-z0-9]+$/;
const deniedPools=['ap-northeast-1_hzpTplkYU','ap-northeast-1_jrE4ngyGg'];

async function readBounded(body,limit) {
 if(!body) throw Error('missing_body');
 const reader=body.getReader(), chunks=[];let size=0;
 try {
  for(;;) {
   const {value,done}=await reader.read(); if(done) break;
   size+=value.length;if(size>limit){await reader.cancel();throw Error('size_limit');}
   chunks.push(value);
  }
 } finally {reader.releaseLock();}
 const out=new Uint8Array(size);let i=0;
 for(const bytes of chunks){out.set(bytes,i);i+=bytes.length;}
 return out;
}
function current(p, now) {
 const t=Math.floor(now/1000);
 return Number.isSafeInteger(p.iat)&&Number.isSafeInteger(p.exp)&&
  p.exp>t&&p.exp>p.iat&&p.iat<=t+30&&t-p.iat<=300&&
  (p.nbf===undefined||(Number.isSafeInteger(p.nbf)&&p.nbf<=t));
}
async function verify(req,c,clock,fetcher) {
 const match=/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(req.headers.get('authorization')??'');
 if(!match||match[1].length>8192)return null;
 let p,header,sig,signed;
 try {
  const [a,b,s]=match[1].split('.');
  header=json(decode(a));p=json(decode(b));sig=decode(s);signed=enc.encode(a+'.'+b);
  if(header.alg!=='RS256'||Object.hasOwn(header,'crit')||header.b64===false||
    !/^[A-Za-z0-9_+\/=-]{1,128}$/.test(header.kid??'')||typeof header.kid!=='string'||
    p.iss!==c.issuer||p.token_use!=='access'||p.client_id!==c.client||p.aud!==c.origin||
    typeof p.scope!=='string'||!p.scope.split(' ').includes(c.scope)||
    typeof p.sub!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(p.sub)||
    !current(p,clock()))return null;
 } catch {return null;}
 // URI derives only from fixed operator configuration, never from JWT claims.
 const res=await fetcher(c.issuer+'/.well-known/jwks.json',{redirect:'manual',signal:AbortSignal.timeout(4000)});
 if(!res.ok||res.redirected)throw Error('jwks_unavailable');
 const data=json(await readBounded(res.body,65536));
 const keys=Array.isArray(data.keys)?data.keys.filter(k=>k?.kid===header.kid&&k.kty==='RSA'&&k.alg==='RS256'&&k.use==='sig'):[];
 if(keys.length!==1)return null;
 const key=await crypto.subtle.importKey('jwk',keys[0],{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);
 return await crypto.subtle.verify('RSASSA-PKCS1-v1_5',key,sig,signed)&&current(p,clock())?p:null;
}
const chain=`
 FROM portal_direct_pilot_permit p
 JOIN platform_accounts a ON a.id=p.account_id AND a.status='active'
 JOIN platform_entitlements e ON e.id=p.entitlement_id AND e.account_id=a.id AND e.status='active' AND e.plan=p.entitlement_plan
 JOIN platform_issuance_requests i ON i.id=p.issuance_id AND i.account_id=a.id AND i.entitlement_id=e.id AND i.status='issued'
 JOIN platform_issued_subscription_links l ON l.id=p.link_id AND l.request_id=i.id
  AND l.updated_at=p.link_version AND l.artifact_ref=p.artifact_ref AND l.status='active'
 JOIN platform_account_resource_authorities x ON x.authority_ref=p.authority_ref AND x.account_id=a.id
  AND x.resource_request_id=i.id AND x.entitlement_id=e.id AND x.issued_link_id=l.id
  AND x.status='active' AND x.revoked_at IS NULL
 WHERE p.slot=1 AND p.target_uuid=? AND p.issuer=? AND p.subject_hash=? AND p.active=1
  AND julianday(p.expires_at)>julianday(?) AND julianday(e.valid_from)<=julianday(?) AND julianday(e.valid_until)>julianday(?)`;
const loadPermit='SELECT p.*'+chain;
const guardFields=['generation','account_id','entitlement_id','entitlement_plan','issuance_id','authority_ref','link_id','link_version','artifact_ref','publication_id','inventory_version','inventory_sha256'];
const commit=`INSERT INTO portal_direct_pilot_delivery
 (receipt_id,permit_generation,link_id,link_version,publication_id,inventory_sha256,content_sha256,format,issued_at)
 SELECT ?,p.generation,p.link_id,p.link_version,p.publication_id,p.inventory_sha256,?,?,?`+
 chain+guardFields.map(k=>' AND p.'+k+'=?').join('')+' RETURNING receipt_id';
const row=(db,sql,args)=>db.prepare(sql).bind(...args).first();
function config(env) {
 const c={origin:env.PILOT_ORIGIN,issuer:env.COGNITO_ISSUER,client:env.COGNITO_CLIENT_ID,scope:env.COGNITO_SCOPE};
 if(env.PILOT_ENABLED!=='1'||!env.PILOT_DB?.withSession||!env.PILOT_INVENTORY?.get||
   typeof c.origin!=='string'||!/^https:\/\/portal-pilot\.[a-z0-9.-]+$/.test(c.origin)||
   !issuerPattern.test(c.issuer??'')||deniedPools.some(pool=>c.issuer.endsWith('/'+pool))||
   !/^[a-z0-9]{10,64}$/i.test(c.client??'')||c.scope!==c.origin+'/subscription.read')return null;
 return c;
}
export function createPilot({fetcher=(...args)=>globalThis.fetch(...args),clock=Date.now}={}) {
 return async (request,env)=>{
  const url=new URL(request.url);
  const format=/^\/v1\/pilot\/subscription\/(clash|provider)$/.exec(url.pathname)?.[1];
  if((!format&&!browserPath(url.pathname))||request.method!=='GET'||(format&&url.search)||env.PILOT_ENABLED!=='1'||url.origin!==env.PILOT_ORIGIN)
   return fail(404,'not_found');
  const c=config(env);
  if(!c)return fail(503,'not_ready');
  try {
   const argsFor=subject=>{const at=new Date(clock()).toISOString();return [TARGET,c.issuer,subject,at,at,at];};
   const tokenRequest=token=>new Request(c.origin,{headers:{authorization:'Bearer '+token}});
   if(browserPath(url.pathname))return await browserLogin({req:request,url,c,env,fetcher,clock,headers:h,fail,row,readBounded,
    check:async(token,db)=>{
     const p=await verify(tokenRequest(token),c,clock,fetcher);
     return p&&await row(db,loadPermit,argsFor(await sha(enc.encode(p.sub))));
    }});
   const token=request.headers.has('authorization')?null:await browserBearer(request,c,env);
   const identity=await verify(token?tokenRequest(token):request,c,clock,fetcher);
   if(!identity)return fail(401,'identity_unverified');
   const subject=await sha(enc.encode(identity.sub));const db=env.PILOT_DB.withSession('first-primary');
   const args=()=>argsFor(subject);
   const p=await row(db,loadPermit,args());
   if(!p)return fail(404,'not_available');
   if(!cleanHex.test(p.inventory_sha256))return fail(503,'inventory_unavailable');
   const obj=await env.PILOT_INVENTORY.get('portal-direct-pilot/'+p.inventory_sha256+'.json');
   if(!obj||obj.version!==p.inventory_version||!Number.isSafeInteger(obj.size)||obj.size<1||obj.size>bound)
    return fail(503,'inventory_unavailable');
   const input=await readBounded(obj.body,bound);
   if(input.byteLength!==obj.size||await sha(input)!==p.inventory_sha256)return fail(503,'inventory_unavailable');
   const stock=json(input);
   if(stock.publicationId!==p.publication_id||stock.tier!=='monthly_basic'||
     !Array.isArray(stock.nodes)||stock.nodes.length<1||stock.nodes.length>64||
     stock.nodes.some(n=>!n||n.active!==true||typeof n.host!=='string'||!n.host||!Number.isInteger(n.port)||n.port<1||n.port>65535))
    return fail(503,'inventory_unavailable');
   const render=format==='clash'?generateClashSubscription:generateClashProxyProvider;
   const body=render({servers:decorateThirdPartyServers(stock.nodes,[])});
   const bytes=enc.encode(body);
   if(!bytes.length||bytes.length>bound)return fail(503,'render_unavailable');
   const receipt=crypto.randomUUID(), digest=await sha(bytes), at=new Date(clock()).toISOString();
   if(!current(identity,clock()))return fail(401,'identity_unverified');
   const record=await row(db,commit,[receipt,digest,format,at,...args(),...guardFields.map(k=>p[k])]);
   if(record?.receipt_id!==receipt)return fail(404,'not_available');
   return new Response(bytes,{headers:{...h,'content-type':'application/yaml; charset=utf-8','x-delivery-receipt':receipt}});
  } catch {return fail(503,'pilot_unavailable');}
 };
}
export default {fetch:createPilot()};
