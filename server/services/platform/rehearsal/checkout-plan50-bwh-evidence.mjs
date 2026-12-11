// Fixture-only evidence reader. Opens both stores read-only, never runs fulfillment.
import Database from "better-sqlite3";
import {createHash} from "node:crypto";
import {deriveCommerceOperationRefs} from "../../../../shared/domain/commerce/coin-commerce-domain.mjs";
import {PLAN50_ID} from "../../../../workers/control-plane/src/commerce/checkout-plan50-scope.mjs";

const iso=value=>typeof value==="string"&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
export function readBwhEvidence({controlPath,runtimePath,input,baseline}) {
  const {commandRef,orderRef,accountId,entitlementId}=input;
  const {acct,eid,tenant,artifact,req,tenantRef,artifactRef,validFrom,validUntil}=baseline;
  if(!/^[a-z][a-z0-9_]{2,95}$/.test(orderRef)||accountId!==acct||entitlementId!==eid||
      deriveCommerceOperationRefs(orderRef).commandRef!==commandRef)throw new Error("evidence_scope_denied");
  const effectRef="effect_coin_commerce_"+createHash("sha256").update(
    "GCCWEBOS:COIN_COMMERCE_SUBSCRIPTION_FULFILLMENT:v1\0"+commandRef).digest("hex");
  let c,r;
  try{
    c=new Database(controlPath,{readonly:true,fileMustExist:true});
    r=new Database(runtimePath,{readonly:true,fileMustExist:true});
    return c.transaction(()=>r.transaction(()=>{
      const state=c.prepare(`SELECT e.valid_from,e.valid_until,p.valid_until AS request_until,
        p.expires_at AS request_expiry FROM platform_entitlements e
        JOIN platform_portal_access_requests p ON p.entitlement_ref=e.id AND p.portal_user_ref=e.account_id
        WHERE e.id=? AND e.account_id=? AND e.plan=? AND e.status='active' AND e.traffic_limit_bytes=?
          AND p.id=? AND p.status IN ('delivered','issued') AND p.tenant_id=? AND p.artifact_id=?`)
        .get(eid,acct,PLAN50_ID,50*1024**3,req,tenant,artifact);
      const live=r.prepare(`SELECT t.expires_at FROM subscription_tenants t
        JOIN subscription_artifacts a ON a.tenant_id=t.id AND a.status='active'
        WHERE t.id=? AND t.status='active' AND a.id=?`).get(tenant,artifact);
      const audit=c.prepare(`SELECT entity_type,entity_ref,action,actor_ref,metadata_json
        FROM platform_audit_events WHERE id=?`).get(effectRef);
      if(!state||state.valid_from!==validFrom||state.valid_until!==state.request_until||
         state.valid_until!==state.request_expiry||!iso(state.valid_until)||!iso(live?.expires_at))
        return {status:"unknown"};
      if(!audit)return state.valid_until===validUntil&&live.expires_at===validUntil
        ? {status:"no_recorded_effect"}:{status:"unknown"};
      const m=JSON.parse(audit.metadata_json);
      const expected={version:1,commandRef,orderRef,accountId,entitlementRef:eid,
        requestRef:req,issuedLinkRef:"link1",tenantRef,artifactRef,offerVersionRef:PLAN50_ID,
        portalPlan:"monthly",durationDays:30,monthlyTrafficGb:50,trafficLimitBytes:50*1024**3,
        validFrom,previousValidUntil:validUntil,
        targetValidUntil:new Date(Date.parse(validUntil)+30*86400_000).toISOString()};
      if(audit.entity_type!=="coin_commerce_subscription_fulfillment"||audit.entity_ref!==eid||
        audit.action!=="subscription_fulfillment_applied"||audit.actor_ref!=="coin_commerce_fulfillment"||
        !m||Object.keys(m).length!==Object.keys(expected).length||
        Object.entries(expected).some(([k,v])=>m[k]!==v)||state.valid_until!==expected.targetValidUntil)
        return {status:"unknown"};
      if(live.expires_at===expected.targetValidUntil)return {status:"confirmed_effect",effectRef};
      if(live.expires_at===validUntil)return {status:"partial_effect",effectRef};
      return {status:"unknown"};
    })())();
  }catch{return {status:"unknown"};}
  finally{r?.close();c?.close();}
}
