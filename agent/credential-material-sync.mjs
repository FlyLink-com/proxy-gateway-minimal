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
import { createDecipheriv, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, chownSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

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
  for (const job of jobs) {
    const current = readFileSync(job.path, "utf8");
    const { text, changed, removed, added } = job.sync(current);
    summary[job.name] = changed;
    removedSummary[job.name] = removed;
    addedSummary[job.name] = added || 0;
    if ((!changed && !removed && !added) || dryRun) continue;
    applyConfig(job.path, text, job.validate);
    exec("systemctl", ["restart", job.service], { stdio: "pipe" });
    const active = exec("systemctl", ["is-active", job.service],
      { encoding: "utf8" }).trim();
    if (active !== "active") throw new Error(`${job.service} not active after restart`);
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
