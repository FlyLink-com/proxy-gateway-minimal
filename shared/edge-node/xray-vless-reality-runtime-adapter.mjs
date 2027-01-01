import {
  chownSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync
} from "node:fs";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const SAFE_REF_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_ACTIVE_CONFIG_BYTES = 4 * 1024 * 1024;

function sameConfig(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  try {
    return isDeepStrictEqual(JSON.parse(left), JSON.parse(right));
  } catch {
    return false;
  }
}

function sameFile(left, right) {
  return ["dev", "ino", "size", "mtimeMs", "ctimeMs"].every((key) => left[key] === right[key]);
}

function readActiveConfigFile(filePath) {
  let before;
  try {
    before = lstatSync(filePath);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!before.isFile() || before.size > MAX_ACTIVE_CONFIG_BYTES) {
    throw hostError("active_config_unreadable", "active config must be a bounded regular file");
  }
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || !sameFile(before, opened)) {
      throw hostError("active_config_changed", "active config changed during inspection");
    }
    const buffer = Buffer.alloc(opened.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (count === 0) break;
      size += count;
    }
    if (size !== opened.size || !sameFile(opened, fstatSync(fd)) || !sameFile(opened, lstatSync(filePath))) {
      throw hostError("active_config_changed", "active config changed during inspection");
    }
    return buffer.subarray(0, size).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function loadedConfigProof(result, configStat) {
  if (result?.exitCode !== 0 || !configStat.isFile()) {
    throw hostError("active_config_unverified", "running config inspection failed");
  }
  const fields = Object.fromEntries(String(result.stdout || "").trim().split("\n").map((line) => {
    const split = line.indexOf("=");
    return [line.slice(0, split), line.slice(split + 1).trim()];
  }));
  const started = /^\w{3} (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\.(\d{6}) UTC$/.exec(fields.ExecMainStartTimestamp || "");
  if (["inactive", "failed", "activating", "deactivating"].includes(fields.ActiveState)) return { loaded: false };
  if (fields.ActiveState !== "active" || !/^[1-9]\d*$/.test(fields.MainPID || "") || !started) {
    throw hostError("active_config_unverified", "running config identity is unavailable");
  }
  const startedMs = Date.parse(`${started[1]}T${started[2]}Z`) + Number(started[3]) / 1000;
  if (!Number.isFinite(startedMs)) {
    throw hostError("active_config_unverified", "running config timestamp is invalid");
  }
  return {
    loaded: startedMs >= Math.max(configStat.mtimeMs, configStat.ctimeMs),
    processRef: `${fields.MainPID}:${fields.ExecMainStartTimestamp}`
  };
}

function hostError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function text(value) {
  return String(value ?? "").trim();
}

function requiredText(value, field) {
  const normalized = text(value);
  if (!normalized) {
    throw hostError("validation_error", `${field} is required`);
  }
  return normalized;
}

function safeRef(value, fallback = "") {
  const normalized = text(value);
  return SAFE_REF_PATTERN.test(normalized) ? normalized : fallback;
}

function positivePort(value, fallback = 443) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : fallback;
}

function integerOrDefault(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) ? parsed : fallback;
}

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegativeInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function isLoopbackHost(value) {
  const host = text(value).replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function loopbackHostPort(value, field) {
  const raw = requiredText(value, field);
  let host = "";
  let port = "";
  if (/^https?:\/\//i.test(raw)) {
    const parsed = new URL(raw);
    host = parsed.hostname;
    port = parsed.port;
  } else {
    const separator = raw.lastIndexOf(":");
    if (separator > 0) {
      host = raw.slice(0, separator);
      port = raw.slice(separator + 1);
    }
  }
  host = host.replace(/^\[/, "").replace(/\]$/, "");
  if (!isLoopbackHost(host)) {
    throw hostError("validation_error", `${field} must be loopback-only`);
  }
  const safePort = positivePort(port, 0);
  if (!safePort) {
    throw hostError("validation_error", `${field} must include a port`);
  }
  return {
    listen: host,
    port: safePort
  };
}

function sleepMs(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function defaultCommandRunner(command, args = []) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  return {
    exitCode: Number.isInteger(result.status) ? result.status : 1,
    stdout: result.stdout || "",
    stderr: result.stderr || ""
  };
}

function writeProtectedFile(filePath, content) {
  let ownership = null;
  try {
    const existing = statSync(filePath);
    ownership = { uid: existing.uid, gid: existing.gid };
  } catch {
    ownership = null;
  }
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, content, { mode: 0o600 });
  renameSync(tmpPath, filePath);
  if (ownership) {
    try {
      chownSync(filePath, ownership.uid, ownership.gid);
    } catch {
      // Best effort: Windows and some restricted filesystems do not support chown.
    }
  }
  chmodSync(filePath, 0o600);
}

