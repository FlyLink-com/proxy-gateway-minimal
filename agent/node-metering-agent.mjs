// Standalone node-side metering agent (JP child node).
//
// The BWH collectors live inside the BWH Express process
// (scripts/lib/traffic-collector-runtime.mjs createEnvEdgeUsageCollectors); a child node has no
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
// BWH). The same agent serves any node by parameter (JP first;
// BWH channel set maps to node-bwh-us-a for compatibility only --
// BWH is being retired at expiry, no BWH-specific code here).
//
// Node-level ledger (phase 1): each run also reads the NIC
// cumulative rx/tx counters (/proc/net/dev) and reports them plus
// per-collector heartbeats to POST /v1/internal/metering/
// node-counters, even at zero user traffic, so a dead collector is
// distinguishable from an idle node. Node-counter failure does not
// fail the run (user quota metering is primary); its absence is
// what the Worker stall evaluator alerts on.
//
// Env (node-local, 0600 EnvironmentFile; values never logged):
//   NODE_METERING_CHANNELS          csv hy2,tuic,vless (default JP)
//   NODE_METERING_SOURCE_PREFIX     default "jp01"
//   PLATFORM_METERING_WORKER_ORIGIN / _WRITE_TOKEN / _INGRESS_KEY
//                                   (write token = this node's token;
//                                   NODE_API_TOKEN from the skeleton
//                                   enroll env file wins over the
//                                   legacy _WRITE_TOKEN name)
//   NODE_METERING_OK_FILE           success marker for the skeleton
//                                   agent's metering receipt (systemd
//                                   template sets
//                                   /var/lib/flylink-node/node-metering.ok);
//                                   touched only on a fully
//                                   successful non-dry run
//   EDGE_HYSTERIA2_TRAFFIC_STATS_LISTEN / _SECRET
//   EDGE_MIHOMO_USAGE_CONTROLLER_URL (default http://127.0.0.1:19090)
//   EDGE_MIHOMO_USAGE_CONTROLLER_SECRET
//   EDGE_CREDENTIAL_MATERIAL_PATH   TUIC uuid mapping store (sync-fed)
//   EDGE_XRAY_BINARY                default /opt/xray/bin/xray
//   EDGE_XRAY_STATS_SERVER          default 127.0.0.1:10085
//   NODE_METERING_TUIC_STATE_PATH   default /var/lib/flylink-node-metering/tuic-delta-state.json
//   NODE_METERING_NODE_REF          canonical node ref (derived
//                                   from known channel sets when unset)
//   NODE_METERING_INTERFACE         NIC name (default: default-route
//                                   interface, else first non-lo)
//   NODE_METERING_NODE_COUNTERS=0   disable NIC/heartbeat reporting
//   NODE_METERING_BASELINE=1        CLEAN RESTART, one run only:
//                                   every observation is sent with
//                                   baseline=true; the Worker moves
//                                   cursors / discards deltas and
//                                   records nothing, so outage-window
//                                   traffic is waived, never lumped
//                                   into the current cycle. Unset it
//                                   immediately after that one run.
//   NODE_METERING_DRY_RUN=1         collect + count, record nothing,
//                                   and WITHOUT side effects: the hy2
//                                   reader's clear flag is stripped
//                                   (no read-and-clear) and the TUIC
//                                   delta state store is read-only
//                                   (cursor not advanced), so a dry
//                                   run never eats a minute of usage.
//                                   xray statsquery is cumulative and
//                                   already read-only.
import {
  mkdirSync, readFileSync, renameSync, writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { createHysteria2UsageCollector }
  from "../shared/edge-node/hysteria2-usage-collector.mjs";
import { createMihomoTuicUsageCollector }
  from "../shared/edge-node/mihomo-tuic-usage-collector.mjs";
import { createXrayVlessUsageCollector }
  from "../shared/edge-node/xray-vless-usage-collector.mjs";
import {
  createFileMihomoConnectionDeltaStateStore,
  createMihomoConnectionDeltaUsageReader,
} from "../shared/edge-node/mihomo-connection-delta-usage-reader.mjs";
import { createXrayStatsCliUsageSnapshotReader }
  from "../shared/edge-node/xray-stats-cli-usage-reader.mjs";
import { meteringWorkerRecorderFromEnv }
  from "../shared/edge-node/metering-worker-client.mjs";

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
  const nodeRef = resolveNodeRef(env, channels);
  return {
    channels: { hy2: channels[0], tuic: channels[1], vless: channels[2] },
    sourceRefs: {
      hy2: `${prefix}_hysteria2_traffic_stats_delta_v1`,
      tuic: `${prefix}_mihomo_connection_delta_v1`,
      vless: `${prefix}_xray_statsquery_user_traffic_cumulative_v1`,
    },
    nodeRef,
    baseline: env?.NODE_METERING_BASELINE === "1",
    nodeCountersEnabled: env?.NODE_METERING_NODE_COUNTERS !== "0"
      && nodeRef !== null,
    interfaceName: String(env?.NODE_METERING_INTERFACE ?? "").trim() || null,
  };
}

