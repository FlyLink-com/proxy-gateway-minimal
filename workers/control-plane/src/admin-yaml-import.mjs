// Restricted Clash YAML subset parser for Admin third-party source
// import on the Worker. The BWH parser
// (server/services/platform/third-party-subscription-yaml.mjs) depends
// on the root `yaml` package, which cannot enter the Worker module
// graph (bare specifiers do not resolve in the unbundled Miniflare
// harness or the deploy bundle). This module accepts the same
// block-style `proxies:` documents and applies the same per-protocol
// field allowlists and validation, producing identical node records
// (including fingerprint dedup keys). Constructs outside the subset
// (anchors, aliases, tags, block scalars, flow maps, multi-document)
// are rejected as invalid_yaml instead of being guessed at.

import { sha256Hex } from "./digests.mjs";

const MAX_BYTES = 65536;
const MAX_PROXIES = 256;
const SS_CIPHERS = new Set([
  "aes-128-gcm", "aes-192-gcm", "aes-256-gcm", "chacha20-ietf-poly1305",
  "xchacha20-ietf-poly1305", "2022-blake3-aes-128-gcm",
  "2022-blake3-aes-256-gcm", "2022-blake3-chacha20-poly1305",
]);
const CLIENT_FINGERPRINTS = new Set([
  "chrome", "firefox", "safari", "ios", "android", "edge", "random",
  "randomized",
]);
const TUIC_CONGESTION = new Set(["bbr", "cubic", "new_reno"]);
const TUIC_UDP_RELAY = new Set(["native", "quic"]);
const HY2_BBR_PROFILES = new Set(["standard", "conservative", "aggressive"]);
const REMOTE_TOP_LEVEL = new Set(["proxy-providers", "rule-providers", "script"]);
const NAME_STRIP = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHORT_ID_PATTERN = /^[0-9a-fA-F]{2,16}$/;
const CERT_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;
const CERT_COLON_PATTERN = /^[0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){31}$/;

function allowKeys(...keys) {
  return new Set(["name", "type", "server", "port", ...keys]);
}
const PROTOCOL_KEYS = new Map([
  ["ss", allowKeys("cipher", "password")],
  ["vless", allowKeys("uuid", "udp", "tls", "servername", "network", "flow",
    "packet-encoding", "client-fingerprint", "reality-opts", "skip-cert-verify")],
  ["hysteria2", allowKeys("password", "sni", "alpn", "obfs", "obfs-password",
    "bbr-profile", "fingerprint", "skip-cert-verify")],
  ["tuic", allowKeys("uuid", "password", "sni", "alpn",
    "congestion-controller", "udp-relay-mode", "skip-cert-verify", "disable-sni")],
]);

function fail(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

// --- block YAML subset ---

function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === "\\") i += 1;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#" && (i === 0 || line[i - 1] === " ")) {
      return line.slice(0, i).replace(/\s+$/, "");
    }
  }
  return line.replace(/\s+$/, "");
}

