// Traffic collector runtime: the collector-only slice of the retired
// server/state.mjs composition root, extracted verbatim in cleanup
// batch 10-4b so scripts/traffic-usage-collect-once.mjs keeps its exact
// construction behavior without the full legacy runtime.
//
// Scope: env/proxy-config resolution, subscription + control stores,
// subscription core, edge credential issuer / lifecycle (when enabled),
// portal access requests (as the quota lifecycle gate's order service),
// traffic accounting, edge usage collectors/accounting, and the two
// file status stores. Commerce, portal auth, admin, HTTP and proxy
// composition are intentionally NOT part of this module; the factory
// returns only { platform, close } with the collector surface.

import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve, join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProxyConfig } from "../../server/services/config.mjs";
import { createSqliteSubscriptionStore } from "../../server/services/subscriptions/repository.mjs";
import { createSubscriptionCore } from "../../server/services/subscriptions/core.mjs";
import { parseAgentAuthorityMode, wireLegacyAgentFence } from "../../server/services/platform/c1-agent-startup.mjs";
import { createSqliteSubscriptionControlStore } from "../../server/services/platform/subscription-control-db.mjs";
import { createD1ReadClientFromEnv } from "../../server/services/platform/d1-read-client.mjs";
import { createPortalAccessRequestService } from "../../server/services/platform/portal-access-requests.mjs";
import { createHysteria2UsageCollector } from "../../server/services/edge/hysteria2-usage-collector.mjs";
import { createMihomoTuicUsageCollector } from "../../server/services/edge/mihomo-tuic-usage-collector.mjs";
import { createMihomoExternalControllerUsageSnapshotReader } from "../../server/services/edge/mihomo-external-controller-usage-reader.mjs";
import {
  createInMemoryMihomoConnectionDeltaStateStore,
  createMihomoConnectionDeltaUsageReader
} from "../../server/services/edge/mihomo-connection-delta-usage-reader.mjs";
import { createXrayVlessUsageCollector } from "../../server/services/edge/xray-vless-usage-collector.mjs";
import { createXrayStatsCliUsageSnapshotReader } from "../../server/services/edge/xray-stats-cli-usage-reader.mjs";
import { createRuntimeUsageAccountingService, normalizeTrafficUsageCollectionScope } from "../../server/services/platform/runtime-usage-accounting.mjs";
import { createTrafficAccountingService } from "../../server/services/platform/traffic-accounting.mjs";
import { meteringWorkerRecorderFromEnv } from "../../server/services/platform/metering-worker-client.mjs";
import { createFileTrafficCollectorStatusStore } from "../../server/services/platform/traffic-collector-admin-projection.mjs";
import { createJapanTuicRepairObservationStore } from "../../server/services/platform/japan-tuic-repair-observation.mjs";
import { createOrderUsageQuotaLifecycleGate } from "../../server/services/platform/order-usage-quota-lifecycle-gate.mjs";
import { createFileBackedEdgeCredentialMaterialStore } from "../../shared/edge-node/credential-material-store.mjs";
import {
  createOrderEdgeCredentialIssuer,
  edgeCredentialRefForOrderChannel
} from "../../server/services/edge/order-credential-issuer.mjs";
import {
  createOrderCredentialLifecycleFanoutService,
  createOrderCredentialLifecycleService
} from "../../server/services/edge/order-credential-lifecycle.mjs";
import { createMihomoTuicHostRuntimeAdapter } from "../../shared/edge-node/mihomo-tuic-host-runtime-adapter.mjs";
import { createSingBoxSsHostRuntimeAdapter } from "../../server/services/edge/sing-box-ss-runtime-adapter.mjs";
import { createXrayVlessRealityHostRuntimeAdapter } from "../../shared/edge-node/xray-vless-reality-runtime-adapter.mjs";
import { createHysteria2HostRuntimeAdapter } from "../../shared/edge-node/hysteria2-runtime-adapter.mjs";
import { createDataPlaneHandoffRuntimeAdapter } from "../../server/services/edge/data-plane-handoff-runtime-adapter.mjs";
import { createDataPlaneDesiredStateNotifier } from "../../server/services/edge/data-plane-desired-state-notifier.mjs";

function rootPathFrom(rootDir) {
  if (rootDir instanceof URL) {
    return resolve(fileURLToPath(rootDir));
  }
  return resolve(rootDir);
}

function parseCsv(value, fallback) {
  const items = String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : fallback;
}

function mergeCsvValues(...values) {
  const merged = [];
  const seen = new Set();
  for (const value of values) {
    for (const item of parseCsv(value, [])) {
      if (!seen.has(item)) {
        seen.add(item);
        merged.push(item);
      }
    }
  }
  return merged;
}

function envFlag(value, fallback = false) {
  const normalized = String(value || "").trim().toLowerCase();
  if (!normalized) return fallback;
  return ["1", "true", "yes", "on"].includes(String(value || "").trim().toLowerCase());
}

function optionalEnvText(value) {
  return String(value || "").trim();
}

function firstOptionalEnvText(...values) {
  for (const value of values) {
    const text = optionalEnvText(value);
    if (text) {
      return text;
    }
  }
  return "";
}

function firstOptionalTextFile(...candidates) {
  for (const [value, field] of candidates) {
    const filePath = optionalEnvText(value);
    if (filePath) {
      return optionalTextFile(filePath, field);
    }
  }
  return "";
}

function optionalEnvPositiveInteger(value) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function envNonNegativeInteger(value, fallback) {
  if (String(value ?? "").trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function runtimeValidationError(message) {
  const error = new Error(message);
  error.code = "validation_error";
  return error;
}

function dateNowFn(nowFn) {
  if (typeof nowFn !== "function") {
    return undefined;
  }
  return () => {
    const value = nowFn();
    if (value instanceof Date) {
      return value;
    }
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? new Date() : date;
  };
}

function createMihomoUsageCredentialMap(env = {}, source = {}) {
  const sourceCredentialMapJson = source.credentialMapJson ?? source.credentialMap ?? source.runtimeCredentialMap;
  const sourceCredentialMapPath = source.credentialMapPath ?? source.credentialMapFile;
  return {
    ...parseJsonObjectConfig(
      sourceCredentialMapJson
        ?? env.EDGE_MIHOMO_USAGE_CREDENTIAL_MAP_JSON
        ?? env.EDGE_MIHOMO_TUIC_USAGE_CREDENTIAL_MAP_JSON
        ?? env.EDGE_MIHOMO_EXTERNAL_CONTROLLER_CREDENTIAL_MAP_JSON,
      sourceCredentialMapJson === undefined
        ? "EDGE_MIHOMO_USAGE_CREDENTIAL_MAP_JSON"
        : "EDGE_MIHOMO_USAGE_SOURCES_JSON[].credentialMapJson"
    ),
    ...parseJsonObjectFileEnv(
      sourceCredentialMapPath
        ?? env.EDGE_MIHOMO_USAGE_CREDENTIAL_MAP_PATH
        ?? env.EDGE_MIHOMO_TUIC_USAGE_CREDENTIAL_MAP_PATH
        ?? env.EDGE_MIHOMO_EXTERNAL_CONTROLLER_CREDENTIAL_MAP_PATH,
      sourceCredentialMapPath === undefined
        ? "EDGE_MIHOMO_USAGE_CREDENTIAL_MAP_PATH"
        : "EDGE_MIHOMO_USAGE_SOURCES_JSON[].credentialMapPath"
    )
  };
}

function mihomoMaterialCredentialMap(env = {}, channelRef = "") {
  const materialPath = optionalEnvText(
    env.EDGE_CREDENTIAL_MATERIAL_PATH || env.USER_PORTAL_EDGE_MATERIAL_PATH
  );
  if (!materialPath || !channelRef) {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(materialPath, "utf8"));
  } catch {
    return {};
  }
  const records = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed?.records) ? parsed.records : []);
  const suffix = `_${channelRef}`;
  const map = {};
  for (const record of records) {
    const credentialRef = optionalEnvText(record?.credentialRef);
    const runtimeUser = optionalEnvText(record?.material?.uuid);
    if (credentialRef.endsWith(suffix) && runtimeUser) {
      map[runtimeUser] = credentialRef;
    }
  }
  return map;
}

function createXrayUsageSourceConfigs(env = {}) {
  const configuredSources = parseUsageSourceArray(
    env.EDGE_XRAY_USAGE_SOURCES_JSON || env.EDGE_XRAY_STATS_SOURCES_JSON,
    "EDGE_XRAY_USAGE_SOURCES_JSON"
  );
  if (configuredSources.length > 0) {
    return configuredSources.map((source, index) => ({
      statsServer: optionalEnvText(source.statsServer || source.server),
      xrayBinary: optionalEnvText(source.xrayBinary),
      channelRefs: sourceChannelRefs(source, []),
      fieldPrefix: `EDGE_XRAY_USAGE_SOURCES_JSON[${index}]`
    }));
  }

  const statsServer = firstOptionalEnvText(env.EDGE_XRAY_STATS_SERVER, env.EDGE_XRAY_STATS_API_SERVER);
  if (!statsServer) {
    return [];
  }
  return [{
    statsServer,
    xrayBinary: optionalEnvText(env.EDGE_XRAY_BINARY),
    channelRefs: parseCsv(env.EDGE_XRAY_USAGE_CHANNEL_REFS || env.EDGE_XRAY_STATS_CHANNEL_REFS, []),
    fieldPrefix: "EDGE_XRAY_STATS_SERVER"
  }];
}

