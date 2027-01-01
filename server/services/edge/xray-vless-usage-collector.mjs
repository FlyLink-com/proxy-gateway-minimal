// Legacy entry point (cleanup batch 8, group C6 extraction).
//
// The implementation moved verbatim to
// `shared/edge-node/xray-vless-usage-collector.mjs`. This shim only
// forwards for the referencers that have not moved yet
// (scripts/lib/traffic-collector-runtime.mjs and scripts/vless-xray-stats-usage-proof.mjs
// import the server path, as do the server tests) and can be
// deleted once they import the shared module (or are retired).
// Do not add logic here.
export {
  createXrayVlessUsageCollector,
} from "../../../shared/edge-node/xray-vless-usage-collector.mjs";
