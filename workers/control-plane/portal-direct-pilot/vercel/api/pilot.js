import {timingSafeEqual, createHash, randomBytes, createCipheriv, createDecipheriv} from 'node:crypto';
const host='portal-pilot.flinkvpn.com', origin='https://'+host;
const backend='https://flylink-portal-direct-pilot-iso.gccltd-co2026.workers.dev';
const route={home:'/v1/pilot',start:'/v1/pilot/auth/start',callback:'/v1/pilot/auth/callback',clash:'/v1/pilot/subscription/clash',provider:'/v1/pilot/subscription/provider'};
const gateName='__Host-flylink-iso-gate';
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length===43&&b.length===43&&timingSafeEqual(Buffer.from(a,'ascii'),Buffer.from(b,'ascii'));
const pat=/^[A-Za-z0-9_-]{43}$/;
const html=`<!doctype html><meta charset=utf-8><title>FlyLink isolated pilot</title><p id="msg">正在验证专用测试链接。</p><script>
const key=location.hash.slice(1);history.replaceState(null,'',location.pathname);
if(!/^[A-Za-z0-9_-]{43}$/.test(key))document.getElementById('msg').textContent='请使用专用测试链接。';
else fetch(location.pathname,{method:'POST',body:key,credentials:'same-origin',cache:'no-store'}).then(r=>{if(r.status===204)location.replace('/v1/pilot/auth/start');else document.getElementById('msg').textContent='测试链接无效或已过期。';}).catch(()=>{document.getElementById('msg').textContent='暂时无法连接测试入口。';});
</script>`;
const capKey=bridge=>createHash('sha256').update('flylink-iso-auth-return-v1:'+bridge).digest();
function seal(data,bridge){
 const iv=randomBytes(12), c=createCipheriv('aes-256-gcm',capKey(bridge),iv);
 const ct=Buffer.concat([c.update(JSON.stringify(data),'utf8'),c.final()]);
 return [iv,c.getAuthTag(),ct].map(b=>b.toString('base64url')).join('.');
}
function unwrap(s,bridge){
 if(typeof s!=='string'||s.length>2048||!/^[-_A-Za-z0-9]+\.[-_A-Za-z0-9]+\.[-_A-Za-z0-9]+$/.test(s))return null;
 try {const [iv,tag,ct]=s.split('.').map(x=>Buffer.from(x,'base64url'));if(iv.length!==12||tag.length!==16)return null;
 const a=createDecipheriv('aes-256-gcm',capKey(bridge),iv);a.setAuthTag(tag);
 return JSON.parse(Buffer.concat([a.update(ct),a.final()]).toString('utf8'));
 }catch{return null;}
}
const storageKey='flylink-iso-oauth-return-v1';
const asJs=s=>JSON.stringify(s).replace(/</g,'\\u003c').replace(/>/g,'\\u003e').replace(/&/g,'\\u0026');
const resultHeader='x-flylink-pilot-result';
function page(res,js,message){
 const hash=createHash('sha256').update(js).digest('base64');
 res.setHeader('content-type','text/html; charset=utf-8');
 res.setHeader('content-security-policy',"default-src 'none'; script-src 'sha256-"+hash+"'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
 return res.status(200).end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>FlyLink 隔离测试</title><p id="msg" role="status">'+message+'</p><a id="restart" href="'+route.start+'" hidden>重新发起登录</a><script>'+js+'</'+'script>');
}
const failureJs=`
const msg=document.getElementById('msg'), restart=document.getElementById('restart');
function showFailure(code,message){
 msg.textContent=message+'（'+code+'）';
 restart.hidden=false;
}
`;
const cbJs=`${failureJs}
async function resumeLogin(){
 const q=new URL(location.href).searchParams;
 try {history.replaceState(null,'',location.pathname);}
 catch {return showFailure('CALLBACK_URL_CLEANUP_FAILED','无法清理回调地址，请重新发起登录。');}
 const codes=q.getAll('code'), states=q.getAll('state'), errors=q.getAll('error');
 if(errors.length===1&&errors[0]&&codes.length===0&&states.length<=1){
  return showFailure('COGNITO_RETURN_ERROR','Cognito 登录未完成，请重新发起登录。');
 }
 if(errors.length||codes.length!==1||!codes[0]||codes[0].length>2048||states.length!==1||!${pat}.test(states[0])){
  return showFailure('CALLBACK_PARAMS_INVALID','此回调缺少有效的登录参数，可能已刷新或使用过。');
 }
 const [code]=codes, [state]=states;
 let stored, attempt;
 try {stored=sessionStorage.getItem(${asJs(storageKey)});}
 catch {return showFailure('BROWSER_STORAGE_UNAVAILABLE','此标签页无法读取登录会话，请检查浏览器是否允许会话存储。');}
 try {attempt=JSON.parse(stored);} catch {}
 if(!attempt||typeof attempt.state!=='string'||!${pat}.test(attempt.state)||typeof attempt.cap!=='string'||!attempt.cap){
  return showFailure('LOGIN_SESSION_MISSING','此标签页没有可用的登录会话，请在同一标签页重新登录。');
 }
 if(attempt.state!==state){
  return showFailure('CALLBACK_STATE_MISMATCH','此回调属于另一轮登录，请使用对应的返回页面或重新发起。');
 }
 // Consume only the matching browser attempt. The Worker independently consumes its flow once.
 try {sessionStorage.removeItem(${asJs(storageKey)});}
 catch {return showFailure('BROWSER_STORAGE_UNAVAILABLE','此标签页无法清理登录会话，请检查浏览器是否允许会话存储。');}
 let response;
 try {
  response=await fetch('/v1/pilot/auth/resume',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cap:attempt.cap,code,state}),credentials:'same-origin',cache:'no-store'});
 } catch {return showFailure('CALLBACK_NETWORK_ERROR','隔离回调连接失败，请重新发起登录。');}
 if(response.status===204){location.replace(${asJs(route.home)});return;}
 const result=response.headers.get(${asJs(resultHeader)});
 const messages={
  CALLBACK_CAPSULE_INVALID:'登录回调与原会话不匹配，请重新发起登录。',
  CALLBACK_CAPSULE_EXPIRED:'此次登录已过期，请重新发起。',
  CALLBACK_ALREADY_USED_OR_EXPIRED:'此次回调已使用、已过期或无法与原会话核对。',
  COGNITO_EXCHANGE_REJECTED:'授权码兑换或登录校验未通过，请重新发起。',
  PILOT_UNAVAILABLE:'隔离入口暂不可用，可能已过测试窗口。'
 };
 if(Object.hasOwn(messages,result))return showFailure(result,messages[result]);
 showFailure('PILOT_UNAVAILABLE',messages.PILOT_UNAVAILABLE);
}
resumeLogin();`;

function resumeFailure(res,status,result){
 res.setHeader(resultHeader,result);
 return res.status(status).end();
}

export default async function handler(req,res){
 res.setHeader('cache-control','private, no-store');res.setHeader('referrer-policy','no-referrer');
 res.setHeader('x-content-type-options','nosniff');res.setHeader('x-flylink-iso-ingress','pilot-gate-v1');
 if(req.headers.host!==host)return res.status(404).end();
 const u=new URL(req.url,origin), id=u.searchParams.get('route')??Object.keys(route).find(k=>route[k]===u.pathname)??(u.pathname==='/v1/pilot/unlock'?'unlock':null);
 const limit=Date.parse(process.env.FLYLINK_PILOT_UNTIL??''), key=process.env.FLYLINK_PILOT_GATE, bridge=process.env.FLYLINK_PILOT_BRIDGE;
 if(!pat.test(key??'')||!pat.test(bridge??'')||!Number.isFinite(limit)||Date.now()>=limit)return res.status(404).end();
 if(id==='unlock'){
  if(req.method==='GET'){
   res.setHeader('content-type','text/html; charset=utf-8');
   res.setHeader('content-security-policy',"default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
   return res.status(200).end(html);
  }
  if(req.method!=='POST'||req.headers.origin!==origin||!/^text\/plain\b/.test(req.headers['content-type']??'')||!equal(req.body,key))return res.status(404).end();
  res.setHeader('set-cookie',gateName+'='+key+'; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age='+Math.max(0,Math.floor((limit-Date.now())/1000)));
  return res.status(204).end();
 }
 if(id==='callback'&&req.method==='GET')return page(res,cbJs,'正在验证本标签页的返回会话。');
 if(id!=='resume'&&(req.method!=='GET'||!Object.hasOwn(route,id)))return res.status(404).end();
 const raw=(req.headers.cookie??'').split(';').map(s=>s.trim());
 const gate=raw.filter(c=>c.startsWith(gateName+'='));
 const gateCookie=()=>gateName+'='+key+'; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age='+Math.max(0,Math.floor((limit-Date.now())/1000));
 let upstream;
 if(id==='resume'){
  if(req.method!=='POST'||req.headers.origin!==origin||!/^application\/json\b/.test(req.headers['content-type']??''))return res.status(404).end();
  const {cap,code,state}=req.body??{}, receipt=unwrap(cap,bridge);
  if(typeof code!=='string'||!code||code.length>2048||typeof state!=='string'||!pat.test(state)||!receipt||receipt.state!==state||!Number.isFinite(receipt.exp)||!pat.test(receipt.flow??'')){
   return resumeFailure(res,401,'CALLBACK_CAPSULE_INVALID');
  }
  if(receipt.exp<=Date.now())return resumeFailure(res,410,'CALLBACK_CAPSULE_EXPIRED');
  upstream=new URL(route.callback,backend);upstream.searchParams.set('code',code);upstream.searchParams.set('state',state);
  try{
   const out=await fetch(upstream,{redirect:'manual',headers:{'x-flylink-iso-bridge':bridge,cookie:'__Host-flylink-pilot-flow='+receipt.flow},signal:AbortSignal.timeout(9000)});
   const cookies=out.headers.getSetCookie();
   if(out.status===400)return resumeFailure(res,409,'CALLBACK_ALREADY_USED_OR_EXPIRED');
   if(out.status===401)return resumeFailure(res,401,'COGNITO_EXCHANGE_REJECTED');
   if(out.status!==303||out.headers.get('location')!==route.home||!cookies.some(x=>/^__Host-flylink-pilot-session=[^;]+;/.test(x))){
    return resumeFailure(res,503,'PILOT_UNAVAILABLE');
   }
   res.setHeader('set-cookie',[gateCookie(),...cookies]);
   return res.status(204).end();
  }catch{return resumeFailure(res,503,'PILOT_UNAVAILABLE');}
 }
 if(gate.length!==1||!equal(gate[0].slice(gateName.length+1),key))return res.status(404).end();
 upstream=new URL(route[id],backend);
 const cookie=raw.filter(c=>/^__Host-flylink-pilot-(?:flow|session)=/.test(c)).join('; ');
 try{
  const out=await fetch(upstream,{redirect:'manual',headers:{'x-flylink-iso-bridge':bridge,...(cookie?{cookie}:{})},signal:AbortSignal.timeout(9000)});
  if(id==='start'&&out.status===303){
   const loc=out.headers.get('location'), dest=new URL(loc);
   const state=dest.searchParams.get('state'), flow=out.headers.getSetCookie().find(x=>x.startsWith('__Host-flylink-pilot-flow='))?.split(';')[0].split('=')[1];
   if(dest.origin!=='https://flylink-portal-prod-pilot.auth.ap-northeast-1.amazoncognito.com'||dest.pathname!=='/oauth2/authorize'||!pat.test(state??'')||!pat.test(flow??''))return res.status(503).end();
   const cap=seal({state,flow,exp:Math.min(Date.now()+300000,limit)},bridge);
   const js=`${failureJs}
function startLogin(){
 try {sessionStorage.setItem(${asJs(storageKey)},${asJs(JSON.stringify({state,cap}))});}
 catch {return showFailure('BROWSER_STORAGE_UNAVAILABLE','此标签页无法保存登录会话，请检查浏览器是否允许会话存储。');}
 location.replace(${asJs(loc)});
}
startLogin();`;
   return page(res,js,'正在打开 Cognito 登录。');
  }
  for(const h of ['location','content-type','content-security-policy','x-delivery-receipt','x-flylink-iso-worker'])if(out.headers.has(h))res.setHeader(h,out.headers.get(h));
  const cookies=out.headers.getSetCookie();if(cookies.length)res.setHeader('set-cookie',cookies);
  if(id==='clash'||id==='provider')if(out.status===200)res.setHeader('content-disposition','attachment; filename="pilot-'+id+'.yaml"');
  return res.status(out.status).end(Buffer.from(await out.arrayBuffer()));
 }catch{return res.status(503).end();}
}
