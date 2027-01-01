// Admin third-party subscription + distribution routes on the Worker,
// mirroring server/routes/admin-third-party-subscriptions.mjs,
// server/routes/admin-subscription-distribution.mjs and their stores
// (third-party-subscription-store / -node-management /
// subscription-distribution-store) against the D1 tables from migration
// 0010. Shapes are exactly what subscription-distribution-client and
// third-party-admin-client parse; errors are bare { error: "<code>" }.
//
// Owned-node inventory comes from the same owned-server resolution
// subscription rendering uses (resolveOwnedServers): the
// SUBSCRIPTION_PROXY_CONFIG_JSON secret binding while
// NODE_RENDER_FROM_D1_ENABLED is off, D1 channels merged over the
// secret entries once it is on -- so slimming D1 channels out of
// the secret does not make them vanish here, and ready/degraded/
// disabled/retired state (nodeState/nodeRef, configUnreadable for
// an undecryptable blob) is shown with `available` following the
// merged render set. Channels the merge removes (degraded/
// disabled/retired) stay listed as unavailable so their overrides
// keep a home and Admin can see why they stopped distributing.
// D1 stores only the per-node overrides. Without the secret
// binding and with the flag off the owned list is honestly empty.
// Node custom name/country/enabled live inside
// the encrypted protected_config blob, decrypted/re-encrypted with the
// THIRD_PARTY_SUBSCRIPTION_SECRET_KEY protector, exactly like BWH.
//
// Supply (BWH host protocols/collector) is a host process the Worker
// cannot start or stop. PUT .../distribution/supply only records the
// desired state in platform_admin_supply_desired (migration 0014) for
// the BWH child node to apply and report back through the observed_*
// columns; until an observation lands the snapshot honestly reports
// transitioning/unavailable, never a fabricated enabled/paused.

import {
  ADMIN_WRITE_PRODUCTION_FLAG, AdminRouteError, all, bareError, exactKeys,
  fail, first, jsonResponse, nowIso, readJsonBody, revisionOf,
} from "./admin-backend-shared.mjs";
import { parseAdminYamlImport } from "./admin-yaml-import.mjs";
import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import { createEpochFencedD1Global } from "./epoch-fenced-d1.mjs";
import { classifyAuthorityBatchFailure } from "./writer-authority.mjs";
import { sha256Hex } from "./digests.mjs";
import { createPortalTotpSecretProtector } from
  "../../../shared/domain/security/portal-totp-verifier.mjs";
import {
  decorateThirdPartyServers, safeThirdPartyDisplayLabel,
} from "../../../shared/domain/subscription/third-party-subscription-render.mjs";
import {
  applyThirdPartyCountryFlag, isThirdPartyCountryCode,
} from "../../../shared/domain/subscription/third-party-node-country.mjs";
import { proxyDisplayName } from "../../../shared/domain/subscription/proxy-display-name.mjs";
import { createNodeRegistry } from
  "../../../server/services/subscriptions/node-registry.mjs";
import { resolveOwnedServers } from "./node-skeleton.mjs";

const PLANS = ["monthly_basic", "monthly_plus", "yearly"];
const PLAN_SET = new Set(PLANS);
const PROTOCOLS = new Set(["ss", "vless", "hysteria2", "tuic"]);
const REVISION = /^[a-f0-9]{64}$/;
const SOURCE_ID = /^tpsrc_[0-9a-f]{32}$/;
const NODE_ID = /^tpnode_[0-9a-f]{32}$/;
const OWNED_ID = /^ownnode_[a-f0-9]{32}$/;
const RESERVED = new Set([
  "DIRECT", "REJECT", "REJECT-DROP", "PASS", "COMPATIBLE", "GLOBAL",
  "AUTO", "STABLE", "WEAK-NETWORK", "FALLBACK",
]);
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f]/u;
const PROTECTED_PREFIX = "v2:aes-256-gcm:";
const DIST_ROOT = "/api/admin/third-party-subscriptions/distribution";
const TP_ROOT = "/api/admin/third-party-subscriptions";

function protectorFor(env, options) {
  if (options?.protector) return options.protector;
  try {
    return createPortalTotpSecretProtector({
      key: env?.THIRD_PARTY_SUBSCRIPTION_SECRET_KEY,
    });
  } catch {
    return null;
  }
}

function protect(protector, plaintext) {
  try {
    const wrapped = protector.protect(plaintext);
    if (typeof wrapped !== "string" || !wrapped.startsWith(PROTECTED_PREFIX)) {
      fail(400, "protected_value_invalid");
    }
    return wrapped;
  } catch (error) {
    if (error instanceof AdminRouteError) throw error;
    fail(400, "protected_value_invalid");
  }
}

function unprotect(protector, wrapped) {
  if (typeof wrapped !== "string" || !wrapped.startsWith(PROTECTED_PREFIX)) {
    fail(400, "protected_value_invalid");
  }
  let plain;
  try {
    plain = protector.unprotect(wrapped);
  } catch {
    fail(400, "protected_value_invalid");
  }
  if (typeof plain !== "string" || !plain) fail(400, "protected_value_invalid");
  return plain;
}

async function writeGate(env) {
  let gate;
  try {
    gate = await resolveMoneyWriteGate(env, {
      allowProduction: true,
      productionFlag: ADMIN_WRITE_PRODUCTION_FLAG,
    });
  } catch (error) {
    return { response: bareError(503, error?.code ?? "business_write_not_enabled") };
  }
  return { gate, fenced: createEpochFencedD1Global(env.CONTROL_DB, gate.epoch) };
}

async function runBatch(fenced, statements, unavailableCode) {
  try {
    await fenced.batch(statements);
  } catch (error) {
    const denied = classifyAuthorityBatchFailure(error);
    if (denied) fail(409, denied.code);
    fail(503, unavailableCode);
  }
}

function randomId(prefix) {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return prefix + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function alias(value) {
  if (value === null) return null;
  if (typeof value !== "string" || UNSAFE.test(value) || /[\ud800-\udfff]/u.test(value)) {
    fail(400, "invalid_node_name");
  }
  const label = value.trim() || null;
  if (label && (label.length > 128 || RESERVED.has(label.toUpperCase()))) {
    fail(400, "invalid_node_name");
  }
  return label;
}

function countryOrNull(value) {
  if (value === null) return null;
  if (!isThirdPartyCountryCode(value)) fail(400, "invalid_input");
  return value;
}

function uniqueLabels(nodes) {
  const used = new Set();
  for (const node of nodes) {
    const label = node.displayName.toUpperCase();
    if (!label || RESERVED.has(label)) fail(400, "invalid_node_name");
    if (used.has(label)) fail(400, "duplicate_node_name");
    used.add(label);
  }
}

// --- third-party sources / nodes ---

function classifyDescriptor(plain) {
  if (typeof plain !== "string") return "unknown";
  const trimmed = plain.trim();
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) return "remote";
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)
        && Object.keys(parsed).length === 2
        && parsed.version === 1 && parsed.kind === "inline-yaml") {
      return "inline-yaml";
    }
  } catch { /* unknown */ }
  return "unknown";
}

