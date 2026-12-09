// Owned-node credential material sync (BWH vultr channels).
// Pulls current protected per-order material from the Worker through
// the relay (metering write token + ingress key), decrypts locally,
// and rewrites the hysteria2/tuic/xray user configs so credentials
// rotated by a subscription reset stop authenticating with the old
// uuid/password. Only entries already present in a runtime config
// are updated; nothing is added or resurrected. No material values
// are logged.
import { createDecipheriv } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chownSync, copyFileSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";

const CHANNELS = [
  "channel-vultr-a-hy2",
  "channel-vultr-a-tuic",
  "channel-vultr-a-vless-reality-tcp",
];
const dryRun = process.env.CREDENTIAL_SYNC_DRY_RUN === "1";

function required(name) {
  const value = String(process.env[name] || "").trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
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

async function fetchMaterials() {
  const origin = required("PLATFORM_METERING_WORKER_ORIGIN")
    .replace(/\/$/, "").replace(/\/api\/write$/, "");
  const response = await fetch(
    `${origin}/api/write/v1/internal/subscription/credential-materials`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${required("PLATFORM_METERING_WORKER_WRITE_TOKEN")}`,
        "x-flylink-ingress-key": required("PLATFORM_METERING_WORKER_INGRESS_KEY"),
        "content-type": "application/json",
        "idempotency-key": `credential-sync-${Date.now()}`,
      },
      body: JSON.stringify({ channels: CHANNELS }),
    });
  if (!response.ok) throw new Error(`material sync fetch failed: HTTP ${response.status}`);
  const body = await response.json();
  return Array.isArray(body.items) ? body.items : [];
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

// hysteria2: auth.userpass maps credentialRef -> password.
function syncHysteria(text, byRef) {
  let changed = 0;
  const out = text.split("\n").map((line) => {
    const match = /^(\s+)([A-Za-z0-9._:-]+):\s*(\S+)\s*$/.exec(line);
    if (!match) return line;
    const material = byRef.get(match[2]);
    if (!material || yamlUnscalar(match[3]) === material.password) return line;
    changed += 1;
    return `${match[1]}${match[2]}: ${yamlScalar(material.password)}`;
  }).join("\n");
  return { text: out, changed };
}

// mihomo tuic: listeners[].users maps uuid -> password. Reset keeps
// the tuic uuid and rotates the password, so uuid is the join key.
function syncTuic(text, byUuid) {
  let changed = 0;
  const out = text.split("\n").map((line) => {
    const match = /^(\s+)("?)([0-9a-fA-F-]{36})\2:\s*(\S+)\s*$/.exec(line);
    if (!match) return line;
    const material = byUuid.get(match[3].toLowerCase());
    if (!material || yamlUnscalar(match[4]) === material.password) return line;
    changed += 1;
    return `${match[1]}${match[2]}${match[3]}${match[2]}: ${yamlScalar(material.password)}`;
  }).join("\n");
  return { text: out, changed };
}

// xray: inbounds[].settings.clients[] {id: uuid, email: credentialRef}.
function syncXray(text, byRef) {
  const config = JSON.parse(text);
  let changed = 0;
  for (const inbound of config.inbounds || []) {
    for (const client of inbound?.settings?.clients || []) {
      const material = byRef.get(client.email);
      if (material && client.id !== material.uuid) {
        client.id = material.uuid;
        changed += 1;
      }
    }
  }
  return { text: changed ? `${JSON.stringify(config, null, 2)}\n` : text, changed };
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

async function main() {
  const key = protectorKey(required("THIRD_PARTY_SUBSCRIPTION_SECRET_KEY"));
  const items = await fetchMaterials();
  const byChannel = new Map(CHANNELS.map((c) => [c, []]));
  for (const item of items) {
    try {
      const material = JSON.parse(unprotect(item.protected, key));
      if (material?.uuid && material?.password && byChannel.has(item.channel)) {
        byChannel.get(item.channel).push({ ref: item.ref, ...material });
      }
    } catch { /* undecryptable row skipped, fail closed per entry */ }
  }
  const hy2 = new Map(byChannel.get(CHANNELS[0]).map((m) => [m.ref, m]));
  const tuic = new Map(byChannel.get(CHANNELS[1]).map((m) => [m.uuid.toLowerCase(), m]));
  const vless = new Map(byChannel.get(CHANNELS[2]).map((m) => [m.ref, m]));

  const jobs = [
    { name: "hysteria2", path: "/etc/hysteria/config.yaml",
      sync: (text) => syncHysteria(text, hy2), service: "hysteria2.service" },
    { name: "mihomo-tuic", path: "/etc/mihomo/config.yaml",
      sync: (text) => syncTuic(text, tuic), service: "mihomo-tuic.service",
      validate: (candidate) => execFileSync("/opt/mihomo/bin/mihomo",
        ["-t", "-d", "/etc/mihomo", "-f", candidate], { stdio: "pipe" }) },
    { name: "xray-vless-reality", path: "/etc/xray/config.json",
      sync: (text) => syncXray(text, vless), service: "xray-vless-reality.service",
      validate: (candidate) => execFileSync("/opt/xray/bin/xray",
        ["run", "-test", "-config", candidate], { stdio: "pipe" }) },
  ];
  const summary = {};
  for (const job of jobs) {
    const current = readFileSync(job.path, "utf8");
    const { text, changed } = job.sync(current);
    summary[job.name] = changed;
    if (!changed || dryRun) continue;
    applyConfig(job.path, text, job.validate);
    execFileSync("systemctl", ["restart", job.service], { stdio: "pipe" });
    const active = execFileSync("systemctl", ["is-active", job.service],
      { encoding: "utf8" }).trim();
    if (active !== "active") throw new Error(`${job.service} not active after restart`);
  }
  console.log(JSON.stringify({ ok: true, dryRun, materials: items.length, changed: summary }));
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: String(error?.message || error).slice(0, 200) }));
  process.exitCode = 1;
});
