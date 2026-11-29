import {createHash} from 'node:crypto';
import {preflight} from './l1-formal-load-preflight.mjs';
import {normalizeNativeT1} from './l1-normalize-native-t1.mjs';
import {extractSnapshot} from './l1-snapshot-extract.mjs';
import {buildFormalCandidate} from './l1-formal-batch-runner.mjs';
import tables from './v03-source-tables.json' with {type:'json'};

const sha=b=>createHash('sha256').update(b).digest('hex');
const must=(x,c)=>{if(!x)throw Error(c);};
const DDL='aaf13ead47eb7f6a5a0365c44a562abf9b6969f4b8794f6bcef5f434c8fc0f84';

// This is a read-only assembly step. The returned candidate has no provider transport
// and cannot establish independent approval, a fresh production target or durable BWH recovery.
export async function prepareFormalRound({manifestBytes,trustedManifestSha,inputs,snapshotPath,mappingPath,decisionBytes,trustedDecisionSha}){
 must(Buffer.isBuffer(manifestBytes)&&sha(manifestBytes)===trustedManifestSha,'manifest_not_pinned');
 const m=JSON.parse(manifestBytes);
 must(Buffer.isBuffer(decisionBytes)&&sha(decisionBytes)===trustedDecisionSha&&m.digests?.decision===trustedDecisionSha,'field_decision_not_bound');
 must(Buffer.isBuffer(inputs?.ddl)&&sha(inputs.ddl)===DDL,'formal_ddl_not_pinned');
 const normalized=normalizeNativeT1({nativeBytes:inputs.native,nativeTrustedSha:m.digests.native,
   sealBytes:inputs.seal,sealTrustedSha:m.digests.seal,tables});
 const snapshotSha=JSON.parse(normalized.manifestBytes).snapshotSha;
 const pin=preflight({manifestBytes,trustedManifestSha,inputs,snapshotSha});
 const s=await extractSnapshot({path:snapshotPath,manifestBytes:normalized.manifestBytes,trustedManifestSha:normalized.derivedManifestSha,
   v03Path:mappingPath,freezeReceiptBytes:normalized.freezeReceiptBytes,hwmReceiptBytes:normalized.hwmReceiptBytes});
 const candidate=buildFormalCandidate({input:{source:s.export,mappingBytes:inputs.mapping,decisionBytes,trustedDecisionSha},
  target:pin.target,formalManifestSha:pin.manifestSha,sourceSnapshotSha:s.receipt.snapshotSha});
 const plan=JSON.parse(inputs.plan);
 must(plan?.kind==='l1-verified-batch-plan-v1'&&plan.snapshotId===pin.snapshotId&&plan.cutoff===pin.cutoff&&
  plan.artifactDigest===candidate.artifactDigest&&plan.sourceRows===candidate.inputRows&&
  plan.writeRows===candidate.writeRows&&plan.batches===candidate.batches.length,'recomputed_batch_plan_mismatch');
 return {status:'FORMAL_CANDIDATE_ASSEMBLED_OFFLINE',writeAuthorized:false,pin:Object.freeze({...pin,freezeDigest:JSON.parse(inputs.seal).freezeDigest,frozenEpoch:m.source.epoch}),candidate,
  projectionSummary:{snapshotSha:snapshotSha,rows:s.receipt.rows,tables:s.receipt.tables}};
}
