import {createC1HostLock,createC1SignedStage} from './c1-async-signed-stage.mjs';
import {createC1ReturnStage} from './c1-return-stage.mjs';

// BWH-local composition. The trusted source factory binds the observation
// callback to its coordinator; no network signer or service is created here.
export function createC1ScopedHandoff({openSource,lockPath,pinned,publicKey,target,readFinalDelta,readSwitchReports,finalTableScope,now,returnWindow,readReturnApproval}={}){
 if(typeof openSource!=='function')throw Error('c1_scoped_handoff_unconfigured');
 let inCommit;
 const source=openSource({
   readPreparedTarget:basis=>basis===inCommit?.basis?inCommit.observation:null,
   ...(returnWindow===undefined?{}:{readT6Target:operation=>target.readReturn(operation.intent)}),
 });
 if(typeof source?.signCurrent!=='function'||typeof source?.coordinator?.switchToD1!=='function'||
    typeof readSwitchReports!=='function')throw Object.assign(new Error('c1_scoped_handoff_unconfigured'),{code:'c1_scoped_handoff_unconfigured'});
 const forward=createC1SignedStage({pinned,publicKey,target,readFinalDelta,finalTableScope,now,
   withHostLock:createC1HostLock(lockPath),
   signFromSource:(kind,basis)=>source.signCurrent(kind,basis),
   commitSource:({basis,preparedTarget,finalProof})=>{
     // No await between the expiry check in the operator and the SQLite
     // coordinator call. The coordinator checks its own source state and
     // the prepared-target proof inside the source transaction.
     const reports=structuredClone(readSwitchReports(basis));
     if(reports?.deltaReport?.reportDigest!==basis.delta||
        reports?.verificationReport?.reportDigest!==basis.verification||
        typeof reports?.handover?.receiptRef!=='string'||!reports.handover.receiptRef)throw Error('c1_handoff_reports_invalid');
     const t=(now??Date.now)();
     if(!Number.isSafeInteger(t)||t>=basis.expiresAt)throw Error('c1_handoff_expired');
     inCommit={basis,observation:Object.freeze({...preparedTarget,proof:preparedTarget.prepareProof})};
     try {
       return source.coordinator.switchToD1({...reports,basis,
         handover:{...reports.handover,receiptRef:reports.handover.receiptRef+'#final-delta-sha256:'+finalProof}});
     } finally { inCommit=undefined; }
   }});
 if(returnWindow===undefined)return forward;
 const returnToBwh=createC1ReturnStage({source,target,pinned,publicKey,returnWindow,readReturnApproval,now});
 return (kind,basis)=>kind==='return'?returnToBwh(basis):forward(kind,basis);
}
