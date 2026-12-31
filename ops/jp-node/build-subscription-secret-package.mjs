// Build the next SUBSCRIPTION_PROXY_CONFIG_JSON package on BWH.
//
// The Worker secret value can never be read back (Cloudflare API is
// write-only for secrets), and there is no resolved copy anywhere.
// The current package is therefore REBUILT from its material chain:
// the BWH catalog file (server structure, ${VULTR_*} placeholders) plus
// the BWH .env values, exactly how the old BWH renderer loaded it.
// This script is designed to run ON BWH: values are read from local
// files, written to a local 0600 output file, and never printed,
// logged, or sent anywhere. Only counts and server names are output.
//
// Flow (runbook docs/runbooks/jp-node-onboarding.md):
//   1. rebuild current package from catalog + .env
//   2. equivalence check vs the live rendering (operator step: test
//      account subscription node names/hosts; decides SGP handling)
//   3. write the baseline package (rebuilt current entries, NO JP
//      entries added) to its own 0600 file and validate it
//   4. only then write the new package = baseline + JP three entries
//   5. operator uploads via `wrangler secret put` from the file
// Rollback = re-upload the baseline package file written in step 3
// (the only backup equivalent that exists). The baseline is always
// written first: if that write or its validation fails, the new
// package is not written at all, so a JP package can never exist
// without its recoverable pre-JP baseline beside it.
//
// SGP: whether the live secret still contains the retired SGP three
// entries is unknown. --sgp=keep (default) preserves any SGP entries
// present in the INPUT catalog; --sgp=drop removes them. The current
// BWH catalog file was cleaned to 3 entries on 2026-12-10, so keep
// against that file preserves nothing: if the live secret still holds
// SGP, overwriting from the 3-entry catalog silently shuts SGP down
// for carriers holding SGP material. To keep SGP for real, assemble
// from the 6-entry backup catalog instead:
//   --catalog=/etc/gccgw-bwh-catalog/proxy-servers.json.bak-sgp-cleanup-20261211
//   --sgp=keep
// (missing SGP placeholders then fail loudly by variable name, which
// exposes any material gap before anything is uploaded.) When
// includeSgp is true but the input has no SGP entries, assemblePackage
// reports summary.sgpWarning and the CLI prints it to stderr; the
// keep/drop decision itself is an explicit operator/Yi decision gate
// in the runbook, never a silent default. The choice must come from
// the equivalence check (a carrier WITH SGP material; a fresh test
// carrier cannot see SGP either way), never from assumption.
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";

export const JP_HOST = "jp2.gccwebos.com";
// Cloudflare Workers secret size limit; the package must stay under
// it or `wrangler secret put` rejects the upload. Enforced in main()
// before anything is written (assemblePackage reports the gate in
// its summary). D1-held channel configs are the slimming path.
export const SECRET_SIZE_LIMIT_BYTES = 5100;

export function secretSizeGate(serialized) {
  const bytes = new TextEncoder().encode(String(serialized ?? ""))
    .byteLength;
  return {
    bytes,
    limitBytes: SECRET_SIZE_LIMIT_BYTES,
    ok: bytes <= SECRET_SIZE_LIMIT_BYTES,
    headroomBytes: SECRET_SIZE_LIMIT_BYTES - bytes,
  };
}

export function assertSecretSizeGate(serialized) {
  const gate = secretSizeGate(serialized);
  if (!gate.ok) {
    throw new Error(
      `secret package is ${gate.bytes} bytes, over the `
      + `${gate.limitBytes}-byte Workers secret limit; slim D1-held `
      + "channels out of the package before uploading");
  }
  return gate;
}
// Public REALITY values from the JP node build (not secrets).
export const JP_REALITY_PUBLIC_KEY =
  "3AyQBqKnpTYRVLaF5DUsP2UASBVhuvm5kz6qVq8oTmo";
export const JP_REALITY_SHORT_ID = "6bfb9f47b434bb00";

const PLACEHOLDER_RE = /\$\{([A-Za-z0-9_]+)\}/g;