async function sourceRows(db) {
  return all(db, "SELECT * FROM platform_third_party_sources ORDER BY created_at ASC, id ASC");
}

async function tiersOf(db, sourceId) {
  const rows = await all(db,
    "SELECT plan_id FROM platform_third_party_source_tiers WHERE source_id = ? ORDER BY plan_id ASC",
    sourceId);
  return rows.map((row) => row.plan_id);
}

function publicSource(row, tiers, nodeRows, sourceKind) {
  const byCountry = {};
  let active = 0;
  for (const node of nodeRows) {
    if (node.active === 1) {
      active += 1;
      const country = node.country_code || "OTHER";
      byCountry[country] = (byCountry[country] ?? 0) + 1;
    }
  }
  return {
    id: row.id,
    name: safeThirdPartyDisplayLabel(row.name) || "未命名来源",
    enabled: row.enabled === 1,
    tiers,
    regionOverride: row.region_override,
    status: row.status,
    lastRefreshAt: row.last_refresh_at,
    lastErrorCode: row.last_error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    nodes: { total: nodeRows.length, active, byCountry },
    sourceKind,
  };
}

async function projectSource(db, protector, row) {
  const tiers = await tiersOf(db, row.id);
  const nodeRows = await all(db,
    "SELECT country_code, active FROM platform_third_party_nodes WHERE source_id = ?",
    row.id);
  let sourceKind = "unknown";
  if (protector) {
    try {
      sourceKind = classifyDescriptor(unprotect(protector, row.protected_url));
    } catch {
      sourceKind = "unknown";
    }
  }
  return publicSource(row, tiers, nodeRows, sourceKind);
}

function configOf(protector, row) {
  let config;
  try {
    config = JSON.parse(unprotect(protector, row.protected_config));
  } catch (error) {
    if (error instanceof AdminRouteError) throw error;
    fail(400, "protected_value_invalid");
  }
  if (!config || typeof config !== "object" || Array.isArray(config)
      || typeof (config.name || config.displayName) !== "string") {
    fail(400, "protected_value_invalid");
  }
  if (Object.hasOwn(config, "adminDisabled")
      && typeof config.adminDisabled !== "boolean") {
    fail(400, "protected_value_invalid");
  }
  return config;
}

async function readSourceSnapshot(db, protector, sourceId) {
  const source = await first(
    db, "SELECT * FROM platform_third_party_sources WHERE id = ?", sourceId,
  );
  if (!source) fail(404, "not_found");
  const descriptor = unprotect(protector, source.protected_url);
  let parsed;
  try {
    parsed = JSON.parse(descriptor);
  } catch {
    fail(400, "unsupported_source_kind");
  }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object"
      || Object.keys(parsed).length !== 2
      || parsed.version !== 1 || parsed.kind !== "inline-yaml") {
    fail(400, "unsupported_source_kind");
  }
  const tiers = await all(db,
    "SELECT * FROM platform_third_party_source_tiers WHERE source_id = ? ORDER BY plan_id ASC",
    sourceId);
  const nodes = await all(db,
    "SELECT * FROM platform_third_party_nodes WHERE source_id = ? ORDER BY country_code ASC, fingerprint ASC, id ASC",
    sourceId);
  return { source, tiers, nodes };
}

async function projectSnapshot(protector, snapshot) {
  const active = snapshot.nodes.filter((row) => row.active === 1);
  const configs = active.map((row) => configOf(protector, row));
  const configById = new Map(active.map((row, index) => [row.id, configs[index]]));
  const namingRows = snapshot.nodes.filter((row) => {
    if (row.active === 1) return true;
    try {
      const config = configOf(protector, row);
      if (config.adminDisabled !== true) return false;
      configById.set(row.id, config);
      return true;
    } catch {
      return false;
    }
  });
  const defaults = decorateThirdPartyServers(namingRows.map((row) => ({
    countryCode: row.country_code,
    name: configById.get(row.id).name,
    displayName: configById.get(row.id).displayName,
  })));
  const defaultById = new Map(
    namingRows.map((row, index) => [row.id, defaults[index].subscriptionDisplayName]),
  );
  const items = active.map((row, index) => {
    const config = configs[index];
    const customName = Object.hasOwn(config, "adminDisplayName")
      ? alias(config.adminDisplayName)
      : null;
    const hasCountry = Object.hasOwn(config, "adminCountryCode");
    if (hasCountry && !isThirdPartyCountryCode(config.adminCountryCode)) {
      fail(400, "protected_value_invalid");
    }
    const customCountryCode = hasCountry ? config.adminCountryCode : null;
    const defaultName = defaultById.get(row.id);
    const displayName = hasCountry
      ? safeThirdPartyDisplayLabel(
        applyThirdPartyCountryFlag(customName ?? defaultName, customCountryCode),
      )
      : customName ?? defaultName;
    if (!displayName || RESERVED.has(displayName.toUpperCase())) {
      fail(400, "invalid_node_name");
    }
    return {
      id: row.id,
      enabled: config.adminDisabled !== true,
      originalName: safeThirdPartyDisplayLabel(config.name || config.displayName) || "未命名节点",
      defaultName,
      customName,
      displayName,
      countryCode: row.country_code,
      ...(hasCountry ? { customCountryCode } : {}),
      protocol: row.protocol,
    };
  });
  uniqueLabels(items);
  return {
    sourceId: snapshot.source.id,
    revision: await revisionOf(snapshot),
    enabled: snapshot.source.enabled === 1,
    items,
  };
}

function normalizeTiers(value) {
  if (!Array.isArray(value) || value.length === 0) fail(400, "invalid_tiers");
  const unique = [];
  for (const item of value) {
    const planId = typeof item === "string" ? item.trim() : "";
    if (!PLAN_SET.has(planId)) fail(400, "invalid_tiers");
    if (!unique.includes(planId)) unique.push(planId);
  }
  if (unique.length === 0) fail(400, "invalid_tiers");
  return unique;
}

function normalizeName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 128 || /[\u0000-\u001f\u007f]/.test(name)) {
    fail(400, "invalid_name");
  }
  return name;
}

