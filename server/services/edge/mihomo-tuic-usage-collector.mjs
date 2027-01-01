// Legacy entry point (cleanup batch 8, group C7 extraction).
//
// The implementation moved verbatim to
// `shared/edge-node/mihomo-tuic-usage-collector.mjs`. This shim only
// forwards for the referencers that have not moved yet
// (scripts/lib/traffic-collector-runtime.mjs, scripts/mihomo-connection-delta-usage-sidecar.mjs
// and scripts/tuic-per-credential-usage-proof.mjs import the server
// path, as do the server tests) and can be deleted once they import
// the shared module (or are retired).
// Do not add logic here.
export {
  createMihomoTuicUsageCollector,
} from "../../../shared/edge-node/mihomo-tuic-usage-collector.mjs";
