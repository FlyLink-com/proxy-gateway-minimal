import pilot from '../worker.mjs';
const inventory="{\"publicationId\":\"synthetic-pilot-remote-01\",\"tier\":\"monthly_basic\",\"nodes\":[{\"active\":true,\"host\":\"203.0.113.10\",\"port\":443,\"name\":\"isolated-synthetic\",\"countryCode\":\"JP\",\"protocol\":\"ss\",\"method\":\"aes-128-gcm\",\"password\":\"synthetic-not-a-credential\"}]}";
const enc=new TextEncoder().encode(inventory);
export default {async fetch(req,env){
const u=new URL(req.url), s=req.headers.get('x-flylink-iso-bridge'), re=/^[A-Za-z0-9_-]{43}$/, e=new TextEncoder();
if(u.origin!=='https://flylink-portal-direct-pilot-iso.gccltd-co2026.workers.dev'||req.method!=='GET'||Date.now()>=Date.parse('2026-11-30T12:43:22.390Z')||!re.test(s??'')||!re.test(env.PILOT_BRIDGE??'')||!crypto.subtle.timingSafeEqual(e.encode(s),e.encode(env.PILOT_BRIDGE)))return new Response(null,{status:404,headers:{'cache-control':'no-store'}});
const r=await pilot.fetch(new Request('https://portal-pilot.flinkvpn.com'+u.pathname+u.search,{headers:{cookie:req.headers.get('cookie')??''}}),{...env,PILOT_INVENTORY:{async get(k){return k==='portal-direct-pilot/74187523bf7eeb7257d5f941457a0d1b67481253a388c175cd7d883e18e8ce75.json'?{size:enc.byteLength,version:'synthetic-object-v1',body:new Response(enc).body}:null;}}});
const h=new Headers(r.headers);h.set('x-flylink-iso-worker','pilot-isolated-d1-v1');return new Response(r.body,{status:r.status,headers:h});
}};