function normalizeRegionOverride(value) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const normalized = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!normalized || normalized.length > 32) fail(400, "invalid_region");
  return normalized;
}

// Imported-node normalization mirroring third-party-subscription-store
// normalizeImportedNode, so protected_config blobs written here render
// identically on BWH and the Worker runtime.
function copyLabel(value, max, required = false) {
  if (value === undefined || value === null || value === "") {
    if (required) fail(400, "invalid_node");
    return undefined;
  }
  if (typeof value !== "string") fail(400, "invalid_node");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    fail(400, "invalid_node");
  }
  return trimmed;
}
function copySecret(value, max) {
  if (typeof value !== "string" || value.length < 1 || value.length > max
      || value.includes("\u0000")) fail(400, "invalid_node");
  return value;
}
function optionalSecret(value, max) {
  if (value === undefined || value === null || value === "") return undefined;
  return copySecret(value, max);
}
function optionalBool(value) {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") fail(400, "invalid_node");
  return value;
}
function optionalStringList(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 8) fail(400, "invalid_node");
  return value.map((item) => copyLabel(item, 255, true));
}
function assignField(target, key, value) {
  if (value !== undefined) target[key] = value;
}

function normalizeImportedNode(node) {
  if (!node || typeof node !== "object" || Array.isArray(node)) fail(400, "invalid_node");
  const protocol = typeof node.protocol === "string"
    ? node.protocol.trim().toLowerCase() : "";
  if (!PROTOCOLS.has(protocol)) fail(400, "invalid_node");
  const dedupKey = typeof node.dedupKey === "string"
    ? node.dedupKey.trim().toLowerCase() : "";
  if (!/^[a-f0-9]{64}$/.test(dedupKey)) fail(400, "invalid_node");
  const name = copyLabel(node.name, 128, true);
  const displayName = copyLabel(node.displayName, 128, true);
  const countryOf = (value) => {
    if (typeof value !== "string") fail(400, "invalid_node");
    const country = value.trim().toUpperCase();
    if (country === "OTHER" || /^[A-Z]{2}$/.test(country)) return country;
    fail(400, "invalid_node");
  };
  const countryCode = countryOf(node.countryCode);
  const region = countryOf(node.region);
  const host = typeof node.host === "string" ? node.host.trim() : "";
  if (!host || host.length > 255 || /[\s\u0000-\u001f\u007f]/.test(host)
      || host.includes("://")) fail(400, "invalid_node");
  if (typeof node.port !== "number" || !Number.isInteger(node.port)
      || node.port < 1 || node.port > 65535) fail(400, "invalid_node");
  const config = {
    protocol, host, port: node.port, name, displayName,
    countryCode, region, dedupKey,
  };
  assignField(config, "fingerprint", copyLabel(node.fingerprint, 128));
  if (protocol === "ss") {
    const method = copyLabel(node.method, 64) || copyLabel(node.cipher, 64);
    if (!method) fail(400, "invalid_node");
    config.method = method;
    config.cipher = copyLabel(node.cipher, 64) || method;
    config.password = copySecret(node.password, 4096);
  } else if (protocol === "vless") {
    config.uuid = copyLabel(node.uuid, 128, true);
    assignField(config, "udp", optionalBool(node.udp));
    assignField(config, "network", copyLabel(node.network, 32));
    assignField(config, "flow", copyLabel(node.flow, 64));
    assignField(config, "serverName", copyLabel(node.serverName, 255));
    assignField(config, "packetEncoding", copyLabel(node.packetEncoding, 64));
    assignField(config, "clientFingerprint", copyLabel(node.clientFingerprint, 64));
    assignField(config, "tls", optionalBool(node.tls));
    if (node.realityOpts !== undefined && node.realityOpts !== null) {
      if (typeof node.realityOpts !== "object" || Array.isArray(node.realityOpts)) {
        fail(400, "invalid_node");
      }
      const reality = {};
      assignField(reality, "publicKey", copyLabel(node.realityOpts.publicKey, 256));
      assignField(reality, "shortId", copyLabel(node.realityOpts.shortId, 64));
      if (Object.keys(reality).length > 0) config.realityOpts = reality;
    }
  } else if (protocol === "hysteria2") {
    config.password = copySecret(node.password, 4096);
    assignField(config, "sni", copyLabel(node.sni, 255));
    assignField(config, "obfs", copyLabel(node.obfs, 64));
    assignField(config, "obfsPassword", optionalSecret(node.obfsPassword, 4096));
    assignField(config, "alpn", optionalStringList(node.alpn));
    assignField(config, "bbrProfile", copyLabel(node.bbrProfile, 32));
  } else {
    config.uuid = copyLabel(node.uuid, 128, true);
    config.password = copySecret(node.password, 4096);
    assignField(config, "sni", copyLabel(node.sni, 255));
    assignField(config, "alpn", optionalStringList(node.alpn));
    assignField(config, "congestionController", copyLabel(node.congestionController, 64));
    assignField(config, "udpRelayMode", copyLabel(node.udpRelayMode, 64));
  }
  return { dedupKey, displayName, countryCode, region, protocol, config };
}

