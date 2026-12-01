// Internal read-only release check for the candidate (not a public endpoint).
import {
  COIN_COMMERCE_PRODUCTION_PUBLISHED_OFFERS,
  COIN_COMMERCE_PRODUCTION_FULFILLMENT_OFFER_VERSIONS,
} from "../../../../server/services/platform/coin-commerce-production-catalog.mjs";

const catalog=Object.freeze(COIN_COMMERCE_PRODUCTION_PUBLISHED_OFFERS.filter(offer =>
  offer.category==="data_pack" && offer.delivery.kind==="data_pack" &&
  COIN_COMMERCE_PRODUCTION_FULFILLMENT_OFFER_VERSIONS.some(f =>
    f.offerVersionRef===offer.offerVersionRef && f.category==="data_pack" && f.delivery.kind==="data_pack")));
const pins=new Set(catalog.map(offer=>offer.offerVersionRef));

export function isPackInPinnedProductionCatalog(offerVersionRef) {
  return typeof offerVersionRef==="string" && pins.has(offerVersionRef);
}

export async function inspectPackCheckoutPrerequisites(db) {
  if (!db || typeof db.prepare!=="function") throw new TypeError("D1 binding required");
  const row=await db.prepare(`SELECT
    (SELECT count(*) FROM platform_coin_commerce_offer_versions
      WHERE category='data_pack' AND status='published') AS database_packs,
    (SELECT count(*) FROM platform_coin_commerce_offer_versions
      WHERE category='data_pack' AND status='published'
        AND delivery_kind='data_pack'
        AND offer_version_ref IN (SELECT value FROM json_each(?))) AS matching_packs,
    (SELECT count(*) FROM platform_identity_bindings
      WHERE issuer_ref='portal' AND status='active') AS portal_bindings,
    (SELECT count(*) FROM platform_account_resource_authorities
      WHERE status='active') AS resource_grants,
    (SELECT count(*) FROM platform_commerce_authority_quote_bindings) AS quote_bindings
  `).bind(JSON.stringify([...pins])).first();
  if(!row || !Object.values(row).every(x=>Number.isSafeInteger(x)&&x>=0)) {
    throw new Error("checkout_preflight_unavailable");
  }
  const reasons=[];
  if(!row.matching_packs)reasons.push("no_published_fulfillable_data_pack");
  if(row.database_packs!==row.matching_packs)reasons.push("data_pack_catalog_drift");
  if(!row.portal_bindings)reasons.push("no_active_portal_binding");
  if(!row.resource_grants)reasons.push("no_active_resource_authority");
  if(!row.quote_bindings)reasons.push("no_quote_authority");
  // Positive counts are not an authorization. A separate same-account chain
  // check, source policy/version proof and an approved release are mandatory.
  return {blocked:reasons.length>0,reasons,counts:row};
}
