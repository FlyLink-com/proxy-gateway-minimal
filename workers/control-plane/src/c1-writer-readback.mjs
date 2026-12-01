// Cloudflare-native adapter for the C1 signed writer readback protocol.
// No service binding, runtime version or durable state => no signature.
const ORIGIN = "https://agent-control.flinkvpn.com";
const UPSTREAM = "https://flylink-control-plane.gccltd-co2026.workers.dev";
const PATH = "/v1/agent/writer-readback";
const REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const IDENT = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const HEX = /^[a-f0-9]{64}$/;
const TARGET_ID = "df4416ab-a22e-4d8c-a9e0-875155c3f0d3";
const NONCE = /^[A-Za-z0-9_-]{32}$/;
const basisKeys = ["intent","source","target","scope","version","snapshot","checkpoint","t1","manifest","delta","verification","frozenEpoch","initialEpoch","expiresAt"];
const receiptKeys = [...basisKeys,"kind","sourceEpoch","sourcePhase","sourceProof"];
const validEpoch = x => Number.isSafeInteger(x) && x >= 1 && x <= 2147483647;
const enc = new TextEncoder();
const exact = (obj, keys) => obj !== null && typeof obj === "object" && !Array.isArray(obj) &&
  Object.keys(obj).length === keys.length && keys.every(x => Object.hasOwn(obj,x));
const wire = obj => enc.encode(JSON.stringify(Object.keys(obj).sort().map(k => [k,obj[k]])));
const digest = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),
  b => b.toString(16).padStart(2,"0")).join("");
const b64 = (s, max) => {
  if (typeof s !== "string" || s.length < 1 || s.length > max || !/^[A-Za-z0-9_-]+$/.test(s)) throw new Error();
  return Uint8Array.from(atob(s.replaceAll("-","+").replaceAll("_","/")), c => c.charCodeAt(0));
};
const toB64 = b => btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"");
const json = (status, body, extra = {}) => Response.json(body,{status,headers:{"cache-control":"no-store","x-content-type-options":"nosniff",...extra}});
const error = (status,code,extra) => json(status,{error:{code}},extra);
const unavailable = () => error(503,"writer_readback_unavailable");
const routeKeys = ["nodeRef","channelRef","nonce"];

const QUERY = `SELECT w.authority, w.phase, w.epoch,
  e.basis,e.proof,e.source_proof,e.prior_epoch,e.next_epoch
  FROM platform_writer_authority w JOIN c1_target_event e ON e.intent=?1 AND e.kind='activate'
  JOIN c1_target_event p ON p.intent=e.intent AND p.kind='prepare' AND p.basis=e.basis
    AND p.next_epoch=e.prior_epoch
  WHERE w.singleton=1 AND NOT EXISTS (
    SELECT 1 FROM c1_target_event a WHERE a.intent=e.intent AND a.kind='abort'
  )`;

async function jsonBounded(response) {
  if (response.status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "") || !response.body) throw new Error();
  const reader=response.body.getReader(), decoder=new TextDecoder("utf-8",{fatal:true});
  let size=0,text="";
  try {
    for (;;) {
      const {done,value}=await reader.read(); if(done) break;
      size+=value.byteLength;
      if(size>8192){await reader.cancel();throw new Error();}
      text+=decoder.decode(value,{stream:true});
    }
    return JSON.parse(text+decoder.decode());
  } finally {reader.releaseLock();}
}

function verifyShape(r,p,version){
  if(!exact(r,receiptKeys) || r.kind!=="activate" || r.scope!=="agent-only" ||
    r.sourcePhase!=="D1_ACTIVE" || r.source!==p.source || r.target!==TARGET_ID ||
    r.version!==version || r.intent!==p.intent ||
    ![r.intent,r.snapshot,r.checkpoint].every(x=>typeof x==="string"&&IDENT.test(x)) ||
    ![r.t1,r.manifest,r.delta,r.verification,r.sourceProof].every(x=>typeof x==="string"&&HEX.test(x)) ||
    ![r.initialEpoch,r.frozenEpoch,r.sourceEpoch].every(validEpoch) ||
    r.initialEpoch>=r.frozenEpoch || r.sourceEpoch!==r.frozenEpoch+1 ||
    !Number.isSafeInteger(r.expiresAt) || r.expiresAt<=0) throw new Error();
}