function createMihomoUsageSourceConfigs(env = {}) {
  const configuredSources = parseUsageSourceArray(
    env.EDGE_MIHOMO_USAGE_SOURCES_JSON
      || env.EDGE_MIHOMO_TUIC_USAGE_SOURCES_JSON
      || env.EDGE_MIHOMO_EXTERNAL_CONTROLLER_SOURCES_JSON,
    "EDGE_MIHOMO_USAGE_SOURCES_JSON"
  );
  if (configuredSources.length > 0) {
    return configuredSources.map((source, index) => ({
      sourceRef: optionalEnvText(source.sourceRef || source.id) || `mihomo_usage_source_${index + 1}`,
      controllerUrl: optionalEnvText(source.controllerUrl || source.url),
      metricsPath: source.metricsPath,
      controllerSecret: optionalEnvText(source.controllerSecret)
        || optionalTextFile(source.controllerSecretPath || source.controllerSecretFile, `EDGE_MIHOMO_USAGE_SOURCES_JSON[${index}].controllerSecretPath`),
      channelRefs: sourceChannelRefs(source, []),
      credentialMapJson: source.credentialMapJson ?? source.credentialMap ?? source.runtimeCredentialMap,
      credentialMapPath: source.credentialMapPath ?? source.credentialMapFile,
      fieldPrefix: `EDGE_MIHOMO_USAGE_SOURCES_JSON[${index}]`
    }));
  }

  const controllerUrl = firstOptionalEnvText(
    env.EDGE_MIHOMO_USAGE_CONTROLLER_URL,
    env.EDGE_MIHOMO_EXTERNAL_CONTROLLER_URL
  );
  if (!controllerUrl) {
    return [];
  }
  return [{
    sourceRef: "",
    controllerUrl,
    metricsPath: env.EDGE_MIHOMO_USAGE_METRICS_PATH || env.EDGE_MIHOMO_EXTERNAL_CONTROLLER_METRICS_PATH,
    controllerSecret: firstOptionalEnvText(
      env.EDGE_MIHOMO_USAGE_CONTROLLER_SECRET,
      env.EDGE_MIHOMO_EXTERNAL_CONTROLLER_SECRET
    ) || firstOptionalTextFile(
      [env.EDGE_MIHOMO_USAGE_CONTROLLER_SECRET_FILE, "EDGE_MIHOMO_USAGE_CONTROLLER_SECRET_FILE"],
      [env.EDGE_MIHOMO_EXTERNAL_CONTROLLER_SECRET_FILE, "EDGE_MIHOMO_EXTERNAL_CONTROLLER_SECRET_FILE"]
    ),
    channelRefs: parseCsv(env.EDGE_MIHOMO_USAGE_CHANNEL_REFS || env.EDGE_MIHOMO_TUIC_USAGE_CHANNEL_REFS, []),
    fieldPrefix: "EDGE_MIHOMO_USAGE_CONTROLLER_URL"
  }];
}

function isLoopbackHostname(hostname) {
  const normalized = String(hostname || "").trim().toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1" || normalized === "[::1]";
}

function createHysteria2TrafficStatsReader({
  listen,
  secret,
  fetchFn = globalThis.fetch
} = {}) {
  const trafficUrl = normalizeHysteria2TrafficStatsUrl(listen);
  const statsSecret = optionalEnvText(secret);
  if (typeof fetchFn !== "function") {
    throw runtimeValidationError("fetch is required for Hysteria2 traffic stats collection");
  }

  return async function readHysteria2TrafficStats({ clear } = {}) {
    const url = new URL(trafficUrl.toString());
    if (clear === true) {
      url.searchParams.set("clear", "1");
    }
    const headers = {};
    if (statsSecret) {
      headers.Authorization = statsSecret;
    }
    let response;
    try {
      response = await fetchFn(url, { headers, signal: AbortSignal.timeout(10_000) });
    } catch {
      throw runtimeUsageError("runtime_fetch_failed", "Hysteria2 traffic stats API request failed");
    }
    if (response?.status === 401) {
      throw runtimeUsageError("traffic_stats_unauthorized", "Hysteria2 traffic stats API request failed");
    }
    if (response?.status === 403) {
      throw runtimeUsageError("traffic_stats_forbidden", "Hysteria2 traffic stats API request failed");
    }
    if (!response?.ok) {
      throw runtimeUsageError("runtime_fetch_failed", "Hysteria2 traffic stats API request failed");
    }
    try {
      return await response.json();
    } catch {
      throw runtimeValidationError("Hysteria2 traffic stats API response must be JSON");
    }
  };
}

function proxyServerRef(server = {}) {
  return optionalEnvText(server.name || server.id || server.ref || server.channelRef);
}

function proxyServerRefSet(proxyConfig = {}) {
  return new Set(
    (Array.isArray(proxyConfig?.servers) ? proxyConfig.servers : [])
      .map(proxyServerRef)
      .filter(Boolean)
  );
}

function filterConfiguredProxyRefs(refs = [], configuredRefs = new Set()) {
  const normalizedRefs = Array.isArray(refs) ? refs : parseCsv(refs, []);
  if (!configuredRefs || configuredRefs.size === 0) {
    return normalizedRefs;
  }
  return normalizedRefs.filter((ref) => configuredRefs.has(ref));
}

function missingConfiguredProxyRefs(refs = [], configuredRefs = new Set()) {
  const normalizedRefs = Array.isArray(refs) ? refs : parseCsv(refs, []);
  if (!configuredRefs || configuredRefs.size === 0) {
    return [];
  }
  const missing = [];
  const seen = new Set();
  for (const ref of normalizedRefs) {
    if (!configuredRefs.has(ref) && !seen.has(ref)) {
      seen.add(ref);
      missing.push(ref);
    }
  }
  return missing;
}

function assertProxyRefsConfigured(label, refs, configuredRefs = new Set()) {
  const missing = missingConfiguredProxyRefs(refs, configuredRefs);
  if (missing.length > 0) {
    throw runtimeValidationError(`${label} contains refs not present in proxy config: ${missing.join(", ")}`);
  }
}

function isHysteria2ProxyServer(server = {}) {
  const protocol = optionalEnvText(server.protocol || server.type).toLowerCase();
  const runtimeAdapter = optionalEnvText(server.runtimeAdapter).toLowerCase();
  return protocol === "hysteria2" || protocol === "hy2" || runtimeAdapter.includes("hysteria2");
}

function isMihomoTuicProxyServer(server = {}) {
  const protocol = optionalEnvText(server.protocol || server.type).toLowerCase();
  const runtimeAdapter = optionalEnvText(server.runtimeAdapter).toLowerCase();
  return protocol === "tuic" || runtimeAdapter.includes("mihomo-tuic") || runtimeAdapter.includes("tuic");
}

function isXrayVlessProxyServer(server = {}) {
  const protocol = optionalEnvText(server.protocol || server.type).toLowerCase();
  const runtimeAdapter = optionalEnvText(server.runtimeAdapter).toLowerCase();
  return protocol === "vless" || runtimeAdapter.includes("xray-vless") || runtimeAdapter.includes("vless");
}

function runtimeFromProxyServer(server = {}, fallback = "mihomo-tuic") {
  const protocol = optionalEnvText(server.protocol || server.type).toLowerCase();
  const runtimeAdapter = optionalEnvText(server.runtimeAdapter).toLowerCase();
  if (protocol === "hysteria2" || protocol === "hy2" || runtimeAdapter.includes("hysteria2")) {
    return "hysteria2";
  }
  if (protocol === "vless" || runtimeAdapter.includes("vless")) {
    return "xray-vless-reality";
  }
  if (protocol === "ss" || protocol === "shadowsocks" || runtimeAdapter.includes("sing-box-ss")) {
    return "sing-box-ss";
  }
  if (protocol === "tuic" || runtimeAdapter.includes("tuic")) {
    return "mihomo-tuic";
  }
  return fallback;
}

