import {createHash} from 'node:crypto';
import tables from './v03-source-tables.json' with {type:'json'};
import {V03} from './l1-snapshot-extract.mjs';
const sha=x=>createHash('sha256').update(x).digest('hex');
const must=(ok,msg)=>{if(!ok)throw Error(msg);};
const ring=['platform_coin_lots','platform_coin_credit_origins'];
const switches='platform_scheduled_plan_switches',quotes='platform_coin_commerce_plan_switch_quotes';
const order=[
 'platform_accounts','platform_audit_events','platform_coin_commerce_offer_versions','platform_edge_agent_leases','platform_edge_apply_receipts',
 'platform_edge_registered_nodes','platform_referral_policies','platform_usage_counter_cursors',
 'platform_coin_wallets','platform_coin_commerce_quotes','platform_entitlements','platform_referral_events',
 ...ring,'platform_coin_commerce_orders',switches,quotes,'platform_quota_counters','platform_referral_touches',
 'platform_portal_second_factor_challenges','platform_portal_edge_credentials','platform_issued_subscription_links','platform_portal_sessions','platform_usage_rollups',
 'platform_coin_commerce_order_events','platform_coin_hold_allocations','platform_referral_origins','platform_referral_accruals','platform_referral_bindings',
 'platform_coin_commerce_fulfillment_receipts',
];
const ident=s=>{must(/^[a-z][a-z0-9_]*$/.test(s),'invalid_mapping_identifier');return '"'+s+'"';};
const shape=(obj,keys)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).length===keys.length&&keys.every(k=>Object.hasOwn(obj,k));
const valid=v=>v===null||typeof v==='string'||(typeof v==='number'&&Number.isFinite(v)&&(!Number.isInteger(v)||Number.isSafeInteger(v)));

