import {confirmCheckoutFromPortalSession} from "./checkout-portal-isolated.mjs";
import {isPackInPinnedProductionCatalog} from "./checkout-pack-release-gate.mjs";

// Uses the isolated entry only. The candidate has no public route or live policy
// injection. An omitted or non-affirmative account policy cannot allow purchase.
export function confirmPackAgainstPinnedBwhCatalog({request,env,epoch,receiptCodec,accountPolicy}) {
  return confirmCheckoutFromPortalSession({
    request,env,epoch,receiptCodec,l1Policy:async context=>
      isPackInPinnedProductionCatalog(context.offerVersionRef) &&
      typeof accountPolicy==="function" && await accountPolicy(context)===true,
  });
}
