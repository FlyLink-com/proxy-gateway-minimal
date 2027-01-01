// Legacy entry point (cleanup batch 8, group A1 extraction).
//
// The implementation moved verbatim to
// `shared/domain/subscription/third-party-subscription-tier.mjs`; the
// control-plane Worker imports it from there directly. This shim only
// forwards for the remaining server-side importers and tests, and can
// be deleted once they import the shared module (or are retired).
// Do not add logic here.
export {
  THIRD_PARTY_OFFER_PLAN_MAP,
  THIRD_PARTY_PLAN_IDS,
  findUsageBindingForTenant,
  resolveThirdPartyPlanId,
  resolveThirdPartyPlanIdForTenant,
  resolveThirdPartyPlanIdFromBinding,
} from "../../../shared/domain/subscription/third-party-subscription-tier.mjs";
