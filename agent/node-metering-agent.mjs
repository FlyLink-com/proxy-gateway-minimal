// Standalone node-side metering agent (JP child node).
//
// The BWH collectors live inside the BWH Express process
// (server/state.mjs createEnvEdgeUsageCollectors); a child node has no
// Express, so this agent wires the SAME collector/reader modules and
// the SAME metering-worker-client into a one-shot process meant to run
// from a systemd timer (1 minute, see ops/jp-node/systemd/). No
// protocol parsing is reimplemented here.
//
// Accounting modes follow the existing collectors, not wishful
// thinking: xray stats = cumulative counters, hysteria2 traffic stats
// = read-and-clear delta (the existing collector passes clear=1),
// mihomo /connections = per-connection delta with TUIC uuid ->
// credentialRef mapping from the credential-sync material store.
// TUIC delta state is file-backed: a timer spawns a fresh process
// every minute, so in-memory state would warm up (and drop) forever.
//
// Channels and source refs are parameterised. Defaults are the JP
// node (channel-vultr-jp-01-* with jp01_* source refs so JP samples
// are distinguishable in the ledger and never share a cursor with
// BWH); nothing here changes BWH behaviour, which keeps running its
// in-process collectors until separately migrated.
//
// Env (node-local, 0600 EnvironmentFile; values never logged):
//   NODE_METERING_CHANNELS          csv hy2,tuic,vless (default JP)
//   NODE_METERING_SOURCE_PREFIX     default "jp01"
//   PLATFORM_METERING_WORKER_ORIGIN / _WRITE_TOKEN / _INGRESS_KEY
//                                   (write token = this node's token
//                                   once INTERNAL_NODE_TOKENS_JSON is
//                                   configured on the Worker)
//   EDGE_HYSTERIA2_TRAFFIC_STATS_LISTEN / _SECRET
//   EDGE_MIHOMO_USAGE_CONTROLLER_URL (default http://127.0.0.1:19090)
//   EDGE_MIHOMO_USAGE_CONTROLLER_SECRET
//   EDGE_CREDENTIAL_MATERIAL_PATH   TUIC uuid mapping store (sync-fed)
//   EDGE_XRAY_BINARY                default /opt/xray/bin/xray
//   EDGE_XRAY_STATS_SERVER          default 127.0.0.1:10085
//   NODE_METERING_TUIC_STATE_PATH   default /var/lib/flylink-node-metering/tuic-delta-state.json
//   NODE_METERING_DRY_RUN=1         collect + count, record nothing,
//                                   and WITHOUT side effects: the hy2
//                                   reader's clear flag is stripped
//                                   (no read-and-clear) and the TUIC
//                                   delta state store is read-only
//                                   (cursor not advanced), so a dry
//                                   run never eats a minute of usage.
//                                   xray statsquery is cumulative and
//                                   already read-only.
import { readFileSync, renameSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createHysteria2UsageCollector }
  from "../server/services/edge/hysteria2-usage-collector.mjs";
import { createMihomoTuicUsageCollector }
  from "../server/services/edge/mihomo-tuic-usage-collector.mjs";
import { createXrayVlessUsageCollector }
  from "../server/services/edge/xray-vless-usage-collector.mjs";
import {
  createFileMihomoConnectionDeltaStateStore,
  createMihomoConnectionDeltaUsageReader,
} from "../server/services/edge/mihomo-connection-delta-usage-reader.mjs";
import { createXrayStatsCliUsageSnapshotReader }
  from "../server/services/edge/xray-stats-cli-usage-reader.mjs";
import { meteringWorkerRecorderFromEnv }
  from "../server/services/platform/metering-worker-client.mjs";

export const DEFAULT_NODE_METERING_CHANNELS = Object.freeze([
  "channel-vultr-jp-01-hy2",
  "channel-vultr-jp-01-tuic",
  "channel-vultr-jp-01-vless-reality-tcp",
]);