function parseScalar(raw) {
  const value = raw.trim();
  if (value === "") throw fail("yaml_syntax");
  if (/^[&*!|>%@`]/.test(value) || value.startsWith("{")) {
    throw fail("yaml_unsupported_construct");
  }
  if (value.startsWith("[")) {
    if (!value.endsWith("]")) throw fail("yaml_syntax");
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlow(inner).map((item) => parseScalar(item));
  }
  if (value.startsWith('"')) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed !== "string") throw fail("yaml_syntax");
      return parsed;
    } catch (error) {
      if (error.code) throw error;
      throw fail("yaml_syntax");
    }
  }
  if (value.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(value)) throw fail("yaml_syntax");
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.includes(": ") || value.endsWith(":")) throw fail("yaml_syntax");
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null" || value === "~") return null;
  if (/^[+-]?(?:0|[1-9][0-9]*)$/.test(value)) return Number(value);
  return value;
}

function splitFlow(inner) {
  const parts = [];
  let quote = null;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === "\\") i += 1;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ",") {
      parts.push(inner.slice(start, i));
      start = i + 1;
    } else if (ch === "[" || ch === "]" || ch === "{" || ch === "}") {
      throw fail("yaml_unsupported_construct");
    }
  }
  parts.push(inner.slice(start));
  return parts;
}

const KEY_LINE = /^([A-Za-z0-9_-]+):(?:\s+(.*))?$/;

// Parse the proxies sequence items into plain objects. Other top-level
// keys are skipped (their nested blocks ignored), except remote
// provider keys which are rejected like BWH.
function parseProxies(raw) {
  if (/^\s*---/m.test(raw) || /^\s*\.\.\./m.test(raw)) {
    throw fail("yaml_multiple_documents");
  }
  const lines = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    if (/^\t/.test(rawLine) || /^ +\t/.test(rawLine)) throw fail("yaml_syntax");
    const line = stripComment(rawLine);
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    lines.push({ indent, text: line.trim() });
  }
  let proxies = null;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.indent !== 0) throw fail("yaml_syntax");
    const match = KEY_LINE.exec(line.text);
    if (!match) throw fail("yaml_structure");
    const [, key, inline] = match;
    if (REMOTE_TOP_LEVEL.has(key.toLowerCase())) throw fail("yaml_remote_rejected");
    i += 1;
    if (key !== "proxies") {
      while (i < lines.length && lines[i].indent > 0) i += 1;
      continue;
    }
    if (proxies !== null) throw fail("yaml_syntax");
    if (inline !== undefined) {
      const value = parseScalar(inline);
      if (!Array.isArray(value) || value.length !== 0) throw fail("yaml_structure");
      proxies = [];
      continue;
    }
    proxies = [];
    while (i < lines.length && lines[i].text.startsWith("- ")
        || (i < lines.length && lines[i].text === "-")) {
      const dashIndent = lines[i].indent;
      const item = {};
      const first = lines[i].text.slice(1).trim();
      i += 1;
      const entries = [];
      if (first) entries.push(first);
      while (i < lines.length && lines[i].indent > dashIndent) {
        entries.push(lines[i]);
        i += 1;
      }
      parseItemEntries(item, entries, dashIndent);
      proxies.push(item);
      if (proxies.length > MAX_PROXIES) throw fail("yaml_limit");
    }
  }
  if (proxies === null) throw fail("yaml_structure");
  if (proxies.length === 0) throw fail("yaml_empty");
  return proxies;
}

function parseItemEntries(item, entries, dashIndent) {
  // entries: first may be a string (key on the dash line); the rest are
  // {indent, text} lines deeper than the dash.
  const keyIndent = dashIndent + 2;
  let index = 0;
  const normalized = entries.map((entry) => typeof entry === "string"
    ? { indent: keyIndent, text: entry }
    : entry);
  while (index < normalized.length) {
    const line = normalized[index];
    if (line.indent !== keyIndent) throw fail("yaml_syntax");
    const match = KEY_LINE.exec(line.text);
    if (!match) throw fail("yaml_proxy_invalid");
    const [, key, inline] = match;
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw fail("yaml_unsupported_construct");
    }
    if (Object.hasOwn(item, key)) throw fail("yaml_proxy_invalid");
    index += 1;
    if (inline !== undefined) {
      item[key] = parseScalar(inline);
      continue;
    }
    // Nested block: map (reality-opts) or scalar sequence (alpn).
    const nested = [];
    while (index < normalized.length && normalized[index].indent > keyIndent) {
      nested.push(normalized[index]);
      index += 1;
    }
    if (nested.length === 0) throw fail("yaml_proxy_invalid");
    if (nested[0].text.startsWith("- ") || nested[0].text === "-") {
      item[key] = nested.map((entry) => {
        if (!entry.text.startsWith("- ")) throw fail("yaml_syntax");
        return parseScalar(entry.text.slice(2));
      });
    } else {
      const map = {};
      for (const entry of nested) {
        const nestedMatch = KEY_LINE.exec(entry.text);
        if (!nestedMatch || nestedMatch[2] === undefined) {
          throw fail("yaml_proxy_invalid");
        }
        if (Object.hasOwn(map, nestedMatch[1])) throw fail("yaml_proxy_invalid");
        map[nestedMatch[1]] = parseScalar(nestedMatch[2]);
      }
      item[key] = map;
    }
  }
}

// --- country + fingerprint (mirrors third-party-subscription-fetch) ---

const COUNTRY_RULES = [
  { code: "HK", tokens: ["hk", "hong kong", "hongkong", "香港", "🇭🇰"] },
  { code: "JP", tokens: ["jp", "japan", "日本", "东京", "東京", "大阪", "🇯🇵"] },
  { code: "US", tokens: ["us", "usa", "united states", "america", "美国", "美國", "洛杉矶", "纽约", "🇺🇸"] },
  { code: "SG", tokens: ["sg", "singapore", "新加坡", "🇸🇬"] },
  { code: "TW", tokens: ["tw", "taiwan", "台湾", "台灣", "台北", "🇹🇼"] },
  { code: "KR", tokens: ["kr", "korea", "韩国", "韓國", "首尔", "首爾", "🇰🇷"] },
  { code: "GB", tokens: ["gb", "uk", "britain", "england", "英国", "英國", "伦敦", "🇬🇧"] },
  { code: "DE", tokens: ["de", "germany", "德国", "德國", "frankfurt", "🇩🇪"] },
  { code: "AU", tokens: ["au", "australia", "澳大利亚", "澳洲", "🇦🇺"] },
  { code: "CA", tokens: ["ca", "canada", "加拿大", "🇨🇦"] },
];

function tokenBoundaryMatch(haystack, token) {
  if (/^\p{Extended_Pictographic}/u.test(token) || /[\u4e00-\u9fff]/.test(token)) {
    return haystack.includes(token);
  }
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i").test(haystack);
}

function detectCountryCode(displayName, regionOverride = null) {
  const override = String(regionOverride ?? "").trim().toUpperCase();
  if (override) {
    if (/^[A-Z]{2}$/.test(override)) return override;
    const fromOverride = detectCountryCode(override, null);
    return fromOverride !== "OTHER" ? fromOverride : "OTHER";
  }
  const haystack = String(displayName ?? "").trim();
  if (!haystack) return "OTHER";
  for (const rule of COUNTRY_RULES) {
    if (rule.tokens.some((token) => tokenBoundaryMatch(haystack, token))) {
      return rule.code;
    }
  }
  return "OTHER";
}

async function fingerprintNode(node) {
  const canonical = {
    protocol: node.protocol,
    host: String(node.host || "").toLowerCase(),
    port: Number(node.port),
    method: node.method || node.cipher || "",
    uuid: node.uuid || "",
    password: node.password || "",
    network: node.network || "",
    flow: node.flow || "",
    sni: node.sni || node.serverName || "",
    realityPublicKey: node.realityOpts?.publicKey || "",
    realityShortId: node.realityOpts?.shortId || "",
  };
  return sha256Hex(JSON.stringify(canonical));
}

// --- field validation (mirrors readProtocolFields) ---

function boundedString(value, max) {
  if (typeof value !== "string" || value.length < 1 || value.length > max
      || CONTROL_CHARS.test(value)) throw fail("yaml_proxy_invalid");
  return value;
}
function secret(value) {
  const text = boundedString(value, 4096);
  if (text !== text.trim()) throw fail("yaml_proxy_invalid");
  return text;
}
function bool(value) {
  if (typeof value !== "boolean") throw fail("yaml_proxy_invalid");
  return value;
}
function rejectEnabledBypass(fields, key) {
  if (Object.hasOwn(fields, key) && bool(fields[key]) === true) {
    throw fail("yaml_proxy_invalid");
  }
}
function isStrictIpv4(value) {
  const parts = value.split(".");
  return parts.length === 4 && parts.every((part) => {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return false;
    const octet = Number(part);
    return octet >= 0 && octet <= 255;
  });
}
function isHostname(value) {
  if (value.length < 1 || value.length > 253 || value.includes("..")
      || value.startsWith(".") || value.endsWith(".")) return false;
  return value.split(".").every(
    (label) => /^(?:[a-z0-9]|[a-z0-9][a-z0-9-]{0,61}[a-z0-9])$/.test(label),
  );
}
function server(value) {
  const text = boundedString(value, 253);
  if (!/^[\x21-\x7E]+$/.test(text) || /[\/\\?#@]/.test(text)
      || text.includes("://")) throw fail("yaml_proxy_invalid");
  if (/^(?:\d+\.){3}\d+$/.test(text)) {
    if (!isStrictIpv4(text)) throw fail("yaml_proxy_invalid");
    return text;
  }
  if (text.includes(":")) {
    try {
      new URL(`http://[${text}]`);
      return text.toLowerCase();
    } catch {
      throw fail("yaml_proxy_invalid");
    }
  }
  const host = text.toLowerCase();
  if (!isHostname(host)) throw fail("yaml_proxy_invalid");
  return host;
}
function uuid(value) {
  const text = boundedString(value, 36);
  if (!UUID_PATTERN.test(text)) throw fail("yaml_proxy_invalid");
  return text.toLowerCase();
}
function alpn(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) {
    throw fail("yaml_proxy_invalid");
  }
  return value.map((item) => {
    const text = boundedString(item, 255);
    if (!/^[\x21-\x7E]+$/.test(text)) throw fail("yaml_proxy_invalid");
    return text;
  });
}
function certFingerprint(value) {
  const text = boundedString(value, 256);
  if (!CERT_HEX_PATTERN.test(text) && !CERT_COLON_PATTERN.test(text)) {
    throw fail("yaml_proxy_invalid");
  }
  return text;
}
function reality(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw fail("yaml_proxy_invalid");
  }
  for (const key of Object.keys(value)) {
    if (key !== "public-key" && key !== "short-id") throw fail("yaml_proxy_invalid");
  }
  const publicKey = boundedString(value["public-key"], 256);
  if (!/^[A-Za-z0-9_-]{43}$/.test(publicKey)) throw fail("yaml_proxy_invalid");
  const decoded = Buffer.from(publicKey, "base64url");
  if (decoded.length !== 32 || decoded.toString("base64url") !== publicKey) {
    throw fail("yaml_proxy_invalid");
  }
  const realityOpts = { publicKey };
  if (Object.hasOwn(value, "short-id")) {
    const shortId = boundedString(value["short-id"], 256);
    if (!SHORT_ID_PATTERN.test(shortId) || shortId.length % 2 !== 0) {
      throw fail("yaml_proxy_invalid");
    }
    realityOpts.shortId = shortId.toLowerCase();
  }
  return realityOpts;
}
function ssPassword(cipher, value) {
  const password = secret(value);
  if (cipher !== "2022-blake3-aes-128-gcm"
      && cipher !== "2022-blake3-aes-256-gcm"
      && cipher !== "2022-blake3-chacha20-poly1305") return password;
  const keyBytes = cipher === "2022-blake3-aes-128-gcm" ? 16 : 32;
  const parts = cipher === "2022-blake3-chacha20-poly1305"
    ? [password] : password.split(":");
  for (const part of parts) {
    if (!part) throw fail("yaml_proxy_invalid");
    const decoded = Buffer.from(part, "base64");
    if (decoded.length !== keyBytes || decoded.toString("base64") !== part) {
      throw fail("yaml_proxy_invalid");
    }
  }
  return password;
}

