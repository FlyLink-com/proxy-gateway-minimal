import { proxyDisplayName } from "../../../shared/domain/subscription/proxy-display-name.mjs";
import { applyThirdPartyCountryFlag, isThirdPartyCountryCode } from "../../../shared/domain/subscription/third-party-node-country.mjs";
import { resolveThirdPartyPlanIdForTenant } from "./third-party-subscription-tier.mjs";

export const THIRD_PARTY_NAME_MARKER = "[3P]";
// Store-owned metadata cannot be forged by JSON/YAML node configuration.
export const THIRD_PARTY_NAME_INDEX = Symbol("thirdPartyNameIndex");
export const THIRD_PARTY_NAME_RESERVATIONS = Symbol("thirdPartyNameReservations");

const RESERVED_NAMES = new Set([
  "DIRECT", "REJECT", "REJECT-DROP", "PASS", "COMPATIBLE",
  "GLOBAL", "AUTO", "STABLE", "WEAK-NETWORK", "FALLBACK"
]);

const CONTROL_CHAR_PATTERN =
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f]/gu;

function text(value) {
  return String(value ?? "").trim();
}

function truncateLabel(value, limit) {
  const truncated = value.slice(0, limit);
  // Preserve well-formed Unicode when the UTF-16 bound falls inside an emoji.
  // Truncation can expose trailing whitespace: normalize before name deduping,
  // matching the final proxyDisplayName boundary rather than trimming later.
  return (/[\ud800-\udbff]$/.test(truncated) ? truncated.slice(0, -1) : truncated).trimEnd();
}

// A display projection only: keep encrypted upstream names and fingerprints intact.
// With the Unicode flag, this strips lone surrogates without stripping emoji pairs.
export function safeThirdPartyDisplayLabel(value, limit = 128) {
  return truncateLabel(text(value)
    .replace(CONTROL_CHAR_PATTERN, "")
    .replace(/[\ud800-\udfff]/gu, "")
    .trim(), limit);
}

function sanitizeOriginalName(value) {
  return safeThirdPartyDisplayLabel(value, 96);
}

function safeManagedAlias(value) {
  if (typeof value !== "string" || value.length > 128 || /[\ud800-\udfff]/u.test(value) ||
      /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f]/u.test(value)) return "";
  const alias = value.trim();
  return RESERVED_NAMES.has(alias.toUpperCase()) ? "" : alias;
}

// Yi 2026-12-28 naming: flag + Chinese region + English region + number,
// e.g. "🇯🇵 日本 Japan 01". Renumbered continuously per region by the
// original trailing number rank (Hong Kong 03-06 -> 01-04).
export const THIRD_PARTY_REGION_NAMES = Object.freeze({
  US: ["美国", "United States"], MY: ["马来西亚", "Malaysia"],
  SG: ["新加坡", "Singapore"], JP: ["日本", "Japan"],
  KR: ["韩国", "Korea"], NL: ["荷兰", "Netherlands"],
  GB: ["英国", "United Kingdom"], HK: ["香港", "Hong Kong"],
  TW: ["台湾", "Taiwan"], DE: ["德国", "Germany"],
});

export function countryFlagEmoji(countryCode) {
  if (!THIRD_PARTY_REGION_NAMES[countryCode]) return "";
  return [...countryCode].map(letter =>
    String.fromCodePoint(0x1f1e6 + letter.charCodeAt(0) - 65)).join("");
}

export function bilingualThirdPartyName(countryCode, index) {
  const names = THIRD_PARTY_REGION_NAMES[countryCode];
  if (!names) return "";
  return `${countryFlagEmoji(countryCode)} ${names[0]} ${names[1]} ${String(index).padStart(2, "0")}`;
}

// Yi 2026-12-28 ad/info slots: short copy with domain wayfinding, no flag.
// Safe placeholder exit (127.0.0.1) so selecting one never routes traffic
// through a real node; marked thirdParty so supply selection governs them
// (only-own links do not carry ads).
// tls MUST stay true with a real serverName: Android SafeProxyConfig
// requires vless tls==true for every supported node and rejects the whole
// subscription otherwise (2026-12-28 OPPO outage: tls:false ads made every
// node unusable on 0.4.9). serverName keeps the rendered shape identical
// to a real vless node so Mihomo never derives SNI from the 127.0.0.1
// literal; selecting an ad still only dials loopback and fails closed.
export const FLINK_AD_SERVERS = Object.freeze([
  "flinkvpn.com 新用户送10 Coins",
  "安卓/Win/Mac 客户端 flinkvpn.com",
  "售后支持：官网登录问AI",
].map((label, i) => Object.freeze({
  id: `flink-ad-${i + 1}`,
  name: label,
  subscriptionDisplayName: label,
  protocol: "vless",
  host: "127.0.0.1",
  port: 443,
  uuid: "00000000-0000-4000-8000-000000000000",
  network: "tcp",
  tls: true,
  serverName: "flinkvpn.com",
  udp: false,
  thirdParty: true,
  infoSlot: true,
  autoEligible: false,
  qualityClass: "",
  countryCode: "OTHER",
  region: "OTHER",
})));

