import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import worker from '../src/index.mjs';
import {verifyWriterReadback} from '../../../agent/g4/release/scoped-https-startup.mjs';

const target='df4416ab-a22e-4d8c-a9e0-875155c3f0d3';
const version='ba3c1aff-9df2-444d-ac10-65216905df97';
const nonce='x'.repeat(32);
const upstream='https://flylink-control-plane.gccltd-co2026.workers.dev';
const endpoint=upstream+'/v1/agent/writer-readback?nodeRef=node-bwh&channelRef=channel-hy2&nonce='+nonce;
const encode = o=>Buffer.from(JSON.stringify(Object.keys(o).sort().map(k=>[k,o[k]])));
const digest = x=>createHash('sha256').update(x).digest('hex');
const get = (env,url=endpoint,method='GET')=>worker.fetch(new Request(url,{method}),env);
function fixture(t,targetOverride=target){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec("CREATE TABLE platform_writer_authority(singleton,authority,phase,epoch); CREATE TABLE c1_target_event(intent,kind,basis,proof,source_proof,prior_epoch,next_epoch)");
  const source=generateKeyPairSync('ed25519'),writer=generateKeyPairSync('ed25519');
  const basis={intent:'c1-intent',source:'bwh-test',target:targetOverride,scope:'agent-only',version,snapshot:'snap',checkpoint:'watermark',t1:'a'.repeat(64),manifest:'b'.repeat(64),delta:'c'.repeat(64),verification:'d'.repeat(64),frozenEpoch:2,initialEpoch:1,expiresAt:100};
  const record={...basis,kind:'activate',sourceEpoch:3,sourcePhase:'D1_ACTIVE',sourceProof:'e'.repeat(64)};
  const envelope={record,signature:sign(null,encode(record),source.privateKey).toString('base64url')};
  const proof=digest(encode(record)),fingerprint=digest(encode(basis));
  db.exec("INSERT INTO platform_writer_authority VALUES(1,'D1','D1_ACTIVE',3)");
  const put=db.prepare("INSERT INTO c1_target_event VALUES('c1-intent',?,?,?,?,?,?)");
  put.run('prepare',fingerprint,'y'.repeat(64),record.t1,1,2);
  put.run('activate',fingerprint,proof,record.sourceProof,2,3);
  let reads=0;
  const env={
    C1_SOURCE_TRANSPORT_KEY:'k'.repeat(43),
    C1_WORKER_VERSION:{id:version},
    C1_WRITER_POLICY:JSON.stringify({source:basis.source,intent:basis.intent,nodeRef:'node-bwh',channelRef:'channel-hy2',sourcePublicKey:source.publicKey.export({format:'der',type:'spki'}).toString('base64url')}),
    C1_WRITER_PRIVATE_KEY:writer.privateKey.export({format:'der',type:'pkcs8'}).toString('base64url'),
    C1_SOURCE_AUTHORITY:{fetch:async r=>{assert.equal(r.url,'http://c1-source.internal/v1/committed-c1?intent=c1-intent');assert.equal(r.headers.get('x-c1-source-key'),'k'.repeat(43));reads++;return Response.json(envelope);}},
    CONTROL_DB:{withSession(mode){assert.equal(mode,'first-primary');return {prepare(sql){assert.match(sql,/^SELECT/);return {bind(value){return {first:()=>db.prepare(sql).get({'?1':value})}}}}};}}
  };
  return {db,env,envelope,proof,reads:()=>reads,writer};
}

test('entrypoint rejects absent setup, wrong host, method or challenge without signing',async()=>{
  for(const [res,status] of [[await get({}),503],[await get({},endpoint.replace(upstream,'https://example.com')),404],[await get({},endpoint,'POST'),405],[await get({},endpoint+'&nonce='+nonce),400]]){
    assert.equal(res.status,status);assert.equal(res.headers.get('cache-control'),'no-store');
    assert.equal((await res.json()).signature,undefined);
  }
});
test('real Node Agent verifies Worker WebCrypto signature with two committed reads',async t=>{
  const f=fixture(t);
  const response=await get(f.env);
  assert.equal(response.status,200);assert.equal(f.reads(),2);
  assert.equal(response.headers.get('cache-control'),'no-store');
  const binding={origin:'https://agent-control.flinkvpn.com',nodeRef:'node-bwh',channelRef:'channel-hy2',targetId:target,workerVersion:version,commitDigest:f.proof,epoch:3};
  assert.equal(verifyWriterReadback({proof:await response.json(),binding,nonce,publicKey:f.writer.publicKey,now:Date.now()}).epoch,3);
});
test('target absent, mismatched or aborted; source stale, unavailable or invalid; every case refuses',async t=>{
  const cases=[
    f=>f.db.exec('DROP TABLE c1_target_event'),
    f=>f.db.exec("UPDATE platform_writer_authority SET phase='BWH_ACTIVE'"),
    f=>f.db.exec('UPDATE platform_writer_authority SET epoch=4'),
    f=>f.db.exec("UPDATE c1_target_event SET proof='mismatch' WHERE kind='activate'"),
    f=>f.db.exec("DELETE FROM c1_target_event WHERE kind='prepare'"),
    f=>f.db.exec("INSERT INTO c1_target_event VALUES('c1-intent','abort',0,0,0,2,3)"),
    f=>f.env.C1_WORKER_VERSION={id:'ba3c1aff-9df2-444d-ac10-65216905df98'},
    f=>f.envelope.record.scope='all',
    f=>f.envelope.signature='A'.repeat(86),
    f=>{let n=0;f.env.C1_SOURCE_AUTHORITY.fetch=async()=>++n===1?Response.json(f.envelope):new Response(null,{status:503});},
    f=>f.env.C1_SOURCE_AUTHORITY.fetch=async()=>new Response('x'.repeat(8193),{headers:{'content-type':'application/json'}}),
    f=>f.env.C1_WRITER_PRIVATE_KEY='synthetic-invalid'
  ];
  for(const mutate of cases){const f=fixture(t);mutate(f);const r=await get(f.env);assert.equal(r.status,503);assert.deepEqual(await r.json(),{error:{code:'writer_readback_unavailable'}});}
  const f=fixture(t);delete f.env.C1_SOURCE_TRANSPORT_KEY;
  assert.equal((await get(f.env)).status,503);assert.equal(f.reads(),0);
});

test('new target rejects an otherwise valid and matching old-L1 signed source/ledger pair',async t=>{
  const f=fixture(t,'7b8837ff-3770-46c6-817d-5f2a510134cd');
  const r=await get(f.env);
  assert.equal(r.status,503);
  assert.deepEqual(await r.json(),{error:{code:'writer_readback_unavailable'}});
});