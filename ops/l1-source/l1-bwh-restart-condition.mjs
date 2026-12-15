import {lstatSync,readFileSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {restartFence} from './l1-restart-fence.mjs';
import {loadPinnedRelease,observeBoundRound} from './l1-bwh-t5-bound-adapter.mjs';

export function decideHostStart({state,dbIdentity,observe,idleAuthority}){
 if(!state||state.kind!=='l1-restart-control-v1'||state.dbIdentity!==dbIdentity)return 'HOLD_INVALID_STATE';
 if(state.mode==='idle'){
  const b=idleAuthority();
  return b?.authority==='BWH'&&b.phase==='BWH_ACTIVE'&&b.identityPinned===true&&b.chainValid===true?'ALLOW_NORMAL':'HOLD_UNVERIFIED';
 }
 if(state.mode==='arming')return 'HOLD_PENDING_T1';
 if(state.mode!=='armed'||!state.round)return 'HOLD_INVALID_STATE';
 return restartFence({armed:state.round,observe});
}

function trusted(path,directory=false){
 if(realpathSync(path)!==path)throw Error('restart_control_indirect');
 const s=lstatSync(path);
 if((directory?!s.isDirectory():!s.isFile())||s.uid!==0||(s.mode&0o022)!==0)throw Error('restart_control_not_root_owned');
}
async function main(){
 if(process.platform!=='linux'||process.argv.length!==2)throw Error('restart_condition_linux_only');
 const root='/etc/flylink/l1-restart';
 for(const d of ['/etc','/etc/flylink',root])trusted(d,true);
 const read=n=>{const p=join(root,n);trusted(p);return JSON.parse(readFileSync(p,'utf8'));};
 const p=read('host-policy.json'), state=read('state.json');
 if(p.kind!=='l1-restart-host-v1'||p.enabled!==true||p.unit!=='proxy-gateway-candidate.service')throw Error('restart_host_not_pinned');
 const db=p.dbPath, identity=()=>{if(realpathSync(db)!==db)throw Error('restart_db_indirect');const si=lstatSync(db,{bigint:true});
  if(!si.isFile()||String(si.dev)!==p.dbDev||String(si.ino)!==p.dbIno)throw Error('restart_db_wrong_inode');
  return si;};
 const si=identity();
 const api=await loadPinnedRelease(p.releaseRoot,p.coordinatorSha);
 const idleAuthority=()=>{
  const ro=new api.Database(db,{readonly:true,fileMustExist:true,timeout:3000});
  try{return ro.transaction(()=>{identity();const a=api.readWriterAuthority(ro),chainValid=api.verifyCoordinatorLog(ro).valid===true;
   const tip=api.readCoordinatorLog(ro).at(-1);
   return {...a,identityPinned:true,chainValid:chainValid&&(!tip||a?.receiptRef===tip.receiptRef)};
  })();}finally{ro.close();}
 };
 const decide=decideHostStart({state,dbIdentity:String(si.dev)+':'+String(si.ino),idleAuthority,
  observe:arm=>observeBoundRound({dbPath:db,api,expectedIdentity:si,snapshotId:arm.snapshotId,fromEpoch:arm.fromEpoch})});
 if(JSON.stringify(state)!==JSON.stringify(read('state.json')))throw Error('restart_control_changed');
 console.log(JSON.stringify({decision:decide,at:new Date().toISOString()}));
 return decide.startsWith('ALLOW')?0:1;
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 try{process.exitCode=await main();}catch{console.error('restart_state_unverified');process.exitCode=1;}
}