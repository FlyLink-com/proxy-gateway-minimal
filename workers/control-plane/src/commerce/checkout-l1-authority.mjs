// Ordinary data pack candidate against the L1 relationships, not a grant issuer.
import {createHash} from "node:crypto";
const now="strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const columns=["b.authority_ref","b.authority_version","b.resource_request_id","b.entitlement_id",
  "b.issued_link_id","e.plan","e.valid_from","e.valid_until","p.tenant_id","p.artifact_id","l.tenant_ref","l.artifact_ref"];
const relation=`
  FROM platform_commerce_authority_quote_bindings b
  JOIN platform_coin_commerce_quotes q ON q.quote_ref=b.quote_ref AND q.account_id=b.account_id
  JOIN platform_accounts a ON a.id=b.account_id AND a.status='active'
  JOIN platform_account_resource_authorities r
    ON r.authority_ref=b.authority_ref AND r.account_id=b.account_id
    AND r.version=b.authority_version AND r.status='active'
    AND r.resource_request_id=b.resource_request_id
    AND r.entitlement_id=b.entitlement_id AND r.issued_link_id=b.issued_link_id
  JOIN platform_entitlements e ON e.id=b.entitlement_id AND e.account_id=b.account_id AND e.status='active'
  JOIN platform_issuance_requests i ON i.id=b.resource_request_id AND i.account_id=b.account_id
    AND i.entitlement_id=e.id AND i.status='issued'
  JOIN platform_issued_subscription_links l ON l.id=b.issued_link_id AND l.request_id=i.id AND l.status='active'
  JOIN platform_portal_access_requests p ON p.id=i.id AND p.portal_user_ref=b.account_id
    AND p.entitlement_ref=e.id AND p.status IN ('delivered','issued')
    AND p.valid_until=e.valid_until AND p.expires_at=e.valid_until
  WHERE b.quote_ref=? AND b.account_id=? AND q.offer_version_ref=?
    AND e.valid_from<=${now} AND e.valid_until>${now}
    AND (SELECT count(*) FROM platform_account_resource_authorities rr
      WHERE rr.account_id=b.account_id AND rr.status='active')=1
    AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_plan_switch_quotes p2 WHERE p2.quote_ref=b.quote_ref)`;
const vector=`json_array(${columns.join(",")})`;
const opaque=(prefix,raw)=>typeof raw==="string"&&raw.length>0&&raw.length<256
  ?prefix+"ref_"+createHash("sha256").update(raw).digest("hex").slice(0,16):null;
const iso=x=>typeof x==="string" && Number.isFinite(Date.parse(x)) && new Date(x).toISOString()===x;
function denied(){return Object.assign(new Error("purchase_eligibility_denied"),{code:"purchase_eligibility_denied"});}

export async function readL1QuoteAuthority(db,{quoteRef,accountId,offerVersionRef,policy}) {
  if (typeof policy!=="function") throw denied();
  const args=[quoteRef,accountId,offerVersionRef];
  const row=await db.prepare(`SELECT ${vector} AS observation ${relation}`).bind(...args).first();
  if(!row)throw denied();
  const [,version,,, ,plan,from,until,tenant,artifact,tenantRef,artifactRef]=JSON.parse(row.observation);
  if (!Number.isSafeInteger(version)||version<1||!iso(from)||!iso(until)||from>=until ||
      !tenantRef||!artifactRef||opaque("tenant",tenant)!==tenantRef||opaque("artifact",artifact)!==artifactRef)throw denied();
  // This separate policy covers offer/audience qualification; the resource
  // chain alone is necessary but not sufficient to approve a purchase.
  if (await policy({accountId,offerVersionRef,entitlementPlan:plan})!==true)throw denied();
  return {sql:`EXISTS(SELECT 1 ${relation} AND ${vector}=?)`,args:[...args,row.observation]};
}
