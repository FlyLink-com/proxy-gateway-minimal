// BE-GRANT-01 node ownership + config projection generation.
//
// The projection is generated server-side from the same node
// material the subscription renderer uses — never from a client
// supplied template or an injected builder:
//   owned nodes      the same owned-server resolution subscription
//                    rendering uses (resolveOwnedServers): secret
//                    binding only while NODE_RENDER_FROM_D1_ENABLED
//                    is off; once on, D1 channels merge over the
//                    secret entries, so a slimmed secret still
//                    serves ready D1 nodes and a degraded/disabled/
//                    retired node stops being issued here exactly
//                    when it leaves subscription rendering (an
//                    undecryptable should-render channel fails the
//                    projection as GRANT_CONFIG_UNAVAILABLE, the
//                    render 503 grading). The entitled set is scoped
//                    per active issued binding exactly like rendering
//                    scopes a tenant: cloneProxyConfigForSubscription
//                    Output(binding node_id) selects that binding's
//                    node set (default pool / bundle / single node)
//                    before display numbering, so a label resolves to
//                    the same server the subscription showed --
//                    numbering the whole default pool instead would
//                    mis-map labels for bindings outside the pool's
//                    first node and exclude non-pool nodes entirely.
//                    Per-order servers get the account's own edge
//                    credential material decrypted from D1
//                    (subscription_credential_materials) and are
//                    dropped before numbering when material is
//                    missing, exactly like subscription rendering.
//   third-party      D1 protected blobs for the entitlement's
//                    distribution tier, honouring the stored
//                    distribution route (owned-only / routed
//                    subset), same selection as rendering.
// Ownership: the account must hold an active issued subscription
// binding for the current entitlement, and the requested node must
// be in the entitled set above. Unknown nodes and nodes outside
// the account's entitlement are refused identically
// (NODE_NOT_ENTITLED) so existence is not leaked. Material or
// secret failures fail closed as GRANT_CONFIG_UNAVAILABLE instead
// of inventing a config. Credentials appear only inside the
// returned projection bytes — never in logs, audit or errors.

import { generateClashProxyProvider } from "../../../shared/domain/subscription/clash-subscription.mjs";
import { createNodeRegistry } from "../../../shared/domain/subscription/node-registry.mjs";
import { createPortalTotpSecretProtector } from "../../../shared/domain/security/portal-totp-verifier.mjs";
import { resolveThirdPartyPlanIdFromBinding } from "../../../shared/domain/subscription/third-party-subscription-tier.mjs";
import { proxyDisplayName } from "../../../shared/domain/subscription/proxy-display-name.mjs";
import { decorateThirdPartyServers, nameOwnServers } from "../../../shared/domain/subscription/third-party-subscription-render.mjs";
import {
  applyMaterial, proxyConfigFromEnv, requiresTenantMaterial,
  serverRenderable, thirdPartyServersForPlan,
} from "./subscription-runtime-routes.mjs";
import { resolveOwnedServers } from "./node-skeleton.mjs";

const enc = new TextEncoder();
const NOT_ENTITLED = { code: "NODE_NOT_ENTITLED", status: 403 };
const UNAVAILABLE = { code: "GRANT_CONFIG_UNAVAILABLE", status: 503 };

// Distinct bound node ids over the account's active issued
// bindings for this entitlement. Each one scopes an owned set the
// same way subscription rendering scopes a tenant by node_id; an
// empty list means no issued binding at all (NODE_NOT_ENTITLED).
async function issuedBindingNodeIds(db, accountId, entitlementId) {
  const { results } = await db.prepare(
    `SELECT DISTINCT r.node_id AS node_id
       FROM platform_issued_subscription_links l
       JOIN platform_issuance_requests r ON r.id = l.request_id
      WHERE l.status = 'active' AND r.status = 'issued'
        AND r.account_id = ? AND r.entitlement_id = ?`,
  ).bind(accountId, entitlementId).all();
  return (results || []).map((row) => String(row.node_id ?? "").trim());
}

