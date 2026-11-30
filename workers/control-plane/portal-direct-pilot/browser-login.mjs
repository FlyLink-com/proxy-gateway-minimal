// Browser OAuth adapter. Stores only short-lived flow state in D1.
const enc=new TextEncoder(), dec=new TextDecoder('utf-8',{fatal:true});
const b64=b=>btoa(String.fromCharCode(...b)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const from64=s=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
const random=()=>b64(crypto.getRandomValues(new Uint8Array(32)));
const hash=async s=>b64(new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(s))));
const flowName='__Host-flylink-pilot-flow', sessionName='__Host-flylink-pilot-session';
const safe=/^[A-Za-z0-9_-]{43}$/;
const ck=(n,v,age)=>n+'='+v+'; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age='+age;
function cookie(req,name){
 const cs=(req.headers.get('cookie')??'').split(';').map(s=>s.trim()).filter(s=>s.startsWith(name+'='));
 return cs.length===1?cs[0].slice(name.length+1):null;
}
function redirect(location,headers,cookies=[]){
 const hs=new Headers({...headers,location});
 for(const c of cookies)hs.append('set-cookie',c);
 return new Response(null,{status:303,headers:hs});
}
const cb='/v1/pilot/auth/callback', start='/v1/pilot/auth/start', home='/v1/pilot';
export const browserPath=path=>[cb,start,home].includes(path);
async function sessionKey(env){
 const s=env.PILOT_COOKIE_KEY;
 if(typeof s!=='string'||!safe.test(s))throw Error('cookie_key');
 return crypto.subtle.importKey('raw',from64(s),'AES-GCM',false,['encrypt','decrypt']);
}
const aad=c=>enc.encode(c.origin+'|'+c.issuer+'|'+c.client+'|v1');
export async function browserBearer(req,c,env){
 const value=cookie(req,sessionName);
 if(!value||value.length>3800||!/^[-_A-Za-z0-9]+\.[-_A-Za-z0-9]+$/.test(value))return null;
 try {
  const [i,s]=value.split('.'), iv=from64(i);if(iv.length!==12)return null;
  const token=dec.decode(await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:aad(c)},await sessionKey(env),from64(s)));
  return token;
 } catch {return null;}
}
export async function browserLogin({req,url,c,env,fetcher,clock,headers,fail,row,readBounded,check}){
 if(url.pathname!==cb&&url.search)return fail(404,'not_found');
 if(url.pathname===home)return new Response('<!doctype html><meta charset="utf-8"><title>FlyLink 灰度</title><p><a href="/v1/pilot/auth/start">登录</a></p><p><a href="/v1/pilot/subscription/clash">下载 Clash</a> · <a href="/v1/pilot/subscription/provider">下载 Provider</a></p>',{headers:{...headers,'content-type':'text/html; charset=utf-8','content-security-policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'"}});
 const domain=env.COGNITO_AUTH_ORIGIN;
 if(typeof domain!=='string'||!/^https:\/\/[a-z0-9-]+\.auth\.ap-northeast-1\.amazoncognito\.com$/.test(domain)||
    !env.COGNITO_AUTH_POOL||!c.issuer.endsWith('/'+env.COGNITO_AUTH_POOL))
  return fail(503,'login_not_configured');
 const key=await sessionKey(env), db=env.PILOT_DB.withSession('first-primary'), callback=c.origin+cb;
 if(url.pathname===start){
  const browser=random(),state=random(),verifier=random();
  // One statement removes old records opportunistically; no identity or token is stored.
  await db.prepare('DELETE FROM portal_direct_pilot_oauth_flow WHERE expires_ms<=?').bind(clock()).run();
  const inserted=await row(db,'INSERT INTO portal_direct_pilot_oauth_flow SELECT ?,?,?,? WHERE (SELECT count(*) FROM portal_direct_pilot_oauth_flow WHERE expires_ms>?)<32 RETURNING state_hash',[await hash(state),await hash(browser),verifier,clock()+300000,clock()]);
  if(!inserted)return fail(503,'login_unavailable');
  const params=new URLSearchParams({response_type:'code',client_id:c.client,redirect_uri:callback,scope:c.scope,resource:c.origin,
   state,code_challenge:await hash(verifier),code_challenge_method:'S256'});
  return redirect(domain+'/oauth2/authorize?'+params,headers,[ck(flowName,browser,300),ck(sessionName,'',0)]);
 }
 const state=url.searchParams.get('state'),code=url.searchParams.get('code'),browser=cookie(req,flowName);
 if(!safe.test(state??'')||!safe.test(browser??'')||typeof code!=='string'||!code||code.length>2048||
    url.searchParams.getAll('state').length!==1||url.searchParams.getAll('code').length!==1||url.searchParams.has('error'))
  return fail(400,'callback_invalid');
 const flow=await row(db,'DELETE FROM portal_direct_pilot_oauth_flow WHERE state_hash=? AND browser_hash=? AND expires_ms>? RETURNING verifier',
  [await hash(state),await hash(browser),clock()]);
 if(!flow)return fail(400,'callback_invalid');
 const data=new URLSearchParams({grant_type:'authorization_code',client_id:c.client,redirect_uri:callback,code,code_verifier:flow.verifier});
 const res=await fetcher(domain+'/oauth2/token',{method:'POST',body:data,headers:{'content-type':'application/x-www-form-urlencoded'},redirect:'manual',signal:AbortSignal.timeout(4000)});
 if(!res.ok||res.redirected)return fail(401,'login_failed');
 const token=JSON.parse(dec.decode(await readBounded(res.body,65536))).access_token;
 if(typeof token!=='string'||token.length>2700||!/^[-_A-Za-z0-9]+\.[-_A-Za-z0-9]+\.[-_A-Za-z0-9]+$/.test(token)||!(await check(token,db)))return fail(401,'login_failed');
 const iv=crypto.getRandomValues(new Uint8Array(12));
 const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad(c)},key,enc.encode(token));
 return redirect(home,headers,[ck(flowName,'',0),ck(sessionName,b64(iv)+'.'+b64(new Uint8Array(encrypted)),240)]);
}
