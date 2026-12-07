import {createHash} from 'node:crypto';
import {readFileSync,lstatSync,realpathSync} from 'node:fs';
import {resolve,join,dirname,isAbsolute} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const root=fileURLToPath(new URL('../../../',import.meta.url));
const ref=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const hex=/^[0-9a-f]{64}$/;
const digest=value=>createHash('sha256').update(value).digest('hex');
function stop(code){throw Object.assign(new Error(code),{code});}

export const releaseFiles=Object.freeze([
  'agent/g4/agent-client.mjs','agent/g4/c1-local-runtime.mjs','agent/g4/configured-cycle.mjs',
  'agent/g4/manifest.mjs','agent/g4/receipt.mjs','agent/g4/run-once.mjs',
  'agent/g4/release/preflight.mjs','agent/g4/release/c1-agent-preflight.service',
  'agent/g4/release/profile.example.json','agent/g4/release/README.md',
  'server/services/edge/hysteria2-runtime-adapter.mjs',
  'server/services/edge/runtime-config-readonly-proof.mjs',
].sort());

export function validateReleaseProfile(profile){
  if(!profile || profile.schema!=='flylink-c1-agent-profile-v1' || profile.mode!=='preflight-only' ||
       profile.runtime!=='hysteria2' || profile.applyEnabled!==false || profile.timerEnabled!==false ||
       !ref.test(profile.nodeRef??'') || !Array.isArray(profile.channelRefs) || profile.channelRefs.length!==1 ||
       !ref.test(profile.channelRefs[0]) || !hex.test(profile.releaseManifestSha256??'')) stop('c1_release_profile_invalid');
  let u;
  try {u=new URL(profile.workerOrigin);}catch{stop('c1_release_origin_invalid');}
  const dns=/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if(typeof profile.workerOrigin!=='string' || u.protocol!=='https:' || !dns.test(u.hostname) ||
     u.username || u.password || u.pathname!=='/' || u.search || u.hash || u.port ||
     profile.workerOrigin!==u.origin || u.hostname.endsWith('.invalid') ||
     u.hostname.endsWith('.localhost') || u.hostname.endsWith('.local')) stop('c1_release_origin_invalid');
  return {origin:u.origin,nodeRef:profile.nodeRef,channelRef:profile.channelRefs[0]};
}

function plainFile(path){
  const stat=lstatSync(path);
  if(!stat.isFile() || stat.isSymbolicLink() || stat.size>1024*1024) stop('c1_release_file_invalid');
  return readFileSync(path);
}
export function generateReleaseManifest(directory=root) {
  return {schema:'flylink-c1-agent-release-v1',basis:'a35f3ff4de7f2e7f0695a96bfbfe948d446763e0',
    payload:releaseFiles.map(rel=>{
      const bytes=plainFile(join(directory,rel));
      return {rel,size:bytes.length,sha256:digest(bytes)};
    })};
}
export function preflight({profile,manifestPath,directory=root}) {
  const checked=validateReleaseProfile(profile);
  const bytes=plainFile(manifestPath);
  if(digest(bytes)!==profile.releaseManifestSha256) stop('c1_release_manifest_pin_mismatch');
  let manifest;
  try{manifest=JSON.parse(bytes);}catch{stop('c1_release_manifest_invalid');}
  const actual=generateReleaseManifest(directory);
  if(JSON.stringify(actual)!==JSON.stringify(manifest))stop('c1_release_integrity_failed');
  return {status:'preflight_pass',scope:'host-config-only',releaseManifestSha256:profile.releaseManifestSha256,
    runtime:profile.runtime,origin:checked.origin,files:actual.payload.length,
    networkRequests:0,materialReads:0,serviceStarted:false,trafficEnabled:false,cutover:false};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{
    const [command,profilePath,manifest]=process.argv.slice(2);
    if(command==='--manifest'&&process.argv.length===3){console.log(JSON.stringify(generateReleaseManifest(),null,2));}
    else{
      if(command!=='--preflight'||process.argv.length!==5||![profilePath,manifest].every(isAbsolute))
        stop('c1_release_preflight_only');
      // systemd supplies a separate operator-owned pin, not a value from the release archive.
      const config=JSON.parse(plainFile(profilePath));
      if(process.platform==='linux'){
        const canonical=realpathSync(profilePath), stat=lstatSync(canonical), parent=lstatSync(dirname(canonical));
        if(canonical!==profilePath || stat.uid!==0 || (stat.mode&0o022) || parent.uid!==0 || (parent.mode&0o022))
          stop('c1_release_profile_untrusted');
      }
      console.log(JSON.stringify(preflight({profile:config,manifestPath:manifest})));
    }
  }catch(error){console.error(JSON.stringify({status:'stopped',code:error?.code??'c1_release_preflight_failed'}));process.exitCode=2;}
}
