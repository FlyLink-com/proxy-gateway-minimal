// Legacy entry point (cleanup batch 8, group C2 extraction).
//
// The implementation moved verbatim to
// `shared/edge-node/xray-recovery-counter-parser.mjs`. This shim only
// forwards for the referencers that have not moved yet
// (xray-stats-cli-usage-reader imports it as
// ./xray-recovery-counter-parser.mjs, and
// scripts/traffic-vless-recovery.mjs imports the server path) and can
// be deleted once they import the shared module (or are retired).
// Do not add logic here.
export {
  parseStrictXrayUserCounters,
  parseXrayStatsCliProtobufUserCounters,
} from "../../../shared/edge-node/xray-recovery-counter-parser.mjs";
