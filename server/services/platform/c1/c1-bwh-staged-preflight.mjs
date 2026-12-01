import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createC1ScopedHandoff} from './c1-scoped-handoff.mjs';
import {createD1SignedReceiptAdapter} from './c1-d1-signed-receipt.mjs';

// Staged host entry: deliberately no commit/prepare/activate command, no
// network, no credential reads, and no writable source DB handle.
const cfgPath='/opt/flylink-c1-readback-fixed/config.json';
const pinned=Object.freeze({source:'bwh-us',target:'7b8837ff-3770-46c6-817d-5f2a510134cd',
 version:'f6faaf37-b16f-4498-930f-68c544484a1d',intent:'c1-agent-prod-20261129-v1'});
try{
 if(process.argv.length!==3||process.argv[2]!=='preflight')throw Error('staged_operator_disabled');
 if(typeof createC1ScopedHandoff!=='function'||typeof createD1SignedReceiptAdapter!=='function')throw Error('staged_import_invalid');
 const cfg=JSON.parse(readFileSync(cfgPath,'utf8'));
 if(!Object.entries(pinned).every(([key,value])=>cfg[key]===value)||
    typeof cfg.database!=='string'||!cfg.database.startsWith('/')||cfg.database.split('/').includes('..')||
    /[\u0000\r\n]/.test(cfg.database))throw Error('staged_source_binding_mismatch');
 const db=new DatabaseSync(cfg.database,{readOnly:true});
 try{
   db.exec('PRAGMA query_only=ON');
   const get=table=>{
     const rows=db.prepare('SELECT authority,phase,epoch FROM '+table+' LIMIT 2').all();
     if(rows.length!==1||rows[0].authority!=='BWH'||rows[0].phase!=='BWH_ACTIVE')throw Error('staged_source_state_changed');
     return rows[0];
   };
   const shared=get('platform_writer_authority'),agent=get('platform_agent_writer_authority');
   const signedRows=db.prepare('SELECT count(*) AS n FROM c1_scoped_signed_basis').get().n;
   if(agent.epoch!==1||signedRows!==0)throw Error('staged_source_not_pristine');
   console.log(JSON.stringify({mode:'staged-disabled',productionExecution:false,sourceBindingMatches:true,shared,agent,signedRows}));
 }finally{db.close();}
}catch(error){
 const code=typeof error?.message==='string'&&/^staged_[a-z_]+$/.test(error.message)?error.message:'staged_preflight_failed';
 console.error(code);
 process.exitCode=1;
}