function prepareScopedVlessUsageSources({ scope, env, configuredServers, edgeChannelRefs, options }) {
  if (!scope) return null;
  const invalid = () => {
    const error = new Error("traffic usage collection scope does not have unique configured VLESS sources");
    error.code = "traffic_usage_collection_scope_invalid";
    return error;
  };
  if (!envFlag(env.EDGE_USAGE_COLLECTOR_ENABLED || env.EDGE_USAGE_ACCOUNTING_ENABLED)
    || options.edgeUsageCollectors !== undefined || options.edgeUsageAccounting !== undefined) throw invalid();
  for (const ref of scope.channelRefs) {
    const matches = configuredServers.filter((server) => proxyServerRef(server) === ref);
    if (matches.length !== 1 || !isXrayVlessProxyServer(matches[0])
      || isMihomoTuicProxyServer(matches[0]) || isHysteria2ProxyServer(matches[0])
      || (edgeChannelRefs.length > 0 && !edgeChannelRefs.includes(ref))) throw invalid();
  }
  let sources;
  try { sources = createXrayUsageSourceConfigs(env); } catch { throw invalid(); }
  const selected = [];
  const endpoints = new Set();
  for (const source of sources) {
    // A reader returns all user counters at its endpoint, with no channel filter.
    // Recovery therefore requires one explicit channel per selected source.
    if (source.channelRefs.length === 0) throw invalid();
    const targets = source.channelRefs.filter((ref) => scope.channelRefs.includes(ref));
    if (targets.length === 0) continue;
    if (targets.length !== 1 || source.channelRefs.length !== 1) throw invalid();
    let endpoint;
    try { endpoint = new URL(`http://${source.statsServer}`); } catch { throw invalid(); }
    if (!endpoint.port || source.statsServer.includes("://") || endpoint.username || endpoint.password
      || endpoint.pathname !== "/" || endpoint.search || endpoint.hash || !isLoopbackHostname(endpoint.hostname)) throw invalid();
    const endpointKey = `loopback:${endpoint.port}`;
    if (endpoints.has(endpointKey)) throw invalid();
    endpoints.add(endpointKey);
    selected.push({ ...source, channelRefs: [...targets] });
  }
  if (scope.channelRefs.some((ref) => selected.filter((source) => source.channelRefs[0] === ref).length !== 1)) throw invalid();
  return selected;
}

function createEnvEdgeUsageCollectors({
  env,
  proxyConfig,
  edgeChannelRefs,
  hysteria2TrafficReader,
  fetchFn,
  xrayStatsCommandRunner,
  nowFn,
  collectionScope,
  scopedVlessUsageSources
} = {}) {
  if (!envFlag(env.EDGE_USAGE_COLLECTOR_ENABLED || env.EDGE_USAGE_ACCOUNTING_ENABLED)) {
    return [];
  }

  const configuredServers = Array.isArray(proxyConfig?.servers) ? proxyConfig.servers : [];
  const allowedChannelRefs = new Set((collectionScope?.channelRefs || edgeChannelRefs).map((ref) => optionalEnvText(ref)).filter(Boolean));
  const collectors = [];
  const hy2ChannelRefs = configuredServers
    .filter(isHysteria2ProxyServer)
    .map(proxyServerRef)
    .filter((channelRef) => channelRef && (allowedChannelRefs.size === 0 || allowedChannelRefs.has(channelRef)));

  if (!collectionScope && hy2ChannelRefs.length > 0) {
    const trafficReader = typeof hysteria2TrafficReader === "function"
      ? hysteria2TrafficReader
      : createHysteria2TrafficStatsReader({
        listen: env.EDGE_HYSTERIA2_TRAFFIC_STATS_LISTEN,
        secret: env.EDGE_HYSTERIA2_TRAFFIC_STATS_SECRET,
        fetchFn
      });

    collectors.push(...[...new Set(hy2ChannelRefs)].map((channelRef) => ({
      channelRef,
      ...createHysteria2UsageCollector({
        channelRef,
        trafficReader,
        nowFn
      })
    })));
  }

  for (const mihomoUsageSource of collectionScope ? [] : createMihomoUsageSourceConfigs(env)) {
    const allowedMihomoUsageChannelRefs = new Set(
      mihomoUsageSource.channelRefs.map((ref) => optionalEnvText(ref)).filter(Boolean)
    );
    const tuicChannelRefs = configuredServers
      .filter(isMihomoTuicProxyServer)
      .map(proxyServerRef)
      .filter((channelRef) =>
        channelRef
        && (allowedChannelRefs.size === 0 || allowedChannelRefs.has(channelRef))
        && (allowedMihomoUsageChannelRefs.size === 0 || allowedMihomoUsageChannelRefs.has(channelRef))
      );
    const envCredentialMap = createMihomoUsageCredentialMap(env, mihomoUsageSource);
    // The Mihomo controller's default metrics path (/traffic) is a
    // streaming rate feed, not per-credential usage, and /connections
    // totals are live-connection sums that shrink as connections
    // close, so neither can be read as a cumulative counter. Default
    // (and explicit /connections) sources therefore use the
    // connection-delta reader: per-connection byte deltas between
    // polls, recorded as delta observations. A custom metrics path
    // keeps the legacy cumulative snapshot reader for sources that
    // genuinely emit cumulative per-credential entries.
    const metricsPath = optionalEnvText(mihomoUsageSource.metricsPath);
    const useConnectionDelta = !metricsPath || metricsPath === "/connections";
    collectors.push(...[...new Set(tuicChannelRefs)].map((channelRef) => {
      // Each channel gets its own reader/state: channels sharing one
      // controller must not consume each other's connection deltas.
      const deltaStateStore = createInMemoryMihomoConnectionDeltaStateStore();
      const snapshotReader = useConnectionDelta
        ? (args) => createMihomoConnectionDeltaUsageReader({
          controllerUrl: mihomoUsageSource.controllerUrl,
          metricsPath: "/connections",
          sourceRef: mihomoUsageSource.sourceRef || undefined,
          controllerSecret: mihomoUsageSource.controllerSecret,
          // Rebuilt per poll so newly issued credentials resolve
          // without a restart; an explicit env map wins over the
          // material-derived map.
          credentialRefByRuntimeUser: {
            ...mihomoMaterialCredentialMap(env, channelRef),
            ...envCredentialMap
          },
          stateStore: deltaStateStore,
          fetchFn,
          nowFn
        })(args)
        : createMihomoExternalControllerUsageSnapshotReader({
          controllerUrl: mihomoUsageSource.controllerUrl,
          metricsPath,
          sourceRef: mihomoUsageSource.sourceRef || undefined,
          controllerSecret: mihomoUsageSource.controllerSecret,
          credentialRefByRuntimeUser: envCredentialMap,
          fetchFn,
          nowFn
        });
      return {
        channelRef,
        ...createMihomoTuicUsageCollector({
          channelRef,
          sourceRef: mihomoUsageSource.sourceRef || undefined,
          snapshotReader,
          nowFn
        })
      };
    }));
  }

  for (const xrayUsageSource of scopedVlessUsageSources || createXrayUsageSourceConfigs(env)) {
    const allowedXrayUsageChannelRefs = new Set(
      xrayUsageSource.channelRefs.map((ref) => optionalEnvText(ref)).filter(Boolean)
    );
    const vlessChannelRefs = configuredServers
      .filter(isXrayVlessProxyServer)
      .map(proxyServerRef)
      .filter((channelRef) =>
        channelRef
        && (allowedChannelRefs.size === 0 || allowedChannelRefs.has(channelRef))
        && (allowedXrayUsageChannelRefs.size === 0 || allowedXrayUsageChannelRefs.has(channelRef))
      );
    const snapshotReader = createXrayStatsCliUsageSnapshotReader({
      xrayBinary: optionalEnvText(xrayUsageSource.xrayBinary) || optionalEnvText(env.EDGE_XRAY_BINARY) || "xray",
      statsServer: xrayUsageSource.statsServer,
      ...(collectionScope ? { strictCounters: true } : {}),
      ...(typeof xrayStatsCommandRunner === "function" ? { commandRunner: xrayStatsCommandRunner } : {}),
      nowFn
    });

    collectors.push(...[...new Set(vlessChannelRefs)].map((channelRef) => ({
      channelRef,
      ...createXrayVlessUsageCollector({
        channelRef,
        snapshotReader
      })
    })));
  }

  return collectors;
}

function durableEdgeCredentialOrders({ controlStore, materialStore, nodeId } = {}) {
  if (
    !controlStore
    || typeof controlStore.listIssuedSubscriptionBindings !== "function"
    || typeof controlStore.getPortalAccessRequest !== "function"
    || !materialStore
    || typeof materialStore.getCredentialMaterialSummary !== "function"
  ) {
    return [];
  }
  return controlStore.listIssuedSubscriptionBindings()
    .map((binding) => {
      // Portal records own their exact channel credentials and lifecycle state.
      // Their explicit list is supplied separately below; historical material is
      // not authority to reconstruct a removed channel or resurrect a disabled
      // primary via a higher-priority derived credential reference.
      if (controlStore.getPortalAccessRequest(binding.requestId)) {
        return null;
      }
      // Older non-Portal issuances retain their original-node recovery only.
      // A material record for another channel does not grant that channel.
      if (nodeId && binding.nodeId !== nodeId) {
        return null;
      }
      const credentialRefs = edgeCredentialRefCandidatesForRequestId(binding.requestId, nodeId)
        .filter((credentialRef) => credentialRef && (!nodeId || credentialRef !== edgeCredentialRefForRequestId(binding.requestId) || binding.nodeId === nodeId));
      const materialSummary = credentialRefs
        .map((credentialRef) => materialStore.getCredentialMaterialSummary(credentialRef))
        .find(Boolean);
      if (!materialSummary) {
        return null;
      }
      return {
        id: binding.requestId,
        portalUserRef: binding.accountId,
        status: "issued",
        expiresAt: binding.validUntil,
        validUntil: binding.validUntil,
        edgeChannelRef: nodeId || binding.nodeId,
        edgeCredentialRef: materialSummary.credentialRef,
        edgeMaterialDigest: materialSummary.materialDigest,
        // V-04 narrow (2026-11-27): visibility marker only. This order is
        // produced by the legacy path because no portal access request
        // exists for the binding; the marker does not change dedup,
        // priority, or lifecycle handling (those read only known fields).
        requestStatus: null
      };
    })
    .filter(Boolean);
}

