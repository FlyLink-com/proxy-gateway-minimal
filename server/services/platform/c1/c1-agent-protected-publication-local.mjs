import {createHash} from 'node:crypto';
import {buildAgentPublicationCandidate} from './c1-agent-publication-local.mjs';

const ref = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const sha = value=>createHash('sha256').update(value).digest('hex');
function stop(code) { throw Object.assign(new Error(code),{code}); }

// Local-only adapter for the actual legacy protected store interface.
// The byte encoding is new for G4; the legacy source format is unchanged.
// Keep the material handoff in process: never put bytes into the signed bundle.
export function buildLocalPublicationFromProtectedStore({mode,protectedStore,...options}) {
  if (mode!=='local-rehearsal') stop('publication_local_only');
  if (!protectedStore || typeof protectedStore.getCredentialMaterialSummary!=='function' ||
      typeof protectedStore.resolveCredentialMaterial!=='function') stop('publication_material_unverified');
  const staged=new Map();
  const dispose=()=>{ for (const bytes of staged.values()) bytes.fill(0); staged.clear(); };
  let bundle;
  try {
    bundle=buildAgentPublicationCandidate({...options,mode,findVerifiedMaterial(binding){
      const {edgeCredentialRef,sourceDigest}=binding;
      if (!ref.test(edgeCredentialRef) || edgeCredentialRef.includes('..')) stop('publication_material_unverified');
      let summary,material;
      try {
        summary=protectedStore.getCredentialMaterialSummary(edgeCredentialRef);
        material=protectedStore.resolveCredentialMaterial(edgeCredentialRef);
      } catch { stop('publication_material_unverified'); }
      if (summary?.credentialRef!==edgeCredentialRef || summary.hasMaterial!==true ||
          summary.materialDigest!==sourceDigest || typeof material?.uuid!=='string' ||
          !material.uuid || material.uuid.includes('\0') || typeof material?.password!=='string' ||
          !material.password || material.password.includes('\0') ||
          'sha256:'+sha(material.uuid+'\0'+material.password)!==sourceDigest) stop('publication_material_unverified');
      const bytes=Buffer.from(JSON.stringify({uuid:material.uuid,password:material.password}), 'utf8');
      staged.set(edgeCredentialRef,bytes);
      return {...binding,g4Digest:sha(bytes)};
    }});
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    bundle,
    // Only the caller's local handoff destination can receive these bytes.
    // A copy prevents mutation of a returned buffer invalidating the signed digest.
    materialStore:{async resolve(credentialRef) {
      const bytes=staged.get(credentialRef);
      if (!bytes) stop('publication_material_unverified');
      return Buffer.from(bytes);
    }},
    dispose,
  };
}