function protocolFields(type, fields) {
  if (type === "ss") {
    const cipher = boundedString(fields.cipher, 256);
    if (!SS_CIPHERS.has(cipher)) throw fail("yaml_proxy_invalid");
    return { cipher, password: ssPassword(cipher, fields.password) };
  }
  if (type === "vless") {
    rejectEnabledBypass(fields, "skip-cert-verify");
    const out = { uuid: uuid(fields.uuid), network: "tcp" };
    if (Object.hasOwn(fields, "network")) {
      if (boundedString(fields.network, 256) !== "tcp") {
        throw fail("yaml_proxy_invalid");
      }
    }
    if (Object.hasOwn(fields, "udp")) out.udp = bool(fields.udp);
    if (Object.hasOwn(fields, "tls")) out.tls = bool(fields.tls);
    if (Object.hasOwn(fields, "servername")) out.serverName = server(fields.servername);
    if (Object.hasOwn(fields, "flow")) {
      const flow = boundedString(fields.flow, 256);
      if (flow !== "xtls-rprx-vision") throw fail("yaml_proxy_invalid");
      out.flow = flow;
    }
    if (Object.hasOwn(fields, "packet-encoding")) {
      const packetEncoding = boundedString(fields["packet-encoding"], 256);
      if (packetEncoding !== "xudp" && packetEncoding !== "packetaddr") {
        throw fail("yaml_proxy_invalid");
      }
      out.packetEncoding = packetEncoding;
    }
    if (Object.hasOwn(fields, "client-fingerprint")) {
      const clientFingerprint = boundedString(fields["client-fingerprint"], 256);
      if (!CLIENT_FINGERPRINTS.has(clientFingerprint)) {
        throw fail("yaml_proxy_invalid");
      }
      out.clientFingerprint = clientFingerprint;
    }
    if (Object.hasOwn(fields, "reality-opts")) {
      if (out.tls === false) throw fail("yaml_proxy_invalid");
      out.realityOpts = reality(fields["reality-opts"]);
    }
    return out;
  }
  if (type === "hysteria2") {
    rejectEnabledBypass(fields, "skip-cert-verify");
    const out = { password: secret(fields.password) };
    if (Object.hasOwn(fields, "sni")) out.sni = server(fields.sni);
    if (Object.hasOwn(fields, "alpn")) out.alpn = alpn(fields.alpn);
    if (Object.hasOwn(fields, "bbr-profile")) {
      const bbrProfile = boundedString(fields["bbr-profile"], 32);
      if (!HY2_BBR_PROFILES.has(bbrProfile)) throw fail("yaml_proxy_invalid");
      out.bbrProfile = bbrProfile;
    }
    if (Object.hasOwn(fields, "obfs") || Object.hasOwn(fields, "obfs-password")) {
      if (!Object.hasOwn(fields, "obfs") || !Object.hasOwn(fields, "obfs-password")) {
        throw fail("yaml_proxy_invalid");
      }
      if (boundedString(fields.obfs, 256) !== "salamander") {
        throw fail("yaml_proxy_invalid");
      }
      out.obfs = "salamander";
      out.obfsPassword = secret(fields["obfs-password"]);
    }
    if (Object.hasOwn(fields, "fingerprint")) {
      out.fingerprint = certFingerprint(fields.fingerprint);
    }
    return out;
  }
  rejectEnabledBypass(fields, "skip-cert-verify");
  rejectEnabledBypass(fields, "disable-sni");
  const out = { uuid: uuid(fields.uuid), password: secret(fields.password) };
  if (Object.hasOwn(fields, "sni")) out.sni = server(fields.sni);
  if (Object.hasOwn(fields, "alpn")) out.alpn = alpn(fields.alpn);
  if (Object.hasOwn(fields, "congestion-controller")) {
    const value = boundedString(fields["congestion-controller"], 256);
    if (!TUIC_CONGESTION.has(value)) throw fail("yaml_proxy_invalid");
    out.congestionController = value;
  }
  if (Object.hasOwn(fields, "udp-relay-mode")) {
    const value = boundedString(fields["udp-relay-mode"], 256);
    if (!TUIC_UDP_RELAY.has(value)) throw fail("yaml_proxy_invalid");
    out.udpRelayMode = value;
  }
  return out;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export async function parseAdminYamlImport(raw, options = {}) {
  if (typeof raw !== "string") throw fail("yaml_invalid_input");
  if (new TextEncoder().encode(raw).byteLength > MAX_BYTES) throw fail("yaml_oversize");
  const regionOverride = typeof options?.regionOverride === "string"
    ? options.regionOverride : null;
  const items = parseProxies(raw);
  const nodes = [];
  const seen = new Map();
  for (const fields of items) {
    const type = fields.type;
    if (typeof type !== "string" || !PROTOCOL_KEYS.has(type)) {
      throw fail("yaml_proxy_invalid");
    }
    for (const key of Object.keys(fields)) {
      if (!PROTOCOL_KEYS.get(type).has(key)) throw fail("yaml_proxy_invalid");
    }
    if (typeof fields.name !== "string") throw fail("yaml_proxy_invalid");
    const name = fields.name.replace(NAME_STRIP, "").trim();
    if (name.length < 1 || name.length > 128) throw fail("yaml_proxy_invalid");
    if (typeof fields.port !== "number" || !Number.isInteger(fields.port)
        || fields.port < 1 || fields.port > 65535) {
      throw fail("yaml_proxy_invalid");
    }
    const extra = protocolFields(type, fields);
    const host = server(fields.server);
    const countryCode = detectCountryCode(name, regionOverride);
    const node = {
      protocol: type, host, port: fields.port, name, displayName: name,
      countryCode, region: countryCode, ...extra,
    };
    node.dedupKey = await fingerprintNode(node);
    const copy = { ...node };
    delete copy.name;
    delete copy.displayName;
    delete copy.countryCode;
    delete copy.region;
    delete copy.dedupKey;
    if (typeof copy.fingerprint === "string") {
      copy.fingerprint = copy.fingerprint.replace(/:/g, "").toLowerCase();
    }
    const canon = stableJson(copy);
    const previous = seen.get(node.dedupKey);
    if (previous === undefined) {
      seen.set(node.dedupKey, canon);
      nodes.push(node);
    } else if (previous !== canon) {
      throw fail("yaml_conflict");
    }
  }
  return { encoding: "yaml", nodes };
}
