// Legacy entry point (cleanup batch 8, group C4 extraction).
//
// The implementation moved to
// `shared/edge-node/xray-stats-cli-usage-reader.mjs` (verbatim except the
// strict-json-scan relative import, which still points at the server
// path until group C3 moves it). This shim only forwards for the
// referencers that have not moved yet
// (scripts/lib/traffic-collector-runtime.mjs, scripts/lib/full-metering-local-source.mjs,
// scripts/traffic-full-metering-proof-readonly.mjs and
// scripts/vless-xray-stats-usage-proof.mjs import the server path,
// as do the server tests) and can be deleted once they import
// the shared module (or are retired).
// Do not add logic here.
export {
  createXrayStatsCliUsageSnapshotReader,
} from "../../../shared/edge-node/xray-stats-cli-usage-reader.mjs";