function mergeEdgeCredentialOrders(...orderLists) {
  const byRef = new Map();
  for (const order of orderLists.flat()) {
    const orderRef = String(order?.id || order?.requestRef || "").trim();
    if (orderRef) {
      const existing = byRef.get(orderRef);
      if (!existing || edgeCredentialOrderPriority(order) >= edgeCredentialOrderPriority(existing)) {
        byRef.set(orderRef, order);
      }
    }
  }
  return [...byRef.values()].sort((a, b) =>
    String(a.id || a.requestRef).localeCompare(String(b.id || b.requestRef))
  );
}

function resolveTenantCredentialMaterialFromStores({ controlStore, materialStore, tenantId, nodeId } = {}) {
  if (
    !controlStore
    || typeof controlStore.findIssuedSubscriptionBindingByTenantRef !== "function"
    || !materialStore
    || typeof materialStore.resolveCredentialMaterial !== "function"
  ) {
    return null;
  }
  const tenantRefs = [
    String(tenantId || "").trim(),
    controlSafeRef("tenant", tenantId)
  ].filter(Boolean);
  let binding = null;
  for (const tenantRef of tenantRefs) {
    binding = controlStore.findIssuedSubscriptionBindingByTenantRef(tenantRef);
    if (binding) break;
  }
  if (!binding) {
    return null;
  }
  // Entitlement window is the expiry truth (mirror of the Worker
  // render gate): a tenant vehicle extended past the bound
  // entitlement's end must not resolve live credential material.
  const validFromMs = Date.parse(binding.validFrom);
  const validUntilMs = Date.parse(binding.validUntil);
  const nowMs = Date.now();
  if (!Number.isFinite(validFromMs) || !Number.isFinite(validUntilMs)
      || validFromMs > nowMs || validUntilMs <= nowMs) {
    return null;
  }
  for (const credentialRef of edgeCredentialRefCandidatesForRequestId(binding.requestId, nodeId)) {
    if (credentialRef === edgeCredentialRefForRequestId(binding.requestId) && String(binding.nodeId || "") !== String(nodeId || "")) {
      continue;
    }
    const material = materialStore.resolveCredentialMaterial(credentialRef);
    if (material) {
      return {
        ...material,
        credentialRef
      };
    }
  }
  return null;
}

function assertJpRuntimeTlsIdentity({ channelRef, serverConfig = {}, certificatePath, privateKeyPath } = {}) {
  const host = normalizeRuntimeIdentity(serverConfig.host || serverConfig.server);
  const sni = normalizeRuntimeIdentity(serverConfig.sni || serverConfig.serverName || serverConfig.server_name);
  const identity = sni || host;
  if (identity !== "jp.gccwebos.com") {
    return;
  }

  const safeChannelRef = optionalEnvText(channelRef || serverConfig.name || serverConfig.id || "runtime channel");
  if (!runtimePathHasIdentitySegment(certificatePath, identity)) {
    throw runtimeValidationError(`${safeChannelRef} uses jp.gccwebos.com but TLS certificate path must reference jp.gccwebos.com material`);
  }
  if (!runtimePathHasIdentitySegment(privateKeyPath, identity)) {
    throw runtimeValidationError(`${safeChannelRef} uses jp.gccwebos.com but TLS private key path must reference jp.gccwebos.com material`);
  }
}

function createReceiptBackedSubscriptionChannelGate({ controlStore } = {}) {
  return ({ server, tenantId }) => {
    if (!requiresAppliedRemoteReceipt(server)) {
      return true;
    }
    const channelRef = optionalEnvText(server?.name || server?.id);
    if (
      !channelRef
      || !controlStore
      || typeof controlStore.getLatestEdgeDesiredStateForChannel !== "function"
    ) {
      return false;
    }
    const desiredState = controlStore.getLatestEdgeDesiredStateForChannel(channelRef, {
      nodeRef: optionalEnvText(server.physicalNodeRef || server.nodeRef) || channelRef,
      channelRefs: [channelRef]
    });
    if (!desiredState?.desiredStateRef) {
      return false;
    }
    return Boolean(latestMatchingAppliedReceipt({
      controlStore,
      channelRef,
      desiredStateRef: desiredState.desiredStateRef
    }) || latestMatchingScopedAppliedReceipt({
      controlStore,
      channelRef,
      desiredState,
      tenantId
    }));
  };
}

function optionalTextFile(value, field) {
  const filePath = optionalEnvText(value);
  if (!filePath) {
    return "";
  }
  try {
    return readFileSync(filePath, "utf8").trim();
  } catch {
    throw runtimeValidationError(`${field} must reference a readable text file`);
  }
}

function parseJsonObjectConfig(value, field) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }
  return parseJsonObjectEnv(value, field);
}

function parseJsonObjectFileEnv(value, field) {
  const filePath = optionalEnvText(value);
  if (!filePath) {
    return {};
  }
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    throw runtimeValidationError(`${field} must reference a readable JSON object file`);
  }
  return parseJsonObjectEnv(raw, field);
}

function parseUsageSourceArray(value, field) {
  return parseJsonArrayEnv(value, field).map((source, index) => {
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      throw runtimeValidationError(`${field}[${index}] must be an object`);
    }
    return source;
  });
}

function sourceChannelRefs(source, fallback = []) {
  if (Array.isArray(source.channelRefs)) {
    return source.channelRefs.map((ref) => optionalEnvText(ref)).filter(Boolean);
  }
  return parseCsv(source.channelRefs || source.channelRef, fallback);
}

