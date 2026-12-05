import {constants,openSync,fstatSync,readFileSync,closeSync} from 'node:fs';
import {createPrivateKey,createPublicKey,timingSafeEqual} from 'node:crypto';
import {join,isAbsolute,normalize} from 'node:path';
import {openScopedCard9Candidate} from './c1-scoped-card9-local.mjs';

// Construct only inside the one-shot BWH service. systemd presents the key as
// the existing source-signer credential. No API exports key bytes or signs
// unchecked data: the scoped coordinator verifies the durable source ledger.
export function protectedC1SourceFactory({credentialsDirectory,db,snapshotId,pinned,expectedPublicKey,readReports,now}={}){
 if(process.platform!=='linux'||typeof credentialsDirectory!=='string'||!isAbsolute(credentialsDirectory)||
    normalize(credentialsDirectory)!==credentialsDirectory||!credentialsDirectory.startsWith('/run/credentials/')||
    expectedPublicKey?.type!=='public'||expectedPublicKey.asymmetricKeyType!=='ed25519')throw Error('c1_signer_unconfigured');
 const fd=openSync(join(credentialsDirectory,'source-signer'),constants.O_RDONLY|constants.O_NOFOLLOW);
 let material, privateKey;
 try{
   const info=fstatSync(fd);
   if(!info.isFile()||info.size<1||info.size>4096||(info.mode&0o077)!==0)throw Error('c1_signer_file_invalid');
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
