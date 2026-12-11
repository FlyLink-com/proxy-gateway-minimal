import {COIN_COMMERCE_PRODUCTION_PUBLISHED_OFFERS}
  from "../../../../server/services/platform/coin-commerce-production-catalog.mjs";
import {PLAN50_ID, readPlan50RenewalGuard, selectPlan50Offer}
  from "../../../../shared/domain/commerce/checkout-plan50-scope.mjs";
export {PLAN50_ID, readPlan50RenewalGuard};
export const PLAN50=selectPlan50Offer(COIN_COMMERCE_PRODUCTION_PUBLISHED_OFFERS);
