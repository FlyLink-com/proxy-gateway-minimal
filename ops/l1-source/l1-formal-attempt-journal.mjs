import {closeSync,constants,fsyncSync,lstatSync,openSync,realpathSync,writeFileSync} from 'node:fs';
import {isAbsolute,join} from 'node:path';
export function openFormalAttemptJournal(dir){
 if(!isAbsolute(dir)||realpathSync(dir)!==dir)throw Error('untrusted_attempt_directory');
 const st=lstatSync(dir);
 if(!st.isDirectory()||(process.platform!=='win32'&&(st.uid!==process.geteuid()||(st.mode&0o077)!==0)))throw Error('untrusted_attempt_directory');
 const path=id=>{
  if(!/^[0-9a-f]{64}:l1-[0-9]{4,8}$/.test(id))throw Error('invalid_attempt_identity');
  return join(dir,id.replace(':','.')+'.attempt');
 };
 return Object.freeze({
  has(id){
   try{lstatSync(path(id));return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}
  },
  claim(id){
   const f=openSync(path(id),constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY,0o600);
   try{writeFileSync(f,JSON.stringify({id,at:new Date().toISOString()}));fsyncSync(f);}finally{closeSync(f);}
   if(process.platform!=='win32'){const d=openSync(dir,'r');try{fsyncSync(d);}finally{closeSync(d);}}
  },
 });
}