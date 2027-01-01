// Legacy entry point (cleanup batch 8, group C9 extraction).
//
// The implementation moved verbatim to
// `shared/edge-node/metering-worker-client.mjs`. This shim only
// forwards for the referencers that have not moved yet
// (scripts/lib/traffic-collector-runtime.mjs imports the server path,
// as do the server tests)
// and can be deleted once they import the shared module (or are
// retired).
// Do not add logic here.
export {
  createMeteringWorkerRecorder,
  meteringWorkerRecorderFromEnv,
} from "../../../shared/edge-node/metering-worker-client.mjs";
