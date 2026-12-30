// Child-node skeleton agent (phase 1, 2026-12-28).
//
// Runs on the node host (systemd timer, 1 min). Jobs:
//   enroll   one-time: NODE_INSTALL_TOKEN -> per-node API token +
//            protector key, written to NODE_SKELETON_ENV_FILE (0600),
//            never printed. The install token is single-use; after
//            enroll the agent authenticates with the API token.
//   config   pull own channels/server configs (config.read scope)
//   backfill drive own stock-carrier backfill chunks until done
//            (bounded per run; progress lives server-side)
//   receipts report listener (protocol ports actually listening),
//            sync (credential-sync success marker fresh), metering
//            (metering success marker fresh), version (component
//            versions from env), heartbeat. The Worker promotes the
//            node to ready only when listener+sync+metering are
//            fresh; a silent node degrades after 15 minutes.
// Phase 1 reports versions only -- no upgrade dispatch/rollback.
//
// Env:
//   PLATFORM_METERING_WORKER_ORIGIN   relay origin (same as metering)
//   PLATFORM_METERING_WORKER_INGRESS_KEY
//   NODE_INSTALL_TOKEN                enroll only
//   NODE_API_TOKEN                    after enroll (env file)
//   NODE_SKELETON_ENV_FILE            default
//                                     /etc/flylink-node/node-skeleton.env
//                                     (same path the sync/metering
//                                     systemd units load after their
//                                     own EnvironmentFile)
//   NODE_AGENT_VERSION / NODE_PROTOCOL_VERSION / NODE_SYNC_VERSION /
//   NODE_METERING_VERSION             version strings to report
//   NODE_SYNC_OK_FILE / NODE_METERING_OK_FILE
//                                     success marker files the sync /
//                                     metering units touch on success
//                                     (defaults under
//                                     /var/lib/flylink-node/, matching
//                                     the systemd templates; the
//                                     sync/metering units set the
//                                     same paths explicitly)
//   NODE_PROTECTOR_KEY_ID             own protector key id (enroll
//                                     env file); when the config pull
//                                     reports a different active id,
//                                     a rotation overlap is running
//   NODE_SKELETON_BACKFILL_CHUNKS     max chunks per run (default 20)

import { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, readFileSync, statSync, writeFileSync,
} from "node:fs";
import { pathToFileURL } from "node:url";
import { DEFAULT_RATE_HELPER, runRateStep } from "./node-rate-agent.mjs";

export const NODE_SKELETON_AGENT_VERSION = "node-skeleton-agent/1";
export const DEFAULT_NODE_SKELETON_ENV_FILE =
  "/etc/flylink-node/node-skeleton.env";

export function resolveSkeletonAgentConfig(env = process.env) {
  const origin = String(env.PLATFORM_METERING_WORKER_ORIGIN || "")
    .trim().replace(/\/$/, "").replace(/\/api\/write$/, "");
  if (!origin) throw new Error("PLATFORM_METERING_WORKER_ORIGIN is required");
  const ingressKey = String(env.PLATFORM_METERING_WORKER_INGRESS_KEY || "").trim();
  if (!ingressKey) {
    throw new Error("PLATFORM_METERING_WORKER_INGRESS_KEY is required");
  }
  const chunks = Number(env.NODE_SKELETON_BACKFILL_CHUNKS ?? 20);
  return {
    origin,
    ingressKey,
    installToken: String(env.NODE_INSTALL_TOKEN || "").trim(),
    apiToken: String(env.NODE_API_TOKEN || "").trim(),
    envFile: String(env.NODE_SKELETON_ENV_FILE
      || DEFAULT_NODE_SKELETON_ENV_FILE).trim(),
    syncOkFile: String(env.NODE_SYNC_OK_FILE
      || "/var/lib/flylink-node/credential-sync.ok").trim(),
    meteringOkFile: String(env.NODE_METERING_OK_FILE
      || "/var/lib/flylink-node/node-metering.ok").trim(),
    protectorKeyId: String(env.NODE_PROTECTOR_KEY_ID || "").trim(),
    rateHelperPath: String(env.NODE_RATE_HELPER
      || DEFAULT_RATE_HELPER).trim(),
    // Helper runs via the single-command sudoers whitelist;
    // NODE_RATE_SUDO=0 only for root-run layouts / drills.
    rateUseSudo: env.NODE_RATE_SUDO !== "0",
    backfillChunks: Number.isSafeInteger(chunks)
      ? Math.min(Math.max(chunks, 0), 200) : 20,
    versions: {
      agent: String(env.NODE_AGENT_VERSION
        || NODE_SKELETON_AGENT_VERSION).trim(),
      ...(env.NODE_PROTOCOL_VERSION
        ? { protocol: String(env.NODE_PROTOCOL_VERSION).trim() } : {}),
      ...(env.NODE_SYNC_VERSION
        ? { sync: String(env.NODE_SYNC_VERSION).trim() } : {}),
      ...(env.NODE_METERING_VERSION
        ? { metering: String(env.NODE_METERING_VERSION).trim() } : {}),
    },
  };
}