// Resolve ${VAR} placeholders from env values. Throws listing only the
// missing variable NAMES (never values).
export function resolvePlaceholders(value, envValues) {
  const missing = new Set();
  const walk = (node) => {
    if (typeof node === "string") {
      return node.replace(PLACEHOLDER_RE, (whole, name) => {
        const replacement = envValues[name];
        if (typeof replacement !== "string" || replacement.length === 0) {
          missing.add(name);
          return whole;
        }
        return replacement;
      });
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      return Object.fromEntries(
        Object.entries(node).map(([k, v]) => [k, walk(v)]));
    }
    return node;
  };
  const resolved = walk(value);
  if (missing.size > 0) {
    throw new Error(
      `missing env values for placeholders: ${[...missing].sort().join(", ")}`);
  }
  return resolved;
}

export function parseEnvFile(text) {
  const values = {};
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"'))
        || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[name] = value;
  }
  return values;
}

function placeholderMaterial() {
  // Per-order entries get uuid/password replaced by user material at
  // render time; these only need valid shape and must not be ${...}
  // placeholders (the renderer drops entries still carrying them).
  return {
    uuid: randomUUID(),
    password: randomBytes(32).toString("base64url"),
  };
}

// JP three entries, mirroring the BWH pools: vless stable priority 15
// (BWH vless is 10, JP must not steal the default slot), hy2
// weak-network, tuic canary. Display names are distinct from BWH and
// unique (desktop projection matches nodes by display name).
export function buildJpServers({
  host = JP_HOST,
  realityPublicKey = JP_REALITY_PUBLIC_KEY,
  realityShortId = JP_REALITY_SHORT_ID,
  materialFactory = placeholderMaterial,
} = {}) {
  const base = {
    nodeRef: "node-vultr-jp-01",
    physicalNodeRef: "node-vultr-jp-01",
    provider: "vultr",
    region: "nrt",
    countryCode: "JP",
    subscriptionBundleRef: "vultr-production-a",
    host,
    lifecycle: "active",
    status: "online",
    subscriptionEligible: true,
    autoEligible: true,
    credentialMode: "per-order",
    // Template fields (config/proxy-servers.vultr-jp-child.template.json)
    // carried over so the package stays valid if an older chain reuses
    // it. The template's private-validation posture fields (lifecycle,
    // status, channelPool private/lab, requiresAppliedReceipt) are
    // deliberately NOT copied: this package is the production render.
    credentialLifecycle: {
      addCredential: true, disableCredential: true,
      rotateCredential: true, restart: true,
    },
  };
  const vless = materialFactory();
  const hy2 = materialFactory();
  const tuic = materialFactory();
  return [
    {
      ...base,
      id: "channel_vultr_jp_01_vless_reality_tcp",
      name: "channel-vultr-jp-01-vless-reality-tcp",
      displayName: "FlinkVPN Japan Tokyo VLESS Reality",
      subscriptionDisplayName: "🇯🇵 日本东京 · VLESS Reality",
      protocol: "vless", type: "vless", port: 8443,
      uuid: vless.uuid, network: "tcp", udp: true,
      packetEncoding: "xudp", tls: true, flow: "xtls-rprx-vision",
      serverName: "www.cloudflare.com",
      realityOpts: { publicKey: realityPublicKey, shortId: realityShortId },
      clientFingerprint: "chrome",
      channelPool: "stable", channelRole: "stable",
      strategyPriority: 15, stableProtocolApproved: true,
      runtimeAdapter: "xray-vless-reality-explicit-restart",
    },
    {
      ...base,
      id: "channel_vultr_jp_01_hy2",
      name: "channel-vultr-jp-01-hy2",
      displayName: "FlinkVPN Japan Tokyo Hysteria2",
      subscriptionDisplayName: "🇯🇵 日本东京 · Hysteria2",
      protocol: "hysteria2", type: "hysteria2", port: 10443,
      password: hy2.password, sni: host, alpn: ["h3"],
      qualityClass: "weak-network", bbrProfile: "standard",
      network: "udp", udp: true,
      channelPool: "weak-network", channelRole: "weak-network",
      strategyPriority: 25, stableProtocolApproved: false,
      runtimePolicy: {
        sniff: { enabled: true, rewriteDomain: true,
          tcpPorts: "80,443,8000-9000", udpPorts: "all" },
        outbound: { mode: 4 },
        trafficStats: { loopbackOnly: true,
          listenEnv: "EDGE_HYSTERIA2_TRAFFIC_STATS_LISTEN" },
      },
      runtimeAdapter: "hysteria2-explicit-restart",
    },
    {
      ...base,
      id: "channel_vultr_jp_01_tuic",
      name: "channel-vultr-jp-01-tuic",
      displayName: "FlinkVPN Japan Tokyo TUIC",
      subscriptionDisplayName: "🇯🇵 日本东京 · TUIC",
      protocol: "tuic", type: "tuic", port: 443,
      uuid: tuic.uuid, password: tuic.password, sni: host,
      alpn: ["h3"], network: "udp", udp: true,
      udpRelayMode: "native", congestionController: "bbr",
      qualityClass: "weak-network",
      channelPool: "canary", channelRole: "canary",
      strategyPriority: 55, stableProtocolApproved: false,
      runtimeAdapter: "mihomo-tuic-explicit-restart",
    },
  ];
}

