import { createHash, verify } from 'node:crypto';
const hash = data => createHash('sha256').update(data).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const ident = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(value);
const epoch = value => Number.isSafeInteger(value) && value >= 1 && value <= 2147483647;
const fail = code => { throw Object.assign(new Error(code),{code}); };
export function encode(record) {
  return Buffer.from(JSON.stringify(Object.keys(record).sort().map(key => [key,record[key]])));
}
const basisKeys=['intent','source','target','scope','version','snapshot','checkpoint','t1','manifest','delta','verification','frozenEpoch','initialEpoch','expiresAt'];
const extras=['kind','sourceEpoch','sourcePhase','sourceProof'];
function validate(r,pinned) {
  if (!r || Object.keys(r).length!==basisKeys.length+extras.length ||
      [...basisKeys,...extras].some(k=>!Object.hasOwn(r,k))) fail('invalid_receipt');
  for (const k of ['source','target','scope','version']) if (!ident(r[k]) || r[k]!==pinned[k]) fail('wrong_binding');
  for (const k of ['intent','snapshot','checkpoint']) if (!ident(r[k])) fail('invalid_identity');
  for (const k of ['t1','manifest','delta','verification','sourceProof']) if (!digest(r[k])) fail('invalid_digest');
  if (![r.initialEpoch,r.frozenEpoch,r.sourceEpoch].every(epoch) || r.initialEpoch>=r.frozenEpoch) fail('invalid_epoch');
  if (!Number.isSafeInteger(r.expiresAt) || r.expiresAt <= 0) fail('invalid_deadline');
  const expect={prepare:['FROZEN',r.frozenEpoch],activate:['D1_ACTIVE',r.frozenEpoch+1],abort:['BWH_ACTIVE',r.frozenEpoch+1]};
  if (!Object.hasOwn(expect,r.kind) || r.sourcePhase!==expect[r.kind][0] ||
      r.sourceEpoch!==expect[r.kind][1] || (r.kind==='prepare' && r.sourceProof!==r.t1))
    fail('invalid_transition_evidence');
}
export function checkSignedTargetReceipt(record,signature,{publicKey,pinned}) {
  validate(record,pinned);
  const bytes=encode(record);
  if (!(signature instanceof Uint8Array) || signature.length!==64 || !verify(null,bytes,publicKey,signature))
    fail('invalid_signature');
  const proof=hash(bytes);
  const basis=hash(encode(Object.fromEntries(basisKeys.map(k=>[k,record[k]]))));
  const previous=record.kind==='prepare'?record.initialEpoch:record.frozenEpoch;
  return {proof,basis,previous};
}
export function applyTargetReceipt(db,record,signature,{publicKey,pinned,now=Date.now}) {
  const {proof,basis,previous}=checkSignedTargetReceipt(record,signature,{publicKey,pinned});
  db.exec('BEGIN IMMEDIATE');
  try {
    const row=db.prepare('SELECT proof FROM c1_target_event WHERE intent=? AND kind=?').get(record.intent,record.kind);
    if(row) {
      if(row.proof!==proof) fail('conflicting_retry');
    } else {
      const observed=now();
      if (!Number.isSafeInteger(observed) || observed>=record.expiresAt) fail('window_expired');
      db.prepare('INSERT INTO c1_target_event(intent,kind,basis,proof,source_proof,prior_epoch,next_epoch) VALUES(?,?,?,?,?,?,?)')
        .run(record.intent,record.kind,basis,proof,record.sourceProof,previous,record.sourceEpoch);
    }
    const state=db.prepare('SELECT authority,phase,epoch FROM platform_writer_authority WHERE singleton=1').get();
    db.exec('COMMIT');
    return {replayed:!!row,proof,state};
  } catch(e) { db.exec('ROLLBACK'); throw e; }
}
// Readback classification is observational only; never performs a transition.
// Caller must verify the source chain/receipt and target identity before constructing observations.
export function nextStep(source,target,intent) {
  const {id,frozenEpoch}=intent;
  if (!source || !target || source.intent!==id || target.intent!==id || !source.verified || !target.verified) return 'stop_unknown';
  if(source.phase==='FROZEN' && source.epoch===frozenEpoch && target.phase==='FROZEN' && target.epoch===frozenEpoch) return 'before_t2';
  if(source.phase==='D1_ACTIVE' && source.epoch===frozenEpoch+1 && digest(source.t2)) {
    if(target.phase==='FROZEN' && target.epoch===frozenEpoch) return 'resume_exact_activation';
    if(target.phase==='D1_ACTIVE' && target.epoch===source.epoch && target.t2===source.t2) return 'verify_before_opening';
  }
  return 'stop_unknown';
}
