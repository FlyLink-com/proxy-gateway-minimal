// Legacy entry point (cleanup batch 8, group C8 extraction).
//
// The implementation moved verbatim to
// `shared/edge-node/mihomo-connection-delta-usage-reader.mjs`. This shim only
// forwards for the referencers that have not moved yet
// (scripts/lib/traffic-collector-runtime.mjs and scripts/mihomo-connection-delta-usage-sidecar.mjs
// import the server path, as do the server tests) and can be deleted
// once they import the shared module (or are retired).
// Do not add logic here.
export {
  createFileMihomoConnectionDeltaStateStore,
  createInMemoryMihomoConnectionDeltaStateStore,
  createMihomoConnectionDeltaUsageReader,
} from "../../../shared/edge-node/mihomo-connection-delta-usage-reader.mjs";
