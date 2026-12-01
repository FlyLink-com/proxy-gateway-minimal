import {formalBatchSchema} from './l1-formal-batch-runner.mjs';
import scope from './v03-source-tables.json' with {type:'json'};
const ok=(v,e)=>{if(!v)throw Error(e);};
export const target=Object.freeze({account:'17d66c001f9d851fa0d5a88cd311c2c0',name:'flylink-control-migration-l1-final',uuid:'df4416ab-a22e-4d8c-a9e0-875155c3f0d3'});
export const names=Object.freeze(['l1_load_binding','l1_load_guard','l1_load_receipt']);
const count=t=>'(SELECT count(*) FROM "'+t+'")=0';
const authority="(SELECT count(*) FROM platform_writer_authority)=1 AND EXISTS(SELECT 1 FROM platform_writer_authority WHERE singleton=1 AND authority='BWH' AND phase='BWH_ACTIVE' AND epoch=1) AND (SELECT count(*) FROM platform_writer_gate)=1 AND EXISTS(SELECT 1 FROM platform_writer_gate WHERE singleton=1 AND accepted_epoch=0)";
export const makeCreateBatch=()=>[
 {sql:'CREATE TABLE l1_load_bootstrap_check (pass INTEGER NOT NULL CHECK(pass=1))'},
 {sql:'INSERT INTO l1_load_bootstrap_check VALUES (CASE WHEN '+[authority,...scope.map(count)].join(' AND ')+' THEN 1 ELSE 0 END)'},
 ...formalBatchSchema.map(sql=>({sql})),
 {sql:'DROP TABLE l1_load_bootstrap_check'}
];
export const validTarget=t=>t&&Object.keys(target).every(k=>t[k]===target[k]);
export function expectedBootstrap({target:seen,phase,authority:writer,epoch,gate,counts,guardTables,workerBoundToTarget}){
 ok(validTarget(seen)&&phase==='BWH_ACTIVE'&&writer==='BWH'&&epoch===1&&gate===0&&workerBoundToTarget===false&&
  counts&&Object.keys(counts).length===scope.length&&scope.every(t=>Object.hasOwn(counts,t)&&counts[t]===0)&&
  Array.isArray(guardTables)&&guardTables.length===0,'target_not_verified_empty');
 return {kind:'L1_TARGET_BOOTSTRAP_DRAFT',target,mutationAuthorized:false,batch:makeCreateBatch()};
}
// Binding is a separate signed-run action. The signature/target validation stays
// with the caller. In addition to the outer gate, the binding INSERT checks state in SQL.
export function buildBindingStatement(candidate){
 ok(validTarget(candidate?.target)&&/^[a-f0-9]{64}$/.test(candidate.identity??''),'run_binding_not_pinned');
 const conditions=[authority,...scope.map(count),...names.map(count)];
 return {sql:'INSERT INTO l1_load_binding(identity) VALUES (CASE WHEN '+conditions.join(' AND ')+' THEN ? ELSE char(33) END)',params:[candidate.identity]};
}