async function createSource(request, env, options, protector) {
  const gated = await writeGate(env);
  if (gated.response) return gated.response;
  const body = await readJsonBody(request, 131072);
  if (!body) fail(400, "invalid_input");
  const createKeys = new Set(["name", "yamlContent", "regionOverride", "tiers", "enabled"]);
  const unknown = Object.keys(body).filter(
    (key) => key !== "subscriptionUrl" && !createKeys.has(key),
  );
  if (unknown.length > 0) fail(400, "invalid_input");
  const hasYaml = Object.hasOwn(body, "yamlContent");
  const hasUrl = Object.hasOwn(body, "subscriptionUrl");
  if (hasYaml && hasUrl) fail(400, "invalid_input");
  if (hasUrl) fail(400, "remote_import_disabled");
  if (!hasYaml) fail(400, "invalid_input");
  if (typeof body.yamlContent !== "string"
      || new TextEncoder().encode(body.yamlContent).byteLength > 64 * 1024) {
    fail(400, "invalid_yaml");
  }
  const name = normalizeName(body.name);
  const tiers = normalizeTiers(body.tiers);
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
    fail(400, "invalid_enabled");
  }
  const enabled = body.enabled === true;
  const region = normalizeRegionOverride(body.regionOverride) ?? null;
  let parsed;
  try {
    // Worker-side restricted YAML subset (the BWH parser's `yaml`
    // package cannot enter the Worker module graph).
    parsed = await parseAdminYamlImport(body.yamlContent, { regionOverride: region });
  } catch (error) {
    fail(400, error?.code === "parse_no_valid_nodes" ? "parse_no_valid_nodes" : "invalid_yaml");
  }
  if (!parsed || parsed.encoding !== "yaml" || !Array.isArray(parsed.nodes)) {
    fail(400, "invalid_yaml");
  }
  if (parsed.nodes.length > 1024) fail(400, "invalid_yaml");
  if (parsed.nodes.length === 0) fail(400, "parse_no_valid_nodes");
  const nodes = [];
  const seen = new Set();
  for (const raw of parsed.nodes) {
    const node = normalizeImportedNode(raw);
    if (seen.has(node.dedupKey)) fail(400, "invalid_node");
    seen.add(node.dedupKey);
    nodes.push(node);
  }
  const id = randomId("tpsrc_");
  const at = nowIso(options);
  const db = env.CONTROL_DB;
  const statements = [
    gated.fenced.prepare(`
      INSERT INTO platform_third_party_sources
        (id, name, protected_url, region_override, enabled, status,
         last_refresh_at, last_error_code, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'ready', ?, NULL, ?, ?)`)
      .bind(id, name, protect(protector, JSON.stringify({ version: 1, kind: "inline-yaml" })),
        region, enabled ? 1 : 0, at, at, at),
    ...tiers.map((planId) => gated.fenced.prepare(
      "INSERT INTO platform_third_party_source_tiers (source_id, plan_id) VALUES (?, ?)",
    ).bind(id, planId)),
    ...nodes.map((node) => gated.fenced.prepare(`
      INSERT INTO platform_third_party_nodes
        (id, source_id, fingerprint, display_name, country_code, region,
         protocol, protected_config, last_seen_at, active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`)
      .bind(randomId("tpnode_"), id, node.dedupKey, node.displayName,
        node.countryCode, node.region, node.protocol,
        protect(protector, JSON.stringify(node.config)), at)),
  ];
  await runBatch(gated.fenced, statements, "third_party_unavailable");
  const row = await first(db, "SELECT * FROM platform_third_party_sources WHERE id = ?", id);
  return jsonResponse(201, await projectSource(db, protector, row));
}

async function patchSource(request, env, options, protector, sourceId) {
  const gated = await writeGate(env);
  if (gated.response) return gated.response;
  const body = await readJsonBody(request);
  if (!body || !exactKeys(body, [], ["name", "tiers", "enabled"])) {
    fail(400, "invalid_input");
  }
  const db = env.CONTROL_DB;
  const row = await first(db, "SELECT * FROM platform_third_party_sources WHERE id = ?", sourceId);
  if (!row) fail(404, "not_found");
  const nextName = body.name === undefined ? row.name : normalizeName(body.name);
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
    fail(400, "invalid_enabled");
  }
  const nextEnabled = body.enabled === undefined ? row.enabled === 1 : body.enabled;
  const nextTiers = body.tiers === undefined ? null : normalizeTiers(body.tiers);
  const at = nowIso(options);
  const statements = [
    gated.fenced.prepare(
      "UPDATE platform_third_party_sources SET name = ?, enabled = ?, updated_at = ? WHERE id = ?",
    ).bind(nextName, nextEnabled ? 1 : 0, at, sourceId),
  ];
  if (nextTiers) {
    statements.push(gated.fenced.prepare(
      "DELETE FROM platform_third_party_source_tiers WHERE source_id = ?",
    ).bind(sourceId));
    for (const planId of nextTiers) {
      statements.push(gated.fenced.prepare(
        "INSERT INTO platform_third_party_source_tiers (source_id, plan_id) VALUES (?, ?)",
      ).bind(sourceId, planId));
    }
  }
  await runBatch(gated.fenced, statements, "third_party_unavailable");
  const updated = await first(db, "SELECT * FROM platform_third_party_sources WHERE id = ?", sourceId);
  return jsonResponse(200, await projectSource(db, protector, updated));
}

async function saveNodes(request, env, options, protector, sourceId) {
  const gated = await writeGate(env);
  if (gated.response) return gated.response;
  const body = await readJsonBody(request, 65536);
  if (!body || !exactKeys(body, ["revision", "nodes"])
      || typeof body.revision !== "string" || !REVISION.test(body.revision)
      || !Array.isArray(body.nodes) || body.nodes.length > 256) {
    fail(400, "invalid_input");
  }
  const retained = new Map();
  for (const node of body.nodes) {
    if (!exactKeys(node, ["id", "customName"], ["customCountryCode"])
        || typeof node.id !== "string" || !NODE_ID.test(node.id)
        || retained.has(node.id)
        || (node.customName !== null && typeof node.customName !== "string")
        || (Object.hasOwn(node, "customCountryCode")
          && node.customCountryCode !== null
          && !isThirdPartyCountryCode(node.customCountryCode))) {
      fail(400, "invalid_input");
    }
    retained.set(node.id, {
      alias: alias(node.customName),
      ...(Object.hasOwn(node, "customCountryCode")
        ? { country: countryOrNull(node.customCountryCode) }
        : {}),
    });
  }
  const db = env.CONTROL_DB;
  const snapshot = await readSourceSnapshot(db, protector, sourceId);
  if (snapshot.source.enabled === 1) fail(409, "source_enabled");
  if ((await revisionOf(snapshot)) !== body.revision) fail(409, "revision_conflict");
  const activeIds = new Set(
    snapshot.nodes.filter((node) => node.active === 1).map((node) => node.id),
  );
  for (const id of retained.keys()) if (!activeIds.has(id)) fail(400, "invalid_input");
  const candidate = {
    ...snapshot,
    nodes: snapshot.nodes.map((row) => {
      if (row.active !== 1) return row;
      if (!retained.has(row.id)) return { ...row, active: 0 };
      const config = configOf(protector, row);
      const retainedNode = retained.get(row.id);
      if (retainedNode.alias === null) delete config.adminDisplayName;
      else config.adminDisplayName = retainedNode.alias;
      if (Object.hasOwn(retainedNode, "country")) {
        if (retainedNode.country === null) delete config.adminCountryCode;
        else config.adminCountryCode = retainedNode.country;
      }
      return { ...row, protected_config: protect(protector, JSON.stringify(config)) };
    }),
  };
  await projectSnapshot(protector, candidate);
  const statements = [];
  for (const row of candidate.nodes) {
    const previous = snapshot.nodes.find((item) => item.id === row.id);
    if (previous.active === 1 && row.active === 0) {
      statements.push(gated.fenced.prepare(
        "UPDATE platform_third_party_nodes SET active = 0 WHERE source_id = ? AND id = ? AND active = 1",
      ).bind(sourceId, row.id));
    } else if (row.active === 1 && row.protected_config !== previous.protected_config) {
      statements.push(gated.fenced.prepare(
        "UPDATE platform_third_party_nodes SET protected_config = ? WHERE source_id = ? AND id = ? AND active = 1",
      ).bind(row.protected_config, sourceId, row.id));
    }
  }
  statements.push(gated.fenced.prepare(
    "UPDATE platform_third_party_sources SET updated_at = ? WHERE id = ?",
  ).bind(nowIso(options), sourceId));
  await runBatch(gated.fenced, statements, "third_party_unavailable");
  const fresh = await readSourceSnapshot(db, protector, sourceId);
  return jsonResponse(200, await projectSnapshot(protector, fresh));
}