// Parse `ss -H -ltn` / `ss -H -lun` output into a Set of listening
// ports. Pure; the caller supplies the text (injectable in tests).
export function parseListeningPorts(ssOutput) {
  const ports = new Set();
  for (const line of String(ssOutput || "").split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 4) continue;
    const local = fields[3];
    const match = /:(\d+)$/.exec(local);
    if (match) ports.add(Number(match[1]));
  }
  return ports;
}

// Listener receipt detail: every channel's server port must be
// listening. Returns { ok, detail } with per-protocol port map.
export function listenerReceipt(channels, listeningPorts) {
  const detail = {};
  let ok = channels.length > 0;
  for (const channel of channels) {
    const port = Number(channel?.serverConfig?.port);
    const listening = Number.isSafeInteger(port)
      && listeningPorts.has(port);
    detail[channel.protocol || channel.channelRef] = listening ? 1 : 0;
    if (!listening) ok = false;
  }
  return { ok, detail };
}

export function markerFresh(path, nowMs, maxAgeMs = 15 * 60_000, deps = {}) {
  const stat = deps.statSync ?? statSync;
  const exists = deps.existsSync ?? existsSync;
  try {
    if (!exists(path)) return false;
    return nowMs - stat(path).mtimeMs <= maxAgeMs;
  } catch {
    return false;
  }
}

