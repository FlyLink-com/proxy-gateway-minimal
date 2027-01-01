import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { readRecoveryJson, recoveryAbsolutePath, recoveryDigest, recoveryReject, assertRecoveryDirectory, writeRecoveryJson } from "./traffic-recovery-protected-files.mjs";
import { admitTrafficVlessBaseline, inspectTrafficVlessBaseline } from "./traffic-vless-recovery-baseline.mjs";

// The request/envelope validators below were relocated verbatim from
// scripts/traffic-vless-recovery.mjs when that CLI entry was removed
// (cleanup batch 10-4). The scope loader is their only remaining
// consumer; the prepare/apply/verify CLI itself is retired.
const CHANNELS = ["channel-vultr-a-vless-reality-tcp", "channel-sgp-a-vless-reality-tcp"];
function exactKeys(object, keys) {
  if (!object || typeof object !== "object" || Array.isArray(object) || Object.keys(object).some((key) => !keys.includes(key))) recoveryReject();
}
export function validateRecoveryChannels(channelRefs) {
  if (!Array.isArray(channelRefs) || !channelRefs.length || channelRefs.length > 2
    || new Set(channelRefs).size !== channelRefs.length || channelRefs.some((ref) => !CHANNELS.includes(ref))) recoveryReject();
  return [...channelRefs].sort();
}
function pinSource(source) {
  exactKeys(source, ["channelRef", "xrayBinary", "binarySha256", "statsServer"]);
  validateRecoveryChannels([source.channelRef]);
  recoveryAbsolutePath(source.xrayBinary);
  if (!/^[a-f0-9]{64}$/.test(source.binarySha256)) recoveryReject();
  if (typeof source.statsServer !== "string" || !/^(127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}$/.test(source.statsServer)) recoveryReject();
  if (Number(source.statsServer.slice(source.statsServer.lastIndexOf(":") + 1)) > 65535) recoveryReject();
  let path = source.xrayBinary;
  for (;;) {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || (path === source.xrayBinary ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) recoveryReject();
    if (process.platform !== "win32" && ((stat.uid !== 0 && stat.uid !== process.getuid()) || ((stat.mode & 0o022) && !(stat.mode & 0o1000)))) recoveryReject();
    const parent = dirname(path);
    if (parent === path) break;
    path = parent;
  }
  const before = lstatSync(source.xrayBinary);
  if (recoveryDigest(readFileSync(source.xrayBinary)) !== source.binarySha256) recoveryReject();
  const after = lstatSync(source.xrayBinary);
  if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.size !== after.size) recoveryReject();
}
function validateRequestVersion(request) {
  exactKeys(request, ["schemaVersion", "dbPath", "channelRefs", "sources", "validForSeconds",
    ...([2, 3].includes(request?.schemaVersion) ? ["retentionPolicy"] : []), ...(request?.schemaVersion === 3 ? ["initializationPolicy"] : [])]);
  if (![1, 2, 3].includes(request.schemaVersion)) recoveryReject();
  if ([2, 3].includes(request.schemaVersion) && request.retentionPolicy !== "preserve-ineligible") recoveryReject();
  if (request.schemaVersion === 3 && request.initializationPolicy !== "verified-legacy-fresh-cursors") recoveryReject();
}
export function validateVlessRecoveryRequest(request) {
  validateRequestVersion(request);
  recoveryAbsolutePath(request.dbPath);
  const channels = validateRecoveryChannels(request.channelRefs);
  if (!Array.isArray(request.sources) || request.sources.length !== channels.length
    || JSON.stringify(request.sources.map((s) => s.channelRef).sort()) !== JSON.stringify(channels)
    || new Set(request.sources.map((s) => s.statsServer)).size !== channels.length) recoveryReject();
  if (!Number.isInteger(request.validForSeconds) || request.validForSeconds < 1 || request.validForSeconds > 300) recoveryReject();
  request.sources.forEach(pinSource);
  return request;
}
export function readBaselineEnvelope(planFile, expectedSha256) {
  if (!/^[a-f0-9]{64}$/.test(expectedSha256)) recoveryReject();
  const read = readRecoveryJson(planFile);
  if (read.sha256 !== expectedSha256) recoveryReject();
  const envelope = read.value;
  exactKeys(envelope, ["schemaVersion", "type", "request", "requestSha256", "privatePlan"]);
  validateRequestVersion(envelope.request);
  if (envelope.schemaVersion !== envelope.request.schemaVersion || envelope.privatePlan?.version !== envelope.schemaVersion
    || envelope.privatePlan.retentionPolicy !== envelope.request.retentionPolicy
    || envelope.privatePlan.initializationPolicy !== envelope.request.initializationPolicy
    || envelope.type !== "traffic_vless_baseline_plan" || !/^[a-f0-9]{64}$/.test(envelope.privatePlan?.planDigest)) recoveryReject();
  recoveryAbsolutePath(envelope.request?.dbPath);
  if (JSON.stringify(validateRecoveryChannels(envelope.request.channelRefs)) !== JSON.stringify(validateRecoveryChannels(envelope.privatePlan.channelRefs))) recoveryReject();
  return envelope;
}
export function readAppliedBaselineReceipt(planFile, planFileSha256, planDigest) {
  const receipt = readRecoveryJson(`${planFile}.receipt.json`).value;
  if (receipt.type !== "traffic_vless_baseline_receipt" || receipt.status !== "baseline_verified"
    || receipt.planFileSha256 !== planFileSha256 || receipt.planDigest !== planDigest) recoveryReject();
  return receipt;
}

