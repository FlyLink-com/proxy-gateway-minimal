// Owned-node credential material sync (BWH vultr channels).
// Pulls current protected per-order material from the Worker through
// the relay (metering write token + ingress key), decrypts locally,
// and rewrites the hysteria2/tuic/xray user configs so credentials
// rotated by a subscription reset stop authenticating with the old
// uuid/password. Entries already present are updated to the current
// material; material with no runtime entry yet (new-user giftcard /
// first purchase provisioning) is ADDED so the node actually creates
// the user (P1-2: D1 material alone never authenticated anyone);
// runtime entries with no current material (stale/orphan
// credentials) are removed so they stop authenticating. Additions
// and orphan removal share the partial-data guard below. Orphan
// removal is skipped when a channel returns no material at all
// without an authoritative empty-set proof (see below), and
// refused when orphans would be the majority of a config
// (partial-data guard). No material values are
// logged. One-time retro-rotation of pre-rotation resets is requested
// by setting CREDENTIAL_SYNC_RETRO_CUTOFF to the rotation ship time.
//
// TUIC metering (P1-2): mihomo reports usage by runtime uuid, and the
// collector resolves uuid -> credentialRef from the protected material
// store file (EDGE_CREDENTIAL_MATERIAL_PATH, re-read every poll).
// Node skeleton phase 1 wiring: the enroll env file
// (/etc/flylink-node/node-skeleton.env, loaded after this unit's own
// EnvironmentFile by the systemd templates) provides NODE_API_TOKEN
// + NODE_PROTECTOR_KEY(_ID) + CREDENTIAL_SYNC_CHANNELS, which win
// over the legacy PLATFORM_METERING_WORKER_WRITE_TOKEN / global
// protector key. On every successful non-dry run the sync touches
// the success marker (NODE_SYNC_OK_FILE, set by the systemd
// template to /var/lib/flylink-node/credential-sync.ok) that the
// skeleton agent
// reads for its sync readiness receipt; a failed run leaves the
// marker stale and the node degrades instead of rendering blind.
//
// Credentials issued only in D1 (giftcard/first purchase) have no
// record there, so their TUIC traffic was unmetered. When the store
// path is configured, sync merges the current TUIC materials into it
// (add/update only, never deletes; the store owner may rewrite the
// file from memory and drop merged records, the next sync re-adds).
//
// VLESS hotload (ported from the production-edge-agent adapter,
// which the JP node does not run): when only the xray client list
// changes, the running process provably loaded the previous disk
// config (process start >= config mtime/ctime, or the hotload
// marker below), and the config already exposes HandlerService on
// a loopback API inbound, the desired config is persisted first
// and clients are added/removed/rotated through AlterInbound so
// cumulative counters and live connections survive. Any doubt --
// structure change, unknown client fields, no API inbound, no
// running proof, hotload RPC failure, EDGE_XRAY_HOTLOAD_ENABLED
// off -- falls back to the restart path, preceded by a best-effort
// statsquery snapshot next to the config. The gRPC client is
// embedded so this file stays single-file deployable to
// /opt/flylink-node/agent/ (no shared/ tree on the node).
import { createDecipheriv, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, chownSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import http2 from "node:http2";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

// Channel order is positional: [hy2, tuic, vless] maps to the three
// sync jobs below. A second node (e.g. JP) sets CREDENTIAL_SYNC_CHANNELS
// to its own three channel names in the same hy2,tuic,vless order;
// unset/empty keeps the BWH names, so existing hosts see zero change.
// A malformed value throws at startup (fail closed: no partial sync
// against the wrong channels).
export const DEFAULT_CREDENTIAL_SYNC_CHANNELS = Object.freeze([
  "channel-vultr-a-hy2",
  "channel-vultr-a-tuic",
  "channel-vultr-a-vless-reality-tcp",
]);

export function resolveCredentialSyncChannels(env = process.env) {
  const raw = String(env?.CREDENTIAL_SYNC_CHANNELS ?? "").trim();
  if (!raw) return [...DEFAULT_CREDENTIAL_SYNC_CHANNELS];
  const channels = raw.split(",").map((c) => c.trim()).filter(Boolean);
  const safe = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
  if (channels.length !== 3
      || new Set(channels).size !== 3
      || channels.some((c) => !safe.test(c))) {
    throw new Error(
      "CREDENTIAL_SYNC_CHANNELS must be exactly 3 distinct channel refs "
      + "in hy2,tuic,vless order");
  }
  return channels;
}


function required(name, env = process.env) {
  const value = String(env[name] || "").trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

// One token name across the node: the skeleton enroll env provides
// NODE_API_TOKEN; the legacy metering name keeps working for hosts
// that have not enrolled yet. NODE_API_TOKEN wins when both exist
// (the enroll env file is loaded last by the unit templates).
export function resolveCredentialSyncToken(env = process.env) {
  const token = String(env.NODE_API_TOKEN || "").trim()
    || String(env.PLATFORM_METERING_WORKER_WRITE_TOKEN || "").trim();
  if (!token) {
    throw new Error(
      "NODE_API_TOKEN or PLATFORM_METERING_WORKER_WRITE_TOKEN is required");
  }
  return token;
}

export const DEFAULT_SYNC_OK_FILE = "/var/lib/flylink-node/credential-sync.ok";

// Touch the success marker the skeleton agent reads. Atomic-ish
// (write + rename in the same directory) so the agent never stats
// a half-written file; content is just the timestamp.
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

function protectorKey(value) {
  const text = String(value || "").trim();
  const candidates = [];
  if (/^[0-9a-f]{64}$/i.test(text)) candidates.push(Buffer.from(text, "hex"));
  for (const enc of ["base64url", "base64"]) {
    try { candidates.push(Buffer.from(text, enc)); } catch { /* ignore */ }
  }
  const key = candidates.find((c) => c.length === 32);
  if (!key) throw new Error("protector key must decode to 32 bytes");
  return key;
}

function unprotect(value, key) {
  const parts = String(value || "").trim().split(":");
  if (parts.length !== 5 || parts[0] !== "v2" || parts[1] !== "aes-256-gcm") return null;
  const iv = Buffer.from(parts[2], "base64url");
  const tag = Buffer.from(parts[3], "base64url");
  const ciphertext = Buffer.from(parts[4], "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

async function fetchMaterials(env, fetchFn, channels) {
  const origin = required("PLATFORM_METERING_WORKER_ORIGIN", env)
    .replace(/\/$/, "").replace(/\/api\/write$/, "");
  const retroCutoff = String(env.CREDENTIAL_SYNC_RETRO_CUTOFF || "").trim();
  // Node skeleton phase 1: when NODE_PROTECTOR_KEY_ID is set the
  // Worker re-encrypts material to this node's own protector key;
  // the global key then never needs to live on the node host.
  const protectorKeyId = String(env.NODE_PROTECTOR_KEY_ID || "").trim();
  const response = await fetchFn(
    `${origin}/api/write/v1/internal/subscription/credential-materials`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${resolveCredentialSyncToken(env)}`,
        "x-flylink-ingress-key": required("PLATFORM_METERING_WORKER_INGRESS_KEY", env),
        "content-type": "application/json",
        "idempotency-key": `credential-sync-${Date.now()}`,
      },
      body: JSON.stringify({
        channels,
        ...(retroCutoff ? { retroRotateCutoffIso: retroCutoff } : {}),
        ...(protectorKeyId ? { protectorKeyId } : {}),
      }),
    });
  if (!response.ok) throw new Error(`material sync fetch failed: HTTP ${response.status}`);
  const body = await response.json();
  return {
    items: Array.isArray(body.items) ? body.items : [],
    completeness: (body.completeness && typeof body.completeness === "object")
      ? body.completeness : {},
    retro: body.retro || null,
  };
}

function yamlScalar(value) {
  return /^[A-Za-z0-9._:-]+$/.test(value) ? value : JSON.stringify(value);
}

function yamlUnscalar(value) {
  if (value.startsWith('"')) {
    try { return JSON.parse(value); } catch { return value; }
  }
  return value;
}

// Orphan removal guard: never delete when the channel returned no
// material (fetch/partial-data failure must not wipe a node), and
// refuse when orphans are the majority of entries (the material set
// is probably not the node's truth). Returns removals to apply.
// Entitlement filtering legitimately shrinks the material set to a
// minority of runtime entries. Counts alone cannot prove the set
// is complete: an unknown runtime entry (no credential row at all)
// could hide behind a coincidentally large total. The Worker
// therefore also sends identity hashes of every excluded credential
// on the channel (excludedRefHashes by credentialRef,
// excludedUuidHashes by lowercase material uuid); the majority
// refusal lifts only when EVERY orphan pending deletion is covered
// by that excluded set, i.e. each orphan is a known credential the
// entitlement filter deliberately omitted. A proof without the
// identity set (older Worker) never lifts the guard.
// The same proof authorizes an authoritative EMPTY set: when the
// last eligible credential leaves the set (e.g. quota exhausted),
// materialCount is 0 and every runtime entry is an orphan. Removal
// then applies only when the proof says eligible === 0 (matching
// the empty material set), total covers the entry count, and every
// orphan identity is covered by the excluded set. No proof, an
// incomplete proof, or any uncovered orphan keeps the empty-set
// refusal (fail closed) at any entry count.
function identityHash(key) {
  return createHash("sha256").update(String(key), "utf8").digest("hex");
}

function completeSetProof(proof, entries, materialCount, orphans, orphanKeys, hashField) {
  if (!proof
      || Number(proof.eligible) !== materialCount
      || !(Number(proof.total) >= entries)) return false;
  const excluded = proof[hashField];
  if (!Array.isArray(excluded) || !Array.isArray(orphanKeys)
      || orphanKeys.length !== orphans) return false;
  const covered = new Set(excluded);
  return orphanKeys.every((key) => typeof key === "string" && key.length > 0
    && covered.has(identityHash(key)));
}

function orphanRemovals(entries, orphans, materialCount, proof, orphanKeys, hashField) {
  if (!orphans) return 0;
  if (!materialCount) {
    return completeSetProof(proof, entries, materialCount, orphans,
      orphanKeys, hashField) ? orphans : 0;
  }
  if (entries >= 10 && orphans * 2 > entries
      && !completeSetProof(proof, entries, materialCount, orphans,
        orphanKeys, hashField)) return 0;
  return orphans;
}

// Additions are refused under the same partial-data signal that
// refuses orphan removal (majority-orphan config = material set is
// probably not the node's truth); empty material adds nothing,
// even when an authoritative empty-set proof allows removal.
function additionsAllowed(entries, orphans, materialCount, proof, orphanKeys, hashField) {
  if (!materialCount) return false;
  if (entries >= 10 && orphans * 2 > entries
      && !completeSetProof(proof, entries, materialCount, orphans,
        orphanKeys, hashField)) return false;
  return true;
}

// hysteria2: auth.userpass maps credentialRef -> password. Only the
// userpass section is touched; other config keys are never entries.
export function syncHysteria(text, byRef, proof) {
  let changed = 0;
  let entries = 0;
  let orphans = 0;
  const orphanKeys = [];
  let inUserpass = false;
  let insertAt = -1;
  let indent = "    ";
  const seen = new Set();
  const original = text.split("\n");
  const lines = original.map((line, index) => {
    const section = /^(\s*)([A-Za-z0-9._:-]+):\s*$/.exec(line);
    if (section && section[1].length <= 2) {
      inUserpass = section[2] === "userpass";
      if (inUserpass) {
        insertAt = index + 1;
        indent = `${section[1]}  `;
      }
      return line;
    }
    if (!inUserpass) return line;
    const match = /^(\s+)([A-Za-z0-9._:-]+):\s*(\S+)\s*$/.exec(line);
    if (!match) return line;
    entries += 1;
    seen.add(match[2]);
    indent = match[1];
    insertAt = index + 1;
    const material = byRef.get(match[2]);
    if (!material) { orphans += 1; orphanKeys.push(match[2]); return null; }
    if (yamlUnscalar(match[3]) === material.password) return line;
    changed += 1;
    return `${match[1]}${match[2]}: ${yamlScalar(material.password)}`;
  });
  const removed = orphanRemovals(entries, orphans, byRef.size, proof,
    orphanKeys, "excludedRefHashes");
  const out = lines.map((l, i) => (l === null && !removed ? original[i] : l))
    .filter((l) => l !== null);
  let added = 0;
  if (insertAt >= 0 && additionsAllowed(entries, orphans, byRef.size, proof,
      orphanKeys, "excludedRefHashes")) {
    let at = insertAt;
    for (let i = 0; i < insertAt; i += 1) {
      if (lines[i] === null && removed) at -= 1;
    }
    const additions = [];
    for (const [ref, material] of byRef) {
      if (seen.has(ref)) continue;
      additions.push(`${indent}${ref}: ${yamlScalar(material.password)}`);
      added += 1;
    }
    out.splice(at, 0, ...additions);
  }
  return { text: out.join("\n"), changed, removed, orphans, added };
}

// mihomo tuic: listeners[].users maps uuid -> password. Reset keeps
// the tuic uuid and rotates the password, so uuid is the join key.
export function syncTuic(text, byUuid, proof) {
  let changed = 0;
  let entries = 0;
  let orphans = 0;
  const orphanKeys = [];
  let inUsers = false;
  let insertAt = -1;
  let indent = "      ";
  const seen = new Set();
  const original = text.split("\n");
  const lines = original.map((line, index) => {
    const section = /^(\s*)([A-Za-z0-9._:-]+):\s*$/.exec(line);
    if (section && section[1].length <= 4) {
      inUsers = section[2] === "users";
      if (inUsers) {
        insertAt = index + 1;
        indent = `${section[1]}  `;
      }
      return line;
    }
    if (!inUsers) return line;
    const match = /^(\s+)("?)([0-9a-fA-F-]{36})\2:\s*(\S+)\s*$/.exec(line);
    if (!match) return line;
    entries += 1;
    seen.add(match[3].toLowerCase());
    indent = match[1];
    insertAt = index + 1;
    const material = byUuid.get(match[3].toLowerCase());
    if (!material) {
      orphans += 1; orphanKeys.push(match[3].toLowerCase()); return null;
    }
    if (yamlUnscalar(match[4]) === material.password) return line;
    changed += 1;
    return `${match[1]}${match[2]}${match[3]}${match[2]}: ${yamlScalar(material.password)}`;
  });
  const removed = orphanRemovals(entries, orphans, byUuid.size, proof,
    orphanKeys, "excludedUuidHashes");
  const out = lines.map((l, i) => (l === null && !removed ? original[i] : l))
    .filter((l) => l !== null);
  let added = 0;
  if (insertAt >= 0 && additionsAllowed(entries, orphans, byUuid.size, proof,
      orphanKeys, "excludedUuidHashes")) {
    let at = insertAt;
    for (let i = 0; i < insertAt; i += 1) {
      if (lines[i] === null && removed) at -= 1;
    }
    const additions = [];
    for (const [uuid, material] of byUuid) {
      if (seen.has(uuid.toLowerCase())) continue;
      additions.push(`${indent}${uuid}: ${yamlScalar(material.password)}`);
      added += 1;
    }
    out.splice(at, 0, ...additions);
  }
  return { text: out.join("\n"), changed, removed, orphans, added };
}

// xray: inbounds[].settings.clients[] {id: uuid, email: credentialRef}.
export function syncXray(text, byRef, proof) {
  const config = JSON.parse(text);
  let changed = 0;
  let entries = 0;
  let orphans = 0;
  const orphanKeys = [];
  const seen = new Set();
  // Capture the client template BEFORE orphan removal: when every
  // existing client is an orphan, reading clients[0] after deletion
  // loses the flow (xtls-rprx-vision) and any other per-client
  // fields, and newly added users would authenticate without them.
  // Prefer a client carrying a flow; strip identity fields.
  let template = null;
  for (const inbound of config.inbounds || []) {
    for (const client of inbound?.settings?.clients || []) {
      if (!client || typeof client !== "object") continue;
      if (!template || (client.flow && !template.flow)) {
        const { id: _id, email: _email, ...rest } = client;
        template = rest;
      }
    }
  }
  for (const inbound of config.inbounds || []) {
    for (const client of inbound?.settings?.clients || []) {
      entries += 1;
      seen.add(client.email);
      const material = byRef.get(client.email);
      if (!material) { orphans += 1; orphanKeys.push(client.email); continue; }
      if (client.id !== material.uuid) {
        client.id = material.uuid;
        changed += 1;
      }
    }
  }
  const removed = orphanRemovals(entries, orphans, byRef.size, proof,
    orphanKeys, "excludedRefHashes");
  if (removed) {
    for (const inbound of config.inbounds || []) {
      if (inbound?.settings?.clients) {
        inbound.settings.clients = inbound.settings.clients
          .filter((client) => byRef.has(client.email));
      }
    }
  }
  let added = 0;
  if (additionsAllowed(entries, orphans, byRef.size, proof,
      orphanKeys, "excludedRefHashes")) {
    const target = (config.inbounds || [])
      .find((inbound) => Array.isArray(inbound?.settings?.clients));
    if (target) {
      // No pre-existing client to template from (fresh config): this
      // channel is vless-reality, whose clients require the vision
      // flow; build the complete client explicitly.
      const base = template && Object.keys(template).length > 0
        ? template : { flow: "xtls-rprx-vision" };
      for (const [ref, material] of byRef) {
        if (seen.has(ref)) continue;
        target.settings.clients.push({ ...base, id: material.uuid, email: ref });
        added += 1;
      }
    }
  }
  return {
    text: changed || removed || added ? `${JSON.stringify(config, null, 2)}\n` : text,
    changed, removed, orphans, added,
  };
}

// ---- VLESS hotload (AlterInbound) --------------------------------
// Pure planner: decides from the two config texts alone whether the
// change is a client-list-only diff against a single tagged vless
// inbound with a loopback HandlerService API inbound. Returns
// { eligible, reason, server, tag, operations }; operations carry
// uuids and must never be logged. Anything unrecognized is
// ineligible and the caller restarts instead.
function hotloadClients(inbound) {
  const clients = inbound?.settings?.clients;
  if (!Array.isArray(clients)) return null;
  const map = new Map();
  for (const client of clients) {
    if (!client || typeof client !== "object") return null;
    const email = client.email;
    const id = client.id;
    // Exact strings only: trimming would fake convergence while
    // the runtime email/id keep their whitespace (metering and
    // auth key on the exact value).
    if (typeof email !== "string" || typeof id !== "string"
        || !email || !id || email !== email.trim() || id !== id.trim()
        || (client.flow !== undefined
          && (typeof client.flow !== "string"
            || client.flow !== client.flow.trim()))
        || map.has(email)) return null;
    // Unknown client fields (e.g. level) are not hotloadable;
    // force the restart path so they cannot survive convergence.
    if (Object.keys(client).some(
      (key) => !["id", "email", "flow"].includes(key))) return null;
    map.set(email, { id, flow: client.flow || "" });
  }
  return map;
}

export function planXrayCredentialHotload(currentText, desiredText) {
  let server = null;
  const ineligible = (reason) => ({
    eligible: false, reason, operations: [],
    ...(server ? { server } : {}),
  });
  let current;
  let desired;
  try {
    current = JSON.parse(currentText);
    desired = JSON.parse(desiredText);
  } catch { return ineligible("unparseable_config"); }
  if (!Array.isArray(current?.inbounds) || !Array.isArray(desired?.inbounds)) {
    return ineligible("no_inbounds");
  }
  // Exactly one client-bearing inbound, tagged, in both texts, at
  // the same position; syncXray additions target the first such
  // inbound, so a second one would diverge from the hotload diff.
  const bearing = (config) => config.inbounds
    .map((inbound, index) => ({ inbound, index }))
    .filter(({ inbound }) => Array.isArray(inbound?.settings?.clients));
  const curBearing = bearing(current);
  const desBearing = bearing(desired);
  if (curBearing.length !== 1 || desBearing.length !== 1
      || curBearing[0].index !== desBearing[0].index) {
    return ineligible("client_inbound_count");
  }
  const index = curBearing[0].index;
  const tag = String(curBearing[0].inbound.tag || "").trim();
  if (!tag || tag !== String(desBearing[0].inbound.tag || "").trim()) {
    return ineligible("inbound_tag");
  }
  if (String(curBearing[0].inbound.protocol || "").trim() !== "vless") {
    return ineligible("inbound_protocol");
  }
  // Resolve the loopback API inbound first: the restart path's
  // stats snapshot needs `server` even when hotload itself is
  // ineligible (e.g. StatsService-only config). Snapshot requires
  // StatsService; hotload additionally requires HandlerService
  // already exposed in the RUNNING (current) config -- the desired
  // config cannot introduce it without a restart.
  const services = Array.isArray(current.api?.services)
    ? current.api.services : [];
  const apiTag = String(current.api?.tag || "api").trim();
  const apiInbound = current.inbounds.find(
    (inbound) => String(inbound?.tag || "").trim() === apiTag);
  const listen = String(apiInbound?.listen || "").trim().toLowerCase()
    .replace(/^\[/, "").replace(/\]$/, "");
  const port = Number(apiInbound?.port);
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(listen)
    && Number.isInteger(port) && port > 0 && port <= 65535;
  if (loopback && services.includes("StatsService")) {
    server = listen.includes(":") ? `[${listen}]:${port}` : `${listen}:${port}`;
  }
  if (!services.includes("HandlerService")) {
    return ineligible("handler_service_absent");
  }
  if (!loopback) return ineligible("api_inbound_not_loopback");
  if (!server) {
    server = listen.includes(":") ? `[${listen}]:${port}` : `${listen}:${port}`;
  }
  // The API inbound must actually terminate at the local API:
  // dokodemo-door forwarding to a loopback address, routed to the
  // api outbound. Otherwise AlterInbound bytes (UUIDs) could be
  // forwarded elsewhere or never reach HandlerService.
  const address = String(apiInbound?.settings?.address || "").trim()
    .toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  const routed = Array.isArray(current.routing?.rules)
    && current.routing.rules.some((rule) =>
      String(rule?.outboundTag || "").trim() === apiTag
      && Array.isArray(rule?.inboundTag)
      && rule.inboundTag.map((t) => String(t).trim()).includes(apiTag));
  if (String(apiInbound?.protocol || "").trim() !== "dokodemo-door"
      || !["127.0.0.1", "localhost", "::1"].includes(address)
      || !routed) {
    return ineligible("api_inbound_shape");
  }
  // Everything except that inbound's client list must be
  // structurally identical (listener, Reality keys, API, routing,
  // policy, other inbounds).
  const strip = (config) => {
    const copy = JSON.parse(JSON.stringify(config));
    copy.inbounds[index].settings.clients = [];
    return copy;
  };
  if (!isDeepStrictEqual(strip(current), strip(desired))) {
    return ineligible("structure_changed");
  }
  const curClients = hotloadClients(curBearing[0].inbound);
  const desClients = hotloadClients(desBearing[0].inbound);
  if (!curClients || !desClients) return ineligible("client_shape");
  const removes = [];
  const adds = [];
  for (const [email, client] of curClients) {
    const next = desClients.get(email);
    if (!next) removes.push({ kind: "remove", email });
    else if (next.id !== client.id || next.flow !== client.flow) {
      removes.push({ kind: "remove", email });
      adds.push({ kind: "add", email, uuid: next.id, flow: next.flow });
    }
  }
  for (const [email, client] of desClients) {
    if (!curClients.has(email)) {
      adds.push({ kind: "add", email, uuid: client.id, flow: client.flow });
    }
  }
  return { eligible: true, server, tag, operations: [...removes, ...adds] };
}

// Embedded zero-dependency HandlerService gRPC client (h2c,
// loopback only), same wire format as
// shared/edge-node/xray-handler-grpc-client.mjs. Success requires
// an explicit grpc-status 0; a bare HTTP 200 never proves hotload.
function hotloadVarint(value) {
  let remaining = BigInt(value);
  const bytes = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

function hotloadField(field, payload) {
  const body = Buffer.isBuffer(payload)
    ? payload : Buffer.from(String(payload), "utf8");
  return Buffer.concat(
    [hotloadVarint((field << 3) | 2), hotloadVarint(body.length), body]);
}

function hotloadTyped(type, value) {
  return Buffer.concat([hotloadField(1, type), hotloadField(2, value)]);
}

export function encodeXrayAlterInboundRequest({ tag, operation }) {
  let typed;
  if (operation.kind === "remove") {
    typed = hotloadTyped(
      "xray.app.proxyman.command.RemoveUserOperation",
      hotloadField(1, operation.email));
  } else {
    const account = Buffer.concat([
      hotloadField(1, operation.uuid),
      ...(operation.flow ? [hotloadField(2, operation.flow)] : []),
    ]);
    const user = Buffer.concat([
      hotloadField(2, operation.email),
      hotloadField(3, hotloadTyped("xray.proxy.vless.Account", account)),
    ]);
    typed = hotloadTyped(
      "xray.app.proxyman.command.AddUserOperation", hotloadField(1, user));
  }
  return Buffer.concat([hotloadField(1, tag), hotloadField(2, typed)]);
}

function parseLoopbackServer(server) {
  const raw = String(server || "").trim();
  const separator = raw.lastIndexOf(":");
  const host = raw.slice(0, separator).replace(/^\[/, "").replace(/\]$/, "")
    .toLowerCase();
  const port = Number.parseInt(raw.slice(separator + 1), 10);
  if (!["127.0.0.1", "localhost", "::1"].includes(host)
      || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("xray api server must be loopback host:port");
  }
  return { host, port };
}

function alterInboundOnce(session, authority, tag, operation, timeoutMs) {
  return new Promise((resolve, reject) => {
    const request = session.request({
      ":method": "POST",
      ":path": "/xray.app.proxyman.command.HandlerService/AlterInbound",
      ":authority": authority,
      "content-type": "application/grpc",
      te: "trailers",
    });
    let status = null;
    let grpcStatus = null;
    let grpcMessage = "";
    const timer = setTimeout(() => {
      request.close(http2.constants.NGHTTP2_CANCEL);
      reject(new Error("xray handler rpc timeout"));
    }, timeoutMs);
    const done = (fn, value) => { clearTimeout(timer); fn(value); };
    request.on("response", (headers) => {
      status = headers[":status"];
      if (headers["grpc-status"] !== undefined) {
        grpcStatus = headers["grpc-status"];
      }
      if (headers["grpc-message"]) grpcMessage = headers["grpc-message"];
    });
    request.on("trailers", (headers) => {
      grpcStatus = headers["grpc-status"];
      grpcMessage = headers["grpc-message"] || "";
    });
    request.on("data", () => {});
    request.on("error", (error) => done(reject, error));
    request.on("end", () => {
      if (String(grpcStatus) === "0" && status === 200) {
        done(resolve, { ok: true });
      } else {
        let detail = "";
        try { detail = decodeURIComponent(grpcMessage || ""); } catch { detail = ""; }
        done(reject, new Error(
          `xray handler rpc failed status=${status} grpc=${grpcStatus} ${detail}`.trim()));
      }
    });
    const message = encodeXrayAlterInboundRequest({ tag, operation });
    const frame = Buffer.alloc(5 + message.length);
    frame.writeUInt32BE(message.length, 1);
    message.copy(frame, 5);
    request.end(frame);
  });
}

export async function applyXrayCredentialHotload({
  server, tag, operations = [], timeoutMs = 5000, deadlineMs = 20000,
} = {}) {
  const deadline = Date.now() + deadlineMs;
  const { host, port } = parseLoopbackServer(server);
  if (!String(tag || "").trim()) throw new Error("inbound tag is required");
  const authority = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
  const session = http2.connect(`http://${authority}`);
  session.on("error", () => {});
  let applied = 0;
  try {
    for (const operation of operations) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("xray hotload deadline exceeded");
      await alterInboundOnce(session, authority, tag, operation,
        Math.min(timeoutMs, remaining));
      applied += 1;
    }
    return { ok: true, applied };
  } catch (error) {
    error.applied = applied;
    throw error;
  } finally {
    session.close();
  }
}

function xrayConfigDigest(text) {
  return createHash("sha256").update(String(text)).digest("hex");
}

export function xrayHotloadMarkerPath(env, configPath) {
  return String(env.CREDENTIAL_SYNC_XRAY_HOTLOAD_MARKER || "").trim()
    || `${configPath}.hotload-state.json`;
}

// Proof the running xray loaded the previous disk config: process
// start at/after the config's mtime/ctime, or a hotload marker
// binding this exact config digest to this exact process. Returns
// the processRef or null (null = restart path, fail closed).
function xrayProcessState(exec, service) {
  let fields;
  try {
    const out = exec("systemctl", [
      "show", service, "--property=ActiveState", "--property=MainPID",
      "--property=ExecMainStartTimestamp", "--timestamp=us+utc",
    ], { encoding: "utf8", stdio: "pipe", timeout: 5000 });
    fields = Object.fromEntries(String(out || "").trim().split("\n")
      .map((line) => {
        const split = line.indexOf("=");
        return [line.slice(0, split), line.slice(split + 1).trim()];
      }));
  } catch { return null; }
  const started = /^\w{3} (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\.(\d{6}) UTC$/
    .exec(fields.ExecMainStartTimestamp || "");
  if (fields.ActiveState !== "active"
      || !/^[1-9]\d*$/.test(fields.MainPID || "") || !started) return null;
  return {
    processRef: `${fields.MainPID}:${fields.ExecMainStartTimestamp}`,
    startedMs: Date.parse(`${started[1]}T${started[2]}Z`)
      + Number(started[3]) / 1000,
  };
}

function xrayRunningProof({ exec, service, configPath, currentText, markerPath }) {
  const state = xrayProcessState(exec, service);
  if (!state) return null;
  const { processRef, startedMs } = state;
  try {
    const marker = JSON.parse(readFileSync(markerPath, "utf8"));
    if (marker?.configDigest === xrayConfigDigest(currentText)
        && marker?.processRef === processRef) return processRef;
  } catch { /* no marker: fall through to timestamp proof */ }
  try {
    const stat = statSync(configPath);
    if (Number.isFinite(startedMs)
        && startedMs >= Math.max(stat.mtimeMs, stat.ctimeMs)) {
      return processRef;
    }
  } catch { /* unreadable config: no proof */ }
  return null;
}

function writeXrayHotloadMarker(markerPath, marker) {
  const tmp = `${markerPath}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(marker)}\n`, { mode: 0o600 });
  renameSync(tmp, markerPath);
  chmodSync(markerPath, 0o600);
}

// Best-effort cumulative-counter snapshot before a restart resets
// them, so the reset window stays auditable. Never blocks restart.
function snapshotXrayStats({ exec, server, configPath, nowMs }) {
  if (!server) return null;
  try {
    const out = exec("/opt/xray/bin/xray",
      ["api", "statsquery", `--server=${server}`],
      { encoding: "utf8", stdio: "pipe", timeout: 5000,
        maxBuffer: 16 * 1024 * 1024 });
    if (!String(out || "").trim()) return { ok: false };
    const stamp = new Date(nowMs).toISOString().replace(/[^A-Za-z0-9]+/g, "_");
    const path = `${configPath}.pre-restart-stats.${stamp}.txt`;
    writeFileSync(path, String(out), { mode: 0o600 });
    // Retention: keep the newest 10 snapshots beside the config.
    try {
      const dir = dirname(configPath);
      const prefix = `${configPath.slice(dir.length + 1)}.pre-restart-stats.`;
      const stale = readdirSync(dir)
        .filter((name) => name.startsWith(prefix)).sort().slice(0, -10);
      for (const name of stale) unlinkSync(join(dir, name));
    } catch { /* retention is best-effort */ }
    return { ok: true };
  } catch { return { ok: false }; }
}

const SAFE_REF_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function materialDigest(material) {
  return `sha256:${createHash("sha256").update(material.uuid)
    .update("\0").update(material.password).digest("hex")}`;
}

// Merge current TUIC materials into the protected material store so
// the metering collector can resolve uuid -> credentialRef. Pure:
// takes the parsed store (array or {records, pending}) and materials
// [{ref, uuid, password}]; returns the next store object plus counts.
// Existing records for other channels/refs and pending entries are
// preserved untouched; nothing is deleted (stale records are the
// store owner's retention concern, and a uuid absent from the mihomo
// config reports no usage).
export function mergeTuicMaterialRecords(parsed, materials) {
  const isArray = Array.isArray(parsed);
  const records = isArray ? parsed
    : (Array.isArray(parsed?.records) ? parsed.records : null);
  if (!records) throw new Error("material store records are invalid");
  const byRef = new Map(records.map((r) => [r?.credentialRef, r]));
  let added = 0;
  let updated = 0;
  for (const material of materials) {
    if (!SAFE_REF_RE.test(material?.ref || "")
        || !material?.uuid || !material?.password) continue;
    const digest = materialDigest(material);
    const existing = byRef.get(material.ref);
    if (!existing) {
      const record = {
        credentialRef: material.ref,
        materialDigest: digest,
        material: { uuid: material.uuid, password: material.password },
      };
      records.push(record);
      byRef.set(material.ref, record);
      added += 1;
    } else if (existing.material?.uuid !== material.uuid
        || existing.material?.password !== material.password
        || existing.materialDigest !== digest) {
      existing.materialDigest = digest;
      existing.material = { uuid: material.uuid, password: material.password };
      updated += 1;
    }
  }
  const next = isArray ? { version: 1, records, pending: [] }
    : { ...parsed, records, pending: parsed.pending || [] };
  return { next, added, updated };
}

function applyTuicMaterialMerge(materials, env, dryRun) {
  const path = String(env.EDGE_CREDENTIAL_MATERIAL_PATH
    || env.CREDENTIAL_SYNC_MATERIAL_STORE_PATH || "").trim();
  if (!path || !materials.length) return { added: 0, updated: 0, skipped: true };
  const parsed = existsSync(path)
    ? JSON.parse(readFileSync(path, "utf8")) : { records: [], pending: [] };
  const { next, added, updated } = mergeTuicMaterialRecords(parsed, materials);
  if ((!added && !updated) || dryRun) return { added, updated, skipped: false };
  const tmp = `${path}.candidate-credential-sync`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  if (existsSync(path)) {
    const { uid, gid } = statSync(path);
    chownSync(tmp, uid, gid);
    copyFileSync(path, `${path}.bak-credential-sync`);
  }
  renameSync(tmp, path);
  chmodSync(path, 0o600);
  return { added, updated, skipped: false };
}

function applyConfig(path, nextText, validate) {
  const candidate = path.replace(/(\.[^.]+)$/, ".candidate-credential-sync$1");
  writeFileSync(candidate, nextText, { mode: 0o600 });
  const { uid, gid } = statSync(path);
  chownSync(candidate, uid, gid);
  if (validate) validate(candidate);
  copyFileSync(path, `${path}.bak-credential-sync`);
  renameSync(candidate, path);
}

// One full sync run. Injectable env/fetch/exec for the agent-level
// test (real Worker handlers behind fetchFn, temp config files,
// systemctl stubbed at the exec boundary); production main() below
// is this with process env and real systemctl.
export async function runCredentialSync({
  env = process.env, fetchFn = fetch, deps = {},
} = {}) {
  const dryRun = env.CREDENTIAL_SYNC_DRY_RUN === "1";
  const channels = resolveCredentialSyncChannels(env);
  const exec = deps.execFileSync ?? execFileSync;
  // Per-node protector key (skeleton enroll) wins over the legacy
  // global key; exactly one must be configured.
  const nodeProtectorKey = String(env.NODE_PROTECTOR_KEY || "").trim();
  const key = protectorKey(nodeProtectorKey
    || required("THIRD_PARTY_SUBSCRIPTION_SECRET_KEY", env));
  const { items, completeness, retro } = await fetchMaterials(
    env, fetchFn, channels);
  const byChannel = new Map(channels.map((c) => [c, []]));
  let undecryptable = 0;
  for (const item of items) {
    try {
      const material = JSON.parse(unprotect(item.protected, key));
      if (material?.uuid && material?.password && byChannel.has(item.channel)) {
        byChannel.get(item.channel).push({ ref: item.ref, ...material });
      } else {
        undecryptable += 1;
      }
    } catch { undecryptable += 1; }
  }
  const hy2 = new Map(byChannel.get(channels[0]).map((m) => [m.ref, m]));
  const tuic = new Map(byChannel.get(channels[1]).map((m) => [m.uuid.toLowerCase(), m]));
  const vless = new Map(byChannel.get(channels[2]).map((m) => [m.ref, m]));

  const jobs = [
    { name: "hysteria2",
      path: String(env.CREDENTIAL_SYNC_HYSTERIA_CONFIG
        || "/etc/hysteria/config.yaml"),
      sync: (text) => syncHysteria(text, hy2, completeness[channels[0]]),
      service: "hysteria2.service" },
    { name: "mihomo-tuic",
      path: String(env.CREDENTIAL_SYNC_MIHOMO_CONFIG
        || "/etc/mihomo/config.yaml"),
      sync: (text) => syncTuic(text, tuic, completeness[channels[1]]),
      service: "mihomo-tuic.service",
      validate: (candidate) => exec("/opt/mihomo/bin/mihomo",
        ["-t", "-d", "/etc/mihomo", "-f", candidate], { stdio: "pipe" }) },
    { name: "xray-vless-reality",
      path: String(env.CREDENTIAL_SYNC_XRAY_CONFIG
        || "/etc/xray/config.json"),
      sync: (text) => syncXray(text, vless, completeness[channels[2]]),
      service: "xray-vless-reality.service",
      validate: (candidate) => exec("/opt/xray/bin/xray",
        ["run", "-test", "-config", candidate], { stdio: "pipe" }) },
  ];
  const summary = {};
  const removedSummary = {};
  const addedSummary = {};
  let xrayHotload = null;
  const hotloadEnabled = !["0", "false", "no", "off", "disabled"]
    .includes(String(env.EDGE_XRAY_HOTLOAD_ENABLED || "").trim().toLowerCase());
  const applyHotload = deps.applyXrayCredentialHotload
    ?? applyXrayCredentialHotload;
  for (const job of jobs) {
    const current = readFileSync(job.path, "utf8");
    const { text, changed, removed, added } = job.sync(current);
    summary[job.name] = changed;
    removedSummary[job.name] = removed;
    addedSummary[job.name] = added || 0;
    if (dryRun) continue;
    if (!changed && !removed && !added) {
      // Xray runtime reconciliation: disk == desired is not proof
      // the running process loaded it (a previous hotload may have
      // partially applied, or the process may be down/stale). With
      // an eligible config and no running proof, restart once and
      // bind the marker; with proof, stay silent. Ineligible or
      // disabled configs keep the old no-op behavior (never a
      // restart loop).
      if (job.name === "xray-vless-reality" && hotloadEnabled) {
        const plan = planXrayCredentialHotload(current, current);
        if (plan.eligible) {
          const markerPath = xrayHotloadMarkerPath(env, job.path);
          const proof = xrayRunningProof({
            exec, service: job.service, configPath: job.path,
            currentText: current, markerPath,
          });
          if (!proof) {
            const snapshot = snapshotXrayStats({
              exec, server: plan.server, configPath: job.path,
              nowMs: deps.nowMs ?? Date.now(),
            });
            exec("systemctl", ["restart", job.service], { stdio: "pipe" });
            let active = "";
            try {
              active = exec("systemctl", ["is-active", job.service],
                { encoding: "utf8" }).trim();
            } catch { active = ""; }
            if (active !== "active") {
              throw new Error(`${job.service} not active after restart`);
            }
            xrayHotload = {
              appliedOperations: 0, fallbackRestart: true,
              reason: "no_running_proof_reconcile",
              ...(snapshot ? { statsSnapshotOk: snapshot.ok === true } : {}),
            };
            try {
              const ref = xrayRunningProof({
                exec, service: job.service, configPath: job.path,
                currentText: current, markerPath,
              });
              if (ref) {
                writeXrayHotloadMarker(markerPath, {
                  configDigest: xrayConfigDigest(current),
                  processRef: ref,
                  appliedAt: new Date(deps.nowMs ?? Date.now()).toISOString(),
                  operations: 0,
                });
              }
            } catch { /* marker is an optimization */ }
          }
        }
      }
      continue;
    }
    // Xray: plan + running proof BEFORE persisting, because
    // applyConfig rewrites mtime/ctime and would destroy the
    // timestamp proof. Persist first, then AlterInbound; any
    // failure falls back to restart with the desired config
    // already on disk (counters snapshot first).
    let plan = null;
    let processRef = null;
    let markerPath = null;
    if (job.name === "xray-vless-reality") {
      plan = planXrayCredentialHotload(current, text);
      markerPath = xrayHotloadMarkerPath(env, job.path);
      if (plan.eligible && hotloadEnabled) {
        processRef = xrayRunningProof({
          exec, service: job.service, configPath: job.path,
          currentText: current, markerPath,
        });
      }
    }
    // Snapshot counters before AlterInbound removes anyone, so a
    // partial hotload + fallback restart keeps a complete record.
    let preSnapshot = null;
    if (plan?.eligible && hotloadEnabled && processRef && plan.server) {
      preSnapshot = snapshotXrayStats({
        exec, server: plan.server, configPath: job.path,
        nowMs: deps.nowMs ?? Date.now(),
      });
    }
    applyConfig(job.path, text, job.validate);
    if (plan?.eligible && hotloadEnabled && processRef) {
      let result = { ok: true, applied: 0 };
      try {
        result = await applyHotload({
          server: plan.server, tag: plan.tag,
          operations: plan.operations,
        }) || { ok: false, applied: 0 };
      } catch (error) {
        result = {
          ok: false,
          applied: Number.isInteger(error?.applied) ? error.applied : 0,
        };
      }
      if (result.ok === true && result.applied === plan.operations.length) {
        // is-active exits 3 when not active and execFileSync
        // throws; that must fall through to the restart fallback,
        // never abort the run. Also recheck the process identity:
        // if the process was replaced mid-hotload, the marker must
        // not bind to the dead processRef.
        let active = "";
        try {
          active = exec("systemctl", ["is-active", job.service],
            { encoding: "utf8" }).trim();
        } catch { active = ""; }
        const stateAfter = active === "active"
          ? xrayProcessState(exec, job.service) : null;
        if (active === "active" && stateAfter?.processRef === processRef) {
          try {
            writeXrayHotloadMarker(markerPath, {
              configDigest: xrayConfigDigest(text),
              processRef,
              appliedAt: new Date(deps.nowMs ?? Date.now()).toISOString(),
              operations: plan.operations.length,
            });
          } catch { /* marker loss only costs a later restart */ }
          xrayHotload = {
            appliedOperations: plan.operations.length,
            added: plan.operations.filter((op) => op.kind === "add").length,
            removed: plan.operations.filter((op) => op.kind === "remove").length,
            fallbackRestart: false,
          };
          continue;
        }
      }
      xrayHotload = {
        appliedOperations: Number.isInteger(result.applied)
          ? result.applied : 0,
        fallbackRestart: true,
      };
    } else if (job.name === "xray-vless-reality") {
      xrayHotload = {
        appliedOperations: 0,
        fallbackRestart: true,
        reason: !hotloadEnabled ? "disabled"
          : (!plan?.eligible ? plan?.reason : "no_running_proof"),
      };
    }
    if (job.name === "xray-vless-reality" && plan?.server) {
      const snapshot = preSnapshot ?? snapshotXrayStats({
        exec, server: plan.server, configPath: job.path,
        nowMs: deps.nowMs ?? Date.now(),
      });
      if (snapshot && xrayHotload) {
        xrayHotload.statsSnapshotOk = snapshot.ok === true;
      }
    }
    exec("systemctl", ["restart", job.service], { stdio: "pipe" });
    const active = exec("systemctl", ["is-active", job.service],
      { encoding: "utf8" }).trim();
    if (active !== "active") throw new Error(`${job.service} not active after restart`);
    if (job.name === "xray-vless-reality" && markerPath) {
      // Restart loaded the desired config; bind the marker to the
      // new process so the next client-only change can hotload
      // even if the config file is touched meanwhile.
      try {
        const ref = xrayRunningProof({
          exec, service: job.service, configPath: job.path,
          currentText: text, markerPath,
        });
        if (ref) {
          writeXrayHotloadMarker(markerPath, {
            configDigest: xrayConfigDigest(text),
            processRef: ref,
            appliedAt: new Date(deps.nowMs ?? Date.now()).toISOString(),
            operations: 0,
          });
        }
      } catch { /* marker is an optimization, never a failure */ }
    }
  }
  let tuicMap = null;
  let tuicMapError = null;
  try {
    tuicMap = applyTuicMaterialMerge(byChannel.get(channels[1]), env, dryRun);
  } catch (error) {
    tuicMapError = String(error?.message || error).slice(0, 120);
  }
  // Undecryptable material (wrong/rotated protector key, corrupt
  // row) is not a successful sync: no marker, readiness lapses.
  const ok = !tuicMapError && undecryptable === 0;
  // Success marker for the skeleton agent's sync receipt. Only a
  // fully successful non-dry run touches it; failure leaves the
  // marker stale so readiness lapses instead of rendering blind.
  let marker = null;
  const markerPath = String(env.NODE_SYNC_OK_FILE || "").trim();
  if (ok && !dryRun && markerPath) {
    marker = writeSuccessMarker(markerPath, deps);
  }
  return {
    ok, dryRun, materials: items.length, undecryptable,
    changed: summary, removed: removedSummary, added: addedSummary,
    ...(xrayHotload ? { xrayHotload } : {}),
    ...(tuicMap ? { tuicMap } : {}),
    ...(tuicMapError ? { tuicMapError } : {}),
    ...(marker ? { marker } : {}),
    ...(retro ? { retro } : {}),
  };
}

async function main() {
  const result = await runCredentialSync();
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1]
    && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(JSON.stringify({ ok: false, error: String(error?.message || error).slice(0, 200) }));
    process.exitCode = 1;
  });
}