async function accountMaterials(env, accountId, entitlementId) {
  const materials = new Map();
  let protector;
  try {
    protector = createPortalTotpSecretProtector({
      key: env.THIRD_PARTY_SUBSCRIPTION_SECRET_KEY,
    });
  } catch { return materials; }
  try {
    const { results } = await env.CONTROL_DB.prepare(
      `SELECT c.edge_channel_ref AS channel, c.edge_credential_ref AS ref,
              m.protected_material AS protected
         FROM platform_portal_edge_credentials c
         JOIN subscription_credential_materials m
           ON m.credential_ref = c.edge_credential_ref
         JOIN platform_issuance_requests r ON r.id = c.request_id
        WHERE r.account_id = ? AND r.entitlement_id = ?
          AND r.status = 'issued'`,
    ).bind(accountId, entitlementId).all();
    for (const row of results || []) {
      try {
        const plain = protector.unprotect(row.protected);
        const material = typeof plain === "string" ? JSON.parse(plain) : null;
        if (material?.uuid && material?.password && row.channel) {
          materials.set(row.channel, { ...material, credentialRef: row.ref });
        }
      } catch { /* undecryptable row: node stays unavailable, fail closed */ }
    }
  } catch { /* material tables absent: fail closed like rendering */ }
  return materials;
}

async function distributionRoute(db, planId) {
  if (!planId) return null;
  try {
    return await db.prepare(
      "SELECT mode, node_ids_json FROM platform_subscription_distribution_routes WHERE plan_id=?",
    ).bind(planId).first();
  } catch { return null; }
}

// The subscription artifact renders proxyDisplayName(server)
// (subscriptionDisplayName alias for owned nodes, decorated
// "[3P] HK 1 | ..." label for third-party nodes) — that label is
// the only node identity the desktop client ever sees, so it sends
// it verbatim as node_id. Internal server.name / channel refs
// never reach the client. Match the rendered label exactly like
// rendering produces it, plus id/internal name for compatibility.
// (Yi 2026-12-23: owned US node refused NODE_NOT_ENTITLED because
// only the internal name was matched.)
function displayNameOf(server, index = 0) {
  try { return proxyDisplayName(server, index); }
  catch { return String(server?.name || ""); }
}
function nodeMatches(server, nodeId, index = 0) {
  return server.id === nodeId || server.name === nodeId
    || displayNameOf(server, index) === nodeId;
}

// The desktop helper requires the projection endpoint (and the
// Mihomo proxy server) to be an IP literal; a domain endpoint is
// refused as CONFIG_PROJECTION_INVALID. Owned nodes carry IP
// hosts, but third-party nodes carry domain hosts (the desktop
// latency probe resolves them via DoH, which masked this). The
// Grant config_hash binds the projection bytes, so the client
// cannot rewrite them — the server resolves the domain via DoH
// and pins the IP into both endpoint and engineConfig, keeping
// the original domain as the TLS identity (servername/sni) when
// the node does not already carry one. Resolution failure fails
// closed (null -> GRANT_CONFIG_UNAVAILABLE); a domain endpoint
// projection is never issued. (Yi true-machine finding,
// 2026-12-23: third-party nodes could not connect.)
const DNS_CACHE_TTL_MS = 5 * 60 * 1000;
const dnsCache = new Map(); // hostname -> { ip, expiresAtMs }

function ipv4Octets(value) {
  const parts = String(value).split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    ? octets : null;
}
function isIpLiteral(host) {
  const bare = host.replace(/^\[(.*)\]$/, "$1");
  return ipv4Octets(bare) !== null || bare.includes(":");
}
// Reject private/loopback/link-local/CGNAT/benchmark/documentation/
// multicast/reserved answers so a poisoned or split-horizon DNS
// answer cannot pin the desktop tunnel at an internal address.
function isPublicIpv4(value) {
  const o = ipv4Octets(value);
  if (!o) return false;
  const [a, b, c] = o;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  return true;
}

async function dohResolveA(hostname) {
  const urls = [
    `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=A`,
    `https://dns.google/resolve?name=${encodeURIComponent(hostname)}&type=A`,
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        headers: { accept: "application/dns-json" },
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) continue;
      const body = await res.json();
      const answers = (body.Answer || [])
        .filter((a) => a.type === 1 && typeof a.data === "string")
        .map((a) => a.data.trim());
      if (answers.length) return answers;
    } catch { /* try the next resolver */ }
  }
  return null;
}

// resolveHostname is injectable for tests; it returns candidate
// IPv4 strings (or null). Only public answers are pinned.
async function resolvePublicIpv4(hostname, resolveHostname) {
  const cached = dnsCache.get(hostname);
  if (cached && cached.expiresAtMs > Date.now()) return cached.ip;
  let answers = null;
  try { answers = await (resolveHostname || dohResolveA)(hostname); }
  catch { answers = null; }
  const ip = (Array.isArray(answers) ? answers : [answers])
    .find((candidate) => candidate && isPublicIpv4(String(candidate).trim()));
  if (!ip) return null;
  const pinned = String(ip).trim();
  dnsCache.set(hostname, { ip: pinned, expiresAtMs: Date.now() + DNS_CACHE_TTL_MS });
  return pinned;
}