async function enableSource(request, env, options, protector, sourceId) {
  const gated = await writeGate(env);
  if (gated.response) return gated.response;
  const body = await readJsonBody(request);
  if (!body || !exactKeys(body, ["revision"])
      || typeof body.revision !== "string" || !REVISION.test(body.revision)) {
    fail(400, "invalid_input");
  }
  const db = env.CONTROL_DB;
  const snapshot = await readSourceSnapshot(db, protector, sourceId);
  if ((await revisionOf(snapshot)) !== body.revision) fail(409, "revision_conflict");
  const view = await projectSnapshot(protector, snapshot);
  if (view.items.length === 0) fail(400, "empty_source");
  await runBatch(gated.fenced, [
    gated.fenced.prepare(
      "UPDATE platform_third_party_sources SET enabled = 1, updated_at = ? WHERE id = ?",
    ).bind(nowIso(options), sourceId),
  ], "third_party_unavailable");
  const fresh = await readSourceSnapshot(db, protector, sourceId);
  return jsonResponse(200, await projectSnapshot(protector, fresh));
}

async function currentNode(snapshot, nodeId, revision) {
  if ((await revisionOf(snapshot)) !== revision) fail(409, "revision_conflict");
  const row = snapshot.nodes.find((node) => node.id === nodeId && node.active === 1);
  if (!row) fail(404, "not_found");
  return row;
}

async function setNodeEnabled(request, env, options, protector, sourceId, nodeId) {
  const gated = await writeGate(env);
  if (gated.response) return gated.response;
  const body = await readJsonBody(request);
  if (!body || !exactKeys(body, ["revision", "enabled"])
      || typeof body.revision !== "string" || !REVISION.test(body.revision)
      || typeof body.enabled !== "boolean") {
    fail(400, "invalid_input");
  }
  const db = env.CONTROL_DB;
  const snapshot = await readSourceSnapshot(db, protector, sourceId);
  const row = await currentNode(snapshot, nodeId, body.revision);
  const view = await projectSnapshot(protector, snapshot);
  const config = configOf(protector, row);
  if ((config.adminDisabled !== true) === body.enabled) {
    return jsonResponse(200, view);
  }
  config.adminDisabled = !body.enabled;
  const protectedConfig = protect(protector, JSON.stringify(config));
  const candidate = {
    ...snapshot,
    nodes: snapshot.nodes.map((node) => node.id === nodeId
      ? { ...node, protected_config: protectedConfig }
      : node),
  };
  await projectSnapshot(protector, candidate);
  await runBatch(gated.fenced, [
    gated.fenced.prepare(
      "UPDATE platform_third_party_nodes SET protected_config = ? WHERE source_id = ? AND id = ? AND active = 1",
    ).bind(protectedConfig, sourceId, nodeId),
    gated.fenced.prepare(
      "UPDATE platform_third_party_sources SET updated_at = ? WHERE id = ?",
    ).bind(nowIso(options), sourceId),
  ], "third_party_unavailable");
  const fresh = await readSourceSnapshot(db, protector, sourceId);
  return jsonResponse(200, await projectSnapshot(protector, fresh));
}

async function deleteNode(request, env, options, protector, sourceId, nodeId) {
  const gated = await writeGate(env);
  if (gated.response) return gated.response;
  const body = await readJsonBody(request);
  if (!body || !exactKeys(body, ["revision"])
      || typeof body.revision !== "string" || !REVISION.test(body.revision)) {
    fail(400, "invalid_input");
  }
  const db = env.CONTROL_DB;
  const snapshot = await readSourceSnapshot(db, protector, sourceId);
  const row = await currentNode(snapshot, nodeId, body.revision);
  await projectSnapshot(protector, snapshot);
  if (configOf(protector, row).adminDisabled !== true) fail(409, "node_enabled");
  const candidate = {
    ...snapshot,
    nodes: snapshot.nodes.map((node) => node.id === nodeId
      ? { ...node, active: 0 }
      : node),
  };
  await projectSnapshot(protector, candidate);
  await runBatch(gated.fenced, [
    gated.fenced.prepare(
      "UPDATE platform_third_party_nodes SET active = 0 WHERE source_id = ? AND id = ? AND active = 1",
    ).bind(sourceId, nodeId),
    gated.fenced.prepare(
      "UPDATE platform_third_party_sources SET updated_at = ? WHERE id = ?",
    ).bind(nowIso(options), sourceId),
  ], "third_party_unavailable");
  const fresh = await readSourceSnapshot(db, protector, sourceId);
  return jsonResponse(200, await projectSnapshot(protector, fresh));
}

// --- distribution ---

function proxyConfigFromEnv(env) {
  const raw = env?.SUBSCRIPTION_PROXY_CONFIG_JSON;
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || raw.length > 262144) {
    fail(503, "distribution_unavailable");
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail(503, "distribution_unavailable");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
      || !Array.isArray(parsed.servers)) {
    fail(503, "distribution_unavailable");
  }
  return parsed;
}

function protocolOf(server) {
  const value = String(server.protocol || server.clashType || server.type || "ss")
    .trim().toLowerCase();
  if (value === "hy2") return "hysteria2";
  if (["shadowsocks", "shadowsocks-libev", "shadowsocks-rust"].includes(value)) return "ss";
  return PROTOCOLS.has(value) ? value : "ss";
}

function countryOfServer(server) {
  for (const value of [server.countryCode, server.region]) {
    const normalized = String(value || "").toUpperCase();
    if (isThirdPartyCountryCode(normalized)) return normalized;
  }
  return "OTHER";
}