function isSgpServer(server) {
  return /sgp/i.test(String(server?.name ?? ""))
    || /sgp/i.test(String(server?.physicalNodeRef ?? ""));
}

// Validate one package's server list: no ${} residue anywhere,
// unique names and display names. Applied to BOTH the baseline
// package and the JP package, so the rollback artifact is held to
// the same bar as the package that replaces it.
export function validateServers(servers, label = "package") {
  const serialized = JSON.stringify(servers);
  if (serialized.includes("${")) {
    throw new Error(`unresolved \${} placeholder remains in ${label}`);
  }
  const names = servers.map((s) => s.name);
  if (new Set(names).size !== names.length) {
    throw new Error(`duplicate server name in ${label}`);
  }
  const displayNames = servers
    .map((s) => s.subscriptionDisplayName || s.displayName)
    .filter(Boolean);
  if (new Set(displayNames).size !== displayNames.length) {
    throw new Error(`duplicate display name in ${label}`);
  }
  return names;
}

// Assemble: baseline = rebuilt current servers (SGP kept or dropped
// explicitly, NO JP entries); new package = baseline + JP entries.
// Both are validated. The baseline is the recoverable pre-JP package
// and must be persisted before the new package (see writePackages).
export function assemblePackage({
  catalog, envValues, includeSgp = true, jpServers = buildJpServers(),
} = {}) {
  const resolved = resolvePlaceholders(catalog, envValues);
  const current = Array.isArray(resolved?.servers) ? resolved.servers : [];
  if (current.length === 0) throw new Error("catalog has no servers");
  const sgpInInput = current.filter(isSgpServer).length;
  const kept = current.filter((s) => includeSgp || !isSgpServer(s));
  const sgpKept = kept.filter(isSgpServer).length;
  const sgpWarning = includeSgp && sgpInInput === 0
    ? "sgp=keep but input catalog has no SGP entries: if the live "
      + "secret still contains SGP, this package would silently drop "
      + "it. Assemble from the 6-entry backup catalog "
      + "(proxy-servers.json.bak-sgp-cleanup-20261211) to keep SGP, "
      + "or record an explicit drop decision."
    : null;
  const baselineNames = validateServers(kept, "baseline package");
  const servers = [...kept, ...jpServers];
  const names = validateServers(servers, "package");
  const gate = secretSizeGate(JSON.stringify({ servers }));
  return {
    servers,
    baseline: {
      servers: kept,
      summary: {
        total: kept.length,
        names: baselineNames,
      },
    },
    summary: {
      secretBytes: gate.bytes,
      secretLimitBytes: gate.limitBytes,
      secretGateOk: gate.ok,
      current: current.length,
      kept: kept.length,
      sgpInInput, sgpKept,
      sgpDropped: current.length - kept.length,
      sgpWarning,
      jpAdded: jpServers.length,
      baselineTotal: kept.length,
      total: servers.length,
      names,
    },
  };
}

function writePackageFile(path, servers, writeFile) {
  writeFile(path, `${JSON.stringify({ servers }, null, 2)}\n`,
    { mode: 0o600 });
  chmodSync(path, 0o600);
}

