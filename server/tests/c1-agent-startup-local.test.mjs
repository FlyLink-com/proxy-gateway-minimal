// Batch 10-4b: the two startup-authority cases from the retired
// c1-agent-startup-local suite that pin behavior the collector runtime
// slice retains (parseAgentAuthorityMode + wireLegacyAgentFence wiring).
// The data-plane agent service cases were retired with server/state.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import Database from 'better-sqlite3';
import {createTrafficCollectorRuntimeState} from '../../scripts/lib/traffic-collector-runtime.mjs';
import {buildSourceValidationTestEnvironment} from '../../scripts/source-validation-test-runner.mjs';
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
  const state=createTrafficCollectorRuntimeState({rootDir:new URL('../../',import.meta.url),env:{...env,...replace},
    subscriptionDbPath:join(folder,'subscriptions.sqlite'),controlDbPath});
  t.after(async ()=>{ await state.close(); });
  return state;
 };
 const read=(fn)=>{const db=new Database(controlDbPath);try{return fn(db);}finally{db.close();}};
 t.after(()=>rmSync(folder, {recursive:true, force:true}));
 return {open,read};
}

test('real startup defaults to legacy, leaves scoped authority uninitialized',t=>{
 const c=context(t);c.open();
 assert.equal(c.read(d=>d.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'platform_agent_writer_authority%'").get().n),0);
});
test('real startup refuses invalid mode and scoped mode without installed fence',t=>{
 assert.throws(()=>context(t,{C1_AGENT_AUTHORITY_MODE:'bad'}).open(),{code:'c1_invalid_agent_authority_mode'});
 assert.throws(()=>context(t,{C1_AGENT_AUTHORITY_MODE:'scoped'}).open(),{code:'c1_agent_scope_unavailable'});
});
