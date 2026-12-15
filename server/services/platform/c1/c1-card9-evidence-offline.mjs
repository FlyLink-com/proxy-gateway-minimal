// Offline adapter for the actual Card 9 ledger. Host composition/ownership is separate.
const wrong = code => { throw Object.assign(new Error(code), {code}); };
export function createCard9EvidenceVerifier({db,card9,readReports}) {
 if(typeof db?.transaction!=='function'||typeof readReports!=='function') wrong('c1_verifier_not_configured');
 return ({kind,basis,current})=>{
   if(db.inTransaction!==true) wrong('c1_evidence_requires_source_transaction');
   card9.verifyCoordinatorLog(db);
   card9.verifySnapshotGateLog(db);
   const history=card9.readCoordinatorLog(db);
   const tip=history.at(-1);
   const need={prepare:'T1',activate:'T2',abort:'T5'}[kind];
   if(!need || !tip || tip.transitionId!==need || tip.snapshotId!==basis.snapshot ||
      tip.toEpoch!==(kind==='prepare'?current.epoch:current.epoch+1)) wrong('c1_coordinator_tip_mismatch');
   const freeze=kind==='prepare'?tip:history.at(-2);
   if(freeze?.transitionId!=='T1'||freeze.snapshotId!==basis.snapshot||freeze.toEpoch!==basis.frozenEpoch||
      freeze.gateRefs?.freezeReceiptDigest!==basis.t1) wrong('c1_coordinator_freeze_mismatch');
   if(kind==='abort') {
     if(tip.gateRefs?.voidedFreezeReceiptRef!==basis.t1) wrong('c1_coordinator_abort_mismatch');
     return tip.receiptDigest;
   }
   const log=card9.readSnapshotGateLog(db);
   const matching=log.filter(e=>e.kind==='binding'&&e.snapshotId===basis.snapshot&&e.checkpointId===basis.checkpoint&&
     e.freezeReceiptDigest===basis.t1&&e.gateRefs?.manifestDigest===basis.manifest&&
     e.gateRefs?.acceptance?.quickCheck===true&&e.gateRefs?.acceptance?.foreignKeys===true);
   if(matching.length!==1 || log.some(e=>e.kind==='void'&&e.snapshotId===basis.snapshot&&e.gateRefs?.manifestDigest===basis.manifest))
     wrong('c1_coordinator_snapshot_unbound');
   const binding=matching[0];
   if(Date.parse(binding.windowEnd)!==basis.expiresAt) wrong('c1_coordinator_window_mismatch');
   if(kind==='prepare'){
     const {deltaReport,verificationReport}=readReports(basis)??{};
     card9.verifyDeltaCatchupReport(deltaReport);
     const checked=card9.verifyTwoSidedVerificationReport(verificationReport);
     if(checked.verdict!=='pass'||deltaReport.reportDigest!==basis.delta||verificationReport.reportDigest!==basis.verification||
        deltaReport.snapshotId!==basis.snapshot||deltaReport.freezeReceiptDigest!==basis.t1||deltaReport.manifestDigest!==basis.manifest||
        verificationReport.snapshotId!==basis.snapshot||verificationReport.context?.kind!=='freeze-switch'||
        verificationReport.context.freezeReceiptDigest!==basis.t1||verificationReport.context.manifestDigest!==basis.manifest)
       wrong('c1_coordinator_reports_mismatch');
     return basis.t1;
   }
   const refs=tip.gateRefs;
   if(refs?.freezeReceiptDigest!==basis.t1||refs?.deltaDigest!==basis.delta||refs?.verificationDigest!==basis.verification||
      refs?.snapshotManifestDigest!==basis.manifest||refs?.snapshotBindingDigest!==binding.receiptDigest)
     wrong('c1_coordinator_switch_mismatch');
   return tip.receiptDigest;
 };
}
