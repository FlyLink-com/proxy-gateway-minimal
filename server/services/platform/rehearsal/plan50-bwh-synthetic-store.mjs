import {openPlan50ReceiverFence} from "./plan50-bwh-receiver-fence.mjs";
import {readBwhEvidence} from "./checkout-plan50-bwh-evidence.mjs";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {isDeepStrictEqual} from "node:util";
import {createSqliteSubscriptionControlStore} from "../subscription-control-db.mjs";
import {createCoinCommerceProductionSubscriptionFulfillment} from "../coin-commerce-production-subscription-fulfillment.mjs";
import {deriveCommerceOperationRefs} from "../../../../shared/domain/commerce/coin-commerce-domain.mjs";
import {createSubscriptionCore} from "../../subscriptions/core.mjs";
import {createSqliteSubscriptionStore} from "../../subscriptions/repository.mjs";
import {COIN_COMMERCE_PRODUCTION_PUBLISHED_OFFERS} from "../../../../shared/domain/commerce/coin-commerce-production-catalog.mjs";
import {PLAN50_ID, selectPlan50Offer} from "../../../../shared/domain/commerce/checkout-plan50-scope.mjs";

const PLAN50=selectPlan50Offer(COIN_COMMERCE_PRODUCTION_PUBLISHED_OFFERS);