async function nativeInventory(env, options) {
  const proxyConfig = proxyConfigFromEnv(env);
  let resolved;
  try {
    resolved = await resolveOwnedServers({
      db: env.CONTROL_DB, env,
      secretServers: proxyConfig?.servers ?? [],
      now: options?.now,
    });
  } catch {
    // Flag on but D1 unreadable: fail closed instead of silently
    // showing the secret-only inventory as if it were current.
    fail(503, "distribution_unavailable");
  }
  if (!proxyConfig && !resolved.fromD1) return [];
  const channelByRef = new Map(
    resolved.channels.map((channel) => [channel.channelRef, channel]));
  const unreadable = new Set(
    resolved.undecryptable.map((entry) => entry.channelRef));
  const channelOf = (server) => channelByRef.get(server?.name)
    ?? channelByRef.get(server?.id) ?? null;
  // Render set first (merged order = subscription order), then
  // D1 channels the merge removed, in priority order, so a
  // degraded/disabled/retired channel stays visible as
  // unavailable instead of disappearing from the inventory.
  const registry = createNodeRegistry({
    proxyConfig: { servers: resolved.servers },
  });
  const mergedNamed = registry.namedServers();
  const mergedSafe = registry.listSafeNodes();
  const entries = mergedNamed.map((server, index) => ({
    server,
    channel: channelOf(server),
    available: mergedSafe[index].subscriptionEligible === true,
  }));
  if (resolved.fromD1) {
    const represented = new Set(entries
      .map((entry) => entry.channel?.channelRef).filter(Boolean));
    const secretByRef = new Map((proxyConfig?.servers ?? [])
      .flatMap((server) => [[server?.name, server], [server?.id, server]])
      .filter(([ref]) => ref));
    for (const channel of resolved.channels) {
      if (represented.has(channel.channelRef)) continue;
      entries.push({
        // Identity (name = channelRef, enforced at registration)
        // survives an undecryptable blob and a slimmed secret.
        server: channel.server ?? secretByRef.get(channel.channelRef)
          ?? { name: channel.channelRef, protocol: channel.protocol },
        channel,
        available: false,
      });
    }
  }
  if (entries.length > 256) fail(503, "distribution_unavailable");
  const items = [];
  const ids = new Set();
  for (let index = 0; index < entries.length; index += 1) {
    const { server, channel, available } = entries[index];
    const id = `ownnode_${(await sha256Hex(server.name)).slice(0, 32)}`;
    if (ids.has(id)) fail(503, "distribution_unavailable");
    ids.add(id);
    const originalName = safeThirdPartyDisplayLabel(server.name);
    const defaultName = safeThirdPartyDisplayLabel(proxyDisplayName(server, index));
    if (!originalName || !defaultName) fail(503, "distribution_unavailable");
    items.push({
      id,
      originalName,
      defaultName,
      protocol: protocolOf(server),
      countryCode: countryOfServer(server),
      available,
      ...(channel ? {
        nodeRef: channel.nodeRef,
        nodeState: channel.state,
        ...(unreadable.has(channel.channelRef)
          ? { configUnreadable: true } : {}),
      } : {}),
    });
  }
  return items;
}

function automationOf(env) {
  return {
    clientHealthCheckEnabled:
      env?.DISTRIBUTION_CLIENT_HEALTH_CHECK_ENABLED === "true",
    dailyRotationEnabled:
      env?.DISTRIBUTION_DAILY_ROTATION_ENABLED === "true",
    healthCheckIntervalSeconds: 300,
    rotationTimezone: "UTC",
  };
}

async function readSupply(db) {
  try {
    const row = await first(
      db, "SELECT * FROM platform_admin_supply_desired WHERE id = 1",
    );
    return { row, available: true };
  } catch {
    return { row: null, available: false };
  }
}

async function supplyProjection(db) {
  const { row } = await readSupply(db);
  const revision = await revisionOf(row ?? { desired: null });
  if (!row) {
    return {
      revision, state: "unavailable", protocolsRunning: 0,
      collectorState: "unknown", nativeDistributionEnabled: false,
      observedAt: null, canPause: false, canEnable: true,
    };
  }
  const observedFresh = typeof row.observed_at === "string"
    && row.observed_at >= row.updated_at
    && ["enabled", "paused", "failed"].includes(row.observed_state);
  const protocolsRunning = Number.isSafeInteger(row.protocols_running)
    ? Math.min(3, Math.max(0, row.protocols_running)) : 0;
  const collectorState = ["running", "paused", "unknown"].includes(row.collector_state)
    ? row.collector_state : "unknown";
  if (observedFresh) {
    return {
      revision,
      state: row.observed_state,
      protocolsRunning,
      collectorState,
      nativeDistributionEnabled: row.native_distribution_enabled === 1,
      observedAt: row.observed_at,
      canPause: row.observed_state === "enabled",
      canEnable: row.observed_state !== "enabled",
    };
  }
  return {
    revision,
    state: "transitioning",
    protocolsRunning,
    collectorState,
    nativeDistributionEnabled: row.native_distribution_enabled === 1,
    observedAt: typeof row.observed_at === "string" ? row.observed_at : null,
    canPause: false,
    canEnable: false,
  };
}