const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function resolveNodeMeteringConfig(env = process.env) {
  const raw = String(env?.NODE_METERING_CHANNELS ?? "").trim();
  const channels = raw
    ? raw.split(",").map((c) => c.trim()).filter(Boolean)
    : [...DEFAULT_NODE_METERING_CHANNELS];
  if (channels.length !== 3 || new Set(channels).size !== 3
      || channels.some((c) => !SAFE_REF.test(c))) {
    throw new Error(
      "NODE_METERING_CHANNELS must be exactly 3 distinct channel refs "
      + "in hy2,tuic,vless order");
  }
  const prefix = String(env?.NODE_METERING_SOURCE_PREFIX ?? "jp01").trim()
    || "jp01";
  if (!SAFE_REF.test(prefix)) {
    throw new Error("NODE_METERING_SOURCE_PREFIX is invalid");
  }
  return {
    channels: { hy2: channels[0], tuic: channels[1], vless: channels[2] },
    sourceRefs: {
      hy2: `${prefix}_hysteria2_traffic_stats_delta_v1`,
      tuic: `${prefix}_mihomo_connection_delta_v1`,
      vless: `${prefix}_xray_statsquery_user_traffic_cumulative_v1`,
    },
  };
}

// TUIC uuid -> credentialRef map from the material store that
// credential-material-sync maintains (same derivation as
// mihomoMaterialCredentialMap in server/state.mjs). Missing/unreadable
// store yields an empty map; the collector then reports unresolved
// instead of crashing the agent. Material values never leave process.
export function tuicCredentialMapFromStore(storePath, channelRef) {
  if (!storePath || !channelRef) return {};
  let parsed;
  try { parsed = JSON.parse(readFileSync(storePath, "utf8")); }
  catch { return {}; }
  const records = Array.isArray(parsed)
    ? parsed : (Array.isArray(parsed?.records) ? parsed.records : []);
  const suffix = `_${channelRef}`;
  const map = {};
  for (const record of records) {
    const credentialRef = String(record?.credentialRef ?? "").trim();
    const runtimeUser = String(record?.material?.uuid ?? "").trim();
    if (credentialRef.endsWith(suffix) && runtimeUser) {
      map[runtimeUser] = credentialRef;
    }
  }
  return map;
}

// Hysteria2 traffic-stats HTTP reader (loopback only), same contract
// as createHysteria2TrafficStatsReader in server/state.mjs.
export function createHy2TrafficReader({ listen, secret, fetchFn = globalThis.fetch } = {}) {
  const raw = String(listen ?? "").trim();
  if (!raw) throw new Error("EDGE_HYSTERIA2_TRAFFIC_STATS_LISTEN is required");
  const url = new URL(raw.includes("://") ? raw : `http://${raw}`);
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "http:"
      || !["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
    throw new Error("Hysteria2 traffic stats API must be loopback-only HTTP");
  }
  if (!url.pathname || url.pathname === "/") url.pathname = "/traffic";
  return async function readHy2Traffic({ clear } = {}) {
    const target = new URL(url.toString());
    if (clear === true) target.searchParams.set("clear", "1");
    const response = await fetchFn(target, {
      headers: secret ? { Authorization: secret } : {},
      signal: AbortSignal.timeout(10_000),
    });
    if (!response?.ok) {
      throw new Error(`Hysteria2 traffic stats request failed: HTTP ${response?.status}`);
    }
    return response.json();
  };
}

// TUIC delta state store wrapper: dry-run writes are dropped (cursor
// not advanced); a corrupt state file (JSON parse failure) self-heals
// by backing the bad file aside and reporting no state, so the reader
// warm-up path rebuilds it instead of erroring every minute until a
// human deletes it. In dry-run the corrupt file is left untouched.
export function wrapTuicStateStore(store, { dryRun = false, statePath = "" } = {}) {
  return {
    async read() {
      try {
        return await store.read();
      } catch (error) {
        if (error instanceof SyntaxError) {
          if (!dryRun && statePath) {
            try {
              renameSync(statePath,
                `${statePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`);
            } catch { /* next write overwrites via atomic rename */ }
          }
          return null;
        }
        throw error;
      }
    },
    async write(nextState) {
      if (dryRun) return;
      return store.write(nextState);
    },
  };
}