const acct="acct", eid="e1", req="r1", tenant="tenant_fixture", artifact="artifact_fixture";
const safe=(prefix,value)=>prefix+"ref_"+createHash("sha256").update(value).digest("hex").slice(0,16);
export function openSyntheticPlan50Bwh({directory,initialize,validFrom,validUntil,now,failInitialRuntime=false,receiverEpoch}) {
  const controlPath=join(directory,"control.sqlite"), runtimePath=join(directory,"runtime.sqlite");
  const receiverPath=join(directory,"receiver.sqlite");
  let receiver=receiverEpoch===undefined?null:openPlan50ReceiverFence({path:receiverPath,initializeEpoch:initialize?receiverEpoch:undefined});
  let control, runtime, core, handler;
  let failRuntimeOnce=failInitialRuntime;
  const open=()=>{
    control=createSqliteSubscriptionControlStore({dbPath:controlPath});
    runtime=createSqliteSubscriptionStore({dbPath:runtimePath});
    core=createSubscriptionCore({store:runtime,nowFn:()=>new Date(now??Date.now()),
      proxyConfig:{servers:[{id:"node_test",name:"test-local",region:"test",host:"203.0.113.10",
        port:18388,method:"aes-256-gcm",password:"synthetic-not-a-secret"}],pingHosts:[],nginx:{}},
      publicSubscriptionBaseUrl:"https://gateway.example.test",
      idFactory:()=>tenant,artifactIdFactory:()=>artifact,artifactSecretFactory:()=>"synthetic_fixture_material"});
    handler=createCoinCommerceProductionSubscriptionFulfillment({
      controlStore:control,runtimeCore:{...core,renewTenant(...args){
        if(failRuntimeOnce){failRuntimeOnce=false;throw new Error("fixture_runtime_unavailable");}
        return core.renewTenant(...args);
      }},accountActivationReader:id=>id===acct,
      nowFn:()=>new Date(now??Date.now())
    }).fulfillmentHandler;
  };
  open();
  if(initialize){
  control.createAccount({id:acct,ownerRef:"owner_fixture",status:"active",createdAt:validFrom,updatedAt:validFrom});
  control.createEntitlement({id:eid,accountId:acct,plan:PLAN50_ID,status:"active",validFrom,validUntil,
    maxArtifacts:1,maxDevices:2,trafficLimitBytes:50*1024**3,createdAt:validFrom,updatedAt:validFrom});
  control.createIssuanceRequest({id:req,accountId:acct,entitlementId:eid,approvalRef:"approval_fixture",
    status:"issued",quantity:1,nodeId:"node_test",purpose:"portal_access_request",
    requestedByRef:"issuer_fixture",createdAt:validFrom,updatedAt:validFrom});
  control.linkIssuedSubscription({id:"link1",requestId:req,tenantRef:safe("tenant",tenant),
    artifactRef:safe("artifact",artifact),status:"active",createdAt:validFrom,updatedAt:validFrom});
  core.createTenant({displayName:"Synthetic renewal",nodeId:"test-local",expiresAt:validUntil,note:""});
  core.createSubscriptionArtifact(tenant);
  control.upsertPortalAccessRequest({id:req,portalUserRef:acct,plan:"monthly",clientTarget:"clash",durationDays:30,
    quantity:1,status:"delivered",nextAction:"user_can_use_access",noteProvided:false,priorTrialState:"not_applicable",
    submittedAt:validFrom,updatedAt:validFrom,expiresAt:validUntil,validUntil,entitlementRef:eid,
    accessGrantRef:"grant_fixture",tenantId:tenant,artifactId:artifact,edgeChannelRef:"channel-test",
    edgeCredentialRef:"edgecred_fixture",edgeMaterialDigest:"sha256:synthetic"});
  }
  const evidence=input=>readBwhEvidence({controlPath,runtimePath,input,
    baseline:{acct,eid,tenant,artifact,req,tenantRef:safe("tenant",tenant),artifactRef:safe("artifact",artifact),validFrom,validUntil}});
  return {
    validUntil,
    evidence,
    close(){receiver?.close();control.close();runtime.close();},
    failRuntimeOnce(){failRuntimeOnce=true;},
    reopen(){control.close();runtime.close();open();if(receiver){receiver.close();receiver=openPlan50ReceiverFence({path:receiverPath});}},
    drain(action,epoch,handoffId){
      if(!receiver)throw new Error("receiver_gate_not_configured");
      if(action==="begin")return receiver.beginDrain(epoch,handoffId);
      if(action==="finish")return receiver.finishDrain(epoch,handoffId);
      if(action==="state")return receiver.state();
      throw new Error("receiver_gate_invalid_action");
    },
    state(){return {entitlement:control.getEntitlement(eid).validUntil,runtime:core.getTenant(tenant).expiresAt};},
    async execute(input,isCurrent,requestFence) {
      if(input.accountId!==acct||input.offerVersionRef!==PLAN50_ID||
        !isDeepStrictEqual(input.delivery,PLAN50.delivery)||
        deriveCommerceOperationRefs(input.orderRef).commandRef!==input.commandRef)
        throw new Error("bwh_command_mismatch");
      if(!await isCurrent())throw new Error("bwh_lease_not_current");
      const apply=()=>{
        const ent=control.resolveAccountServiceEntitlement({accountId:acct,now:now??new Date().toISOString()});
        if(ent?.id!==eid||ent.plan!==PLAN50_ID)throw new Error("bwh_not_same_plan");
        if(requestFence){
          if(requestFence.entitlementId!==eid||requestFence.validUntil!==validUntil)throw new Error("bwh_order_resource_drift");
          if(ent.validUntil!==requestFence.validUntil){
            const proof=evidence({orderRef:input.orderRef,commandRef:input.commandRef,accountId:acct,entitlementId:eid});
            if(!["confirmed_effect","partial_effect"].includes(proof.status))throw new Error("bwh_order_resource_drift");
          }
        }
        return handler.execute(input);
      };
      const result=receiver?receiver.run({...requestFence,commandRef:input.commandRef},apply):apply();
      return {...result,commandRef:input.commandRef,orderRef:input.orderRef,accountId:input.accountId};
    },
  };
}

export function syntheticBwhRenewal(t,seed){
  const directory=mkdtempSync(join(tmpdir(),"plan50-bwh-"));
  let db;
  t.after(()=>{db?.close();rmSync(directory,{recursive:true,force:true});});
  db=openSyntheticPlan50Bwh({directory,initialize:true,...seed});
  return db;
}