function truthyField(server, ...keys) {
  return keys.some((k) => server[k] === true || server[k] === "true");
}
function textField(server, ...keys) {
  for (const k of keys) {
    const v = String(server[k] ?? "").trim();
    if (v) return v;
  }
  return "";
}

// Pin a resolved IP into the server material, preserving the
// original domain as TLS identity where the protocol has one and
// none is set yet.
function pinEndpointIp(server, domain, ip) {
  const pinned = { ...server, host: ip, server: ip };
  const protocol = String(server.protocol || server.type || "").toLowerCase();
  if (protocol === "vless") {
    const hasReality = Boolean(server.realityOpts || server["reality-opts"]
      || server.realityOptions);
    if ((truthyField(server, "tls") || hasReality)
      && !textField(server, "serverName", "servername", "sni")) {
      pinned.servername = domain;
    }
  } else if (protocol === "hysteria2" || protocol === "tuic") {
    if (!truthyField(server, "disableSni", "disable-sni")
      && !textField(server, "sni", "servername", "serverName")) {
      pinned.sni = domain;
    }
  }
  return pinned;
}

// Split-routing projection (desktop docs/SPLIT-ROUTING.md
// contract): the client sends only the split mode in the Grant
// request; custom rules never travel to the backend, so the
// backend projects the mode with the shared default rule set
// (shared-core SplitRouting.kt / WinUI SplitRules.cs parity).
//   global: single MATCH,FlyLink — everything via the node.
//   rule:   domestic-direct suffixes, named foreign services via
//           the node, LAN direct, MATCH,FlyLink fallback.
//   auto:   LAN direct first (safety layer), domestic-direct,
//           named foreign via the node, MATCH,FlyLink fallback.
// Legacy wire values: "default" reads as auto (pre-split
// clients); "kill-switch" was the old mode slot and also reads
// as auto with the kill switch armed. Unknown modes fail
// closed (null projection) instead of silently picking one.
const DOMESTIC_DIRECT_SUFFIXES = [
  "cn", "qq.com", "tencent.com", "alipay.com", "aliyun.com",
  "taobao.com", "tmall.com", "jd.com", "baidu.com", "bilibili.com",
  "douyin.com", "kuaishou.com", "weibo.com", "zhihu.com",
  "netease.com", "163.com", "sina.com", "xiaomi.com", "huawei.com",
  "pinduoduo.com", "meituan.com", "ctrip.com", "iqiyi.com",
  "youku.com",
  // Domestic IP-lookup / DDNS sites (lucky split test
  // 2026-12-26): without these, auto/rule fell through to
  // MATCH,FlyLink and users saw the node IP on a domestic
  // lookup page, misreading split routing as broken. Foreign
  // lookup sites (ipify/ip-api) deliberately stay on MATCH so
  // users can verify the node egress.
  "ipip.net", "3322.net", "cip.cc", "oray.com",
];
const FOREIGN_PROXY_SUFFIXES = [
  "google.com", "youtube.com", "chatgpt.com", "openai.com",
];
const LAN_DIRECT_CIDRS = [
  "127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",
  "169.254.0.0/16", "100.64.0.0/10", "224.0.0.0/4",
];

export function splitModeOf(mode) {
  switch (String(mode ?? "").trim().toLowerCase()) {
    case "global": return "global";
    case "rule": return "rule";
    case "auto":
    case "default":
    case "kill-switch": return "auto";
    default: return null;
  }
}

export function splitRuleLines(splitMode) {
  const domestic = DOMESTIC_DIRECT_SUFFIXES.map(
    (s) => `DOMAIN-SUFFIX,${s},DIRECT`);
  const foreign = FOREIGN_PROXY_SUFFIXES.map(
    (s) => `DOMAIN-SUFFIX,${s},FlyLink`);
  const lan = LAN_DIRECT_CIDRS.map(
    (c) => `IP-CIDR,${c},DIRECT,no-resolve`);
  switch (splitMode) {
    case "global": return ["MATCH,FlyLink"];
    case "rule": return [...domestic, ...foreign, ...lan, "MATCH,FlyLink"];
    case "auto": return [...lan, ...domestic, ...foreign, "MATCH,FlyLink"];
    default: return null;
  }
}

