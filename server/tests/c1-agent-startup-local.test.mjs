import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import Database from 'better-sqlite3';
import {createRuntimeState} from '../state.mjs';
import {buildSourceValidationTestEnvironment} from '../../scripts/source-validation-test-runner.mjs';
import {ensureWriterAuthority,transitionWriterAuthority} from '../services/platform/c1-agent-writer-authority.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
function context(t,overrides={}) {
 const folder=mkdtempSync(join(tmpdir(),'flylink-c1-startup-'));
 const controlDbPath=join(folder,'control.sqlite');
 const env={...buildSourceValidationTestEnvironment({}, {repositoryRoot:root}),CONSOLE_TOKEN:'synthetic-console',
  EDGE_DATA_PLANE_AGENT_ROUTES_ENABLED:'true',
  EDGE_DATA_PLANE_AGENT_NODE_REF:'node-synthetic',
  EDGE_DATA_PLANE_AGENT_CHANNEL_REFS:'channel-synthetic',
  EDGE_DATA_PLANE_AGENT_TOKEN_SHA256:createHash('sha256').update('synthetic-agent-token').digest('hex'),...overrides};
 const open=(replace={})=>{
  const state=createRuntimeState({rootDir:new URL('../../',import.meta.url),env:{...env,...replace},
    subscriptionDbPath:join(folder,'subscriptions.sqlite'),controlDbPath,autoStartHttpProxy:false});
  t.after(()=>state.subscriptions.close?.());
  return state;
 };
 const read=(fn)=>{const db=new Database(controlDbPath);try{return fn(db);}finally{db.close();}};
 return {open,read};
}
const agent=state=>state.platform.dataPlaneAgentService;
const identity=s=>agent(s).authenticate({authorization:'Bearer synthetic-agent-token'});

test('real startup defaults to legacy, leaves scoped authority uninitialized',t=>{
 const c=context(t),s=c.open(); const id=identity(s);
 assert.equal(agent(s).getDesiredState(id).nodeRef,'node-synthetic');
 assert.equal(c.read(d=>d.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'platform_agent_writer_authority%'").get().n),0);
});
test('real startup refuses invalid mode and scoped mode without installed fence',t=>{
 assert.throws(()=>context(t,{C1_AGENT_AUTHORITY_MODE:'bad'}).open(),{code:'c1_invalid_agent_authority_mode'});
 assert.throws(()=>context(t,{C1_AGENT_AUTHORITY_MODE:'scoped'}).open(),{code:'c1_agent_scope_unavailable'});
});
test('real startup attaches the existing scope; after Agent handoff the legacy endpoints still refuse after dropping the env flag',t=>{
 const c=context(t);c.open();
 c.read(d=>ensureWriterAuthority(d));
 const scoped=c.open({C1_AGENT_AUTHORITY_MODE:'scoped'});
 assert.equal(agent(scoped).getDesiredState(identity(scoped)).nodeRef,'node-synthetic');
 c.read(d=>{transitionWriterAuthority(d,{to:'FROZEN',expectedEpoch:1});transitionWriterAuthority(d,{to:'D1_ACTIVE',expectedEpoch:2});});
 assert.throws(()=>agent(scoped).getDesiredState(identity(scoped)),{code:'agent_write_authority_not_bwh'});
 const restarted=c.open();
 for(const name of ['getDesiredState','getCredentialMaterials','recordLease','recordReceipt'])
  assert.throws(()=>agent(restarted)[name](identity(restarted),{}),{code:'agent_write_authority_not_bwh'});
 c.read(d=>{
   assert.equal(d.prepare('SELECT phase FROM platform_writer_authority').get().phase,'BWH_ACTIVE');
   assert.equal(d.prepare('SELECT epoch FROM platform_agent_writer_authority').get().epoch,3);
   assert.equal(d.prepare('SELECT count(*) AS n FROM platform_edge_apply_receipts').get().n,0);
 });
});
test('scoped freeze rejects a real lease renewal and receipt without blocking retained BWH writes',t=>{
 const c=context(t);c.open();
 c.read(d=>ensureWriterAuthority(d));
 const state=c.open({C1_AGENT_AUTHORITY_MODE:'scoped'});
 const service=agent(state), id=identity(state);
 const request={channelRef:'channel-synthetic'};
 const lease=service.recordLease(id,request);
 const snapshot=()=>c.read(d=>d.prepare('SELECT lease_ref, renewed_at, expires_at FROM platform_edge_agent_leases').all());
 const before=snapshot();
 assert.equal(before.length,1);
 c.read(d=>transitionWriterAuthority(d,{to:'FROZEN',expectedEpoch:1}));
 assert.throws(()=>service.recordLease(id,{...request,leaseRef:lease.leaseRef}),{code:'agent_write_authority_not_bwh'});
 assert.throws(()=>service.recordReceipt(id,request),{code:'agent_write_authority_not_bwh'});
 assert.deepEqual(snapshot(),before);
 // This shared audit store is also used by order-credential-lifecycle.
 assert.equal(state.platform.controlStore.recordEdgeApplyReceipt({
   id:'synthetic-shared-order-receipt',channelRef:'channel-synthetic',desiredStateRef:'synthetic-order',
   status:'applied',createdAt:'2026-11-29T06:00:00Z'
 }).id,'synthetic-shared-order-receipt');
 c.read(d=>{
   assert.equal(d.prepare('SELECT phase FROM platform_writer_authority').get().phase,'BWH_ACTIVE');
   assert.equal(d.prepare('SELECT count(*) n FROM platform_edge_apply_receipts').get().n,1);
 });
 c.read(d=>transitionWriterAuthority(d,{to:'BWH_ACTIVE',expectedEpoch:2}));
 assert.equal(service.recordLease(id,{...request,leaseRef:lease.leaseRef}).leaseRef,lease.leaseRef);
});