export function buildCollectors(env, deps = {}) {
  const dryRun = env.NODE_METERING_DRY_RUN === "1";
  const config = resolveNodeMeteringConfig(env);
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const hy2BaseReader = deps.hy2TrafficReader ?? createHy2TrafficReader({
    listen: env.EDGE_HYSTERIA2_TRAFFIC_STATS_LISTEN,
    secret: String(env.EDGE_HYSTERIA2_TRAFFIC_STATS_SECRET ?? "").trim(),
    fetchFn,
  });
  const hy2 = createHysteria2UsageCollector({
    channelRef: config.channels.hy2,
    // The collector always asks for read-and-clear; in dry-run strip
    // clear so the counters survive for the next real collection.
    trafficReader: dryRun
      ? (args) => hy2BaseReader({ ...args, clear: false })
      : hy2BaseReader,
    nowFn: deps.nowFn,
  });
  const tuicStatePath = String(env.NODE_METERING_TUIC_STATE_PATH ?? "").trim()
    || "/var/lib/flylink-node-metering/tuic-delta-state.json";
  const tuicStateStore = wrapTuicStateStore(
    deps.tuicStateStore
      ?? createFileMihomoConnectionDeltaStateStore({
        statePath: tuicStatePath,
      }),
    { dryRun, statePath: deps.tuicStateStore ? "" : tuicStatePath });
  const tuic = createMihomoTuicUsageCollector({
    channelRef: config.channels.tuic,
    sourceRef: config.sourceRefs.tuic,
    snapshotReader: deps.tuicSnapshotReader ?? ((args) =>
      createMihomoConnectionDeltaUsageReader({
        controllerUrl: String(env.EDGE_MIHOMO_USAGE_CONTROLLER_URL ?? "").trim()
          || "http://127.0.0.1:19090",
        metricsPath: "/connections",
        sourceRef: config.sourceRefs.tuic,
        controllerSecret:
          String(env.EDGE_MIHOMO_USAGE_CONTROLLER_SECRET ?? "").trim(),
        // Rebuilt per poll so newly synced credentials resolve.
        credentialRefByRuntimeUser: tuicCredentialMapFromStore(
          String(env.EDGE_CREDENTIAL_MATERIAL_PATH ?? "").trim(),
          config.channels.tuic),
        stateStore: tuicStateStore,
        fetchFn,
        nowFn: deps.nowFn,
      })(args)),
    nowFn: deps.nowFn,
  });
  const vless = createXrayVlessUsageCollector({
    channelRef: config.channels.vless,
    snapshotReader: deps.xraySnapshotReader
      ?? createXrayStatsCliUsageSnapshotReader({
        xrayBinary: String(env.EDGE_XRAY_BINARY ?? "").trim()
          || "/opt/xray/bin/xray",
        statsServer: String(env.EDGE_XRAY_STATS_SERVER ?? "").trim()
          || "127.0.0.1:10085",
        nowFn: deps.nowFn,
      }),
  });
  return [
    { key: "hy2", sourceRef: config.sourceRefs.hy2, collect: hy2.collect },
    { key: "tuic", sourceRef: config.sourceRefs.tuic, collect: tuic.collect },
    { key: "vless", sourceRef: config.sourceRefs.vless, collect: vless.collect },
  ];
}

// Collect once and record every observation. Cumulative observations
// go to the cumulative endpoint, delta to the delta endpoint, via the
// existing metering-worker-client. Source refs are remapped to the
// node-specific refs here (collectors hardcode BWH-era names); the
// channel on each observation must already be this node's channel.
export async function runNodeMeteringOnce({ env = process.env, deps = {} } = {}) {
  const dryRun = env.NODE_METERING_DRY_RUN === "1";
  const recorder = deps.recorder
    ?? (dryRun ? null : meteringWorkerRecorderFromEnv(env, deps.fetchFn));
  if (!dryRun && !recorder) {
    throw new Error(
      "PLATFORM_METERING_WORKER_ORIGIN and _WRITE_TOKEN are required");
  }
  const collectors = deps.collectors ?? buildCollectors(env, deps);
  const summary = {};
  let ok = true;
  for (const collector of collectors) {
    const collected = await collector.collect({});
    const observations = Array.isArray(collected?.observations)
      ? collected.observations : [];
    let recorded = 0;
    let failed = 0;
    for (const observation of observations) {
      if (dryRun) { recorded += 1; continue; }
      const record = { ...observation, sourceRef: collector.sourceRef };
      try {
        if (collected.accountingMode === "cumulative") {
          await recorder(record);
        } else {
          await recorder.recordDelta(record);
        }
        recorded += 1;
      } catch { failed += 1; }
    }
    if (collected?.ok === false || failed > 0) ok = false;
    summary[collector.key] = {
      ok: collected?.ok !== false,
      status: collected?.status ?? null,
      accountingMode: collected?.accountingMode ?? null,
      observations: observations.length,
      recorded, failed,
    };
  }
  return { ok, dryRun, summary };
}

if (process.argv[1]
    && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runNodeMeteringOnce()
    .then((result) => {
      console.log(JSON.stringify(result));
      if (!result.ok) process.exitCode = 1;
    })
    .catch((error) => {
      console.error(JSON.stringify({
        ok: false,
        error: String(error?.message || error).slice(0, 200),
      }));
      process.exitCode = 1;
    });
}