async function distributionSnapshot(env, options, protector) {
  const db = env.CONTROL_DB;
  const policy = await all(db,
    "SELECT * FROM platform_subscription_distribution_policy ORDER BY id");
  const routeRows = await all(db,
    "SELECT * FROM platform_subscription_distribution_routes ORDER BY plan_id");
  const ownedRows = await all(db,
    "SELECT * FROM platform_subscription_distribution_owned ORDER BY node_id");
  const sources = await all(db,
    "SELECT * FROM platform_third_party_sources ORDER BY id");
  const nodes = await all(db,
    "SELECT * FROM platform_third_party_nodes ORDER BY source_id, id");
  const tiers = await all(db,
    "SELECT * FROM platform_third_party_source_tiers ORDER BY source_id, plan_id");
  if (nodes.length > 4096 || sources.length > 256) {
    fail(503, "distribution_unavailable");
  }
  const native = await nativeInventory(env, options);
  const overrides = new Map(ownedRows.map((row) => [row.node_id, row]));
  const owned = {
    enabled: policy.length ? policy[0].owned_enabled === 1 : true,
    items: native.map((item) => {
      const row = overrides.get(item.id);
      const customName = row ? alias(row.custom_name) : null;
      const customCountryCode = row ? countryOrNull(row.custom_country_code) : null;
      const label = customName ?? item.defaultName;
      return {
        ...item,
        customName,
        displayName: customCountryCode
          ? safeThirdPartyDisplayLabel(applyThirdPartyCountryFlag(label, customCountryCode))
          : label,
        enabled: row ? row.enabled === 1 : true,
        ...(customCountryCode ? { customCountryCode } : {}),
      };
    }),
  };
  uniqueLabels(owned.items);
  const routes = PLANS.map((planId) => {
    const row = routeRows.find((value) => value.plan_id === planId);
    if (!row) return { planId, mode: "owned", nodeIds: [] };
    let nodeIds;
    try {
      nodeIds = JSON.parse(row.node_ids_json);
    } catch {
      fail(503, "distribution_unavailable");
    }
    if (!Array.isArray(nodeIds) || nodeIds.length > 256
        || new Set(nodeIds).size !== nodeIds.length
        || !nodeIds.every((id) => typeof id === "string" && NODE_ID.test(id))
        || !["owned", "third-party"].includes(row.mode)
        || (row.mode === "owned" && nodeIds.length)
        || (row.mode === "third-party" && !nodeIds.length)) {
      fail(503, "distribution_unavailable");
    }
    return { planId, mode: row.mode, nodeIds };
  });
  const candidates = [];
  if (sources.length && !protector) fail(503, "distribution_unavailable");
  for (const source of sources) {
    let kind;
    try {
      kind = classifyDescriptor(unprotect(protector, source.protected_url));
    } catch {
      kind = "unknown";
    }
    if (kind !== "inline-yaml") continue;
    const snapshot = await readSourceSnapshot(db, protector, source.id);
    const view = await projectSnapshot(protector, snapshot);
    const sourceTiers = tiers
      .filter((tier) => tier.source_id === source.id)
      .map((tier) => tier.plan_id);
    for (const item of view.items) {
      if (candidates.length >= 4096) fail(503, "distribution_unavailable");
      candidates.push({
        id: item.id,
        sourceId: source.id,
        sourceName: safeThirdPartyDisplayLabel(source.name) || "未命名来源",
        displayName: item.displayName,
        protocol: item.protocol,
        countryCode: item.customCountryCode ?? item.countryCode,
        enabled: item.enabled === true,
        sourceEnabled: source.enabled === 1 && source.status === "ready",
        tiers: [...sourceTiers],
      });
    }
  }
  const automation = automationOf(env);
  const revision = await revisionOf({
    stored: { policy, routes: routeRows, owned: ownedRows },
    native,
    external: { sources, nodes, tiers },
    automation,
  });
  return {
    revision,
    owned,
    routes,
    candidates,
    automation,
    bwhSupply: await supplyProjection(db),
  };
}

function validRoutesBody(body) {
  if (!exactKeys(body, ["revision", "routes"])
      || typeof body.revision !== "string" || !REVISION.test(body.revision)
      || !Array.isArray(body.routes) || body.routes.length !== PLANS.length) {
    return false;
  }
  const seen = new Set();
  return body.routes.every((route) => {
    if (!exactKeys(route, ["planId", "mode", "nodeIds"])
        || !PLAN_SET.has(route.planId) || seen.has(route.planId)
        || !["owned", "third-party"].includes(route.mode)
        || !Array.isArray(route.nodeIds) || route.nodeIds.length > 256
        || new Set(route.nodeIds).size !== route.nodeIds.length
        || route.nodeIds.some((id) => typeof id !== "string" || !NODE_ID.test(id))
        || (route.mode === "owned" && route.nodeIds.length !== 0)
        || (route.mode === "third-party" && route.nodeIds.length === 0)) {
      return false;
    }
    seen.add(route.planId);
    return true;
  });
}

async function writeRoutes(request, env, options, protector) {
  const gated = await writeGate(env);
  if (gated.response) return gated.response;
  const body = await readJsonBody(request, 65536);
  if (!body || !validRoutesBody(body)) fail(400, "invalid_input");
  const snapshot = await distributionSnapshot(env, options, protector);
  if (snapshot.revision !== body.revision) fail(409, "revision_conflict");
  const at = nowIso(options);
  const statements = body.routes.map((route) => {
    if (route.mode === "third-party"
        && route.nodeIds.some((id) => !snapshot.candidates.some(
          (candidate) => candidate.id === id && candidate.enabled
            && candidate.sourceEnabled && candidate.tiers.includes(route.planId),
        ))) {
      fail(400, "invalid_input");
    }
    return gated.fenced.prepare(`
      INSERT INTO platform_subscription_distribution_routes
        (plan_id, mode, node_ids_json, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(plan_id) DO UPDATE SET mode = excluded.mode,
        node_ids_json = excluded.node_ids_json, updated_at = excluded.updated_at`)
      .bind(route.planId, route.mode, JSON.stringify([...route.nodeIds].sort()), at);
  });
  await runBatch(gated.fenced, statements, "distribution_unavailable");
  return jsonResponse(200, await distributionSnapshot(env, options, protector));
}

function validOwnedBody(body) {
  return exactKeys(body, ["revision", "enabled", "nodes"])
    && typeof body.revision === "string" && REVISION.test(body.revision)
    && typeof body.enabled === "boolean"
    && Array.isArray(body.nodes) && body.nodes.length <= 256
    && new Set(body.nodes.map((node) => node?.id)).size === body.nodes.length
    && body.nodes.every((node) => exactKeys(
      node, ["id", "enabled", "customName", "customCountryCode"],
    )
      && typeof node.id === "string" && OWNED_ID.test(node.id)
      && typeof node.enabled === "boolean"
      && (node.customName === null
        || (typeof node.customName === "string" && node.customName.length <= 128))
      && (node.customCountryCode === null
        || isThirdPartyCountryCode(node.customCountryCode)));
}

async function writeOwned(request, env, options, protector) {
  const gated = await writeGate(env);
  if (gated.response) return gated.response;
  const body = await readJsonBody(request, 65536);
  if (!body || !validOwnedBody(body)) fail(400, "invalid_input");
  const snapshot = await distributionSnapshot(env, options, protector);
  if (snapshot.revision !== body.revision) fail(409, "revision_conflict");
  if (body.nodes.length !== snapshot.owned.items.length) fail(400, "invalid_input");
  const proposed = body.nodes.map((node) => {
    const current = snapshot.owned.items.find((item) => item.id === node.id);
    if (!current) fail(400, "invalid_input");
    const customName = alias(node.customName);
    const customCountryCode = countryOrNull(node.customCountryCode);
    const base = customName ?? current.defaultName;
    return {
      ...node,
      customName,
      customCountryCode,
      displayName: customCountryCode
        ? safeThirdPartyDisplayLabel(applyThirdPartyCountryFlag(base, customCountryCode))
        : base,
    };
  });
  uniqueLabels(proposed);
  const at = nowIso(options);
  const statements = [
    gated.fenced.prepare(`
      INSERT INTO platform_subscription_distribution_policy
        (id, owned_enabled, updated_at) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET owned_enabled = excluded.owned_enabled,
        updated_at = excluded.updated_at`)
      .bind(body.enabled ? 1 : 0, at),
    ...proposed.map((node) => gated.fenced.prepare(`
      INSERT INTO platform_subscription_distribution_owned
        (node_id, enabled, custom_name, custom_country_code, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(node_id) DO UPDATE SET enabled = excluded.enabled,
        custom_name = excluded.custom_name,
        custom_country_code = excluded.custom_country_code,
        updated_at = excluded.updated_at`)
      .bind(node.id, node.enabled ? 1 : 0, node.customName,
        node.customCountryCode, at)),
  ];
  await runBatch(gated.fenced, statements, "distribution_unavailable");
  return jsonResponse(200, await distributionSnapshot(env, options, protector));
}