export function thirdPartyDisplayNameBase({ countryCode, countryOverride, index, originalName, managedAlias }) {
  const country = text(countryCode).toUpperCase() || "OTHER";
  const prefix = `${THIRD_PARTY_NAME_MARKER} ${country} ${index}`;
  const original = sanitizeOriginalName(originalName);
  const defaultBase = original ? `${prefix} | ${original}` : prefix;
  let base = safeManagedAlias(managedAlias) || defaultBase;
  if (isThirdPartyCountryCode(countryOverride)) base = applyThirdPartyCountryFlag(base, countryOverride) || applyThirdPartyCountryFlag(defaultBase, countryOverride);
  base = truncateLabel(base.replace(CONTROL_CHAR_PATTERN, "").trim(), 128);
  return base || prefix;
}

function reserveDisplayName(base, used) {
  let name = base;
  let suffix = 2;
  while (!name || used.has(name.toUpperCase()) || RESERVED_NAMES.has(name.toUpperCase())) {
    const extra = `~${suffix}`;
    name = `${truncateLabel(base, Math.max(1, 128 - extra.length))}${extra}`;
    suffix += 1;
  }
  used.add(name.toUpperCase());
  return name;
}

function assignDisplayName({ used, ...inputs }) {
  return reserveDisplayName(thirdPartyDisplayNameBase(inputs), used);
}

export function decorateThirdPartyServers(nodes, existingServers = []) {
  const used = new Set(
    (existingServers || []).map((server, index) => proxyDisplayName(server, index).toUpperCase())
  );
  const counters = new Map();
  // Rank known-region nodes by their original trailing number so
  // renumbering is continuous and stable regardless of row order.
  const originalNumber = (node) => {
    const match = /([0-9]+)\s*$/.exec(text(node.displayName || node.name));
    return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
  };
  const rankByNode = new Map();
  const byCountry = new Map();
  for (const node of nodes || []) {
    const country = text(node.countryCode || node.region).toUpperCase() || "OTHER";
    if (!THIRD_PARTY_REGION_NAMES[country]) continue;
    if (safeManagedAlias(node.thirdPartyDisplayAlias)) continue;
    // Only rename nodes whose original label is the known English region
    // pattern ("Japan 02", "Hong Kong 03"); arbitrary upstream labels
    // keep the legacy [3P] projection.
    const original = text(node.displayName || node.name)
      .replace(/^[\u{1f1e6}-\u{1f1ff}]{2}\s*/u, "");
    const english = THIRD_PARTY_REGION_NAMES[country][1];
    if (!new RegExp(`^${english} [0-9]+$`).test(original)) continue;
    if (!byCountry.has(country)) byCountry.set(country, []);
    byCountry.get(country).push(node);
  }
  for (const [country, group] of byCountry) {
    // Continuous renumbering (Hong Kong 03-06 -> 01-04) unless a paused
    // tombstone reservation exists for this country, in which case the
    // original numbers stay stable for survivors.
    const hasReservation = (nodes || []).some((node) =>
      Array.isArray(node[THIRD_PARTY_NAME_RESERVATIONS])
      && node[THIRD_PARTY_NAME_RESERVATIONS].some((base) =>
        typeof base === "string"
        && (base.includes(` ${country} `)
          || base.includes(THIRD_PARTY_REGION_NAMES[country][1]))));
    const numbers = group.map(originalNumber)
      .filter((n) => Number.isSafeInteger(n));
    const english = THIRD_PARTY_REGION_NAMES[country][1];
    const existingCount = (existingServers || []).filter((server) =>
      new RegExp(` ${english} [0-9]+$`)
        .test(text(server.subscriptionDisplayName || server.name))).length;
    const offset = (hasReservation || !numbers.length
      ? 0 : Math.min(...numbers) - 1) - existingCount;
    for (const node of group) {
      const n = originalNumber(node);
      rankByNode.set(node, Number.isSafeInteger(n) ? n - offset : 1);
    }
  }
  const decorated = [];
  for (const node of nodes || []) {
    const {
      [THIRD_PARTY_NAME_INDEX]: storedIndex,
      [THIRD_PARTY_NAME_RESERVATIONS]: reservations,
      thirdPartyNameIndex: _untrustedIndex,
      thirdPartyNameReservations: _untrustedReservations,
      ...server
    } = node;
    // Reserve only safe display bases from earlier paused/deleted rows. No
    // upstream material is required, and source order preserves collision suffixes.
    if (Array.isArray(reservations)) {
      for (const base of reservations) {
        if (typeof base === "string" && base && safeThirdPartyDisplayLabel(base) === base) {
          reserveDisplayName(base, used);
        }
      }
    }
    const countryOverride = isThirdPartyCountryCode(node.thirdPartyCountryOverride) ? node.thirdPartyCountryOverride : null;
    const country = text(node.countryCode || node.region).toUpperCase() || "OTHER";
    const sequential = (counters.get(country) || 0) + 1;
    const next = Number.isSafeInteger(storedIndex) && storedIndex >= sequential ? storedIndex : sequential;
    counters.set(country, next);
    const bilingual = !safeManagedAlias(node.thirdPartyDisplayAlias)
      && rankByNode.has(node)
      ? bilingualThirdPartyName(country, rankByNode.get(node)) : "";
    const subscriptionDisplayName = bilingual
      ? reserveDisplayName(bilingual, used)
      : assignDisplayName({
        countryCode: country,
        countryOverride,
        index: next,
        originalName: node.displayName || node.name,
        managedAlias: node.thirdPartyDisplayAlias,
        used
      });
    decorated.push({
      ...server,
      thirdParty: true,
      autoEligible: false,
      qualityClass: "",
      countryCode: country,
      subscriptionDisplayName
    });
  }
  return decorated;
}

