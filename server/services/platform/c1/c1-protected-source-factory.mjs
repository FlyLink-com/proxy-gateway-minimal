import {constants,openSync,fstatSync,readFileSync,closeSync} from 'node:fs';
import {createPrivateKey,createPublicKey,timingSafeEqual} from 'node:crypto';
import {join,isAbsolute,normalize} from 'node:path';
import {openScopedCard9Candidate} from './c1-scoped-card9-local.mjs';

// Construct only inside the one-shot BWH service. systemd presents the key as
// the existing source-signer credential. No API exports key bytes or signs
// unchecked data: the scoped coordinator verifies the durable source ledger.
// systemd presents LoadCredential to a non-root service user as root-owned
// 0440 (group root, which has no members; the service user reads via the
// per-unit ACL systemd adds for exactly that user -- verified live on BWH
// 2026-12-07, stat only: owner root uid 0, group root gid 0, mode 0440,
// ACL `user::r--, user:proxy-gateway:r--, group::---, mask::r--,
// other::---`). Accept exactly that presentation in addition to the
// historical no-group/no-other-bits rule: mode 0440, owner uid 0, group
// gid 0. Anything else with group/other read bits is still refused, and
// setuid / setgid / sticky bits are never accepted with 0440.
export function isSignerCredentialModeAcceptable(info){
  if((info.mode&0o077)===0)return true;
  return (info.mode&0o7777)===0o440&&info.uid===0&&info.gid===0;
}
export function protectedC1SourceFactory({credentialsDirectory,db,snapshotId,pinned,expectedPublicKey,readReports,now}={}){
 if(process.platform!=='linux'||typeof credentialsDirectory!=='string'||!isAbsolute(credentialsDirectory)||
    normalize(credentialsDirectory)!==credentialsDirectory||!credentialsDirectory.startsWith('/run/credentials/')||
    expectedPublicKey?.type!=='public'||expectedPublicKey.asymmetricKeyType!=='ed25519')throw Error('c1_signer_unconfigured');
 const fd=openSync(join(credentialsDirectory,'source-signer'),constants.O_RDONLY|constants.O_NOFOLLOW);
 let material, privateKey;
 try{
   const info=fstatSync(fd);
   if(!info.isFile()||info.size<1||info.size>4096||!isSignerCredentialModeAcceptable(info))throw Error('c1_signer_file_invalid');
   material=readFileSync(fd);
   privateKey=createPrivateKey(material);
 }finally{material?.fill(0);closeSync(fd);}
 const der=key=>key.export({type:'spki',format:'der'});
 const actual=der(createPublicKey(privateKey)), expected=der(expectedPublicKey);
 if(privateKey.asymmetricKeyType!=='ed25519'||actual.length!==expected.length||!timingSafeEqual(actual,expected))
    throw Error('c1_signer_public_key_mismatch');
 return ({readPreparedTarget,readT6Target})=>openScopedCard9Candidate(db,{
   snapshotId,now,privateKey,pinned,readReports,readPreparedTarget,readT6Target,
 });
}