export const NODE_METERING_AGENT_VERSION = "node-metering-agent/2";

export const DEFAULT_METERING_OK_FILE =
  "/var/lib/flylink-node/node-metering.ok";

// One token name across the node: NODE_API_TOKEN (skeleton enroll
// env file, loaded last by the unit templates) wins over the legacy
// PLATFORM_METERING_WORKER_WRITE_TOKEN.
export function resolveMeteringToken(env = process.env) {
  return String(env?.NODE_API_TOKEN || "").trim()
    || String(env?.PLATFORM_METERING_WORKER_WRITE_TOKEN || "").trim();
}

export function writeSuccessMarker(path, deps = {}) {
  const write = deps.writeFileSync ?? writeFileSync;
  const mkdir = deps.mkdirSync ?? mkdirSync;
  const rename = deps.renameSync ?? renameSync;
  mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  write(tmp, `${new Date(deps.nowMs ?? Date.now()).toISOString()}\n`,
    { mode: 0o644 });
  rename(tmp, path);
  return path;
}

// Canonical node ref per known channel set. Unknown channel sets
// require an explicit NODE_METERING_NODE_REF; without one, node
// counters stay disabled rather than guessing an identity.
const KNOWN_CHANNEL_SETS = [
  { nodeRef: "node-vultr-jp-01", channels: DEFAULT_NODE_METERING_CHANNELS },
  { nodeRef: "node-bwh-us-a", channels: [
    "channel-vultr-a-hy2", "channel-vultr-a-tuic",
    "channel-vultr-a-vless-reality-tcp"] },
];
export function resolveNodeRef(env, channels) {
  const explicit = String(env?.NODE_METERING_NODE_REF ?? "").trim();
  if (explicit) {
    if (!SAFE_REF.test(explicit)) {
      throw new Error("NODE_METERING_NODE_REF is invalid");
    }
    return explicit;
  }
  const known = KNOWN_CHANNEL_SETS.find((entry) =>
    entry.channels.every((channel, i) => channels[i] === channel));
  return known?.nodeRef ?? null;
}

// /proc/net/dev parser: { iface: {rxBytes, txBytes} } cumulative
// since boot. Columns after "iface:": rx bytes is field 1, tx
// bytes is field 9.
export function parseProcNetDev(text) {
  const out = {};
  for (const line of String(text ?? "").split("\n")) {
    const match = /^\s*([^:\s]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    const fields = match[2].trim().split(/\s+/).map(Number);
    if (fields.length < 16 || fields.some((n) => !Number.isFinite(n))) {
      continue;
    }
    out[match[1]] = { rxBytes: fields[0], txBytes: fields[8] };
  }
  return out;
}

// Default-route interface from /proc/net/route (destination
// 00000000, lowest metric wins).
export function parseDefaultRouteInterface(text) {
  let best = null;
  for (const line of String(text ?? "").split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 8 || fields[1] !== "00000000") continue;
    const metric = Number(fields[6]);
    if (!best || metric < best.metric) best = { iface: fields[0], metric };
  }
  return best?.iface ?? null;
}

export function readNicCounter({ env = {}, deps = {} } = {}) {
  const readText = deps.readTextFile
    ?? ((path) => readFileSync(path, "utf8"));
  const devText = deps.procNetDevText
    ?? readText(env.NODE_METERING_PROC_NET_DEV || "/proc/net/dev");
  const counters = parseProcNetDev(devText);
  // M5: an explicitly configured (or default-route) interface with
  // no counters is an ERROR (nic heartbeat reports it), never a
  // silent fallback to some other interface (docker0 etc. would
  // quietly corrupt the provider-quota ledger).
  let iface = String(env.NODE_METERING_INTERFACE ?? "").trim() || null;
  const explicit = iface !== null;
  if (!iface) {
    try {
      const routeText = deps.procNetRouteText
        ?? readText(env.NODE_METERING_PROC_NET_ROUTE || "/proc/net/route");
      iface = parseDefaultRouteInterface(routeText);
    } catch { iface = null; }
  }
  if (!iface) {
    throw new Error(
      "no default-route interface; set NODE_METERING_INTERFACE");
  }
  if (!counters[iface]) {
    throw new Error(
      `${explicit ? "configured" : "default-route"} interface `
      + `${iface} has no counters in /proc/net/dev`);
  }
  let bootId = null;
  try {
    bootId = String(deps.bootIdText
      ?? readText(env.NODE_METERING_BOOT_ID_PATH
        || "/proc/sys/kernel/random/boot_id")).trim() || null;
    if (bootId && !SAFE_REF.test(bootId)) bootId = null;
  } catch { bootId = null; }
  return { interfaceName: iface, ...counters[iface], bootId };
}