function keys(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !allowed.includes(key))) recoveryReject();
}
const refs = (value) => Array.isArray(value) ? value : typeof value === "string" ? value.split(",").map((ref) => ref.trim()).filter(Boolean) : [];
export function loadTrafficVlessRecoveryScope({ path, env, nowFn = () => new Date(), batch }) {
  const packet = readRecoveryJson(path);
  const config = packet.value;
  keys(config, ["schemaVersion", "collectionScope", "planFile", "planFileSha256", "validUntil", "statusFile"]);
  keys(config.collectionScope, ["channelRefs", "protocol", "lifecycleMode"]);
  if (config.schemaVersion !== 1 || config.collectionScope.protocol !== "vless" || config.collectionScope.lifecycleMode !== "record-only") recoveryReject();
  const channelRefs = validateRecoveryChannels(config.collectionScope.channelRefs);
  const envelope = readBaselineEnvelope(config.planFile, config.planFileSha256);
  const request = validateVlessRecoveryRequest(envelope.request);
  if (JSON.stringify(channelRefs) !== JSON.stringify(validateRecoveryChannels(request.channelRefs))) recoveryReject();
  if (recoveryAbsolutePath(env.SUBSCRIPTION_CONTROL_DB_PATH) !== request.dbPath) recoveryReject();
  const now = nowFn().getTime();
  const preparedAt = Date.parse(envelope.privatePlan.preparedAt);
  const until = Date.parse(config.validUntil);
  if (!Number.isFinite(now) || !Number.isFinite(preparedAt) || !Number.isFinite(until)
    || now < preparedAt || now >= until || until > preparedAt + 24 * 3600 * 1000) recoveryReject();
  readAppliedBaselineReceipt(config.planFile, config.planFileSha256, envelope.privatePlan.planDigest);
  const configured = env.EDGE_XRAY_USAGE_SOURCES_JSON || env.EDGE_XRAY_STATS_SOURCES_JSON;
  const sources = configured ? JSON.parse(configured) : [{
    xrayBinary: env.EDGE_XRAY_BINARY,
    statsServer: env.EDGE_XRAY_STATS_SERVER || env.EDGE_XRAY_STATS_API_SERVER,
    channelRefs: refs(env.EDGE_XRAY_USAGE_CHANNEL_REFS || env.EDGE_XRAY_STATS_CHANNEL_REFS)
  }];
  if (!Array.isArray(sources)) recoveryReject();
  for (const expected of request.sources) {
    const matches = sources.filter((source) => source && refs(source.channelRefs ?? source.channelRef).includes(expected.channelRef));
    if (matches.length !== 1) recoveryReject();
    const source = matches[0];
    if (refs(source.channelRefs ?? source.channelRef).length !== 1
      || (source.statsServer || source.server) !== expected.statsServer
      || (source.xrayBinary || env.EDGE_XRAY_BINARY) !== expected.xrayBinary) recoveryReject();
  }
  const admission = admitTrafficVlessBaseline({ dbPath: request.dbPath, plan: envelope.privatePlan, expectedPlanDigest: envelope.privatePlan.planDigest, nowFn });
  if (!admission.ok) recoveryReject();
  const retainedObservationKeys = [];
  if (batch !== undefined) {
    // A disappearing whole user is not idle evidence. Validate the complete
    // private binding/counter set again after all reads, before any recording.
    if (!Array.isArray(batch) || batch.length !== channelRefs.length) recoveryReject();
    const inventory = inspectTrafficVlessBaseline({ dbPath: request.dbPath, channelRefs, retentionPolicy: request.retentionPolicy,
      initializationPolicy: request.initializationPolicy, nowFn });
    if (!inventory.ok) recoveryReject();
    for (const field of ["bindingDigest", "databaseIdentityDigest", "schemaDigest", ...([2, 3].includes(request.schemaVersion) ? ["retentionDigest"] : []),
      ...(request.schemaVersion === 3 ? ["opaqueHistoryDigest"] : [])]) {
      if (inventory.privateInventory[field] !== envelope.privatePlan[field]) recoveryReject();
    }
    const key = (entry) => `${entry.sourceRef}\0${entry.channelRef}\0${entry.edgeCredentialRef}`;
    const expected = new Map(inventory.privateInventory.entries.map((entry) => [key(entry), entry.cursor]));
    const retained = new Set((inventory.privateInventory.retainedBindings || []).map(key));
    const seen = new Set();
    let eligibleSeen = 0;
    const seenChannels = new Set();
    for (const entry of batch) {
      if (!channelRefs.includes(entry.channelRef) || seenChannels.has(entry.channelRef)
        || entry.collected?.accountingMode !== "cumulative" || !Array.isArray(entry.collected?.observations)) recoveryReject();
      seenChannels.add(entry.channelRef);
      for (const observation of entry.collected.observations) {
        const id = key(observation);
        const cursor = expected.get(id);
        if ((!cursor && !retained.has(id)) || seen.has(id) || observation.channelRef !== entry.channelRef
          || !Number.isSafeInteger(observation.uploadBytes) || !Number.isSafeInteger(observation.downloadBytes)
          || !Number.isSafeInteger(observation.uploadBytes + observation.downloadBytes)
          || observation.uploadBytes < 0 || observation.downloadBytes < 0
          || (cursor && (observation.uploadBytes < cursor.uploadBytes || observation.downloadBytes < cursor.downloadBytes
            || Date.parse(observation.observedAt) < Date.parse(cursor.observedAt)))
          || !Number.isFinite(Date.parse(observation.observedAt))
          || Date.parse(observation.observedAt) > nowFn().getTime()) recoveryReject();
        seen.add(id);
        if (cursor) eligibleSeen++;
        else retainedObservationKeys.push(id);
      }
    }
    if (eligibleSeen !== expected.size) recoveryReject();
  }
  const statusFile = recoveryAbsolutePath(config.statusFile);
  if (basename(statusFile) !== "vless-recovery-status.json" || statusFile === env.EDGE_USAGE_COLLECTOR_STATUS_PATH) recoveryReject();
  assertRecoveryDirectory(dirname(statusFile));
  try { if (readRecoveryJson(statusFile).value.type !== "traffic_vless_recovery_status") recoveryReject(); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  return { collectionScope: Object.freeze({ channelRefs: Object.freeze(channelRefs), protocol: "vless", lifecycleMode: "record-only" }),
    ...([2, 3].includes(request.schemaVersion) ? { retentionPolicy: request.retentionPolicy,
      retainedBindingCount: envelope.privatePlan.retainedBindings.length, retainedObservationKeys: Object.freeze(retainedObservationKeys) } : {}),
    ...(request.schemaVersion === 3 ? { initializationPolicy: request.initializationPolicy,
      retainedHistoryCount: envelope.privatePlan.opaqueHistory.length } : {}),
    statusFile, baselinePlanDigest: envelope.privatePlan.planDigest, packetSha256: packet.sha256 };
}
export function writeTrafficVlessRecoveryStatus(path, value) {
  return writeRecoveryJson(path, value, { replace: true });
}
