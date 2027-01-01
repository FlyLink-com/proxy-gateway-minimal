// Legacy entry point (cleanup batch 8, group C3 extraction).
//
// The implementation moved verbatim to
// `shared/edge-node/strict-json-scan.mjs`. This shim only forwards
// for the referencers that have not moved yet
// (server/services/deployment/canonical-json.mjs,
// server/services/edge/full-metering-source-readers.mjs and
// server/services/platform/subscription-control-db.mjs import the
// server path, as do multiple scripts and the server tests) and can
// be deleted once they import the shared module (or are retired).
// Do not add logic here.
export {
  assertNoDuplicateObjectKeys,
} from "../../../shared/edge-node/strict-json-scan.mjs";
