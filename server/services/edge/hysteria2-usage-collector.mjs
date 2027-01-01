// Legacy entry point (cleanup batch 8, group C5 extraction).
//
// The implementation moved verbatim to
// `shared/edge-node/hysteria2-usage-collector.mjs`. This shim only
// forwards for the referencers that have not moved yet
// (scripts/lib/traffic-collector-runtime.mjs and scripts/lib/data-pack-physical-scenario.mjs
// import the server path, as do the server tests) and can be
// deleted once they import the shared module (or are retired).
// Do not add logic here.
export {
  createHysteria2UsageCollector,
} from "../../../shared/edge-node/hysteria2-usage-collector.mjs";
