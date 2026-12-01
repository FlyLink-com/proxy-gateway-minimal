const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);

// An active recovery window holds all replacements, including a start queued by systemd.
// Releasing requires fresh independent evidence of the exact T5, not a recovered-process PID.
export function restartFence({armed,observe}){
 if(armed===null)return 'ALLOW_NORMAL';
 if(!armed||typeof observe!=='function'||!/^s2s-d1-freeze-\d{8}-[a-z0-9]{6,30}$/.test(armed.snapshotId??'')||
    !Number.isSafeInteger(armed.fromEpoch)||armed.fromEpoch<1||armed.fromEpoch>Number.MAX_SAFE_INTEGER-2||
    !hex(armed.freezeDigest))return 'HOLD_INVALID_ARM';
 let current;try{current=observe(armed);}catch{return 'HOLD_UNVERIFIED';}
 return current?.identityPinned===true&&current.chainValid===true&&current.authority==='BWH'&&
   current.phase==='BWH_ACTIVE'&&current.epoch===armed.fromEpoch+2&&current.transitionId==='T5'&&
   current.snapshotId===armed.snapshotId&&current.freezeDigest===armed.freezeDigest&&current.exactT1Link===true
   ?'ALLOW_EXACT_T5':'HOLD_UNVERIFIED';
}