function normalizeHysteria2TrafficStatsUrl(value) {
  const raw = optionalEnvText(value);
  if (!raw) {
    throw runtimeValidationError("EDGE_HYSTERIA2_TRAFFIC_STATS_LISTEN is required when usage collection is enabled");
  }
  const candidate = raw.includes("://") ? raw : `http://${raw}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    throw runtimeValidationError("EDGE_HYSTERIA2_TRAFFIC_STATS_LISTEN must be a loopback HTTP address");
  }
  if (url.protocol !== "http:" || !isLoopbackHostname(url.hostname)) {
    throw runtimeValidationError("Hysteria2 traffic stats API must be loopback-only HTTP");
  }
  if (!url.pathname || url.pathname === "/") {
    url.pathname = "/traffic";
  }
  return url;
}

function runtimeUsageError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function edgeCredentialRefCandidatesForRequestId(requestId, channelRef = "") {
  const refs = [];
  const channelCredentialRef = channelRef
    ? edgeCredentialRefForRequestId(requestId, channelRef, { singleChannel: false })
    : "";
  const legacyCredentialRef = edgeCredentialRefForRequestId(requestId);
  if (channelCredentialRef) refs.push(channelCredentialRef);
  if (legacyCredentialRef && !refs.includes(legacyCredentialRef)) refs.push(legacyCredentialRef);
  return refs;
}

function edgeCredentialRefForRequestId(requestId, channelRef = "", options = {}) {
  const normalized = String(requestId || "").trim();
  if (!normalized) return "";
  if (channelRef) {
    return edgeCredentialRefForOrderChannel(normalized, channelRef, options);
  }
  return edgeCredentialRefForOrderChannel(normalized, "legacy", { singleChannel: true });
}

function edgeCredentialOrderPriority(order = {}) {
  const orderRef = String(order?.id || order?.requestRef || "").trim();
  const credentialRef = String(order?.edgeCredentialRef || order?.credentialRef || "").trim();
  const channelRef = String(order?.edgeChannelRef || order?.channelRef || "").trim();
  if (!orderRef || !credentialRef) {
    return 0;
  }
  if (
    channelRef
    && credentialRef === edgeCredentialRefForRequestId(orderRef, channelRef, { singleChannel: false })
  ) {
    return 3;
  }
  if (credentialRef === edgeCredentialRefForRequestId(orderRef)) {
    return 1;
  }
  return 2;
}

function controlSafeRef(prefix, value) {
  const normalized = String(value || "").trim();
  return normalized
    ? `${prefix}ref_${createHash("sha256").update(normalized).digest("hex").slice(0, 16)}`
    : "";
}

function normalizeRuntimeIdentity(value) {
  return optionalEnvText(value).toLowerCase();
}

function runtimePathHasIdentitySegment(value, identity) {
  return normalizeRuntimeIdentity(value)
    .replaceAll("\\", "/")
    .split("/")
    .some((segment) => segment === identity);
}

function requiresAppliedRemoteReceipt(server = {}) {
  return remoteDataPlaneAdapterName(server) === "remote-data-plane-handoff";
}

function latestMatchingAppliedReceipt({ controlStore, channelRef, desiredStateRef }) {
  if (!controlStore || typeof controlStore.listEdgeApplyReceipts !== "function") {
    return null;
  }
  return controlStore.listEdgeApplyReceipts({ channelRef })
    .filter((receipt) =>
      receipt?.desiredStateRef === desiredStateRef
      && receipt.status === "applied"
      && receipt.configTestOk === true
      && receipt.serviceActive === true
      && receipt.listenerUdp443 === true
    )
    .at(-1) || null;
}

function latestMatchingScopedAppliedReceipt({ controlStore, channelRef, desiredState, tenantId }) {
  const edgeCredentialRefs = edgeCredentialRefsForTenantChannel({
    controlStore,
    tenantId,
    channelRef
  });
  if (edgeCredentialRefs.length === 0) {
    return null;
  }
  const scopedDesiredState = scopedDesiredStateFrom(desiredState, { edgeCredentialRefs });
  if (!scopedDesiredState?.desiredStateRef || !scopedDesiredState.channelRefs?.includes(channelRef)) {
    return null;
  }
  return latestMatchingAppliedReceipt({
    controlStore,
    channelRef,
    desiredStateRef: scopedDesiredState.desiredStateRef
  });
}

function parseJsonObjectEnv(value, field) {
  const raw = optionalEnvText(value);
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not_object");
    }
    return parsed;
  } catch {
    throw runtimeValidationError(`${field} must be a JSON object`);
  }
}

function parseJsonArrayEnv(value, field) {
  const raw = optionalEnvText(value);
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error("not_array");
    }
    return parsed;
  } catch {
    throw runtimeValidationError(`${field} must be a JSON array`);
  }
}

function remoteDataPlaneAdapterName(server = {}) {
  return optionalEnvText(server.runtimeAdapter || server.edgeRuntimeAdapter || server.dataPlaneRuntimeAdapter);
}

function edgeCredentialRefsForTenantChannel({ controlStore, tenantId, channelRef }) {
  if (!tenantId || !channelRef) {
    return [];
  }
  const request = portalAccessRequestForTenant({ controlStore, tenantId });
  if (!request) {
    return [];
  }
  const credentials = Array.isArray(request.edgeCredentials) && request.edgeCredentials.length > 0
    ? request.edgeCredentials
    : [{
      edgeChannelRef: request.edgeChannelRef,
      edgeCredentialRef: request.edgeCredentialRef
    }];
  return credentials
    .filter((credential) => optionalEnvText(credential?.edgeChannelRef) === channelRef)
    .map((credential) => optionalEnvText(credential?.edgeCredentialRef))
    .filter(Boolean);
}

function portalAccessRequestForTenant({ controlStore, tenantId }) {
  if (
    !tenantId
    || !controlStore
    || typeof controlStore.getPortalAccessRequest !== "function"
  ) {
    return null;
  }
  if (typeof controlStore.listPortalAccessRequests === "function") {
    const requests = [
      ...controlStore.listPortalAccessRequests({ status: "delivered" }),
      ...controlStore.listPortalAccessRequests({ status: "issued" })
    ];
    const direct = requests.find((request) => optionalEnvText(request?.tenantId) === tenantId);
    if (direct) {
      return direct;
    }
  }
  if (typeof controlStore.findIssuedSubscriptionBindingByTenantRef !== "function") {
    return null;
  }
  const binding = controlStore.findIssuedSubscriptionBindingByTenantRef(tenantId);
  if (!binding?.requestId) {
    return null;
  }
  return controlStore.getPortalAccessRequest(binding.requestId);
}

export function createTrafficCollectorRuntimeState(options = {}) {
  const trafficUsageCollectionScope = normalizeTrafficUsageCollectionScope(options.trafficUsageCollectionScope);
  const rootDir = rootPathFrom(options.rootDir || new URL("..", import.meta.url));
  const env = options.env || process.env;
  const c1AgentAuthorityMode = parseAgentAuthorityMode(env.C1_AGENT_AUTHORITY_MODE);
  const trafficCollectorStatusPath = optionalEnvText(env.EDGE_USAGE_COLLECTOR_STATUS_PATH);
  const japanTuicRepairObservationPath = optionalEnvText(env.EDGE_JAPAN_TUIC_REPAIR_OBSERVATION_PATH);
  if (japanTuicRepairObservationPath && !trafficCollectorStatusPath) {
    throw runtimeValidationError(
      "EDGE_JAPAN_TUIC_REPAIR_OBSERVATION_PATH requires EDGE_USAGE_COLLECTOR_STATUS_PATH"
    );
  }
  if (
    japanTuicRepairObservationPath
    && resolve(japanTuicRepairObservationPath) === resolve(trafficCollectorStatusPath)
  ) {
    throw runtimeValidationError(
      "Japan TUIC repair observation and collector status paths must differ"
    );
  }
  const host = "127.0.0.1";
  const consolePort = Number.parseInt(env.CONSOLE_PORT, 10) || 3456;
  const proxyConfigPath = options.proxyConfigPath
    || env.SUBSCRIPTION_PROXY_CONFIG_PATH
    || env.PROXY_SERVERS_CONFIG_PATH
    || join(rootDir, "config", "proxy-servers.json");
  const proxyConfig = loadProxyConfig({
    configPath: proxyConfigPath,
    env
  });
  const userPortalRoutesEnabled = envFlag(env.USER_PORTAL_ROUTES_ENABLED);
  const configuredServers = Array.isArray(proxyConfig?.servers) ? proxyConfig.servers : [];
  const configuredProxyRefs = proxyServerRefSet(proxyConfig);
  const edgeLifecycleEnabled = envFlag(env.USER_PORTAL_EDGE_LIFECYCLE_ENABLED || env.EDGE_CREDENTIAL_LIFECYCLE_ENABLED);
  const autoIssuanceEnabled = envFlag(env.USER_PORTAL_AUTO_ISSUANCE_ENABLED);
  const configuredEdgeChannelRef = optionalEnvText(env.USER_PORTAL_EDGE_CHANNEL_REF || env.EDGE_CREDENTIAL_CHANNEL_REF);
  const requestedEdgeChannelRefs = mergeCsvValues(
    configuredEdgeChannelRef,
    env.EDGE_CREDENTIAL_CHANNEL_REFS,
    env.USER_PORTAL_EDGE_CHANNEL_REFS
  );
  if (autoIssuanceEnabled) {
    assertProxyRefsConfigured(
      "USER_PORTAL_AUTO_ISSUANCE_CHANNEL_REFS",
      mergeCsvValues(env.USER_PORTAL_AUTO_ISSUANCE_CHANNEL_REFS || requestedEdgeChannelRefs.join(",")),
      configuredProxyRefs
    );
  }
  if (edgeLifecycleEnabled) {
    assertProxyRefsConfigured(
      "USER_PORTAL_EDGE_CHANNEL_REFS/EDGE_CREDENTIAL_CHANNEL_REFS",
      requestedEdgeChannelRefs,
      configuredProxyRefs
    );
  }
  const edgeChannelRefs = filterConfiguredProxyRefs(requestedEdgeChannelRefs, configuredProxyRefs);
  const scopedVlessUsageSources = prepareScopedVlessUsageSources({
    scope: trafficUsageCollectionScope, env, configuredServers, edgeChannelRefs, options
  });
  const edgeChannelRef = (
    configuredEdgeChannelRef && (!configuredProxyRefs.size || configuredProxyRefs.has(configuredEdgeChannelRef))
      ? configuredEdgeChannelRef
      : edgeChannelRefs[0]
  ) || "";
  const autoIssuanceChannelRefs = filterConfiguredProxyRefs(
    mergeCsvValues(edgeChannelRefs.join(","), env.USER_PORTAL_AUTO_ISSUANCE_CHANNEL_REFS),
    configuredProxyRefs
  );
  const subscriptionDbPath = options.subscriptionDbPath || env.SUBSCRIPTION_DB_PATH || join(rootDir, ".proxy-gateway", "subscriptions.sqlite");
  const controlDbPath = options.controlDbPath
    || env.SUBSCRIPTION_CONTROL_DB_PATH
    || env.CONTROL_DB_PATH
    || join(rootDir, ".proxy-gateway", "control.sqlite");
  const publicSubscriptionBaseUrl = String(env.PUBLIC_SUBSCRIPTION_BASE_URL || `http://${host}:${consolePort}`).trim().replace(/\/+$/, "");
  const tempLinkTtlMinutes = Number.parseInt(env.SUBSCRIPTION_TEMP_LINK_TTL_MINUTES, 10) || 24 * 60;
  const portalRefreshCooldownMs = envNonNegativeInteger(env.USER_PORTAL_REFRESH_COOLDOWN_MS, 300000);
  const portalSubscriptionLinkResetEnabled = envFlag(env.USER_PORTAL_SUBSCRIPTION_LINK_RESET_ENABLED);
  const ownsSubscriptionStore = !options.subscriptionStore && !options.subscriptionRepository && !options.subscriptionCore && !options.subscriptionService;
  const subscriptionStore = options.subscriptionStore || options.subscriptionRepository || (
    ownsSubscriptionStore ? createSqliteSubscriptionStore({ dbPath: subscriptionDbPath }) : null
  );
  const ownsControlStore = !options.platformControlStore;
  // D1 control-plane read path (2026-11-26): the client is built only
  // when the process environment carries all three values
  // (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID,
  // CLOUDFLARE_D1_DATABASE_ID/D1_DATABASE_ID). Otherwise null, and the
  // control store keeps serving from local SQLite. Constructing the
  // client does not activate D1_ACTIVE, does not change the write path,
  // and does not change subscription delivery: the sync reads stay the
  // serving path until callers switch to the Async methods.
  const d1ReadClient = options.d1ReadClient
    ?? createD1ReadClientFromEnv(env);
  const platformControlStore = options.platformControlStore || createSqliteSubscriptionControlStore({
    dbPath: controlDbPath,
    d1ReadClient,
  });
  try {
    wireLegacyAgentFence(null, platformControlStore, c1AgentAuthorityMode);
  } catch (error) {
    if (ownsControlStore) platformControlStore.close?.();
    if (ownsSubscriptionStore) subscriptionStore?.close?.();
    throw error;
  }
  if (portalSubscriptionLinkResetEnabled) {
    try {
      // Readiness check only: schema installation requires an explicit migration.
      if (typeof platformControlStore.getPortalSubscriptionLinkResetStore !== "function") {
        throw new Error("Subscription link reset storage is unavailable");
      }
      platformControlStore.getPortalSubscriptionLinkResetStore({ nowFn: options.userPortalNowFn });
    } catch {
      for (const [owned, store] of [[ownsControlStore, platformControlStore], [ownsSubscriptionStore, subscriptionStore]]) {
        if (owned) { try { store?.close(); } catch { /* Preserve the prerequisite error. */ } }
      }
      throw Object.assign(new Error("Subscription link reset requires its prepared schema"), {
        code: "subscription_link_reset_schema_unavailable"
      });
    }
  }
  const subscriptionCoreNowFn = dateNowFn(options.subscriptionNowFn || options.userPortalNowFn);
  let edgeCredentialMaterialStore = options.edgeCredentialMaterialStore || null;
  // Bound after the existing imported-source store is constructed. The core
  // invokes this only for an authenticated, non-expired subscription.
  let subscriptionDistribution = null;
  const subscriptionCore = options.subscriptionCore || options.subscriptionService || createSubscriptionCore({
    store: subscriptionStore,
    proxyConfig,
    publicSubscriptionBaseUrl,
    nowFn: subscriptionCoreNowFn,
    expiringDays: Number.parseInt(env.SUBSCRIPTION_EXPIRING_DAYS, 10) || 7,
    tempLinkTtlMinutes,
    tenantCredentialMaterialResolver: ({ tenantId, nodeId }) => resolveTenantCredentialMaterialFromStores({
      controlStore: platformControlStore,
      materialStore: edgeCredentialMaterialStore,
      tenantId,
      nodeId
    }),
    subscriptionChannelGate: createReceiptBackedSubscriptionChannelGate({
      controlStore: platformControlStore
    }),
    resolveTenantProxyConfig: (input) => {
      if (!subscriptionDistribution?.enabled) return null;
      if (!subscriptionDistribution.available || !subscriptionDistribution.store) {
        throw new Error("subscription_distribution_unavailable");
      }
      return subscriptionDistribution.store.resolveProxyConfig(input);
    }
  });
  let edgeCredentialIssuer = options.edgeCredentialIssuer || null;
  let edgeLifecycleService = options.edgeLifecycleService || null;
  let edgeRuntimeAdapter = options.edgeRuntimeAdapter || null;
  const edgeDesiredStateNotifier = options.edgeDesiredStateNotifier || createDataPlaneDesiredStateNotifier({
    controlStore: platformControlStore,
    servers: configuredServers
  });
  let edgeRuntime = "mihomo-tuic";
  let platformPortalAccessRequests;

  if (edgeLifecycleEnabled) {
    if (!edgeChannelRef) {
      throw runtimeValidationError("USER_PORTAL_EDGE_CHANNEL_REF is required when edge lifecycle is enabled");
    }
    if (!edgeCredentialMaterialStore) {
      const materialPath = optionalEnvText(env.EDGE_CREDENTIAL_MATERIAL_PATH || env.USER_PORTAL_EDGE_MATERIAL_PATH);
      if (!materialPath) {
        throw runtimeValidationError("EDGE_CREDENTIAL_MATERIAL_PATH is required when edge lifecycle is enabled");
      }
      edgeCredentialMaterialStore = createFileBackedEdgeCredentialMaterialStore({
        filePath: materialPath
      });
    }
    edgeCredentialIssuer = edgeCredentialIssuer || createOrderEdgeCredentialIssuer({
      channelRef: edgeChannelRef,
      channelRefs: edgeChannelRefs,
      materialStore: edgeCredentialMaterialStore
    });
    const defaultEdgeRuntimeAdapterName = optionalEnvText(env.EDGE_CREDENTIAL_RUNTIME_ADAPTER || env.USER_PORTAL_EDGE_RUNTIME_ADAPTER);
    const serverConfigForChannel = (channelRefForRuntime) => configuredServers.find((server) =>
      String(server?.name || "").trim() === channelRefForRuntime
      || String(server?.id || "").trim() === channelRefForRuntime
    );
    const adapterNameForChannel = (channelRefForRuntime) =>
      optionalEnvText(serverConfigForChannel(channelRefForRuntime)?.runtimeAdapter) || defaultEdgeRuntimeAdapterName;
    const currentCredentialSummariesForChannel = (channelRefForRuntime) => {
      if (typeof options.edgeCurrentCredentialSummaries === "function") {
        return options.edgeCurrentCredentialSummaries({ channelRef: channelRefForRuntime });
      }
      const summaries = Array.isArray(options.edgeCurrentCredentialSummaries)
        ? options.edgeCurrentCredentialSummaries
        : [];
      return summaries.filter((credential) => {
        const credentialChannelRef = String(credential?.edgeChannelRef || credential?.channelRef || "").trim();
        return !credentialChannelRef || credentialChannelRef === channelRefForRuntime;
      });
    };
    const portalEdgeCredentialOrdersForChannel = (channelRefForRuntime) => {
      const orders = platformPortalAccessRequests?.listEdgeCredentialOrders?.() || [];
      return orders.filter((order) => {
        const orderChannelRef = String(order?.edgeChannelRef || order?.channelRef || "").trim();
        return orderChannelRef === channelRefForRuntime || (!orderChannelRef && edgeChannelRefs.length === 1);
      });
    };
    const createRuntimeAdapterForChannel = (channelRefForRuntime) => {
      const serverConfig = serverConfigForChannel(channelRefForRuntime) || {};
      const adapterName = adapterNameForChannel(channelRefForRuntime).toLowerCase();
      if (options.edgeRuntimeAdapter && (!adapterName || channelRefForRuntime === edgeChannelRef)) {
        return {
          runtime: edgeRuntime,
          runtimeAdapter: options.edgeRuntimeAdapter
        };
      }
      if (adapterName === "remote-data-plane-handoff" || adapterName === "data-plane-handoff") {
        return {
          runtime: runtimeFromProxyServer(serverConfig, edgeRuntime),
          runtimeAdapter: createDataPlaneHandoffRuntimeAdapter({
            handoffDir: optionalEnvText(env.EDGE_DATA_PLANE_HANDOFF_DIR || env.USER_PORTAL_EDGE_HANDOFF_DIR),
            nodeRef: optionalEnvText(serverConfig.nodeRef || serverConfig.physicalNodeRef),
            physicalNodeRef: optionalEnvText(serverConfig.physicalNodeRef || serverConfig.nodeRef)
          })
        };
      }
      if (adapterName === "mihomo-tuic-explicit-restart") {
        assertJpRuntimeTlsIdentity({
          channelRef: channelRefForRuntime,
          serverConfig,
          certificatePath: env.EDGE_MIHOMO_TUIC_CERTIFICATE_PATH,
          privateKeyPath: env.EDGE_MIHOMO_TUIC_PRIVATE_KEY_PATH
        });
        return {
          runtime: "mihomo-tuic",
          runtimeAdapter: createMihomoTuicHostRuntimeAdapter({
            activeConfigPath: env.EDGE_MIHOMO_ACTIVE_CONFIG_PATH,
            candidateConfigPath: env.EDGE_MIHOMO_CANDIDATE_CONFIG_PATH,
            backupDir: env.EDGE_MIHOMO_BACKUP_DIR,
            serviceName: optionalEnvText(env.EDGE_MIHOMO_SERVICE_NAME) || "mihomo-tuic.service",
            mihomoBinary: optionalEnvText(env.EDGE_MIHOMO_BINARY) || "mihomo",
            listener: {
              name: channelRefForRuntime,
              port: env.EDGE_MIHOMO_TUIC_PORT || 443,
              listen: optionalEnvText(env.EDGE_MIHOMO_TUIC_LISTEN) || "0.0.0.0",
              certificate: env.EDGE_MIHOMO_TUIC_CERTIFICATE_PATH,
              privateKey: env.EDGE_MIHOMO_TUIC_PRIVATE_KEY_PATH,
              congestionController: optionalEnvText(env.EDGE_MIHOMO_TUIC_CONGESTION_CONTROLLER) || "bbr",
              alpn: parseCsv(env.EDGE_MIHOMO_TUIC_ALPN, ["h3"]),
              usageController: {
                controllerUrl: firstOptionalEnvText(
                  env.EDGE_MIHOMO_RUNTIME_CONTROLLER_URL,
                  env.EDGE_MIHOMO_USAGE_CONTROLLER_URL,
                  env.EDGE_MIHOMO_EXTERNAL_CONTROLLER_URL
                ),
                secret: firstOptionalEnvText(
                  env.EDGE_MIHOMO_RUNTIME_CONTROLLER_SECRET,
                  env.EDGE_MIHOMO_USAGE_CONTROLLER_SECRET,
                  env.EDGE_MIHOMO_EXTERNAL_CONTROLLER_SECRET
                ) || firstOptionalTextFile(
                  [env.EDGE_MIHOMO_RUNTIME_CONTROLLER_SECRET_FILE, "EDGE_MIHOMO_RUNTIME_CONTROLLER_SECRET_FILE"],
                  [env.EDGE_MIHOMO_USAGE_CONTROLLER_SECRET_FILE, "EDGE_MIHOMO_USAGE_CONTROLLER_SECRET_FILE"],
                  [env.EDGE_MIHOMO_EXTERNAL_CONTROLLER_SECRET_FILE, "EDGE_MIHOMO_EXTERNAL_CONTROLLER_SECRET_FILE"]
                )
              }
            },
            resolveCredentialMaterial: (credentialRef) => edgeCredentialMaterialStore.resolveCredentialMaterial(credentialRef),
            commandRunner: options.edgeRuntimeCommandRunner
          })
        };
      }
      if (adapterName === "sing-box-ss-explicit-restart") {
        return {
          runtime: "sing-box-ss",
          runtimeAdapter: createSingBoxSsHostRuntimeAdapter({
            activeConfigPath: env.EDGE_SING_BOX_ACTIVE_CONFIG_PATH,
            candidateConfigPath: env.EDGE_SING_BOX_CANDIDATE_CONFIG_PATH,
            backupDir: env.EDGE_SING_BOX_BACKUP_DIR,
            serviceName: optionalEnvText(env.EDGE_SING_BOX_SERVICE_NAME) || "sing-box-ss.service",
            singBoxBinary: optionalEnvText(env.EDGE_SING_BOX_BINARY) || "sing-box",
            listener: {
              name: channelRefForRuntime,
              port: env.EDGE_SING_BOX_SS_PORT || 18388,
              listen: optionalEnvText(env.EDGE_SING_BOX_SS_LISTEN) || "0.0.0.0",
              method: optionalEnvText(env.EDGE_SING_BOX_SS_METHOD) || "2022-blake3-aes-256-gcm",
              serverPassword: env.EDGE_SING_BOX_SS_SERVER_PASSWORD,
              v2rayApiListen: optionalEnvText(env.EDGE_SING_BOX_V2RAY_API_LISTEN),
              validationAttempts: env.EDGE_SING_BOX_LISTENER_VALIDATION_ATTEMPTS,
              validationRetryDelayMs: env.EDGE_SING_BOX_LISTENER_VALIDATION_RETRY_DELAY_MS
            },
            resolveCredentialMaterial: (credentialRef) => edgeCredentialMaterialStore.resolveCredentialMaterial(credentialRef),
            commandRunner: options.edgeRuntimeCommandRunner
          })
        };
      }
      if (adapterName === "xray-vless-reality-explicit-restart") {
        return {
          runtime: "xray-vless-reality",
          runtimeAdapter: createXrayVlessRealityHostRuntimeAdapter({
            activeConfigPath: env.EDGE_XRAY_ACTIVE_CONFIG_PATH,
            candidateConfigPath: env.EDGE_XRAY_CANDIDATE_CONFIG_PATH,
            backupDir: env.EDGE_XRAY_BACKUP_DIR,
            serviceName: optionalEnvText(env.EDGE_XRAY_SERVICE_NAME) || "xray-vless-reality.service",
            xrayBinary: optionalEnvText(env.EDGE_XRAY_BINARY) || "xray",
            listener: {
              name: channelRefForRuntime,
              port: env.EDGE_XRAY_VLESS_PORT || 443,
              listen: optionalEnvText(env.EDGE_XRAY_VLESS_LISTEN) || "0.0.0.0",
              flow: optionalEnvText(env.EDGE_XRAY_VLESS_FLOW) || "xtls-rprx-vision",
              dest: env.EDGE_XRAY_VLESS_DEST,
              serverNames: parseCsv(env.EDGE_XRAY_VLESS_SERVER_NAMES, []),
              privateKey: env.EDGE_XRAY_VLESS_REALITY_PRIVATE_KEY,
              shortIds: parseCsv(env.EDGE_XRAY_VLESS_SHORT_IDS, []),
              xver: env.EDGE_XRAY_VLESS_XVER,
              usageStats: {
                statsServer: firstOptionalEnvText(
                  env.EDGE_XRAY_RUNTIME_STATS_SERVER,
                  env.EDGE_XRAY_STATS_SERVER,
                  env.EDGE_XRAY_STATS_API_SERVER
                )
              },
              validationAttempts: env.EDGE_XRAY_LISTENER_VALIDATION_ATTEMPTS,
              validationRetryDelayMs: env.EDGE_XRAY_LISTENER_VALIDATION_RETRY_DELAY_MS
            },
            resolveCredentialMaterial: (credentialRef) => edgeCredentialMaterialStore.resolveCredentialMaterial(credentialRef),
            commandRunner: options.edgeRuntimeCommandRunner,
            hotloadEnabled: !["0", "false", "no", "off", "disabled"].includes(
              (optionalEnvText(env.EDGE_XRAY_HOTLOAD_ENABLED) || "").toLowerCase())
          })
        };
      }
      if (adapterName === "hysteria2-explicit-restart") {
        assertJpRuntimeTlsIdentity({
          channelRef: channelRefForRuntime,
          serverConfig,
          certificatePath: env.EDGE_HYSTERIA2_CERTIFICATE_PATH,
          privateKeyPath: env.EDGE_HYSTERIA2_PRIVATE_KEY_PATH
        });
        return {
          runtime: "hysteria2",
          runtimeAdapter: createHysteria2HostRuntimeAdapter({
            activeConfigPath: env.EDGE_HYSTERIA2_ACTIVE_CONFIG_PATH,
            candidateConfigPath: env.EDGE_HYSTERIA2_CANDIDATE_CONFIG_PATH,
            backupDir: env.EDGE_HYSTERIA2_BACKUP_DIR,
            serviceName: optionalEnvText(env.EDGE_HYSTERIA2_SERVICE_NAME) || "hysteria2.service",
            hysteriaBinary: optionalEnvText(env.EDGE_HYSTERIA2_BINARY) || "hysteria",
            listener: {
              listen: optionalEnvText(env.EDGE_HYSTERIA2_LISTEN) || ":443",
              certificate: env.EDGE_HYSTERIA2_CERTIFICATE_PATH,
              privateKey: env.EDGE_HYSTERIA2_PRIVATE_KEY_PATH,
              trafficStatsListen: optionalEnvText(env.EDGE_HYSTERIA2_TRAFFIC_STATS_LISTEN),
              trafficStatsSecret: env.EDGE_HYSTERIA2_TRAFFIC_STATS_SECRET,
              bandwidth: {
                up: optionalEnvText(env.EDGE_HYSTERIA2_BANDWIDTH_UP),
                down: optionalEnvText(env.EDGE_HYSTERIA2_BANDWIDTH_DOWN)
              },
              ignoreClientBandwidth: optionalEnvText(env.EDGE_HYSTERIA2_IGNORE_CLIENT_BANDWIDTH),
              congestion: {
                type: optionalEnvText(env.EDGE_HYSTERIA2_CONGESTION_TYPE),
                bbrProfile: optionalEnvText(env.EDGE_HYSTERIA2_CONGESTION_BBR_PROFILE)
              },
              quic: {
                initStreamReceiveWindow: optionalEnvPositiveInteger(env.EDGE_HYSTERIA2_QUIC_INIT_STREAM_RECEIVE_WINDOW),
                maxStreamReceiveWindow: optionalEnvPositiveInteger(env.EDGE_HYSTERIA2_QUIC_MAX_STREAM_RECEIVE_WINDOW),
                initConnReceiveWindow: optionalEnvPositiveInteger(env.EDGE_HYSTERIA2_QUIC_INIT_CONN_RECEIVE_WINDOW),
                maxConnReceiveWindow: optionalEnvPositiveInteger(env.EDGE_HYSTERIA2_QUIC_MAX_CONN_RECEIVE_WINDOW),
                maxIdleTimeout: optionalEnvText(env.EDGE_HYSTERIA2_QUIC_MAX_IDLE_TIMEOUT),
                maxIncomingStreams: optionalEnvPositiveInteger(env.EDGE_HYSTERIA2_QUIC_MAX_INCOMING_STREAMS),
                disablePathMTUDiscovery: optionalEnvText(env.EDGE_HYSTERIA2_QUIC_DISABLE_PATH_MTU_DISCOVERY)
              },
              udpIdleTimeout: optionalEnvText(env.EDGE_HYSTERIA2_UDP_IDLE_TIMEOUT),
              sniff: {
                enabled: envFlag(env.EDGE_HYSTERIA2_SNIFF_ENABLED),
                rewriteDomain: envFlag(env.EDGE_HYSTERIA2_SNIFF_REWRITE_DOMAIN),
                tcpPorts: optionalEnvText(env.EDGE_HYSTERIA2_SNIFF_TCP_PORTS),
                udpPorts: optionalEnvText(env.EDGE_HYSTERIA2_SNIFF_UDP_PORTS)
              },
              outbound: {
                mode: optionalEnvPositiveInteger(env.EDGE_HYSTERIA2_OUTBOUND_MODE)
              },
              validationAttempts: env.EDGE_HYSTERIA2_LISTENER_VALIDATION_ATTEMPTS,
              validationRetryDelayMs: env.EDGE_HYSTERIA2_LISTENER_VALIDATION_RETRY_DELAY_MS
            },
            resolveCredentialMaterial: (credentialRef) => edgeCredentialMaterialStore.resolveCredentialMaterial(credentialRef),
            commandRunner: options.edgeRuntimeCommandRunner
          })
        };
      }
      return {
        runtime: edgeRuntime,
        runtimeAdapter: null
      };
    };
    const lifecycleEntries = edgeChannelRefs.map((channelRefForRuntime) => {
      const runtimeBinding = createRuntimeAdapterForChannel(channelRefForRuntime);
      if (channelRefForRuntime === edgeChannelRef) {
        edgeRuntime = runtimeBinding.runtime;
        edgeRuntimeAdapter = runtimeBinding.runtimeAdapter;
      }
      return {
        channelRef: channelRefForRuntime,
        service: createOrderCredentialLifecycleService({
          channelRef: channelRefForRuntime,
          runtime: runtimeBinding.runtime,
          nowFn: options.edgeLifecycleNowFn || options.userPortalNowFn,
          listOrders: () => mergeEdgeCredentialOrders(
            durableEdgeCredentialOrders({
              controlStore: platformControlStore,
              materialStore: edgeCredentialMaterialStore,
              nodeId: channelRefForRuntime
            }),
            portalEdgeCredentialOrdersForChannel(channelRefForRuntime)
          ),
          listCurrentCredentials: () => currentCredentialSummariesForChannel(channelRefForRuntime),
          executeProductionMutation: envFlag(env.EDGE_CREDENTIAL_LIFECYCLE_EXECUTE_PRODUCTION_MUTATION),
          runtimeAdapter: runtimeBinding.runtimeAdapter,
          receiptStore: platformControlStore
        })
      };
    });
    edgeLifecycleService = edgeLifecycleService || (
      lifecycleEntries.length === 1
        ? lifecycleEntries[0].service
        : createOrderCredentialLifecycleFanoutService({ services: lifecycleEntries })
    );
  }
  // walletFirstRegistrationEnabled is a hard false in the legacy runtime
  // (the wallet-first model is deprecated); the portal access service
  // receives the same value state.mjs passes.
  const walletFirstRegistrationEnabled = false;
  platformPortalAccessRequests = options.platformPortalAccessRequests || createPortalAccessRequestService({
    runtimeCore: subscriptionCore,
    controlStore: platformControlStore,
    nowFn: options.userPortalNowFn,
    walletFirstRegistrationEnabled,
    edgeCredentialIssuer,
    edgeLifecycleService,
    edgeDesiredStateNotifier,
    refreshCooldownMs: portalRefreshCooldownMs,
    subscriptionLinkResetEnabled: portalSubscriptionLinkResetEnabled,
    autoIssuance: {
      enabled: autoIssuanceEnabled,
      nodeId: optionalEnvText(env.USER_PORTAL_AUTO_ISSUANCE_NODE_ID),
      channelRefs: autoIssuanceChannelRefs,
      reviewedByRef: optionalEnvText(env.USER_PORTAL_AUTO_ISSUANCE_REVIEWED_BY_REF) || "portal_auto_issuer",
      monthlyLimits: {
        trial: optionalEnvPositiveInteger(env.USER_PORTAL_AUTO_ISSUANCE_7D_MONTHLY_LIMIT),
        monthly: optionalEnvPositiveInteger(env.USER_PORTAL_AUTO_ISSUANCE_30D_MONTHLY_LIMIT)
      }
    },
    deferEdgeLifecycle: envFlag(env.EDGE_CREDENTIAL_LIFECYCLE_DEFER_RESPONSE)
  });
  const platformTrafficAccounting = options.platformTrafficAccounting || createTrafficAccountingService({
    controlStore: platformControlStore,
    nowFn: options.trafficAccountingNowFn,
    // Metering takeover: default null (local). When BWH env sets
    // PLATFORM_METERING_WORKER_ORIGIN + _WRITE_TOKEN, cumulative
    // observations record only on the Worker/D1, no dual write.
    remoteCumulativeRecorder: options.remoteCumulativeRecorder
      ?? meteringWorkerRecorderFromEnv(env, options.meteringWorkerFetch)
  });
  const orderUsageQuotaLifecycleGate = options.orderUsageQuotaLifecycleGate || (
    platformPortalAccessRequests
      ? createOrderUsageQuotaLifecycleGate({
        orderLifecycleService: platformPortalAccessRequests
      })
      : null
  );
  const edgeUsageCollectors = Array.isArray(options.edgeUsageCollectors)
    ? options.edgeUsageCollectors
    : createEnvEdgeUsageCollectors({
      env,
      proxyConfig,
      edgeChannelRefs,
      hysteria2TrafficReader: options.hysteria2TrafficReader,
      fetchFn: options.edgeUsageFetch,
      xrayStatsCommandRunner: options.edgeUsageCommandRunner || options.edgeRuntimeCommandRunner,
      nowFn: options.usageCollectorNowFn,
      collectionScope: trafficUsageCollectionScope,
      scopedVlessUsageSources
    });
  const edgeUsageAccounting = options.edgeUsageAccounting || (
    edgeUsageCollectors.length > 0
      ? createRuntimeUsageAccountingService({
        collectors: edgeUsageCollectors,
        accounting: platformTrafficAccounting,
        trafficSupplyLifecycleGate: orderUsageQuotaLifecycleGate,
        collectionScope: trafficUsageCollectionScope || undefined,
        beforeRecordGuard: trafficUsageCollectionScope ? options.trafficUsageCollectionAdmission : undefined
      })
      : null
  );
  // Periodic usage collection (metering): only when collectors are
  // configured (EDGE_USAGE_COLLECTOR_ENABLED) and not opted out.
  if (edgeUsageAccounting && typeof edgeUsageAccounting.start === "function"
      && !envFlag(env.EDGE_USAGE_COLLECT_SCHEDULE_DISABLED)) {
    const intervalMs = Number(env.EDGE_USAGE_COLLECT_INTERVAL_MS);
    edgeUsageAccounting.start({
      intervalMs: Number.isSafeInteger(intervalMs) && intervalMs >= 5_000
        ? intervalMs : 60_000
    });
  }
  const trafficCollectorStatusStore = options.trafficCollectorStatusStore || (
    trafficCollectorStatusPath
      ? createFileTrafficCollectorStatusStore({
        filePath: trafficCollectorStatusPath
      })
      : null
  );
  const japanTuicRepairObservationStore = options.japanTuicRepairObservationStore || (
    japanTuicRepairObservationPath
      ? createJapanTuicRepairObservationStore({
        filePath: japanTuicRepairObservationPath
      })
      : null
  );

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    let firstError;
    try { edgeUsageAccounting?.stop?.(); } catch (error) { firstError ||= error; }
    if (ownsControlStore) {
      try { platformControlStore.close(); } catch (error) { firstError ||= error; }
    }
    if (ownsSubscriptionStore && subscriptionStore) {
      try { subscriptionStore.close(); } catch (error) { firstError ||= error; }
    }
    if (firstError) throw firstError;
  }

  return {
    platform: {
      userPortalRoutesEnabled,
      portalAccessRequests: platformPortalAccessRequests,
      controlStore: platformControlStore,
      edgeCredentialMaterialStore,
      edgeCredentialIssuer,
      edgeLifecycleService,
      edgeRuntimeAdapter,
      trafficAccounting: platformTrafficAccounting,
      orderUsageQuotaLifecycleGate,
      edgeUsageCollectors,
      edgeUsageAccounting,
      trafficCollectorStatusStore,
      japanTuicRepairObservationStore
    },
    close
  };
}