export function compileFormalBatches({source,mappingBytes,decisionBytes,trustedDecisionSha}){
 must(Buffer.isBuffer(mappingBytes)&&sha(mappingBytes)===V03,'mapping_not_pinned');
 must(Buffer.isBuffer(decisionBytes)&&sha(decisionBytes)===trustedDecisionSha,'field_decision_not_pinned');
 const policy=JSON.parse(decisionBytes);
 const legacyParent=mappingBytes.toString().match(/const APPROVED_DEVIATION_ORDER_REF = '([^']+)';/)?.[1];
 const mapping=JSON.parse(mappingBytes.toString().match(/const MAPPING = (\{[\s\S]*?\n\});/)[1]);
 must(source?.cutoff_evidence?.kind==='snapshot'&&/^s2s-d1-freeze-\d{8}-[A-Za-z0-9-]+$/.test(source.cutoff_evidence.snapshot_id)&&
  typeof source.cutoff==='string'&&Number.isFinite(Date.parse(source.cutoff)), 'source_cutoff_missing');
 must(shape(policy,['kind','snapshotId','cutoff','expectedExcludedParent','excludedQuoteRefs','ringMode'])&&
  policy.kind==='l1-formal-batch-decisions-v1'&&policy.snapshotId===source.cutoff_evidence.snapshot_id&&policy.cutoff===source.cutoff&&
  [null,legacyParent].includes(policy.expectedExcludedParent)&&policy.ringMode==='atomic-paired'&&
  Array.isArray(policy.excludedQuoteRefs)&&new Set(policy.excludedQuoteRefs).size===policy.excludedQuoteRefs.length&&
  policy.excludedQuoteRefs.every(x=>typeof x==='string'&&x.length>0)&&
  (policy.expectedExcludedParent!==null||policy.excludedQuoteRefs.length===0),'field_decision_scope_mismatch');
 must(legacyParent&&shape(mapping,order)&&tables.length===order.length&&tables.every(t=>Object.hasOwn(mapping,t))&&
  Array.isArray(source.tables)&&source.tables.length===order.length&&new Set(source.tables.map(x=>x.table)).size===order.length&&
  source.tables.every(x=>Object.hasOwn(mapping,x.table)&&Array.isArray(x.rows)),'formal_scope_mismatch');
 const input=new Map(source.tables.map(x=>[x.table,x.rows]));
 const all=new Map();
 for(const table of order){
  const {pk,compare}=mapping[table];const keys=new Map();
  for(const r of input.get(table)){
   must(shape(r.pk,pk)&&shape(r.fields,compare)&&pk.every(k=>r.pk[k]!==null&&valid(r.pk[k]))&&compare.every(k=>valid(r.fields[k])),'source_field_mismatch:'+table);
   const key=JSON.stringify(pk.map(k=>r.pk[k]));
   must(!keys.has(key),'duplicate_source_key:'+table);keys.set(key,r);
  }
  all.set(table,keys);
 }
 const approvedExcluded=new Set(policy.excludedQuoteRefs), seen=new Set(), parent=policy.expectedExcludedParent;
 const switchKeys=all.get(switches);
 let excludedParent=0;
 for(const [key,r] of switchKeys){
  if(r.pk.switch_ref===parent){
    must(r.fields.status==='superseded','unexpected_legacy_parent_state');
    excludedParent++;switchKeys.delete(key);
  }else must(r.fields.status==='scheduled','unreviewed_switch_disposition');
 }
 must(excludedParent===(parent===null?0:1),'expected_legacy_parent_missing');
 const qkeys=all.get(quotes);
 for(const [key,r] of qkeys){
  const ref=r.fields.cancels_switch_ref;
  if(ref===null)continue;
  if(parent!==null&&ref===parent){
   must(approvedExcluded.has(r.pk.quote_ref),'unapproved_deferred_quote');
   seen.add(r.pk.quote_ref);qkeys.delete(key);
  }else must(switchKeys.has(JSON.stringify([ref])),'dangling_quote_switch');
 }
 must(seen.size===approvedExcluded.size,'approved_deferral_missing_from_actual_source');
 const [lm,om]=ring.map(t=>all.get(t));
 must(lm.size===om.size,'ring_cardinality_mismatch');
 const pairs=[];
 for(const l of lm.values()){
  const o=om.get(JSON.stringify([l.fields.credit_origin_ref]));
  must(o&&o.fields.lot_ref===l.pk.lot_ref&&l.fields.wallet_ref===o.fields.wallet_ref,'ring_link_mismatch');
  pairs.push([[ring[0],l],[ring[1],o]]);
 }
 const entries=[];
 for(const table of order){
  if(table===ring[0]){for(let i=0;i<pairs.length;i+=16)entries.push({ring:true,rows:pairs.slice(i,i+16).flat()});}
  if(ring.includes(table))continue;
  const rows=[...all.get(table).values()];
  for(let i=0;i<rows.length;i+=32)entries.push({ring:false,rows:rows.slice(i,i+32).map(r=>[table,r])});
 }
 const batches=entries.map(({rows,ring},i)=>{
  const data=rows.map(([t,r])=>[t,r.pk,r.fields]),queries=rows.map(([t,r])=>{
   const s=mapping[t], columns=[...s.pk,...s.compare], params=[...s.pk.map(k=>r.pk[k]),...s.compare.map(k=>r.fields[k])];
   must(params.length<=100,'parameter_limit');
   return {sql:'INSERT INTO '+ident(t)+' ('+columns.map(ident).join(',')+') VALUES ('+params.map(()=>'?').join(',')+')',params};
  });
  return {id:'l1-'+String(i+1).padStart(4,'0'),ring,digest:sha(JSON.stringify(data)),rows:rows.length,queries,data};
 });
 const counts=Object.fromEntries(order.map(t=>[t,all.get(t).size]));
 return {status:'COMPILED_OFFLINE_ONLY',writeAuthorized:false,decisionSha:trustedDecisionSha,expectedCounts:counts,
  inputRows:source.tables.reduce((n,t)=>n+t.rows.length,0),writeRows:Object.values(counts).reduce((n,k)=>n+k,0),
  expectedCredentialDerivations:counts.platform_portal_edge_credentials,approvedParentCount:excludedParent,approvedQuoteCount:seen.size,batches};
}