// Deterministic projection bytes (helper JSON v1 shape). The
// engine config is a single-proxy Mihomo document rendered by the
// same Clash generator as subscriptions; TUN is helper-owned
// (auto-route false), matching the helper session contract.
// Mihomo mode must stay "rule" even for split-global (expressed
// as a single MATCH rule): Mihomo's native "global" mode routes
// via the GLOBAL group (default DIRECT) and ignores MATCH, so
// traffic silently egresses direct despite a connected TUN
// (lucky true-machine finding, 2026-12-20).
// The dns block + dns-hijack mirror the desktop local
// projection (SubLinkLocal) so Mihomo never falls back to the
// system resolver inside the TUN — without hijack, a poisoned
// local resolver answer bypasses the domain rules entirely
// (lucky split test, 2026-12-25: Google/YouTube timed out in
// auto/global while rule mode worked).
export async function projectionBytesForServer(server, mode, options = {}) {
  const splitMode = splitModeOf(mode);
  if (!splitMode) return null;
  const host = String(server.host || server.server || "").trim();
  if (!host) return null;
  let endpoint = host.replace(/^\[(.*)\]$/, "$1");
  let effective = server;
  if (!isIpLiteral(host)) {
    const ip = await resolvePublicIpv4(host, options.resolveHostname);
    if (!ip) return null;
    endpoint = ip;
    effective = pinEndpointIp(server, host, ip);
  }
  const proxies = generateClashProxyProvider({ servers: [effective] });
  if (!proxies.includes("- name:")) return null;
  const engineConfig = [
    "tun:",
    "  enable: true",
    "  device: FlyLinkTun",
    "  auto-route: false",
    // UDP + TCP: TCP 53 queries (large-response retries, some
    // apps) entering the TUN must be hijacked too, or they
    // resolve outside fake-ip.
    "  dns-hijack: ['any:53', 'tcp://any:53']",
    "mode: rule",
    "dns:",
    "  enable: true",
    "  ipv6: false",
    "  enhanced-mode: fake-ip",
    "  fake-ip-range: 198.18.0.1/16",
    // respect-rules: DNS upstream dials follow the routing
    // rules, so the DoH nameservers below (1.1.1.1/8.8.8.8:443,
    // unreachable direct from CN networks) match MATCH,FlyLink
    // and resolve through the node. Without it Mihomo dials
    // them DIRECT and every UDP destination that needs a local
    // real-IP resolution (QUIC above all: UDP outbounds resolve
    // the domain locally before relaying) dies with "can't
    // resolve ip" in all split modes, while TCP survives on
    // fake-ip domain relay. Isolated verification on the
    // bundled Mihomo v1.19.35 (lucky, 2026-12-26): respect on
    // + REJECT rule for the DoH IP -> instant SERVFAIL with
    // "match IPCIDR using REJECT" log; respect off -> resolves;
    // direct-nameserver dials are NOT rule-matched (domestic
    // DIRECT resolution stays domestic); config test hard-fails
    // without proxy-server-nameserver, hence the bootstrap
    // resolver below. Node endpoints are pinned IPs above, so
    // proxy-server-nameserver is bootstrap-only; #DIRECT pins
    // it off the tunnel to avoid a resolve-the-node loop, and
    // domestic endpoints keep the query off foreign resolvers
    // (119.29.29.29 DoH IP endpoint fails cert/path checks in
    // isolation, so it stays plain UDP as second choice).
    "  respect-rules: true",
    "  proxy-server-nameserver:",
    "    - 'https://223.5.5.5/dns-query#DIRECT'",
    "    - '119.29.29.29#DIRECT'",
    "  default-nameserver: [1.1.1.1, 8.8.8.8]",
    "  nameserver:",
    // IP-form DoH (SubLinkLocal parity): domain-form endpoints
    // would need a plaintext bootstrap lookup through
    // default-nameserver, which dns-hijack turns into the
    // load-bearing path for all DNS.
    "    - https://1.1.1.1/dns-query",
    "    - https://8.8.8.8/dns-query",
    // DIRECT-matched domains need a real-IP resolution, and the
    // DoH nameservers above are unreachable direct from CN
    // networks (lucky v166 retest: auto domestic DIRECT rules
    // matched but every lookup died "dns resolve failed", while
    // proxied domains never needed a local answer). Resolve
    // direct-policy domains via domestic resolvers instead.
    // (follow-policy only inherits nameserver-policy into the
    // direct resolver; with none configured it is a no-op kept
    // for parity. Plain UDP: DIRECT domains are domestic
    // suffixes already visible via SNI on the direct path.)
    "  direct-nameserver: [223.5.5.5, 119.29.29.29]",
    "  direct-nameserver-follow-policy: true",
    // Intranet names must not get fake-ips, and must not leak
    // to the public DoH nameservers either: filter them out of
    // fake-ip and answer them locally in nameserver-policy so
    // they fail fast without leaving the machine. The answer
    // is an empty NOERROR (rcode://success), not REFUSED:
    // Mihomo answers either form in ~0ms (isolated v1.19.35
    // check, A/AAAA/SVCB), but the Windows resolver treats
    // REFUSED as a server failure and retries across servers
    // and search suffixes, which is where the observed ~12s
    // .lan/.local slow failure lives; an authoritative empty
    // answer stops the retry. LAN access by IP and mDNS
    // discovery are unaffected (neither uses unicast DNS
    // here). NTP / STUN / NCSI / app-callback domains
    // deliberately stay out of the filter until there is
    // capture evidence for them: the filter only controls
    // the answer form, not the route.
    "  fake-ip-filter:",
    "    - '+.lan'",
    "    - '+.local'",
    "    - '+.home.arpa'",
    "  nameserver-policy:",
    "    '+.lan':",
    "      - rcode://success",
    "    '+.local':",
    "      - rcode://success",
    "    '+.home.arpa':",
    "      - rcode://success",
    // Sniffer: a reconnect inside the OS DNS cache TTL hands
    // Mihomo cached real IPs (possibly poisoned pre-connect
    // answers) with no domain attached, so DOMAIN-SUFFIX rules
    // never match and everything falls to MATCH — the v166
    // retest "old projection on reconnect" symptom. Recover the
    // domain from TLS SNI / HTTP Host / QUIC and let it drive
    // rule matching (override-destination) so split semantics
    // hold regardless of resolver cache state.
    "sniffer:",
    "  enable: true",
    "  parse-pure-ip: true",
    "  force-dns-mapping: true",
    "  override-destination: true",
    // Never sniff LAN destinations: override clears DstIP, which
    // would make the LAN DIRECT IP-CIDR safety layer unmatchable
    // and leak intranet hostnames to the node (review P1).
    `  skip-dst-address: [${LAN_DIRECT_CIDRS.join(", ")}]`,
    "  sniff:",
    "    HTTP:",
    "      ports: [80, 8080-8880]",
    "    TLS:",
    "      ports: [443, 8443]",
    "    QUIC:",
    "      ports: [443, 8443]",
    proxies.trimEnd(),
    "proxy-groups:",
    "  - name: FlyLink",
    "    type: select",
    `    proxies: [${JSON.stringify(displayNameOf(server))}]`,
    "rules:",
    ...splitRuleLines(splitMode).map((line) => `  - ${line}`),
    "",
  ].join("\n");
  return enc.encode(JSON.stringify({
    version: 1,
    splitMode,
    endpoint,
    dns: ["1.1.1.1"],
    tun: { name: "FlyLinkTun", mode: "engine", address4: "172.19.0.1/30", mtu: 1400 },
    killSwitch: String(mode ?? "").trim().toLowerCase() === "kill-switch",
    allowLan: true,
    engineConfig,
  }));
}

