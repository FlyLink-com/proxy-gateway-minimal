// Legacy entry point (cleanup batch 8, group C1 extraction).
//
// The implementation moved verbatim to
// `shared/edge-node/usage-collector-failure.mjs`. This shim only
// forwards for the server-side collectors that have not moved yet
// (they import it as ./usage-collector-failure.mjs) and can be
// deleted once they import the shared module (or are retired).
// Do not add logic here.
export {
  safeUsageCollectorFailure,
} from "../../../shared/edge-node/usage-collector-failure.mjs";