function defaultBackupRef(activeConfigPath, now) {
  const stamp = now.toISOString().replace(/[^A-Za-z0-9]+/g, "_");
  return `${basename(activeConfigPath)}.${stamp}.bak`;
}

function desiredRuntimeActions(actions = []) {
  return Array.isArray(actions)
    ? actions.filter((action) => ["add", "rotate", "unchanged"].includes(action?.action))
    : [];
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveRuntimeClients(actions, resolveCredentialMaterial, flow) {
  const clients = [];
  for (const action of actions) {
    const credentialRef = safeRef(action.credentialRef);
    if (!credentialRef || typeof resolveCredentialMaterial !== "function") {
      return null;
    }
    const material = resolveCredentialMaterial(credentialRef);
    if (!isPlainObject(material)) {
      return null;
    }
    const uuid = text(material.uuid);
    if (!uuid) {
      return null;
    }
    clients.push({
      id: uuid,
      email: credentialRef,
      ...(flow ? { flow } : {})
    });
  }
  return clients;
}

function failedReceipt({ serviceName, mutation = false, exitCode = null } = {}) {
  return {
    status: "failed",
    mutation,
    ...(exitCode !== null ? { configTest: { exitCode, ok: exitCode === 0 } } : {}),
    service: {
      name: serviceName,
      active: false,
      restarted: false
    }
  };
}

function arrayOfText(value, fallback = []) {
  const source = Array.isArray(value) ? value : fallback;
  return source.map(text).filter(Boolean);
}

function buildXrayConfig(payload, clients, listener) {
  const tag = text(listener.name) || payload.channelRef;
  const serverNames = arrayOfText(listener.serverNames, []);
  const shortIds = arrayOfText(listener.shortIds, []);
  const usageStatsServer = text(listener.usageStats?.statsServer || listener.usageStats?.server || listener.usageStats?.listen);
  const usageStats = usageStatsServer
    ? loopbackHostPort(usageStatsServer, "listener.usageStats.statsServer")
    : null;
  const config = {
    log: {
      loglevel: "warning"
    },
    inbounds: [
      {
        tag,
        listen: text(listener.listen) || "0.0.0.0",
        port: positivePort(listener.port, 443),
        protocol: "vless",
        settings: {
          clients,
          decryption: "none"
        },
        streamSettings: {
          network: text(listener.network) || "tcp",
          security: "reality",
          realitySettings: {
            show: false,
            dest: text(listener.dest),
            xver: integerOrDefault(listener.xver, 0),
            serverNames,
            privateKey: text(listener.privateKey),
            shortIds
          }
        },
        sniffing: {
          enabled: true,
          destOverride: ["http", "tls", "quic"]
        }
      }
    ],
    outbounds: [
      {
        protocol: "freedom",
        tag: "direct"
      }
    ]
  };
  if (usageStats) {
    config.stats = {};
    config.api = {
      tag: "api",
      services: ["HandlerService", "LoggerService", "StatsService"]
    };
    config.policy = {
      levels: {
        "0": {
          statsUserUplink: true,
          statsUserDownlink: true
        }
      },
      system: {
        statsInboundUplink: true,
        statsInboundDownlink: true,
        statsOutboundUplink: true,
        statsOutboundDownlink: true
      }
    };
    config.inbounds.push({
      tag: "api",
      listen: usageStats.listen,
      port: usageStats.port,
      protocol: "dokodemo-door",
      settings: {
        address: usageStats.listen
      }
    });
    config.routing = {
      rules: [
        {
          type: "field",
          inboundTag: ["api"],
          outboundTag: "api"
        }
      ]
    };
  }
  return JSON.stringify(config, null, 2);
}


function configDigest(content) {
  return createHash("sha256").update(String(content)).digest("hex");
}

function parseClients(configText) {
  try {
    const config = JSON.parse(configText);
    const clients = config?.inbounds?.[0]?.settings?.clients;
    if (!Array.isArray(clients)) return null;
    const map = new Map();
    for (const client of clients) {
      const email = text(client?.email);
      if (!email || map.has(email) || !text(client?.id)) return null;
      // Unknown client fields (e.g. level) are not hotloadable;
      // force the restart path so they cannot survive convergence.
      if (Object.keys(client).some((key) => !["id", "email", "flow"].includes(key))) return null;
      map.set(email, { id: text(client.id), flow: text(client.flow) });
    }
    return map;
  } catch {
    return null;
  }
}

// Hotload is only safe when everything except the client list is
// byte-equivalent in structure: listener, Reality keys, API services
// (HandlerService must already be running), routing, policy.
function sameStructureExceptClients(activeText, candidateText) {
  try {
    const active = JSON.parse(activeText);
    const candidate = JSON.parse(candidateText);
    if (!Array.isArray(active?.inbounds) || !Array.isArray(candidate?.inbounds)) return false;
    if (active.inbounds[0]?.settings) active.inbounds[0].settings.clients = [];
    if (candidate.inbounds[0]?.settings) candidate.inbounds[0].settings.clients = [];
    return isDeepStrictEqual(active, candidate);
  } catch {
    return false;
  }
}

function hotloadOperations(current, desiredClients) {
  const desired = new Map();
  for (const client of desiredClients) {
    if (desired.has(client.email)) return null;
    desired.set(client.email, { id: client.id, flow: text(client.flow) });
  }
  const removes = [];
  const adds = [];
  for (const [email, client] of current) {
    const next = desired.get(email);
    if (!next) removes.push({ kind: "remove", email });
    else if (next.id !== client.id || next.flow !== client.flow) {
      removes.push({ kind: "remove", email });
      adds.push({ kind: "add", email, uuid: next.id, flow: next.flow });
    }
  }
  for (const [email, client] of desired) {
    if (!current.has(email)) adds.push({ kind: "add", email, uuid: client.id, flow: client.flow });
  }
  return [...removes, ...adds];
}

export function createXrayVlessRealityExplicitRestartAdapter({
  serviceName = "xray-vless-reality.service",
  listener = {},
  resolveCredentialMaterial,
  readActiveConfig,
  validateRunningConfig,
  writeCandidateConfig,
  runConfigTest,
  backupActiveConfig,
  replaceActiveConfig,
  restartService,
  validateService,
  validateListener,
  applyHotloadOperations,
  readHotloadMarker,
  writeHotloadMarker,
  snapshotStatsBeforeRestart,
  now = () => new Date()
} = {}) {
  const safeServiceName = safeRef(serviceName, "xray-vless-reality.service");
  const flow = text(listener.flow) || "xtls-rprx-vision";
  const runtimeListener = {
    ...listener,
    flow
  };

  return {
    applyCredentialReconciliation(payload = {}) {
      if (payload.activationSurface !== "explicit-restart" || payload.runtime !== "xray-vless-reality") {
        return failedReceipt({ serviceName: safeServiceName });
      }
      if (!text(runtimeListener.dest) || !text(runtimeListener.privateKey)) {
        return failedReceipt({ serviceName: safeServiceName });
      }

      const actions = desiredRuntimeActions(payload.actions);
      const clients = resolveRuntimeClients(actions, resolveCredentialMaterial, flow);
      if (!clients) {
        return failedReceipt({ serviceName: safeServiceName });
      }
      if (typeof writeCandidateConfig !== "function" || typeof runConfigTest !== "function") {
        return failedReceipt({ serviceName: safeServiceName });
      }

      let candidateConfig;
      try {
        candidateConfig = buildXrayConfig(payload, clients, runtimeListener);
      } catch {
        return failedReceipt({ serviceName: safeServiceName });
      }
      // Compare actual disk state on every pass. A remembered generation alone
      // would hide drift, revocations, or a previous failed restart.
      let activeConfigSnapshot = null;
      let runningProof = null;
      const markerProves = (configText, processRef) => {
        if (typeof readHotloadMarker !== "function" || !configText || !text(processRef)) return false;
        try {
          const marker = readHotloadMarker() || {};
          return marker.configDigest === configDigest(configText)
            && marker.processRef === processRef;
        } catch { return false; }
      };
      try {
        const activeConfig = typeof readActiveConfig === "function" ? readActiveConfig() : null;
        activeConfigSnapshot = activeConfig;
        if (typeof validateService === "function"
          && typeof validateListener === "function"
          && typeof validateRunningConfig === "function"
          && typeof activeConfig === "string"
          && (sameConfig(activeConfig, candidateConfig)
            || typeof applyHotloadOperations === "function")) {
          try {
            const service = validateService({ readOnly: true }) || {};
            const listenerState = validateListener({ readOnly: true }) || {};
            const running = service.active === true && listenerState.tcp === true ? validateRunningConfig() || {} : {};
            if (service.active === true && listenerState.tcp === true && text(running.processRef)
              && (running.loaded === true || markerProves(activeConfig, running.processRef))) {
              runningProof = running;
            }
          } catch (error) {
            // Same config + uncertain proof stays fail-closed. A
            // differing config can still take the restart path.
            if (sameConfig(activeConfig, candidateConfig)) throw error;
            runningProof = null;
          }
        }
        if (sameConfig(activeConfig, candidateConfig) && runningProof) {
          const running = runningProof;
            // Test the active file without creating/replacing any config. Keep
            // configTest truthful for the existing data-plane receipt contract.
            const configTest = runConfigTest({ active: true }) || {};
            const exitCode = Number.isInteger(configTest.exitCode) ? configTest.exitCode : 1;
            if (exitCode !== 0) return failedReceipt({ serviceName: safeServiceName, exitCode });
            const serviceAfter = validateService({ readOnly: true }) || {};
            const listenerAfter = validateListener({ readOnly: true }) || {};
            const after = validateRunningConfig() || {};
            if (serviceAfter.active === true && listenerAfter.tcp === true
              && after.processRef === running.processRef
              && (after.loaded === true || markerProves(activeConfig, after.processRef))
              && readActiveConfig() === activeConfig) {
              return {
                status: "unchanged",
                mutation: false,
                configTest: { exitCode, ok: true },
                service: { name: safeServiceName, active: true, restarted: false },
                listener: { tcp: true },
                appliedAt: now().toISOString()
              };
            }
            return failedReceipt({ serviceName: safeServiceName });
        }
      } catch {
        // An uncertain read/probe must not be converted into a write/restart.
        return failedReceipt({ serviceName: safeServiceName });
      }
      writeCandidateConfig(candidateConfig);
      const configTest = runConfigTest() || {};
      const exitCode = Number.isInteger(configTest.exitCode) ? configTest.exitCode : 1;
      if (exitCode !== 0) {
        return failedReceipt({ serviceName: safeServiceName, mutation: false, exitCode });
      }
      if (
        typeof backupActiveConfig !== "function" ||
        typeof replaceActiveConfig !== "function" ||
        typeof restartService !== "function" ||
        typeof validateService !== "function" ||
        typeof validateListener !== "function"
      ) {
        return failedReceipt({ serviceName: safeServiceName, mutation: false, exitCode });
      }

      const backup = backupActiveConfig() || {};
      replaceActiveConfig();

      // Hotload path: only the client list changed and the running
      // process provably loaded (or hot-applied) the previous disk
      // config. Persist first (above), then AlterInbound add/remove
      // so counters and live connections survive. Any failure falls
      // back to the restart path with the desired config already on
      // disk.
      let hotloadReceipt = null;
      const currentClients = typeof activeConfigSnapshot === "string"
        ? parseClients(activeConfigSnapshot) : null;
      const operations = currentClients ? hotloadOperations(currentClients, clients) : null;
      if (typeof applyHotloadOperations === "function" && runningProof && operations
        && sameStructureExceptClients(activeConfigSnapshot, candidateConfig)) {
        let result = { ok: true, applied: 0 };
        try {
          result = applyHotloadOperations(operations) || { ok: false, applied: 0 };
        } catch {
          result = { ok: false, applied: 0 };
        }
        if (result.ok === true && result.applied === operations.length) {
          const service = validateService() || {};
          const listenerState = validateListener() || {};
          if (service.active === true && listenerState.tcp === true) {
            try {
              writeHotloadMarker?.({
                configDigest: configDigest(candidateConfig),
                processRef: runningProof.processRef,
                appliedAt: now().toISOString(),
                operations: operations.length
              });
            } catch { /* marker loss only costs a later restart */ }
            return {
              status: "applied",
              mutation: true,
              ...(safeRef(backup.backupRef) ? { backupRef: safeRef(backup.backupRef) } : {}),
              configTest: { exitCode, ok: true },
              service: { name: safeServiceName, active: true, restarted: false },
              listener: { tcp: true },
              hotload: {
                appliedOperations: operations.length,
                added: operations.filter((op) => op.kind === "add").length,
                removed: operations.filter((op) => op.kind === "remove").length,
                fallbackRestart: false
              },
              appliedAt: now().toISOString()
            };
          }
        }
        hotloadReceipt = {
          appliedOperations: Number.isInteger(result.applied) ? result.applied : 0,
          fallbackRestart: true
        };
      }

      // Restart fallback: snapshot cumulative counters first so the
      // reset window is auditable (metering samples every minute;
      // this shrinks the unobserved tail to seconds).
      let statsSnapshot = null;
      if (typeof snapshotStatsBeforeRestart === "function") {
        try { statsSnapshot = snapshotStatsBeforeRestart() || null; } catch { statsSnapshot = { ok: false }; }
      }
      const restart = restartService() || {};
      const service = validateService() || {};
      const listenerState = validateListener() || {};
      const serviceActive = service.active === true;
      const tcp = listenerState.tcp === true;
      const restartOk = restart.ok !== false;
      const applied = serviceActive && tcp && restartOk;

      return {
        status: applied ? "applied" : "failed",
        mutation: true,
        ...(safeRef(backup.backupRef) ? { backupRef: safeRef(backup.backupRef) } : {}),
        configTest: {
          exitCode,
          ok: true
        },
        service: {
          name: safeServiceName,
          active: serviceActive,
          restarted: restartOk
        },
        listener: {
          tcp
        },
        ...(hotloadReceipt ? { hotload: hotloadReceipt } : {}),
        ...(statsSnapshot ? {
          statsSnapshot: {
            ok: statsSnapshot.ok === true,
            ...(safeRef(statsSnapshot.snapshotRef) ? { snapshotRef: safeRef(statsSnapshot.snapshotRef) } : {})
          }
        } : {}),
        appliedAt: now().toISOString()
      };
    }
  };
}

export function createXrayVlessRealityHostRuntimeAdapter({
  activeConfigPath,
  candidateConfigPath,
  backupDir,
  serviceName = "xray-vless-reality.service",
  xrayBinary = "xray",
  listener = {},
  resolveCredentialMaterial,
  commandRunner = defaultCommandRunner,
  hotloadEnabled = true,
  hotloadRunner,
  now = () => new Date()
} = {}) {
  const safeActiveConfigPath = requiredText(activeConfigPath, "activeConfigPath");
  const safeCandidateConfigPath = requiredText(candidateConfigPath, "candidateConfigPath");
  const safeBackupDir = requiredText(backupDir, "backupDir");
  const safeServiceName = safeRef(serviceName, "xray-vless-reality.service");
  const safeXrayBinary = requiredText(xrayBinary, "xrayBinary");
  const port = positivePort(listener.port, 443);
  const listenerValidationAttempts = positiveInteger(listener.validationAttempts, 5);
  const listenerValidationRetryDelayMs = nonNegativeInteger(listener.validationRetryDelayMs, 100);
  const statsServer = text(listener.usageStats?.statsServer || listener.usageStats?.server || listener.usageStats?.listen);
  const inboundTag = text(listener.name) || "channel-vultr-a-vless-reality-tcp";
  const hotloadMarkerPath = join(safeBackupDir, "xray-hotload-state.json");
  const hotloadClientPath = fileURLToPath(new URL("./xray-handler-grpc-client.mjs", import.meta.url));

  return createXrayVlessRealityExplicitRestartAdapter({
    serviceName: safeServiceName,
    listener: {
      name: listener.name || "channel-vultr-a-vless-reality-tcp",
      port,
      listen: listener.listen || "0.0.0.0",
      flow: listener.flow || "xtls-rprx-vision",
      dest: listener.dest,
      serverNames: listener.serverNames,
      privateKey: listener.privateKey,
      shortIds: listener.shortIds,
      xver: listener.xver,
      usageStats: listener.usageStats
    },
    resolveCredentialMaterial,
    readActiveConfig() {
      return readActiveConfigFile(safeActiveConfigPath);
    },
    validateRunningConfig() {
      const before = lstatSync(safeActiveConfigPath);
      const result = commandRunner("systemctl", [
        "show", safeServiceName, "--property=ActiveState", "--property=MainPID",
        "--property=ExecMainStartTimestamp", "--timestamp=us+utc"
      ]) || {};
      const after = lstatSync(safeActiveConfigPath);
      if (!sameFile(before, after)) {
        throw hostError("active_config_changed", "active config changed during inspection");
      }
      return loadedConfigProof(result, after);
    },
    writeCandidateConfig(content) {
      writeProtectedFile(safeCandidateConfigPath, content);
      return { candidateRef: basename(safeCandidateConfigPath) };
    },
    runConfigTest({ active = false } = {}) {
      const result = commandRunner(safeXrayBinary, ["run", "-test", "-config", active ? safeActiveConfigPath : safeCandidateConfigPath]) || {};
      return { exitCode: Number.isInteger(result.exitCode) ? result.exitCode : 1 };
    },
    backupActiveConfig() {
      mkdirSync(safeBackupDir, { recursive: true, mode: 0o700 });
      const backupRef = defaultBackupRef(safeActiveConfigPath, now());
      const backupPath = join(safeBackupDir, backupRef);
      if (existsSync(safeActiveConfigPath)) {
        copyFileSync(safeActiveConfigPath, backupPath);
      } else {
        writeFileSync(backupPath, "", { mode: 0o600 });
      }
      chmodSync(backupPath, 0o600);
      return { backupRef };
    },
    replaceActiveConfig() {
      const content = readFileSync(safeCandidateConfigPath, "utf8");
      writeProtectedFile(safeActiveConfigPath, content);
      return { ok: true };
    },
    restartService() {
      const result = commandRunner("systemctl", ["restart", safeServiceName]) || {};
      return { ok: result.exitCode === 0 };
    },
    validateService({ readOnly = false } = {}) {
      const result = commandRunner("systemctl", ["is-active", "--quiet", safeServiceName]) || {};
      if (readOnly && ![0, 3].includes(result.exitCode)) {
        throw hostError("active_config_unverified", "service inspection failed");
      }
      return { active: result.exitCode === 0 };
    },
    validateListener({ readOnly = false } = {}) {
      let result = {};
      for (let attempt = 1; attempt <= listenerValidationAttempts; attempt += 1) {
        result = commandRunner("ss", ["-H", "-tln", "sport", "=", `:${port}`]) || {};
        if (readOnly && result.exitCode !== 0) {
          throw hostError("active_config_unverified", "listener inspection failed");
        }
        if (result.exitCode === 0 && text(result.stdout).includes(`:${port}`)) {
          return { tcp: true };
        }
        if (attempt < listenerValidationAttempts) {
          sleepMs(listenerValidationRetryDelayMs);
        }
      }
      return {
        tcp: result.exitCode === 0 && text(result.stdout).includes(`:${port}`)
      };
    },
    ...(hotloadEnabled && statsServer ? {
      applyHotloadOperations(operations) {
        if (typeof hotloadRunner === "function") {
          return hotloadRunner({ server: statsServer, tag: inboundTag, operations });
        }
        // Synchronous adapter contract: run the async gRPC client in a
        // child process. UUIDs go over stdin, never argv.
        const result = spawnSync(process.execPath, [hotloadClientPath], {
          input: JSON.stringify({ server: statsServer, tag: inboundTag, operations }),
          encoding: "utf8",
          timeout: 20000,
          windowsHide: true
        });
        try {
          const parsed = JSON.parse(String(result.stdout || "").trim().split("\n").at(-1));
          return { ok: parsed.ok === true && result.status === 0, applied: parsed.applied || 0 };
        } catch {
          return { ok: false, applied: 0 };
        }
      },
      readHotloadMarker() {
        try { return JSON.parse(readFileSync(hotloadMarkerPath, "utf8")); } catch { return null; }
      },
      writeHotloadMarker(marker) {
        mkdirSync(safeBackupDir, { recursive: true, mode: 0o700 });
        writeProtectedFile(hotloadMarkerPath, `${JSON.stringify(marker)}\n`);
      }
    } : {}),
    ...(statsServer ? {
      snapshotStatsBeforeRestart() {
        const result = commandRunner(safeXrayBinary, ["api", "statsquery", `--server=${statsServer}`]) || {};
        if (result.exitCode !== 0 || !text(result.stdout)) return { ok: false };
        mkdirSync(safeBackupDir, { recursive: true, mode: 0o700 });
        const snapshotRef = `pre-restart-stats.${now().toISOString().replace(/[^A-Za-z0-9]+/g, "_")}.txt`;
        writeProtectedFile(join(safeBackupDir, snapshotRef), String(result.stdout));
        return { ok: true, snapshotRef };
      }
    } : {}),
    now
  });
}
