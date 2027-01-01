// Legacy entry point (cleanup batch 8, group A3 extraction).
//
// The implementation moved verbatim to
// `shared/domain/subscription/node-registry.mjs`; the control-plane
// Worker imports it from there directly. This shim only forwards for
// the remaining server-side importers and tests, and can be deleted
// once they import the shared module (or are retired).
// Do not add logic here.
export {
  createNodeRegistry,
  normalizeNode,
} from "../../../shared/domain/subscription/node-registry.mjs";
