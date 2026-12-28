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
//   3. assemble new package = rebuilt + JP three entries
//   4. operator uploads via `wrangler secret put` from the file
// Rollback = re-upload the step-1 rebuilt package (the only backup
// equivalent that exists).
//
// SGP: whether the live secret still contains the retired SGP three
// entries is unknown. --sgp=keep (default) preserves any SGP entries
// present in the input catalog; --sgp=drop removes them. The choice
// must come from the equivalence check, never from assumption:
// dropping entries users still see is a silent node shutdown.
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const JP_HOST = "jp2.gccwebos.com";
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
      subscriptionDisplayName: "日本东京 · VLESS Reality",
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
      subscriptionDisplayName: "日本东京 · Hysteria2",
      protocol: "hysteria2", type: "hysteria2", port: 10443,
      password: hy2.password, sni: host, alpn: ["h3"],
      qualityClass: "weak-network", bbrProfile: "standard",
      network: "udp", udp: true,
      channelPool: "weak-network", channelRole: "weak-network",
      strategyPriority: 25,
      runtimeAdapter: "hysteria2-explicit-restart",
    },
    {
      ...base,
      id: "channel_vultr_jp_01_tuic",
      name: "channel-vultr-jp-01-tuic",
      displayName: "FlinkVPN Japan Tokyo TUIC",
      subscriptionDisplayName: "日本东京 · TUIC",
      protocol: "tuic", type: "tuic", port: 443,
      uuid: tuic.uuid, password: tuic.password, sni: host,
      alpn: ["h3"], network: "udp", udp: true,
      udpRelayMode: "native", congestionController: "bbr",
      qualityClass: "weak-network",
      channelPool: "canary", channelRole: "canary",
      strategyPriority: 55,
      runtimeAdapter: "mihomo-tuic-explicit-restart",
    },
  ];
}

function isSgpServer(server) {
  return /sgp/i.test(String(server?.name ?? ""))
    || /sgp/i.test(String(server?.physicalNodeRef ?? ""));
}

// Assemble: rebuilt current servers (SGP kept or dropped explicitly)
// + JP entries. Validates: no ${} residue anywhere, unique names and
// display names, JP entries per-order in the production bundle.
export function assemblePackage({
  catalog, envValues, includeSgp = true, jpServers = buildJpServers(),
} = {}) {
  const resolved = resolvePlaceholders(catalog, envValues);
  const current = Array.isArray(resolved?.servers) ? resolved.servers : [];
  if (current.length === 0) throw new Error("catalog has no servers");
  const kept = current.filter((s) => includeSgp || !isSgpServer(s));
  const servers = [...kept, ...jpServers];
  const serialized = JSON.stringify(servers);
  if (serialized.includes("${")) {
    throw new Error("unresolved ${} placeholder remains in package");
  }
  const names = servers.map((s) => s.name);
  if (new Set(names).size !== names.length) {
    throw new Error("duplicate server name in package");
  }
  const displayNames = servers
    .map((s) => s.subscriptionDisplayName || s.displayName)
    .filter(Boolean);
  if (new Set(displayNames).size !== displayNames.length) {
    throw new Error("duplicate display name in package");
  }
  return {
    servers,
    summary: {
      current: current.length,
      kept: kept.length,
      sgpDropped: current.length - kept.length,
      jpAdded: jpServers.length,
      total: servers.length,
      names,
    },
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
  const includeSgp = (args.sgp || "keep") !== "drop";
  const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
  const envValues = parseEnvFile(readFileSync(envPath, "utf8"));
  const { servers, summary } = assemblePackage({
    catalog, envValues, includeSgp,
  });
  writeFileSync(outPath, `${JSON.stringify({ servers }, null, 2)}\n`,
    { mode: 0o600 });
  chmodSync(outPath, 0o600);
  console.log(JSON.stringify({ ok: true, includeSgp, ...summary }));
}

if (process.argv[1]
    && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (error) {
    console.error(JSON.stringify({
      ok: false, error: String(error?.message || error).slice(0, 300) }));
    process.exitCode = 1;
  }
}
