import {createHash} from 'node:crypto';
import {createReadStream, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {normalizeNativeT1} from './l1-normalize-native-t1.mjs';
import tables from './v03-source-tables.json' with {type:'json'};

const hex = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const uuid = x => typeof x === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(x);
const sha = x => createHash('sha256').update(x).digest('hex');
const requireThat = (condition, code) => { if (!condition) throw new Error(code); };
const forbidden = new Set(['7b8837ff-3770-46c6-817d-5f2a510134cd',
  '05732071-22a5-4e04-834c-f5dd4407a462','62030cd9-737b-47cc-9540-615e0b567b6f']);
const parse = (b, code) => { try { return JSON.parse(b.toString('utf8')); } catch { throw new Error(code); } };
const pinned = (bytes, digest) => Buffer.isBuffer(bytes) && hex(digest) && sha(bytes) === digest;
const sameTarget = (a,b) => Boolean(a && b && a.account === b.account && a.name === b.name && a.uuid === b.uuid);

export function preflight({manifestBytes, trustedManifestSha, inputs, snapshotSha}) {
  requireThat(pinned(manifestBytes, trustedManifestSha), 'manifest_not_pinned');
  const m = parse(manifestBytes,'invalid_manifest');
  requireThat(m?.kind === 'l1-formal-preflight-v1' && typeof m.runId === 'string' &&
    /^l1-[a-z0-9-]{6,64}$/.test(m.runId), 'invalid_manifest');
  const t=m.target;
  requireThat(t && /^[0-9a-f]{32}$/.test(t.account) &&
    /^flylink-control-migration-l1-final(?:-[a-z0-9]+)*$/.test(t.name) &&
    uuid(t.uuid) && !forbidden.has(t.uuid), 'target_not_fresh_candidate');
  for (const k of ['native','seal','ddl','mapping','plan','targetWitness']) {
    requireThat(pinned(inputs?.[k],m.digests?.[k]), 'evidence_not_pinned:'+k);
  }
  const witness=parse(inputs.targetWitness,'invalid_target_witness');
  requireThat(witness?.kind === 'l1-target-witness-v1' && witness.runId === m.runId && sameTarget(t,witness.target) &&
    witness.phase === 'BWH_ACTIVE' && witness.authority === 'BWH' && witness.epoch === 1 && witness.gate === 0 &&
    witness.ddlSha === m.digests.ddl && Object.keys(witness.counts??{}).length === tables.length &&
    tables.every(n=>Object.hasOwn(witness.counts,n) && witness.counts[n] === 0), 'target_witness_mismatch');
  const source = normalizeNativeT1({nativeBytes:inputs.native,nativeTrustedSha:m.digests.native,
    sealBytes:inputs.seal,sealTrustedSha:m.digests.seal,tables});
  const native=parse(inputs.native,'invalid_native_freeze');
  const seal=parse(inputs.seal,'invalid_snapshot_seal');
  requireThat(native.transitionId==='T1' && seal.transitionId==='T1' &&
    seal.freezeDigest===native.freezeReceipt.receiptDigest, 'seal_freeze_link_mismatch');
  const n=parse(source.manifestBytes,'invalid_normalized_source');
  requireThat(m.source?.snapshotId===n.snapshotId && m.source?.cutoff===n.cutoff &&
    m.source?.epoch===n.epoch && hex(snapshotSha) && snapshotSha===n.snapshotSha, 'source_round_mismatch');
  return Object.freeze({status:'INPUTS_MATCH_ONLY',runId:m.runId,manifestSha:trustedManifestSha,
    target:Object.freeze({...t}),snapshotId:n.snapshotId,cutoff:n.cutoff,scopeTables:tables.length,
    planSha:m.digests.plan,writeAuthorized:false});
}

// Classification only. The caller must supply independent authoritative observations.
// Never turns absence or an unknown acknowledgment into write permission.
export function classifyAfterDisconnect({pin,attempt,observation}) {
  const fail='STOP_UNKNOWN';
  if (!pin || !attempt || !observation || !hex(pin.manifestSha) ||
      !sameTarget(pin.target,observation.target) || observation.manifestSha !== pin.manifestSha ||
      observation.runId !== pin.runId || attempt.manifestSha !== pin.manifestSha ||
      attempt.runId !== pin.runId || typeof attempt.id !== 'string' || !attempt.id ||
      !hex(attempt.digest) || !Number.isSafeInteger(attempt.count) || attempt.count < 1 ||
      observation.batchId !== attempt.id || observation.authority !== 'BWH' ||
      observation.phase !== 'BWH_ACTIVE' || observation.epoch !== 1 || observation.gate !== 0) return fail;
  const r=observation.receipt;
  if (r?.batchId===attempt.id && r.manifestSha===pin.manifestSha && r.digest===attempt.digest &&
      r.count===attempt.count && observation.rowDigest===attempt.digest &&
      observation.count===attempt.count) return 'COMMITTED_DO_NOT_RETRY';
  if (r===null && observation.count===0 && observation.rowDigest===null &&
      observation.exactKeysetVerified===true) return 'ABSENT_REQUIRES_EXPLICIT_DECISION';
  return fail;
}

async function cli(args) {
  requireThat(args.length===2 && hex(args[1]),'usage: node l1-formal-load-preflight.mjs <evidence-dir> <manifest-sha256>');
  const root=resolve(args[0]);
  const file=x=>readFileSync(join(root,x));
  const inputs={native:file('native-freeze.json'),seal:file('snapshot-seal.json'),
    ddl:file('target.sql'),mapping:file('mapping.json'),plan:file('plan.json'),targetWitness:file('target-witness.json')};
  const h=createHash('sha256');
  for await (const chunk of createReadStream(join(root,'snapshot.sqlite'))) h.update(chunk);
  return preflight({manifestBytes:file('manifest.json'),trustedManifestSha:args[1],inputs,snapshotSha:h.digest('hex')});
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(JSON.stringify(await cli(process.argv.slice(2)))); }
  catch (e) {
    console.error(JSON.stringify({status:'STOP',code:e instanceof SyntaxError?'invalid_evidence_json':e.code??e.message,
      writeAuthorized:false}));
    process.exitCode=1;
  }
}
