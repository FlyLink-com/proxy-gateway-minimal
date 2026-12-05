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
const returnKeys=['recoveryEpoch','recoveryAcceptedEpoch','recoveryProof','activationProof','returnExpiresAt'];
function validate(r,pinned) {
  const keys=r?.kind==='return'?[...basisKeys,...extras,...returnKeys]:[...basisKeys,...extras];
  if (!r || Object.keys(r).length!==keys.length || keys.some(k=>!Object.hasOwn(r,k))) fail('invalid_receipt');
  for (const k of ['source','target','scope','version']) if (!ident(r[k]) || r[k]!==pinned[k]) fail('wrong_binding');
  for (const k of ['intent','snapshot','checkpoint']) if (!ident(r[k])) fail('invalid_identity');
  for (const k of ['t1','manifest','delta','verification','sourceProof']) if (!digest(r[k])) fail('invalid_digest');
  if (![r.initialEpoch,r.frozenEpoch,r.sourceEpoch].every(epoch) || r.initialEpoch>=r.frozenEpoch) fail('invalid_epoch');
  if (!Number.isSafeInteger(r.expiresAt) || r.expiresAt <= 0) fail('invalid_deadline');
  if (r.kind==='return') {
    if (r.intent!==pinned.intent) fail('wrong_binding');
    if (!digest(r.recoveryProof) || !digest(r.activationProof)) fail('invalid_digest');
    if (!Number.isSafeInteger(r.returnExpiresAt) || r.returnExpiresAt<=0) fail('invalid_deadline');
    if (r.sourcePhase!=='RECOVERY' || r.sourceEpoch!==r.recoveryEpoch || !epoch(r.recoveryEpoch+1) ||
        r.recoveryEpoch<=r.frozenEpoch+1 || r.recoveryAcceptedEpoch!==0) fail('invalid_transition_evidence');
    return;
  }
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
  const previous=record.kind==='return'?record.recoveryEpoch:record.kind==='prepare'?record.initialEpoch:record.frozenEpoch;
  return {proof,basis,previous};
}
export function applyTargetReceipt(db,record,signature,{publicKey,pinned,now=Date.now}) {
  record=Object.freeze({...record});
  const {proof,basis,previous}=checkSignedTargetReceipt(record,signature,{publicKey,pinned});
  db.exec('BEGIN IMMEDIATE');
  try {
    const returning=record.kind==='return';
    const row=returning
      ? db.prepare('SELECT proof FROM c1_target_return WHERE intent=?').get(record.intent)
      : db.prepare('SELECT proof FROM c1_target_event WHERE intent=? AND kind=?').get(record.intent,record.kind);
    if(row) {
      if(row.proof!==proof) fail('conflicting_retry');
    } else {
      const observed=now();
      const expiresAt=returning?record.returnExpiresAt:record.expiresAt;
      if (!Number.isSafeInteger(observed) || observed>=expiresAt) fail('window_expired');
      if(returning) {
        db.prepare('INSERT INTO c1_target_return(intent,basis,proof,source_proof,recovery_proof,activation_proof,prior_epoch,next_epoch,accepted_epoch) VALUES(?,?,?,?,?,?,?,?,?)')
          .run(record.intent,basis,proof,record.sourceProof,record.recoveryProof,record.activationProof,previous,previous+1,record.recoveryAcceptedEpoch);
      } else {
        db.prepare('INSERT INTO c1_target_event(intent,kind,basis,proof,source_proof,prior_epoch,next_epoch) VALUES(?,?,?,?,?,?,?)')
          .run(record.intent,record.kind,basis,proof,record.sourceProof,previous,record.sourceEpoch);
      }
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