// Returns { projection: Uint8Array } or { code, status } refusal.
// Refusals happen before Challenge claim, so a refused application
// does not burn the Challenge.
export async function resolveEntitledNodeProjection(
  env, { accountId, entitlement, nodeId, mode, resolveHostname },
) {
  const db = env.CONTROL_DB;
  let boundNodeIds;
  try {
    boundNodeIds = await issuedBindingNodeIds(db, accountId, entitlement.id);
  } catch { return UNAVAILABLE; }
  if (!boundNodeIds.length) return NOT_ENTITLED;

  const planId = resolveThirdPartyPlanIdFromBinding(
    { plan: entitlement.plan, trafficLimitBytes: entitlement.traffic_limit_bytes },
    "active");
  const route = await distributionRoute(db, planId);

  // Owned nodes (skipped when the distribution route is
  // third-party-only, mirroring subscription rendering).
  let ownedServers = [];
  if (route?.mode !== "third-party") {
    const proxyConfig = proxyConfigFromEnv(env);
    let resolved;
    try {
      resolved = await resolveOwnedServers({
        db, env, secretServers: proxyConfig?.servers ?? [],
      });
    } catch { return UNAVAILABLE; }
    // Undecryptable grading, same as subscription rendering: a
    // channel that should render from D1 but does not decrypt
    // fails the whole response instead of silently shrinking the
    // entitled set (its display label is unknowable, so the
    // requested node cannot be matched against it). Other
    // undecryptable channels already dropped / kept their secret
    // entry inside the merge.
    if (resolved.shouldFail.length > 0) return UNAVAILABLE;
    if (proxyConfig || resolved.servers.length > 0) {
      const registry = createNodeRegistry({
        proxyConfig: { ...(proxyConfig ?? {}), servers: resolved.servers },
      });
      // Scope and number owned nodes per binding, mirroring
      // subscription rendering (scopedProxyConfig): the binding's
      // node_id selects the tenant node set via
      // cloneProxyConfigForSubscriptionOutput (default pool for
      // the pool's first node, its bundle, or the single node),
      // unrenderable servers drop, per-order servers without
      // material drop before numbering and the rest get material
      // applied, then nameOwnServers numbers that exact set. A
      // binding whose node is no longer in the resolved set
      // contributes an empty set, exactly as its subscription
      // would render no owned nodes. Identical label variants of
      // the same server across bindings dedupe; the same server
      // under different labels (different binding scopes) keeps
      // each variant so either rendered label resolves.
      let materials = null;
      const seenVariants = new Set();
      for (const boundNodeId of new Set(boundNodeIds.filter(Boolean))) {
        const scoped = registry.cloneProxyConfigForSubscriptionOutput(boundNodeId);
        const renderable = (scoped.servers || []).filter(serverRenderable);
        let candidates = renderable;
        if (renderable.some(requiresTenantMaterial)) {
          materials ??= await accountMaterials(env, accountId, entitlement.id);
          candidates = renderable.flatMap((server) => {
            if (!requiresTenantMaterial(server)) return [server];
            const material = materials.get(server.name) || materials.get(server.id);
            return material ? [applyMaterial(server, material)] : [];
          });
        }
        for (const server of nameOwnServers(candidates)) {
          const variant = [server.name, server.id ?? "", displayNameOf(server)]
            .join("\u0000");
          if (seenVariants.has(variant)) continue;
          seenVariants.add(variant);
          ownedServers.push(server);
        }
      }
      const matches = ownedServers.filter((s, i) => nodeMatches(s, nodeId, i));
      if (matches.length) {
        // The same requested label/id mapping to different
        // servers under different binding scopes is ambiguous:
        // fail closed instead of issuing whichever came first.
        // The same server reached via several bindings is one.
        const distinct = new Map(matches.map((server) => [
          [server.name, server.id ?? "", server.host ?? server.server ?? "",
            server.port ?? ""].join("\u0000"),
          server,
        ]));
        if (distinct.size > 1) return UNAVAILABLE;
        const [server] = distinct.values();
        const projection = await projectionBytesForServer(server, mode, { resolveHostname });
        return projection ? { projection } : UNAVAILABLE;
      }
    }
  }

  // Third-party nodes for the entitlement's distribution tier.
  if (planId && route?.mode !== "owned") {
    let nodes;
    try { nodes = await thirdPartyServersForPlan(env, planId); }
    catch { return UNAVAILABLE; }
    if (nodes === null) return UNAVAILABLE;
    if (route?.mode === "third-party") {
      let selected;
      try { selected = new Set(JSON.parse(route.node_ids_json)); }
      catch { return UNAVAILABLE; }
      nodes = nodes.filter((n) => selected.has(n.id));
    }
    // Decorate exactly like subscription rendering so the
    // "[3P] HK 1 | Hong Kong 03" label the client sends matches:
    // the existing-owned argument is the tenant-scoped named set
    // above (its labels reserve names and offset third-party
    // numbering), and [] on the third-party-only route, where
    // rendering composes no owned servers either.
    const decorated = decorateThirdPartyServers(
      nodes, route?.mode === "third-party" ? [] : ownedServers);
    const server = decorated.find((s, i) => nodeMatches(s, nodeId, i));
    if (server) {
      const projection = await projectionBytesForServer(server, mode, { resolveHostname });
      return projection ? { projection } : UNAVAILABLE;
    }
  }

  return NOT_ENTITLED;
}