async function writeSupply(request, env, options, protector, actor) {
  const gated = await writeGate(env);
  if (gated.response) return gated.response;
  const body = await readJsonBody(request);
  if (!body || !exactKeys(body, ["revision", "supplyRevision", "enabled"])
      || !REVISION.test(body.revision ?? "")
      || !REVISION.test(body.supplyRevision ?? "")
      || typeof body.enabled !== "boolean") {
    fail(400, "invalid_input");
  }
  const snapshot = await distributionSnapshot(env, options, protector);
  if (snapshot.revision !== body.revision) fail(409, "revision_conflict");
  if (snapshot.bwhSupply.revision !== body.supplyRevision) {
    fail(409, "bwh_supply_conflict");
  }
  const { available } = await readSupply(env.CONTROL_DB);
  if (!available) fail(503, "bwh_supply_unavailable");
  // Record desired state only. The BWH child node applies it to the
  // host processes and writes the observed_* columns back; this route
  // never claims the host has started or stopped anything.
  await runBatch(gated.fenced, [
    gated.fenced.prepare(`
      INSERT INTO platform_admin_supply_desired
        (id, enabled, updated_at, actor_ref) VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled,
        updated_at = excluded.updated_at, actor_ref = excluded.actor_ref`)
      .bind(body.enabled ? 1 : 0, nowIso(options),
        actor?.accountRef ?? "admin"),
  ], "bwh_supply_unavailable");
  return jsonResponse(200, await distributionSnapshot(env, options, protector));
}

// Returns a Response for distribution/third-party paths, or null.
// The caller has already authenticated the admin session.
export async function handleAdminDistribution(request, env, options, actor) {
  const url = new URL(request.url);
  const { pathname } = url;
  const isDistribution = pathname === DIST_ROOT
    || pathname.startsWith(`${DIST_ROOT}/`);
  const isThirdParty = pathname === TP_ROOT
    || pathname.startsWith(`${TP_ROOT}/`);
  if (!isDistribution && !isThirdParty) return null;
  const db = env.CONTROL_DB;
  const protector = protectorFor(env, options);
  if (isDistribution) {
    if ([...url.searchParams.keys()].length !== 0) fail(400, "invalid_input");
    if (pathname === DIST_ROOT && request.method === "GET") {
      return jsonResponse(200, await distributionSnapshot(env, options, protector));
    }
    if (pathname === DIST_ROOT && request.method === "PUT") {
      return writeRoutes(request, env, options, protector);
    }
    if (pathname === `${DIST_ROOT}/owned` && request.method === "PUT") {
      return writeOwned(request, env, options, protector);
    }
    if (pathname === `${DIST_ROOT}/supply` && request.method === "PUT") {
      return writeSupply(request, env, options, protector, actor);
    }
    if (pathname === `${DIST_ROOT}/bandwidth`) {
      // #798 shared-bandwidth panel retired by node rate policy
      // (design 2.4): the Worker never implemented this route, so
      // old bundles get an explicit 410 pointing at the per-node
      // rate-policy surface instead of a bare 404.
      return bareError(410, "bandwidth_panel_retired_use_node_rate_policy");
    }
    return bareError(404, "not_found");
  }
  if (!protector) fail(503, "third_party_unavailable");
  if (pathname === `${TP_ROOT}/sources` && request.method === "GET") {
    const rows = await sourceRows(db);
    const items = [];
    for (const row of rows) items.push(await projectSource(db, protector, row));
    return jsonResponse(200, { items });
  }
  if (pathname === `${TP_ROOT}/sources` && request.method === "POST") {
    return createSource(request, env, options, protector);
  }
  const nodesMatch = new RegExp(`^${TP_ROOT}/sources/([^/]+)/nodes$`).exec(pathname);
  const nodeMatch = new RegExp(`^${TP_ROOT}/sources/([^/]+)/nodes/([^/]+)$`).exec(pathname);
  const enableMatch = new RegExp(`^${TP_ROOT}/sources/([^/]+)/enable$`).exec(pathname);
  const sourceMatch = new RegExp(`^${TP_ROOT}/sources/([^/]+)$`).exec(pathname);
  if (nodesMatch) {
    const sourceId = nodesMatch[1];
    if (!SOURCE_ID.test(sourceId)) return bareError(404, "not_found");
    if (request.method === "GET") {
      const snapshot = await readSourceSnapshot(db, protector, sourceId);
      return jsonResponse(200, await projectSnapshot(protector, snapshot));
    }
    if (request.method === "PUT") {
      return saveNodes(request, env, options, protector, sourceId);
    }
    return bareError(405, "method_not_allowed");
  }
  if (nodeMatch) {
    const [, sourceId, nodeId] = nodeMatch;
    if (!SOURCE_ID.test(sourceId) || !NODE_ID.test(nodeId)) {
      return bareError(404, "not_found");
    }
    if (request.method === "PATCH") {
      return setNodeEnabled(request, env, options, protector, sourceId, nodeId);
    }
    if (request.method === "DELETE") {
      return deleteNode(request, env, options, protector, sourceId, nodeId);
    }
    return bareError(405, "method_not_allowed");
  }
  if (enableMatch) {
    const sourceId = enableMatch[1];
    if (!SOURCE_ID.test(sourceId)) return bareError(404, "not_found");
    if (request.method !== "POST") return bareError(405, "method_not_allowed");
    return enableSource(request, env, options, protector, sourceId);
  }
  if (sourceMatch) {
    const sourceId = sourceMatch[1];
    if (!SOURCE_ID.test(sourceId)) return bareError(404, "not_found");
    if (request.method !== "PATCH") return bareError(405, "method_not_allowed");
    return patchSource(request, env, options, protector, sourceId);
  }
  return bareError(404, "not_found");
}
