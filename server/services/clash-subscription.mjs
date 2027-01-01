// Legacy entry point (cleanup batch 8, group A4 extraction).
//
// The implementation moved to
// `shared/domain/subscription/clash-subscription.mjs` (only the two
// shared import path prefixes were adjusted for the deeper location;
// rendering logic is unchanged and byte-compared); the control-plane
// Worker imports it from there directly. This shim only forwards for
// the remaining server-side importers and tests, and can be deleted
// once they import the shared module (or are retired).
// Do not add logic here.
export {
  generateClashProviderSubscription,
  generateClashProxyProvider,
  generateClashSubscription,
  generateMihomoProviderTemplate,
  generateMihomoRenderTemplate,
  subscriptionSummary,
} from "../../shared/domain/subscription/clash-subscription.mjs";