// TUIC uuid -> credentialRef map from the material store that
// credential-material-sync maintains (same derivation as
// mihomoMaterialCredentialMap in scripts/lib/traffic-collector-runtime.mjs). Missing/unreadable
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
// as createHysteria2TrafficStatsReader in scripts/lib/traffic-collector-runtime.mjs.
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
  const config = resolveNodeMeteringConfig(env);
  const recorder = deps.recorder
    ?? (dryRun ? null : meteringWorkerRecorderFromEnv({
      ...env,
      PLATFORM_METERING_WORKER_WRITE_TOKEN: resolveMeteringToken(env),
    }, deps.fetchFn));
  if (!dryRun && !recorder) {
    throw new Error(
      "PLATFORM_METERING_WORKER_ORIGIN and NODE_API_TOKEN "
      + "(or PLATFORM_METERING_WORKER_WRITE_TOKEN) are required");
  }
  const collectors = deps.collectors ?? buildCollectors(env, deps);
  const summary = {};
  const heartbeats = [];
  let ok = true;
  for (const collector of collectors) {
    let collected;
    try {
      collected = await collector.collect({});
    } catch {
      collected = { ok: false, status: "collector_threw", observations: [] };
    }
    const observations = Array.isArray(collected?.observations)
      ? collected.observations : [];
    let recorded = 0;
    let failed = 0;
    const recordStatuses = [];
    for (const observation of observations) {
      if (dryRun) { recorded += 1; continue; }
      const record = {
        ...observation, sourceRef: collector.sourceRef,
        ...(config.baseline ? { baseline: true } : {}),
      };
      try {
        const result = collected.accountingMode === "cumulative"
          ? await recorder(record)
          : await recorder.recordDelta(record);
        if (typeof result?.status === "string") {
          recordStatuses.push(result.status);
        }
        recorded += 1;
      } catch { failed += 1; }
    }
    const collectorOk = collected?.ok !== false && failed === 0;
    if (!collectorOk) ok = false;
    summary[collector.key] = {
      ok: collected?.ok !== false,
      status: collected?.status ?? null,
      accountingMode: collected?.accountingMode ?? null,
      observations: observations.length,
      recorded, failed, recordStatuses,
      ...(config.baseline ? { baseline: true } : {}),
    };
    heartbeats.push({
      collectorKey: `user:${collector.key}`,
      ok: collectorOk,
      ...(collectorOk ? {} : {
        errorCode: typeof collected?.status === "string"
          && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(collected.status)
          ? collected.status : "collector_error",
      }),
    });
  }

  // Node-level ledger: NIC cumulative counters + heartbeats, every
  // run, zero traffic included. Failure here is reported in the
  // summary but does not fail user metering; missing heartbeats are
  // exactly what the Worker stall evaluator alerts on.
  if (config.nodeCountersEnabled) {
    const observedAt = deps.observedAt
      ?? new Date(deps.nowFn ? deps.nowFn() : Date.now()).toISOString();
    let nic = null;
    try {
      nic = (deps.readNicCounter ?? readNicCounter)({ env, deps });
      heartbeats.push({ collectorKey: "nic", ok: true });
    } catch {
      heartbeats.push({
        collectorKey: "nic", ok: false, errorCode: "nic_read_failed",
      });
    }
    const payload = {
      nodeRef: config.nodeRef,
      observedAt,
      bootId: nic?.bootId ?? null,
      agentVersion: NODE_METERING_AGENT_VERSION,
      counters: nic ? [{
        kind: "nic",
        key: nic.interfaceName,
        trafficClass: "nic",
        sourceRef: "node_nic_cumulative_v1",
        cumulativeRxBytes: nic.rxBytes,
        cumulativeTxBytes: nic.txBytes,
      }] : [],
      heartbeats,
    };
    if (dryRun) {
      summary.nodeCounters = {
        ok: nic !== null, dryRun: true, nodeRef: config.nodeRef,
        interfaceName: nic?.interfaceName ?? null,
        heartbeats: heartbeats.length,
      };
    } else if (typeof recorder?.recordNodeCounters !== "function") {
      summary.nodeCounters = {
        ok: false, status: "recorder_unsupported",
        nodeRef: config.nodeRef,
      };
    } else {
      try {
        const result = await recorder.recordNodeCounters(payload);
        summary.nodeCounters = {
          ok: true, nodeRef: config.nodeRef,
          interfaceName: nic?.interfaceName ?? null,
          counters: result?.counters ?? [],
          heartbeats: heartbeats.length,
        };
      } catch (error) {
        summary.nodeCounters = {
          ok: false, nodeRef: config.nodeRef,
          status: typeof error?.code === "string"
            ? error.code : "node_counters_failed",
        };
      }
    }
  }
  // Success marker for the skeleton agent's metering receipt:
  // only when every collector recorded cleanly AND the node-counter
  // heartbeat actually reached the Worker (when enabled). A failed
  // run leaves the marker stale so readiness lapses.
  const countersOk = !config.nodeCountersEnabled
    || summary.nodeCounters?.ok === true;
  let marker = null;
  const markerPath = String(env.NODE_METERING_OK_FILE || "").trim();
  if (ok && countersOk && !dryRun && markerPath) {
    marker = writeSuccessMarker(markerPath, deps);
  }
  return {
    ok, dryRun, baseline: config.baseline, summary,
    ...(marker ? { marker } : {}),
  };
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
