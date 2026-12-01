// Release startup only fences the legacy Agent; it does not initialize or move authority.
import {readWriterAuthority} from './c1-agent-writer-authority.mjs';

const OFF='legacy', ON='scoped';
const methods=['getDesiredState','getCredentialMaterials','recordLease','recordReceipt'];
const fail=(code)=>{throw Object.assign(new Error(code),{code,statusCode:503});};
export function parseAgentAuthorityMode(value){
 if(value===undefined||value===OFF)return OFF;
 if(value===ON)return ON;
 fail('c1_invalid_agent_authority_mode');
}
export function assertAgentScopeAvailable(db,{mode}){
 const names=db.prepare(
  "SELECT name,type FROM main.sqlite_schema WHERE name IN ('platform_agent_writer_authority','platform_agent_writer_authority_installed')"
 ).all();
 if(!names.length&&mode===OFF)return null;
 if(!names.some(x=>x.name==='platform_agent_writer_authority_installed'&&x.type==='view'))fail('c1_agent_scope_unavailable');
 try{
  const state=readWriterAuthority(db);
  if(!state)fail('c1_agent_scope_unavailable');
  return state;
 }catch{fail('c1_agent_scope_unavailable');}
}
export function guardLegacyAgentOperation(db,mode,callback){
 return db.transaction(()=>{
   const state=assertAgentScopeAvailable(db,{mode});
   if(state&&state.phase!=='BWH_ACTIVE') fail('agent_write_authority_not_bwh');
   const result=callback();
   if(result&&typeof result.then==='function') fail('c1_agent_scope_sync_required');
   return result;
 }).immediate();
}
export function wireLegacyAgentFence(service,store,mode){
 if(typeof store?.verifyLegacyAgentFenceAtStartup!=='function'||typeof store?.runLegacyAgentOperation!=='function'){
  if(mode===ON)fail('c1_agent_scope_unavailable');
  return service; // Test/explicit injected store only; the real store always implements both.
 }
 store.verifyLegacyAgentFenceAtStartup(mode);
 if(!service)return service;
 const wrapped={...service};
 for(const method of methods){
  if(typeof service[method]!=='function'){
    if(mode===ON)fail('c1_agent_scope_unavailable');
    continue;
  }
  wrapped[method]=(...args)=>store.runLegacyAgentOperation(mode,()=>service[method](...args));
 }
 return wrapped;
}