export function applyThirdPartyProxyConfig(state, result) {
  const original = result?.proxyConfig;
  if (!original || typeof original !== "object") return original;
  // The authenticated core already selected the complete distribution route.
  if (result.distributionManaged === true) return original;
  const feature = state?.thirdPartySubscriptions;
  if (!feature?.enabled || feature.available !== true || !feature.store) {
    return original;
  }
  const tenant = result?.tenant;
  // The rendered HTTP path requires a known deliverable status.
  const tenantStatus = text(tenant?.status).toLowerCase();
  if (tenantStatus !== "active" && tenantStatus !== "expiring") {
    return original;
  }
  let planId;
  try {
    const now = typeof state.platform?.usageNowFn === "function"
      ? state.platform.usageNowFn() : new Date();
    const at = (now instanceof Date ? now : new Date(now)).toISOString();
    planId = resolveThirdPartyPlanIdForTenant(state.platform?.controlStore, tenant, { at });
  } catch {
    return original;
  }
  if (!planId) return original;
  let nodes;
  try {
    nodes = feature.store.listActiveServersForPlan(planId);
  } catch {
    return original;
  }
  if (!Array.isArray(nodes) || nodes.length === 0) return original;
  const existing = Array.isArray(original.servers) ? original.servers : [];
  return {
    ...original,
    servers: [...existing, ...decorateThirdPartyServers(nodes, existing)]
  };
}

// Own-node display naming unified with third-party (Yi 2026-12-28).
// Shared by subscription rendering and desktop node projection so a
// label the client sends resolves to the same node in both paths.
// Display only; server.name/id keys are untouched (metering and
// credential material key off those, never the label).
// Yi 2026-12-31: own nodes carried preset labels without a flag
// ("日本东京 · VLESS Reality") while third-party nodes show one, so
// Clash lists looked flagless for owned nodes. Prefix the country
// flag onto preset labels too; idempotent when already flagged.
const LEADING_FLAG = /^[\u{1f1e6}-\u{1f1ff}]{2}\s*/u;
export function nameOwnServers(servers) {
  const counters = new Map();
  const named = (servers || []).map((server) => {
    const country = text(server.countryCode || server.region).toUpperCase();
    if (!THIRD_PARTY_REGION_NAMES[country]) return server;
    const next = (counters.get(country) || 0) + 1;
    counters.set(country, next);
    const preset = text(server.subscriptionDisplayName);
    if (preset) {
      if (LEADING_FLAG.test(preset)) return server;
      const flagged = `${countryFlagEmoji(country)} ${preset}`;
      // proxyDisplayName caps labels at 128 chars and throws past it,
      // taking the whole subscription down; skip the flag rather
      // than break rendering for a near-limit custom label.
      if (flagged.length > 128) return server;
      return { ...server, subscriptionDisplayName: flagged };
    }
    return {
      ...server,
      subscriptionDisplayName: bilingualThirdPartyName(country, next),
    };
  });
  // Flagging can collide two presets that differed only by the flag;
  // suffix later duplicates instead of failing validateProxyDisplayNames.
  const seen = new Set();
  return named.map((server) => {
    const label = text(server.subscriptionDisplayName);
    if (!label) return server;
    if (!seen.has(label.toUpperCase())) { seen.add(label.toUpperCase()); return server; }
    let suffix = 2;
    let candidate = `${label}~${suffix}`;
    while (seen.has(candidate.toUpperCase()) || candidate.length > 128) {
      suffix += 1;
      candidate = `${label.slice(0, 128 - String(suffix).length - 1)}~${suffix}`;
    }
    seen.add(candidate.toUpperCase());
    return { ...server, subscriptionDisplayName: candidate };
  });
}

// Mixed own+third-party list: name only the own subset (numbering
// across that subset), leave decorated third-party/ad labels as-is.
export function nameOwnServersInList(servers) {
  const list = servers || [];
  const own = nameOwnServers(list.filter((server) => !server.thirdParty));
  let index = 0;
  return list.map((server) => (server.thirdParty ? server : own[index++]));
}