// Persist baseline first, then the JP package. If the baseline write
// (or its validation) fails, the JP package is never written: no
// JP package without a recoverable baseline beside it. Paths must
// differ so the JP package cannot overwrite its own baseline.
// writeFile is injectable for tests; production uses writeFileSync.
export function writePackages({
  baseline, servers, baselinePath, outPath, writeFile = writeFileSync,
} = {}) {
  if (!baselinePath) throw new Error("baselinePath is required");
  if (!outPath) throw new Error("outPath is required");
  // Compare resolved paths: aliases like ./pkg.json vs pkg.json (or
  // relative vs absolute spellings of one file) must not let the JP
  // package overwrite its own baseline.
  if (resolvePath(baselinePath) === resolvePath(outPath)) {
    throw new Error("baseline path must differ from --out path");
  }
  validateServers(baseline.servers, "baseline package");
  writePackageFile(baselinePath, baseline.servers, writeFile);
  validateServers(servers, "package");
  writePackageFile(outPath, servers, writeFile);
  return {
    baselinePath,
    baselineTotal: baseline.servers.length,
    outPath,
    total: servers.length,
  };
}

// Equivalence check between two packages: names + structural fields
// only (never values of uuid/password/host secrets beyond presence).
export function comparePackages(a, b) {
  const index = (pkg) => new Map(
    (pkg?.servers ?? []).map((s) => [s.name, s]));
  const left = index(a);
  const right = index(b);
  const onlyInA = [...left.keys()].filter((n) => !right.has(n));
  const onlyInB = [...right.keys()].filter((n) => !left.has(n));
  const changed = [];
  for (const name of left.keys()) {
    if (!right.has(name)) continue;
    const fields = ["protocol", "port", "status", "lifecycle",
      "channelPool", "strategyPriority", "subscriptionBundleRef",
      "credentialMode"];
    if (fields.some((f) => left.get(name)[f] !== right.get(name)[f])) {
      changed.push(name);
    }
  }
  return { onlyInA, onlyInB, changed };
}

export function parseSgpFlag(value) {
  const raw = value === undefined ? "keep" : String(value);
  if (raw === "keep") return true;
  if (raw === "drop") return false;
  throw new Error(`--sgp must be keep or drop, got: ${raw}`);
}

function main() {
  const args = Object.fromEntries(process.argv.slice(2)
    .filter((a) => a.startsWith("--") && a.includes("="))
    .map((a) => {
      const eq = a.indexOf("=");
      return [a.slice(2, eq), a.slice(eq + 1)];
    }));
  const catalogPath = args.catalog
    || "/etc/gccgw-bwh-catalog/proxy-servers.json";
  const envPath = args["env-file"]
    || "/opt/proxy-gateway-minimal-candidate/current/.env";
  const outPath = args.out;
  if (!outPath) throw new Error("--out=<path> is required");
  // Baseline (pre-JP, recoverable) package path: explicit
  // --baseline-out, else derived beside --out. Always written first.
  const baselinePath = args["baseline-out"] || `${outPath}.baseline.json`;
  const includeSgp = parseSgpFlag(args.sgp);
  const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
  const envValues = parseEnvFile(readFileSync(envPath, "utf8"));
  const { servers, baseline, summary } = assemblePackage({
    catalog, envValues, includeSgp,
  });
  // Size gate intercept: never write a package the secret store
  // would reject (checked before the baseline write so an oversize
  // package leaves nothing behind). The uploaded value is the
  // compact JSON, so the gate measures exactly that serialization.
  assertSecretSizeGate(JSON.stringify({ servers }));
  const written = writePackages({
    baseline, servers, baselinePath, outPath,
  });
  if (summary.sgpWarning) {
    console.error(JSON.stringify(
      { ok: false, warning: summary.sgpWarning }));
  }
  console.log(JSON.stringify({
    ok: true, includeSgp, ...summary, ...written,
  }));
}

if (process.argv[1]
    && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (error) {
    console.error(JSON.stringify({
      ok: false, error: String(error?.message || error).slice(0, 300) }));
    process.exitCode = 1;
  }
}
