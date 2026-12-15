// C1 candidate scope derived from pinned Worker migration 0003 and the L1/V03 projection.
const freeze=(rows)=>Object.freeze(rows.map(([name,disposition,pk,fields])=>Object.freeze({name,disposition,
 pk:Object.freeze(pk),fields:Object.freeze(fields)})));
export const agentScope=freeze([
 ['agent_nodes','publish', ['node_ref'],['status','created_at','updated_at']],
 ['agent_node_channels','publish',['node_ref','channel_ref'],['status']],
 ['agent_desired_states','publish',['desired_state_ref'],['node_ref','generation','status','issued_at','expires_at','created_at']],
 ['agent_desired_state_materials','publish',['desired_state_ref','edge_credential_ref'],['channel_ref','digest']],
 ['agent_api_credentials','separate_credential_gate',[],[]],
 ['agent_request_nonces','d1_runtime_only',[],[]],
 ['agent_manifest_claims','d1_runtime_only',[],[]],
 ['agent_apply_receipts','d1_runtime_only',[],[]],
 ['agent_credential_events','d1_runtime_only',[],[]],
 ['platform_edge_registered_nodes','reference_only',[],[]],
 ['platform_edge_agent_leases','legacy_only',[],[]],
 ['platform_edge_apply_receipts','shared_bwh_history',[],[]],
 ['platform_edge_desired_state_notifications','shared_bwh_order_path',[],[]],
 ['platform_portal_edge_credentials','reference_digest_only',[],[]],
 ['platform_edge_desired_states','legacy_no_direct_mapping',[],[]],
 ['platform_edge_desired_state_channels','legacy_no_direct_mapping',[],[]]
]);
export const publishMap=Object.freeze(Object.fromEntries(agentScope.filter(x=>x.disposition==='publish')
 .map(({name,pk,fields})=>[name,Object.freeze({pk,columns:fields})])));
export function verifyAgentPublicationSchema(db){
 for(const [table,{pk,columns}] of Object.entries(publishMap)){
   const got=db.prepare('PRAGMA table_info('+table+')').all();
   const names=[...pk,...columns];
   if(got.length!==names.length||names.some(k=>!got.some(x=>x.name===k))||
      got.filter(x=>x.pk).sort((a,b)=>a.pk-b.pk).map(x=>x.name).join(',')!==pk.join(','))
     throw Object.assign(new Error('agent_publication_schema_mismatch'),{code:'agent_publication_schema_mismatch'});
 }
}