async function call(config, path, { method = "POST", body, token } = {},
  fetchFn = fetch) {
  const response = await fetchFn(`${config.origin}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-flylink-ingress-key": config.ingressKey,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
  });
  const parsed = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      `node skeleton ${path} failed: HTTP ${response.status}`
      + (parsed?.error?.code ? ` ${parsed.error.code}` : ""));
  }
  return parsed;
}

export async function enrollOnce(config, deps = {}) {
  const fetchFn = deps.fetchFn ?? fetch;
  const result = await call(config, "/api/write/v1/internal/node/enroll", {
    body: { installToken: config.installToken, versions: config.versions },
  }, fetchFn);
  const node = result?.node;
  if (!node?.apiToken || !node?.protectorKey) {
    throw new Error("enroll response missing node credentials");
  }
  // Credentials land in the env file (0600) only -- never stdout.
  // The file doubles as the sync/metering wiring: their units load
  // it after their own EnvironmentFile, so NODE_API_TOKEN (which
  // both agents prefer over the legacy
  // PLATFORM_METERING_WORKER_WRITE_TOKEN name), the protector
  // key/id and the channel lists all come from enroll with no
  // hand-edited second copy.
  const write = deps.writeFileSync ?? writeFileSync;
  const chmod = deps.chmodSync ?? chmodSync;
  const channels = node.channels ?? [];
  // credential-sync / node-metering take channels positionally as
  // hy2,tuic,vless; enroll returns render-priority order, so
  // re-order by protocol when the detail is present.
  const byProtocol = new Map((node.channelDetails ?? [])
    .map((channel) => [channel.protocol, channel.channelRef]));
  const protocolChannels = ["hysteria2", "tuic", "vless"]
    .map((protocol) => byProtocol.get(protocol)
      ?? (protocol === "hysteria2" ? byProtocol.get("hy2") : undefined))
    .filter(Boolean);
  const positionalChannels = protocolChannels.length === channels.length
    ? protocolChannels : channels;
  write(config.envFile, [
    `NODE_REF=${node.nodeRef}`,
    `NODE_API_TOKEN=${node.apiToken}`,
    `NODE_PROTECTOR_KEY=${node.protectorKey}`,
    `NODE_PROTECTOR_KEY_ID=${node.protectorKeyId}`,
    `CREDENTIAL_SYNC_CHANNELS=${positionalChannels.join(",")}`,
    `NODE_METERING_CHANNELS=${positionalChannels.join(",")}`,
    `NODE_METERING_NODE_REF=${node.nodeRef}`,
    "",
  ].join("\n"), { mode: 0o600 });
  chmod(config.envFile, 0o600);
  config.apiToken = node.apiToken;
  config.protectorKeyId = node.protectorKeyId;
  return { nodeRef: node.nodeRef, channels };
}

export async function runSkeletonAgentOnce(config, deps = {}) {
  const fetchFn = deps.fetchFn ?? fetch;
  const nowMs = deps.nowMs ?? Date.now();
  let enrolled = false;
  if (!config.apiToken) {
    if (!config.installToken) {
      throw new Error("NODE_API_TOKEN or NODE_INSTALL_TOKEN is required");
    }
    // Enroll, then continue in the same run (config/backfill/
    // receipts with the fresh token) instead of waiting a timer
    // tick; sync/metering markers may still be stale on this first
    // run, which correctly reports ok=false receipts until those
    // units have run with the new env file.
    await enrollOnce(config, deps);
    enrolled = true;
  }
  const token = config.apiToken;
  const configBody = await call(
    config, "/api/read/v1/internal/node/config",
    { method: "GET", token }, fetchFn);
  const node = configBody?.node ?? {};
  const channels = Array.isArray(node.channels) ? node.channels : [];

  // Drive backfill to completion (bounded chunks per run).
  let backfill = node.backfill ?? null;
  let chunks = 0;
  while (backfill && backfill.state !== "done"
      && chunks < config.backfillChunks) {
    const result = await call(
      config, "/api/write/v1/internal/node/backfill/run",
      { body: { jobId: backfill.jobId, limit: 50 }, token }, fetchFn);
    backfill = result?.backfill ?? backfill;
    chunks += 1;
  }

  const ss = deps.ssOutput ?? (() => {
    const tcp = execFileSync("ss", ["-H", "-ltn"], { encoding: "utf8" });
    const udp = execFileSync("ss", ["-H", "-lun"], { encoding: "utf8" });
    return `${tcp}\n${udp}`;
  })();
  const listener = listenerReceipt(channels, parseListeningPorts(ss));
  const receipts = [
    { kind: "listener", ok: listener.ok, detail: listener.detail },
    { kind: "sync", ok: markerFresh(config.syncOkFile, nowMs, undefined, deps) },
    { kind: "metering",
      ok: markerFresh(config.meteringOkFile, nowMs, undefined, deps) },
    { kind: "version", ok: true, versions: config.versions },
    { kind: "heartbeat", ok: true },
  ];
  const reported = [];
  for (const receipt of receipts) {
    const result = await call(
      config, "/api/write/v1/internal/node/receipts",
      { body: receipt, token }, fetchFn);
    reported.push({
      kind: receipt.kind, ok: receipt.ok,
      state: result?.receipt?.state ?? null,
    });
  }
  // Rate policy step (B batch): pull desired, apply via root
  // helper, receipt readback every round. Non-fatal to the
  // skeleton heartbeat; failures surface in the summary and as
  // failed receipts / alerts server-side.
  const rate = await runRateStep(config,
    (cfg, path, opts) => call(cfg, path, opts, fetchFn), deps);
  return {
    rate,
    ...(enrolled ? { enrolled: true } : {}),
    nodeRef: node.nodeRef ?? null,
    state: reported.at(-1)?.state ?? node.state ?? null,
    channels: channels.map((channel) => channel.channelRef),
    backfill,
    receipts: reported,
    // Rotation visibility: config pull reports the active key id;
    // a mismatch means our env key is in its overlap window.
    ...(node.activeProtectorKeyId
      ? {
        activeProtectorKeyId: node.activeProtectorKeyId,
        protectorRotationPending: Boolean(config.protectorKeyId)
          && config.protectorKeyId !== node.activeProtectorKeyId,
        ...(node.previousProtectorOverlapExpiresAt
          ? {
            previousProtectorOverlapExpiresAt:
              node.previousProtectorOverlapExpiresAt,
          } : {}),
      } : {}),
  };
}

async function main() {
  const config = resolveSkeletonAgentConfig();
  // Enrolled credentials from the env file when not in process env.
  if (existsSync(config.envFile)) {
    for (const line of readFileSync(config.envFile, "utf8").split("\n")) {
      const token = /^NODE_API_TOKEN=(.+)$/.exec(line.trim());
      if (token && !config.apiToken) config.apiToken = token[1].trim();
      const keyId = /^NODE_PROTECTOR_KEY_ID=(.+)$/.exec(line.trim());
      if (keyId && !config.protectorKeyId) {
        config.protectorKeyId = keyId[1].trim();
      }
    }
  }
  const result = await runSkeletonAgentOnce(config);
  console.log(JSON.stringify({ ok: true, ...result }));
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().catch((error) => {
    console.error(JSON.stringify({
      ok: false, error: String(error?.message || error).slice(0, 200),
    }));
    process.exitCode = 1;
  });
}
