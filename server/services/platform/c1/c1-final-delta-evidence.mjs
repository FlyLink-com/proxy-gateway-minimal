// Final-delta evidence checklist for already authenticated receipts. Never opens either DB.
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const date=v=>typeof v==='string'&&Number.isFinite(Date.parse(v));
const integer=v=>Number.isSafeInteger(v)&&v>=0;
export function checkFinalDelta({expected,source,replay,target,comparison}={}){
 const stop=code=>({verdict:'STOP',code});
 if(!expected||!source||!replay||!target||!comparison)return stop('missing_evidence');
 const {targetUuid,workerVersion,snapshotId,manifestDigest,freezeDigest,cutoff,tableScope}=expected;
 if(!targetUuid||!workerVersion||!snapshotId||!hex(manifestDigest)||!hex(freezeDigest)||!date(cutoff)||
    !Array.isArray(tableScope)||!tableScope.length||new Set(tableScope).size!==tableScope.length)return stop('invalid_scope');
 for(const receipt of [source,replay,target,comparison]){
   if(receipt.snapshotId!==snapshotId||receipt.manifestDigest!==manifestDigest||
      receipt.freezeDigest!==freezeDigest||receipt.cutoff!==cutoff)return stop('cutoff_or_freeze_mismatch');
 }
 if(source.phase!=='FROZEN'||source.enumerationComplete!==true||!hex(source.exportDigest)||!hex(source.journalDigest)||
    !integer(source.journalHead))return stop('source_not_sealed');
 for(const receipt of [replay,target,comparison])
   if(receipt.targetUuid!==targetUuid||receipt.workerVersion!==workerVersion)return stop('wrong_target_binding');
 if(replay.completed!==true||replay.journalDigest!==source.journalDigest||replay.appliedSeq!==source.journalHead||
    replay.journalHead!==source.journalHead||!hex(replay.receiptDigest)||!date(replay.completedAt)) return stop('replay_not_at_head');
 if(target.phase!=='FROZEN'||target.appliedSeq!==source.journalHead||target.replayReceiptDigest!==replay.receiptDigest||
    !hex(target.exportDigest)||!date(target.observedAt)||Date.parse(target.observedAt)<Date.parse(replay.completedAt))return stop('target_not_read_back');
 if(comparison.sourceExportDigest!==source.exportDigest||comparison.targetExportDigest!==target.exportDigest||
    comparison.verdict!=='PASS'||comparison.unsanctioned!==0||!Array.isArray(comparison.tables)||
    comparison.tables.length!==tableScope.length||new Set(comparison.tables.map(row=>row?.table)).size!==tableScope.length||
    !tableScope.every(name=>comparison.tables.some(row=>row?.table===name&&row.match===true&&integer(row.rows))))return stop('comparison_not_complete');
 return {verdict:'PASS',scope:tableScope.length,replayHead:source.journalHead};
}