export async function handleC1WriterReadback(request,env){
  const url=new URL(request.url);
  if(url.origin!==UPSTREAM || url.pathname!==PATH) return error(404,"not_found");
  if(request.method!=="GET") return error(405,"method_not_allowed",{allow:"GET"});
  const q=url.searchParams;
  if([...q.keys()].length!==3 || !routeKeys.every(k=>q.getAll(k).length===1) ||
    !REF.test(q.get("nodeRef")??"") || !REF.test(q.get("channelRef")??"") ||
    !NONCE.test(q.get("nonce")??"")) return error(400,"invalid_writer_challenge");
  const nodeRef=q.get("nodeRef"),channelRef=q.get("channelRef"),nonce=q.get("nonce");
  try {
    if(typeof env.C1_WRITER_POLICY!=="string" || env.C1_WRITER_POLICY.length>4096) return unavailable();
    const p=JSON.parse(env.C1_WRITER_POLICY), version=env.C1_WORKER_VERSION?.id;
    if(!exact(p,["source","intent","nodeRef","channelRef","sourcePublicKey"]) ||
      ![p.source,p.intent].every(x=>typeof x==="string"&&IDENT.test(x)) ||
      
      nodeRef!==p.nodeRef || channelRef!==p.channelRef || !UUID.test(version??"") ||
      typeof env.C1_SOURCE_AUTHORITY?.fetch!=="function" ||
      typeof env.C1_SOURCE_TRANSPORT_KEY!=="string" || !/^[A-Za-z0-9_-]{43}$/.test(env.C1_SOURCE_TRANSPORT_KEY) ||
      typeof env.CONTROL_DB?.withSession!=="function") return unavailable();
    const publicKey=await crypto.subtle.importKey("spki",b64(p.sourcePublicKey,256),"Ed25519",false,["verify"]);
    const privateKey=await crypto.subtle.importKey("pkcs8",b64(env.C1_WRITER_PRIVATE_KEY,256),"Ed25519",false,["sign"]);
    const source = async () => {
      // Trusted private service binding only. Never send a request to a caller-supplied or public fallback URL.
      const u=new URL("http://c1-source.internal/v1/committed-c1");
      u.searchParams.set("intent",p.intent);
      // Workerd Request supports manual, not error; never follow an upstream redirect with this key.
      const response=await env.C1_SOURCE_AUTHORITY.fetch(new Request(u,{redirect:"manual",headers:{"cache-control":"no-store","x-c1-source-key":env.C1_SOURCE_TRANSPORT_KEY}}));
      if(response.redirected || (response.status>=300 && response.status<400)) throw new Error();
      const envelope=await jsonBounded(response);
      if(!exact(envelope,["record","signature"])) throw new Error();
      verifyShape(envelope.record,p,version);
      const bytes=wire(envelope.record), sig=b64(envelope.signature,86);
      if(sig.length!==64 || !(await crypto.subtle.verify("Ed25519",publicKey,sig,bytes))) throw new Error();
      const proof=await digest(bytes);
      // The live version is pinned by metadata. Derive the commit digest from the signed record; setting it on the Worker would create a different version.
      const basis=await digest(wire(Object.fromEntries(basisKeys.map(k=>[k,envelope.record[k]]))));
      return {proof,basis,record:envelope.record};
    };
    const a=await source();
    const state=await env.CONTROL_DB.withSession("first-primary").prepare(QUERY).bind(p.intent).first();
    if(state?.authority!=="D1" || state.phase!=="D1_ACTIVE" || state.epoch!==a.record.sourceEpoch ||
      state.proof!==a.proof || state.basis!==a.basis || state.source_proof!==a.record.sourceProof ||
      state.prior_epoch!==a.record.frozenEpoch || state.next_epoch!==a.record.sourceEpoch) return unavailable();
    const latest=await source(); if(latest.proof!==a.proof) return unavailable();
    const n=Date.now();
    const payload={type:"flylink-c1-writer-readback-v1",origin:ORIGIN,nodeRef,channelRef,
      targetId:TARGET_ID,workerVersion:version,commitDigest:a.proof,epoch:a.record.sourceEpoch,phase:"D1_ACTIVE",nonce,
      issuedAt:new Date(n).toISOString(),expiresAt:new Date(n+30000).toISOString()};
    // Payload values are scalars; this is identical to the Agent's canonical JSON.
    const canonical=JSON.stringify(Object.fromEntries(Object.keys(payload).sort().map(k=>[k,payload[k]])));
    const signature=toB64(await crypto.subtle.sign("Ed25519",privateKey,enc.encode(canonical)));
    return json(200,{payload,signature});
  } catch {return unavailable();}
}
