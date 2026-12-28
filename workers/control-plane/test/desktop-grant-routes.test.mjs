// BE-GRANT-01 isolated issuance (M1): registration proof, device
// limit, ES256 Grant shape, Challenge CAS/idempotency/replay,
// entitlement refusals (G-11..G-15, G-20..G-22, G-26), epoch
// bumps, key rotation/blacklist publication, audit without Grant
// text, and the isolation gate (no mode flag = 503, zero writes).
// Synthetic keys/accounts only; nothing touches production.
import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createPortalTotpSecretProtector } from "../../../shared/domain/security/portal-totp-verifier.mjs";
import { DatabaseSync } from "node:sqlite";
import {
  configIntentHash, grantProofPayload, handleDesktopGrant,
  registrationProofPayload, bumpDesktopGrantAccountEpoch,
} from "../src/desktop-grant-routes.mjs";

globalThis.crypto ??= webcrypto;
const NOW = Date.parse("2026-12-19T12:00:00Z");
// Synthetic owned node material (isolated): node-1 is entitled via
// the issued binding below; node-plus exists only in a higher
// third-party tier, node-unknown nowhere.
const PROXY_CONFIG = (password = "synthetic-node-pass") => JSON.stringify({
  servers: [{
    name: "node-1", id: "node-1", displayName: "Node 1",
    host: "203.0.113.7", port: 443, protocol: "hysteria2",
    type: "hysteria2", password, sni: "node-1.example.com",
    status: "online", lifecycle: "active", channelPool: "stable",
  }, {
    // Real owned nodes: internal channel name, rendered label in
    // subscriptionDisplayName. The artifact (and desktop) only
    // ever sees the label, so grant must match the label
    // (Yi 2026-12-23 NODE_NOT_ENTITLED on the US node).
    name: "channel-vultr-a-vless-reality-tcp", id: "us-opt-1",
    subscriptionDisplayName: "US-专线优化-vless",
    host: "203.0.113.8", port: 443, protocol: "vless",
    type: "vless", uuid: "11111111-2222-3333-4444-555555555555",
    status: "online", lifecycle: "active", channelPool: "stable",
  }],
});
const TP_KEY = Buffer.alloc(32, 9).toString("base64");

function ecKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    priv: privateKey.export({ format: "jwk" }),
    pub: publicKey.export({ format: "jwk" }),
    sign: async (payload) => {
      const key = await crypto.subtle.importKey("jwk",
        privateKey.export({ format: "jwk" }),
        { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
      const sig = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" }, key, payload);
      return Buffer.from(sig).toString("base64url");
    },
  };
}
const issuerKey = ecKey();
const issuerKey2 = ecKey();
const keysJson = (over = {}) => JSON.stringify([
  { key_id: "grant-key-1", private_jwk: issuerKey.priv,
    not_before: 0, not_after: 4102444800, status: "active" },
  { key_id: "grant-key-old", private_jwk: issuerKey2.priv,
    not_before: 0, not_after: 4102444800, status: "retired" },
  { key_id: "grant-key-bad", private_jwk: issuerKey2.priv,
    not_before: 0, not_after: 4102444800, status: "blacklisted" },
  ...over.extra ?? [],
]);

async function makeEnv(t, { mode = "isolated", maxDevices = 2,
  entitlement = "active", trafficLimit = 0, usedBytes = 0,
  servers = null, boundNodeId = "node-1", extraBoundNodeIds = [] } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  sqlite.exec(`
    CREATE TABLE platform_accounts (id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE platform_entitlements (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, plan TEXT NOT NULL,
      status TEXT NOT NULL, valid_from TEXT NOT NULL, valid_until TEXT NOT NULL,
      max_artifacts INTEGER NOT NULL DEFAULT 1,
      max_devices INTEGER NOT NULL DEFAULT 1,
      traffic_limit_bytes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE platform_usage_rollups (
      edge_credential_ref TEXT PRIMARY KEY, account_id TEXT NOT NULL,
      entitlement_id TEXT NOT NULL, total_bytes INTEGER NOT NULL DEFAULT 0);
    INSERT INTO platform_accounts VALUES ('acct','active'),('other','active');
    CREATE TABLE platform_issuance_requests (
      id TEXT PRIMARY KEY, account_id TEXT, entitlement_id TEXT, status TEXT,
      node_id TEXT);
    CREATE TABLE platform_portal_edge_credentials (
      request_id TEXT, edge_channel_ref TEXT, edge_credential_ref TEXT);
    CREATE TABLE subscription_credential_materials (
      credential_ref TEXT PRIMARY KEY, protected_material TEXT);
    CREATE TABLE platform_issued_subscription_links (
      id TEXT PRIMARY KEY, request_id TEXT, tenant_ref TEXT, status TEXT,
      created_at TEXT);
    CREATE TABLE platform_third_party_sources (
      id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE platform_third_party_source_tiers (
      source_id TEXT, plan_id TEXT, PRIMARY KEY (source_id, plan_id));
    CREATE TABLE platform_third_party_nodes (
      id TEXT PRIMARY KEY, source_id TEXT, fingerprint TEXT,
      display_name TEXT, country_code TEXT, region TEXT, protocol TEXT,
      protected_config TEXT, last_seen_at TEXT, active INTEGER DEFAULT 1);
    CREATE TABLE platform_subscription_distribution_routes (
      plan_id TEXT PRIMARY KEY, mode TEXT, node_ids_json TEXT, updated_at TEXT);
  `);
  // The issued binding's node_id scopes the owned set exactly like
  // subscription rendering scopes a tenant (default pool head
  // node-1 for the stock cases; P1 cases bind other nodes).
  sqlite.prepare("INSERT INTO platform_issuance_requests VALUES ('req1','acct','ent1','issued',?)")
    .run(boundNodeId);
  sqlite.prepare(`INSERT INTO platform_issued_subscription_links
    VALUES ('link1','req1','tenantref_x','active','2026-01-01T00:00:00.000Z')`).run();
  extraBoundNodeIds.forEach((nodeId, i) => {
    sqlite.prepare("INSERT INTO platform_issuance_requests VALUES (?, 'acct','ent1','issued',?)")
      .run(`req-extra-${i}`, nodeId);
    sqlite.prepare("INSERT INTO platform_issued_subscription_links VALUES (?,?,'tenantref_x','active','2026-01-01T00:00:00.000Z')")
      .run(`link-extra-${i}`, `req-extra-${i}`);
  });
  const protector = createPortalTotpSecretProtector({ key: TP_KEY });
  const tpConfig = (name) => protector.protect(JSON.stringify({
    name, host: "198.51.100.9", port: 443, protocol: "hysteria2",
    type: "hysteria2", password: "synthetic-tp-pass", sni: "tp.example.com",
  }));
  sqlite.exec(`
    INSERT INTO platform_third_party_sources VALUES ('src-basic',1),('src-plus',1);
    INSERT INTO platform_third_party_source_tiers VALUES
      ('src-basic','monthly_basic'),('src-plus','monthly_plus');
  `);
  sqlite.prepare("INSERT INTO platform_third_party_nodes VALUES (?,?,?,?,?,?,?,?,?,1)")
    .run("node-tp", "src-basic", "fp-basic", "TP Basic", "JP", "tokyo",
      "hysteria2", tpConfig("node-tp"), "2026-12-19T00:00:00.000Z");
  sqlite.prepare("INSERT INTO platform_third_party_nodes VALUES (?,?,?,?,?,?,?,?,?,1)")
    .run("node-plus", "src-plus", "fp-plus", "TP Plus", "JP", "tokyo",
      "hysteria2", tpConfig("node-plus"), "2026-12-19T00:00:00.000Z");
  // Real third-party labels are decorated at render time
  // ("🇭🇰 香港 Hong Kong 01" from display_name "Hong Kong 03");
  // the desktop sends that decorated label as node_id.
  sqlite.prepare("INSERT INTO platform_third_party_nodes VALUES (?,?,?,?,?,?,?,?,?,1)")
    .run("tp-hk-3", "src-basic", "fp-hk3", "Hong Kong 03",
      "HK", "hongkong", "hysteria2",
      tpConfig("hk-03-internal"), "2026-12-19T00:00:00.000Z");
  // Real third-party shape: domain host (not an IP literal),
  // vless + TLS + REALITY, no servername. The helper refuses a
  // domain endpoint, so the server must DoH-resolve and pin an IP
  // while keeping the domain as TLS identity. hk04/hk05 are the
  // resolution-failure / private-answer variants (distinct hosts
  // so the isolate DNS cache cannot leak between cases).
  const tpDomainConfig = (name, host) => protector.protect(JSON.stringify({
    name, host, port: 443, protocol: "vless", type: "vless",
    uuid: "22222222-3333-4444-5555-666666666666",
    tls: true, network: "tcp", flow: "xtls-rprx-vision",
    "packet-encoding": "xudp", "client-fingerprint": "chrome",
    "reality-opts": { "public-key": "synthetic-reality-key", "short-id": "abcd" },
  }));
  for (const [id, display, host] of [
    ["tp-sg-domain", "Singapore 01", "hk03.example.net"],
    ["tp-sg-nodns", "Singapore 02", "hk04.example.net"],
    ["tp-sg-private", "Singapore 03", "hk05.example.net"],
  ]) {
    sqlite.prepare("INSERT INTO platform_third_party_nodes VALUES (?,?,?,?,?,?,?,?,?,1)")
      .run(id, "src-basic", `fp-${id}`, display, "SG", "singapore",
        "vless", tpDomainConfig(`${id}-internal`, host),
        "2026-12-19T00:00:00.000Z");
  }
  const validUntil = entitlement === "expired"
    ? "2026-12-01T00:00:00.000Z" : "2027-12-19T00:00:00.000Z";
  sqlite.prepare(`INSERT INTO platform_entitlements VALUES
    ('ent1','acct','monthly',?,'2026-01-01T00:00:00.000Z',?,1,?,?,?,?)`)
    .run(entitlement === "expired" ? "expired" : entitlement,
      validUntil, maxDevices, trafficLimit,
      "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  if (usedBytes) {
    sqlite.prepare("INSERT INTO platform_usage_rollups VALUES ('cred1','acct','ent1',?)")
      .run(usedBytes);
  }
  const migration = await readFile(
    new URL("../migrations/0033_desktop_grant_slice.sql", import.meta.url), "utf8");
  sqlite.exec(migration);
  sqlite.exec(migration); // re-apply is a no-op
  const wrap = (stmt, params) => ({
    bind: (...next) => wrap(stmt, next),
    run: async () => ({ meta: { changes: Number(stmt.run(...params).changes) } }),
    all: async () => ({ results: stmt.all(...params) }),
    first: async () => stmt.get(...params) ?? null,
  });
  const db = { prepare: (sql) => wrap(sqlite.prepare(sql), []) };
  const env = {
    CONTROL_DB: db,
    DESKTOP_GRANT_MODE: mode,
    DESKTOP_GRANT_SIGNING_KEYS_JSON: keysJson(),
    SUBSCRIPTION_PROXY_CONFIG_JSON: servers
      ? JSON.stringify({ servers }) : PROXY_CONFIG(),
    THIRD_PARTY_SUBSCRIPTION_SECRET_KEY: TP_KEY,
  };
  const options = {
    nowMs: NOW,
    authenticator: async () => ({ account: { id: "acct", status: "active" } }),
  };
  return { env, options, sqlite, db, protector };
}
const req = (path, body, headers = {}) => new Request(`https://worker.test${path}`, {
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});
async function register(env, options, device = ecKey(), nonce = "nonce-0123456789abcdef") {
  const body = {
    platform: "windows", audience: "flylink-desktop", alg: "ES256",
    key_grade: "software",
    public_key: { kty: "EC", crv: "P-256", x: device.pub.x, y: device.pub.y },
    client_nonce: nonce, issued_at_ms: NOW,
    proof_signature: await device.sign(registrationProofPayload({
      x: device.pub.x, y: device.pub.y, keyGrade: "software",
      clientNonce: nonce, issuedAtMs: NOW,
    })),
  };
  const res = await handleDesktopGrant(
    req("/api/desktop/devices/register", body), env, options);
  return { res, body, device };
}
async function applyGrant(env, options, device, deviceId, over = {}) {
  const challenge = {
    sessionId: over.sessionId ?? crypto.randomUUID(),
    challengeId: over.challengeId ?? crypto.randomUUID(),
    nonce: over.nonce ?? Buffer.alloc(32, 7).toString("base64url"),
  };
  const nodeId = over.nodeId ?? "node-1";
  const mode = over.mode ?? "default";
  const configHash = over.configHash ?? await configIntentHash(nodeId, mode);
  const idem = over.idempotencyKey ?? `idem-${crypto.randomUUID()}`;
  const proof = over.proofSignature ?? await device.sign(grantProofPayload({
    deviceId, sessionId: challenge.sessionId, challengeId: challenge.challengeId,
    challengeNonce: challenge.nonce, configHash, nodeId, mode,
    idempotencyKey: idem, issuedAtMs: NOW,
  }));
  const res = await handleDesktopGrant(req("/api/desktop/grants", {
    device_id: deviceId, session_id: challenge.sessionId,
    challenge_id: challenge.challengeId, challenge_nonce: challenge.nonce,
    config_hash: configHash, node_id: nodeId, mode,
    issued_at_ms: NOW, proof_signature: proof,
  }, { "idempotency-key": idem }), env, options);
  return { res, challenge, idem };
}
const decodePart = (s) => JSON.parse(Buffer.from(s, "base64url").toString());

test("isolation gate: no mode flag fails closed with zero writes", async (t) => {
  const { env, options, sqlite } = await makeEnv(t, { mode: "off" });
  const { res } = await register(env, options);
  assert.equal(res.status, 503);
  assert.equal(sqlite.prepare(
    "SELECT COUNT(*) n FROM platform_desktop_devices").get().n, 0);
  assert.equal(sqlite.prepare(
    "SELECT COUNT(*) n FROM platform_desktop_grant_challenges").get().n, 0);
  assert.equal(sqlite.prepare(
    "SELECT COUNT(*) n FROM platform_desktop_grant_audit").get().n, 0);
});

test("register + issue: ES256 Grant shape, TTL, projection hash, audit clean", async (t) => {
  const { env, options, sqlite } = await makeEnv(t);
  const { res, device } = await register(env, options);
  assert.equal(res.status, 200);
  const { device_id, device_key_id } = await res.json();
  assert.match(device_key_id, /^[0-9a-f]{64}$/);
  const again = await register(env, options, device, "nonce-abcdef0123456789");
  assert.equal((await again.res.json()).device_id, device_id);

  const { res: grantRes } = await applyGrant(env, options, device, device_id);
  assert.equal(grantRes.status, 200);
  const issued = await grantRes.json();
  const [h, p, sig] = issued.grant.split(".");
  assert.deepEqual(decodePart(h), { alg: "ES256", typ: "FLGRANT", kid: "grant-key-1" });
  const claims = decodePart(p);
  assert.equal(Object.keys(claims).length, 21);
  assert.equal(claims.issuer, "flylink-desktop-grant");
  assert.equal(claims.audience, "windows");
  assert.equal(claims.expires_at - claims.issued_at, 300);
  assert.equal(claims.device_id, device_id);
  assert.equal(claims.device_key_id, device_key_id);
  const projection = Buffer.from(issued.config_projection, "base64url");
  const parsed = JSON.parse(projection.toString());
  assert.equal(parsed.version, 1);
  assert.equal(parsed.endpoint, "203.0.113.7");
  assert.match(parsed.engineConfig, /synthetic-node-pass/);
  assert.match(parsed.engineConfig, /MATCH,FlyLink/);
  // Rule mode is load-bearing: global mode routes via the GLOBAL
  // group (default DIRECT) and ignores MATCH, egressing direct.
  assert.match(parsed.engineConfig, /^mode: rule$/m);
  assert.doesNotMatch(parsed.engineConfig, /^mode: global$/m);
  // Mihomo must not fall back to the system resolver in the TUN.
  assert.match(parsed.engineConfig, /^dns:$/m);
  assert.match(parsed.engineConfig, /enhanced-mode: fake-ip/);
  assert.match(parsed.engineConfig, /fake-ip-range: 198\.18\.0\.1\/16/);
  const hash = Buffer.from(await crypto.subtle.digest("SHA-256", projection))
    .toString("hex");
  assert.equal(claims.config_hash, hash);
  // Signature verifies with the published public key, low-s.
  const pub = await crypto.subtle.importKey("jwk",
    { kty: "EC", crv: "P-256", x: issuerKey.pub.x, y: issuerKey.pub.y },
    { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  assert.equal(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" },
    pub, Buffer.from(sig, "base64url"),
    new TextEncoder().encode(`${h}.${p}`)), true);
  const auditRows = sqlite.prepare(
    "SELECT event, result_code FROM platform_desktop_grant_audit").all();
  assert.ok(auditRows.some((r) => r.result_code === "OK"));
  const auditText = JSON.stringify(sqlite.prepare(
    "SELECT * FROM platform_desktop_grant_audit").all());
  assert.ok(!auditText.includes(issued.grant));
  assert.ok(!auditText.includes("203.0.113.7"));
  assert.ok(!auditText.includes("synthetic-node-pass"));
});

test("device limit from max_devices; unregister frees slot and bumps epoch", async (t) => {
  const { env, options, sqlite } = await makeEnv(t, { maxDevices: 1 });
  const first = await register(env, options);
  assert.equal(first.res.status, 200);
  const second = await register(env, options, ecKey(), "nonce-1111111111111111");
  assert.equal(second.res.status, 403);
  assert.equal((await second.res.json()).error.code, "DEVICE_LIMIT_EXCEEDED");
  const { device_id } = await first.res.clone().json().catch(() => ({}));
  const id = device_id ?? sqlite.prepare(
    "SELECT device_id FROM platform_desktop_devices").get().device_id;
  const un = await handleDesktopGrant(req("/api/desktop/devices/unregister",
    { device_id: id }), env, options);
  assert.equal(un.status, 200);
  const row = sqlite.prepare(
    "SELECT status, device_epoch FROM platform_desktop_devices WHERE device_id=?")
    .get(id);
  assert.deepEqual({ ...row }, { status: "unregistered", device_epoch: 2 });
  const third = await register(env, options, ecKey(), "nonce-2222222222222222");
  assert.equal(third.res.status, 200);
  // Unregistered device cannot get a Grant (G-14).
  const denied = await applyGrant(env, options, first.device, id);
  assert.equal(denied.res.status, 403);
  assert.equal((await denied.res.json()).error.code, "DEVICE_NOT_REGISTERED");
});

test("proof tampering and nonce replay refused (G-15/G-26)", async (t) => {
  const { env, options } = await makeEnv(t);
  const device = ecKey();
  const bad = await register(env, options, device);
  assert.equal(bad.res.status, 200);
  const tampered = { ...bad.body, key_grade: "tpm" };
  const res = await handleDesktopGrant(
    req("/api/desktop/devices/register", tampered), env, options);
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error.code, "DEVICE_PROOF_INVALID");
  const replay = await register(env, options, ecKey(), bad.body.client_nonce);
  assert.equal(replay.res.status, 409);
  const { device_id } = await bad.res.json();
  const forged = await applyGrant(env, options, ecKey(), device_id);
  assert.equal(forged.res.status, 403);
  assert.equal((await forged.res.json()).error.code, "DEVICE_PROOF_INVALID");
});

test("challenge CAS: idempotent replay same grant, new key replay, conflict (G-19..G-21)", async (t) => {
  const { env, options } = await makeEnv(t);
  const { res, device } = await register(env, options);
  const { device_id } = await res.json();
  const first = await applyGrant(env, options, device, device_id);
  assert.equal(first.res.status, 200);
  const firstBody = await first.res.json();
  const replay = await applyGrant(env, options, device, device_id, {
    challengeId: first.challenge.challengeId,
    sessionId: first.challenge.sessionId, nonce: first.challenge.nonce,
    idempotencyKey: first.idem,
  });
  assert.equal(replay.res.status, 200);
  assert.equal((await replay.res.json()).grant_id, firstBody.grant_id);
  const newKey = await applyGrant(env, options, device, device_id, {
    challengeId: first.challenge.challengeId,
    sessionId: first.challenge.sessionId, nonce: first.challenge.nonce,
  });
  assert.equal(newKey.res.status, 409);
  assert.equal((await newKey.res.json()).error.code, "CHALLENGE_REPLAY");
  const conflict = await applyGrant(env, options, device, device_id, {
    challengeId: first.challenge.challengeId,
    sessionId: first.challenge.sessionId, nonce: first.challenge.nonce,
    mode: "other-mode", idempotencyKey: first.idem,
  });
  assert.equal(conflict.res.status, 409);
  assert.equal((await conflict.res.json()).error.code, "IDEMPOTENCY_CONFLICT");
  // Concurrent same-Challenge applications: exactly one Grant (G-20).
  const challengeId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const [a, b] = await Promise.all([
    applyGrant(env, options, device, device_id, { challengeId, sessionId }),
    applyGrant(env, options, device, device_id, { challengeId, sessionId }),
  ]);
  assert.deepEqual([a.res.status, b.res.status].sort(), [200, 409]);
});

test("entitlement refusals: expired, exhausted, suspended, config hash (G-11/G-12/G-22)", async (t) => {
  for (const [opts, code] of [
    [{ entitlement: "expired" }, "ENTITLEMENT_EXPIRED"],
    [{ trafficLimit: 100, usedBytes: 100 }, "TRAFFIC_EXHAUSTED"],
    [{ entitlement: "suspended" }, "ACCOUNT_DISABLED"],
  ]) {
    const { env, options } = await makeEnv(t, opts);
    const { res, device } = await register(env, options);
    if (res.status !== 200) {
      assert.equal((await res.json()).error.code, code);
      continue;
    }
    const { device_id } = await res.json();
    const denied = await applyGrant(env, options, device, device_id);
    assert.equal(denied.res.status, 403);
    assert.equal((await denied.res.json()).error.code, code);
  }
  const { env, options } = await makeEnv(t);
  const { res, device } = await register(env, options);
  const { device_id } = await res.json();
  const wrongHash = await applyGrant(env, options, device, device_id,
    { configHash: "0".repeat(64) });
  assert.equal(wrongHash.res.status, 400);
  assert.equal((await wrongHash.res.json()).error.code, "CONFIG_HASH_MISMATCH");
});

test("epoch bump is reflected in next Grant; grant-keys publishes rotation + blacklist", async (t) => {
  const { env, options, db } = await makeEnv(t);
  const { res, device } = await register(env, options);
  const { device_id } = await res.json();
  await bumpDesktopGrantAccountEpoch(db, "acct", NOW);
  const { res: grantRes } = await applyGrant(env, options, device, device_id);
  const claims = decodePart((await grantRes.json()).grant.split(".")[1]);
  assert.equal(claims.account_revocation_epoch, 2);
  assert.equal(claims.global_revocation_epoch, 1);
  assert.equal(claims.device_revocation_epoch, 1);
  const keysRes = await handleDesktopGrant(
    new Request("https://worker.test/api/desktop/grant-keys"), env, options);
  assert.equal(keysRes.status, 200);
  const keys = await keysRes.json();
  assert.equal(keys.issuer, "flylink-desktop-grant");
  assert.deepEqual(keys.keys.map((k) => k.key_id),
    ["grant-key-1", "grant-key-old"]);
  assert.deepEqual(keys.blacklisted_key_ids, ["grant-key-bad"]);
  assert.ok(!JSON.stringify(keys).includes('"d"'));
});

test("idempotent replay refuses when rebuilt projection differs (P1)", async (t) => {
  const { env, options } = await makeEnv(t);
  const { res, device } = await register(env, options);
  const { device_id } = await res.json();
  const first = await applyGrant(env, options, device, device_id);
  assert.equal(first.res.status, 200);
  // Credential rotated between issuance and replay: rebuilt
  // projection differs, replay must not return a Grant whose
  // config_hash binds different bytes than the projection.
  env.SUBSCRIPTION_PROXY_CONFIG_JSON = PROXY_CONFIG("rotated-pass");
  const replay = await applyGrant(env, options, device, device_id, {
    challengeId: first.challenge.challengeId,
    sessionId: first.challenge.sessionId, nonce: first.challenge.nonce,
    idempotencyKey: first.idem,
  });
  assert.equal(replay.res.status, 503);
  assert.equal((await replay.res.json()).error.code, "GRANT_CONFIG_UNAVAILABLE");
});

test("idempotent replay after key rotation re-signs with original kid", async (t) => {
  const { env, options } = await makeEnv(t);
  const { res, device } = await register(env, options);
  const { device_id } = await res.json();
  const first = await applyGrant(env, options, device, device_id);
  assert.equal(first.res.status, 200);
  // Rotate: grant-key-2 active (newer not_before), grant-key-1 retired.
  env.DESKTOP_GRANT_SIGNING_KEYS_JSON = JSON.stringify([
    { key_id: "grant-key-1", private_jwk: issuerKey.priv,
      not_before: 0, not_after: 4102444800, status: "retired" },
    { key_id: "grant-key-2", private_jwk: issuerKey2.priv,
      not_before: 1, not_after: 4102444800, status: "active" },
  ]);
  const replay = await applyGrant(env, options, device, device_id, {
    challengeId: first.challenge.challengeId,
    sessionId: first.challenge.sessionId, nonce: first.challenge.nonce,
    idempotencyKey: first.idem,
  });
  assert.equal(replay.res.status, 200);
  const body = await replay.res.json();
  const [h, p] = body.grant.split(".");
  assert.equal(decodePart(h).kid, "grant-key-1");
  assert.equal(decodePart(p).key_id, "grant-key-1");
  const projection = Buffer.from(body.config_projection, "base64url");
  const hash = Buffer.from(await crypto.subtle.digest("SHA-256", projection))
    .toString("hex");
  assert.equal(decodePart(p).config_hash, hash);
});

test("node ownership: entitled third-party ok, unentitled and unknown refused, challenge not burned", async (t) => {
  const { env, options, sqlite } = await makeEnv(t);
  const { res, device } = await register(env, options);
  const { device_id } = await res.json();
  // Entitled third-party node (monthly_basic tier) issues.
  const tp = await applyGrant(env, options, device, device_id, { nodeId: "node-tp" });
  assert.equal(tp.res.status, 200, await tp.res.clone().text());
  const tpBody = await tp.res.json();
  const tpProjection = Buffer.from(tpBody.config_projection, "base64url");
  assert.equal(JSON.parse(tpProjection.toString()).endpoint, "198.51.100.9");
  const tpHash = Buffer.from(await crypto.subtle.digest("SHA-256", tpProjection))
    .toString("hex");
  assert.equal(decodePart(tpBody.grant.split(".")[1]).config_hash, tpHash);
  // Node in a higher tier than the entitlement: refused.
  const challengeId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const nonce = Buffer.alloc(32, 3).toString("base64url");
  const denied = await applyGrant(env, options, device, device_id,
    { nodeId: "node-plus", challengeId, sessionId, nonce });
  assert.equal(denied.res.status, 403);
  assert.equal((await denied.res.json()).error.code, "NODE_NOT_ENTITLED");
  // Unknown node: same refusal, existence not leaked.
  const unknown = await applyGrant(env, options, device, device_id,
    { nodeId: "node-unknown" });
  assert.equal(unknown.res.status, 403);
  assert.equal((await unknown.res.json()).error.code, "NODE_NOT_ENTITLED");
  // Refusal did not burn the Challenge: same challenge, entitled
  // node, fresh idempotency key issues.
  const retry = await applyGrant(env, options, device, device_id,
    { nodeId: "node-1", challengeId, sessionId, nonce });
  assert.equal(retry.res.status, 200, await retry.res.clone().text());
  const auditText = JSON.stringify(sqlite.prepare(
    "SELECT * FROM platform_desktop_grant_audit").all());
  assert.ok(auditText.includes("NODE_NOT_ENTITLED"));
  assert.ok(!auditText.includes("synthetic-tp-pass"));
  assert.ok(!auditText.includes("198.51.100.9"));
});

test("node_id as full node name: Chinese and [3P] names issue; control chars and overlong refused", async (t) => {
  const { env, options, sqlite } = await makeEnv(t);
  const { res, device } = await register(env, options);
  const { device_id } = await res.json();
  // Owned node addressed by its Chinese display name (not its id).
  const cn = await applyGrant(env, options, device, device_id,
    { nodeId: "US-专线优化-vless" });
  assert.equal(cn.res.status, 200, await cn.res.clone().text());
  const cnProjection = Buffer.from(
    (await cn.res.json()).config_projection, "base64url");
  assert.equal(JSON.parse(cnProjection.toString()).endpoint, "203.0.113.8");
  // Engine config proxy name and group reference both use the
  // rendered label, never the internal channel name.
  const cnEngine = JSON.parse(cnProjection.toString()).engineConfig;
  assert.ok(cnEngine.includes("US-专线优化-vless"), cnEngine);
  assert.ok(!cnEngine.includes("channel-vultr"), cnEngine);
  // Third-party node addressed by its bracket/pipe display name.
  const tp = await applyGrant(env, options, device, device_id,
    { nodeId: "🇭🇰 香港 Hong Kong 01" });
  assert.equal(tp.res.status, 200, await tp.res.clone().text());
  const tpProjection = Buffer.from(
    (await tp.res.json()).config_projection, "base64url");
  assert.equal(JSON.parse(tpProjection.toString()).endpoint, "198.51.100.9");
  // Shape-safety refusals: control characters (incl. the newline
  // that would inject fields into the canonical proof payload),
  // overlong, blank and empty node_id are 400 before proof checks.
  for (const nodeId of [
    "node-1\nmode=global", "node-1\r\nx", "node\u0000-1", "node\u007f-1",
    "专".repeat(129), "   ", "",
  ]) {
    const denied = await applyGrant(env, options, device, device_id, { nodeId });
    assert.equal(denied.res.status, 400, JSON.stringify(nodeId));
    assert.equal((await denied.res.json()).error.code, "GRANT_REQUEST_INVALID");
  }
  // A well-shaped but unknown Chinese name is the same
  // NODE_NOT_ENTITLED as any unknown node (no existence leak).
  const unknown = await applyGrant(env, options, device, device_id,
    { nodeId: "不存在的节点" });
  assert.equal(unknown.res.status, 403);
  assert.equal((await unknown.res.json()).error.code, "NODE_NOT_ENTITLED");
  // Raw node names are not persisted: audit/challenge rows carry
  // no node_id column, only the request digest hash.
  const stored = JSON.stringify([
    ...sqlite.prepare("SELECT * FROM platform_desktop_grant_audit").all(),
    ...sqlite.prepare("SELECT * FROM platform_desktop_grant_challenges").all(),
  ]);
  assert.ok(!stored.includes("专线优化"));
  assert.ok(!stored.includes("Hong Kong"));
});

test("third-party domain host: DoH-pinned IP endpoint, TLS identity kept", async (t) => {
  const { env, options } = await makeEnv(t);
  const opts = { ...options,
    resolveHostname: async (host) =>
      host === "hk03.example.net" ? ["93.184.216.34"] : null };
  const { res, device } = await register(env, opts);
  const { device_id } = await res.json();
  const grant = await applyGrant(env, opts, device, device_id,
    { nodeId: "🇸🇬 新加坡 Singapore 01" });
  assert.equal(grant.res.status, 200, await grant.res.clone().text());
  const body = await grant.res.json();
  const projection = Buffer.from(body.config_projection, "base64url");
  const parsed = JSON.parse(projection.toString());
  // Helper requires an IP-literal endpoint; domain is pinned away.
  assert.equal(parsed.endpoint, "93.184.216.34");
  assert.match(parsed.engineConfig, /server: "93\.184\.216\.34"/);
  assert.doesNotMatch(parsed.engineConfig, /server: "hk03\.example\.net"/);
  // TLS/REALITY identity survives as servername.
  assert.match(parsed.engineConfig, /servername: "hk03\.example\.net"/);
  assert.match(parsed.engineConfig, /reality-opts:/);
  // Proxy group references the decorated display name.
  assert.ok(parsed.engineConfig.includes(
    'proxies: ["🇸🇬 新加坡 Singapore 01"]'), parsed.engineConfig);
  assert.match(parsed.engineConfig, /^dns:$/m);
  const hash = Buffer.from(await crypto.subtle.digest("SHA-256", projection))
    .toString("hex");
  assert.equal(decodePart(body.grant.split(".")[1]).config_hash, hash);
});

test("third-party domain host: resolution failure and private answer fail closed", async (t) => {
  const { env, options } = await makeEnv(t);
  const { res, device } = await register(env, options);
  const { device_id } = await res.json();
  // No DNS answer: never issue a domain-endpoint projection.
  const noDns = await applyGrant(env,
    { ...options, resolveHostname: async () => null },
    device, device_id, { nodeId: "tp-sg-nodns" });
  assert.equal(noDns.res.status, 503);
  assert.equal((await noDns.res.json()).error.code, "GRANT_CONFIG_UNAVAILABLE");
  // Private/loopback answers are refused (DNS poisoning guard),
  // even mixed after a private first answer a public one is used.
  const priv = await applyGrant(env,
    { ...options, resolveHostname: async () => ["192.168.1.1", "127.0.0.1"] },
    device, device_id, { nodeId: "tp-sg-private" });
  assert.equal(priv.res.status, 503);
  assert.equal((await priv.res.json()).error.code, "GRANT_CONFIG_UNAVAILABLE");
});

// P1 (#1196 review): owned labels must resolve over the binding's
// tenant node set (cloneProxyConfigForSubscriptionOutput(node_id)
// + material drop/apply + nameOwnServers), not the whole default
// pool. Binding the pool's second node renumbers it to 01 exactly
// as its subscription renders; non-pool bundle nodes are entitled
// with bundle numbering; unbound nodes stay NODE_NOT_ENTITLED; a
// label mapping to different servers across bindings fails closed.
test("owned projection scopes by binding node_id, not default pool", async (t) => {
  const owned = (name, host, over = {}) => ({
    name, id: name, host, port: 443, protocol: "hysteria2",
    type: "hysteria2", password: `synthetic-${name}-pass`,
    sni: `${name}.example.com`, status: "online", lifecycle: "active",
    channelPool: "stable", countryCode: "JP", region: "nrt", ...over,
  });
  const JP_A = owned("jp-a", "203.0.113.11", { strategyPriority: 10 });
  const JP_B = owned("jp-b", "203.0.113.12", { strategyPriority: 20 });
  const BUNDLE_1 = owned("bundle-1", "203.0.113.21", {
    strategyPriority: 10, channelPool: "private",
    subscriptionBundleRef: "bundle-x", countryCode: "SG", region: "sin",
  });
  const BUNDLE_2 = owned("bundle-2", "203.0.113.22", {
    strategyPriority: 20, channelPool: "private",
    subscriptionBundleRef: "bundle-x", countryCode: "SG", region: "sin",
  });
  const POOL = [JP_A, JP_B, BUNDLE_1, BUNDLE_2];
  const JP01 = "🇯🇵 日本 Japan 01";
  const JP02 = "🇯🇵 日本 Japan 02";
  const SG01 = "🇸🇬 新加坡 Singapore 01";
  const SG02 = "🇸🇬 新加坡 Singapore 02";
  const seedTpJapan = (sqlite, protector) => {
    sqlite.prepare("INSERT INTO platform_third_party_nodes VALUES (?,?,?,?,?,?,?,?,?,1)")
      .run("tp-jp", "src-basic", "fp-tp-jp", "Japan 01", "JP", "tokyo",
        "hysteria2", protector.protect(JSON.stringify({
          name: "tp-jp-internal", host: "198.51.100.21", port: 443,
          protocol: "hysteria2", type: "hysteria2",
          password: "synthetic-tp-jp-pass", sni: "tp-jp.example.com",
        })), "2026-12-19T00:00:00.000Z");
  };
  const cases = [
    // Bound to the default pool's second node: its subscription
    // renders jp-b alone as Japan 01, so the label must project
    // jp-b, never jp-a; Japan 02 does not exist for this binding.
    { name: "bound jp-b: Japan 01 is jp-b", boundNodeId: "jp-b",
      requests: [
        { nodeId: JP01, status: 200, endpoint: "203.0.113.12" },
        { nodeId: JP02, status: 403, code: "NODE_NOT_ENTITLED" },
        { nodeId: "jp-a", status: 403, code: "NODE_NOT_ENTITLED" },
      ] },
    // Bound to the pool head: whole default pool, pool numbering
    // (stock behaviour preserved).
    { name: "bound jp-a: default pool numbering", boundNodeId: "jp-a",
      requests: [
        { nodeId: JP01, status: 200, endpoint: "203.0.113.11" },
        { nodeId: JP02, status: 200, endpoint: "203.0.113.12" },
        { nodeId: "bundle-1", status: 403, code: "NODE_NOT_ENTITLED" },
      ] },
    // Bound to a non-pool bundle node: bundle set entitled with
    // bundle numbering; pool labels are not entitled.
    { name: "bound bundle-2: bundle numbering", boundNodeId: "bundle-2",
      requests: [
        { nodeId: SG01, status: 200, endpoint: "203.0.113.21" },
        { nodeId: SG02, status: 200, endpoint: "203.0.113.22" },
        { nodeId: JP01, status: 403, code: "NODE_NOT_ENTITLED" },
      ] },
    // Two bindings whose scopes disagree on Japan 01 (pool head
    // jp-a vs jp-b alone): fail closed, no projection. Japan 02
    // exists in only one scope and still issues jp-b.
    { name: "multi-binding label ambiguity fails closed",
      boundNodeId: "jp-a", extraBoundNodeIds: ["jp-b"],
      requests: [
        { nodeId: JP01, status: 503, code: "GRANT_CONFIG_UNAVAILABLE" },
        { nodeId: JP02, status: 200, endpoint: "203.0.113.12" },
      ] },
    // Two bindings into the same bundle: same label, same server,
    // deduped and issued.
    { name: "multi-binding same bundle dedupes",
      boundNodeId: "bundle-1", extraBoundNodeIds: ["bundle-2"],
      requests: [
        { nodeId: SG01, status: 200, endpoint: "203.0.113.21" },
        { nodeId: SG02, status: 200, endpoint: "203.0.113.22" },
      ] },
    // Per-order server without material drops before numbering
    // (render口径): jp-b renumbers to Japan 01.
    { name: "per-order missing material drops pre-naming",
      boundNodeId: "jp-a",
      servers: [{ ...JP_A, credentialMode: "per-order" }, JP_B],
      requests: [
        { nodeId: JP01, status: 200, endpoint: "203.0.113.12" },
        { nodeId: JP02, status: 403, code: "NODE_NOT_ENTITLED" },
      ] },
    // With material, the per-order server keeps its number.
    { name: "per-order with material keeps numbering",
      boundNodeId: "jp-a",
      servers: [{ ...JP_A, credentialMode: "per-order" }, JP_B],
      setup: (sqlite, protector) => {
        sqlite.prepare("INSERT INTO platform_portal_edge_credentials VALUES ('req1','jp-a','cred-jp-a')").run();
        sqlite.prepare("INSERT INTO subscription_credential_materials VALUES ('cred-jp-a',?)")
          .run(protector.protect(JSON.stringify({
            uuid: "33333333-4444-5555-6666-777777777777",
            password: "synthetic-material-pass",
          })));
      },
      requests: [
        { nodeId: JP01, status: 200, endpoint: "203.0.113.11" },
        { nodeId: JP02, status: 200, endpoint: "203.0.113.12" },
      ] },
    // Third-party decoration offsets from the tenant-scoped owned
    // set: bound jp-b renders Japan 01 owned, so the third-party
    // Japan node decorates to Japan 02 (default-pool existing
    // would push it to 03, empty existing would collide at 01).
    { name: "third-party decorate uses tenant-scoped owned",
      boundNodeId: "jp-b", setup: seedTpJapan,
      requests: [
        { nodeId: JP01, status: 200, endpoint: "203.0.113.12" },
        { nodeId: JP02, status: 200, endpoint: "198.51.100.21" },
      ] },
    // Third-party-only route: no owned composition, decoration
    // existing is [] and the third-party node keeps Japan 01.
    { name: "third-party route decorates with empty existing",
      boundNodeId: "jp-b",
      setup: (sqlite, protector) => {
        seedTpJapan(sqlite, protector);
        sqlite.prepare(`INSERT INTO platform_subscription_distribution_routes
          VALUES ('monthly_basic','third-party','["tp-jp"]','2026-12-19T00:00:00.000Z')`).run();
      },
      requests: [
        { nodeId: JP01, status: 200, endpoint: "198.51.100.21" },
        { nodeId: "jp-b", status: 403, code: "NODE_NOT_ENTITLED" },
      ] },
    // Binding node no longer in the resolved config: owned set is
    // empty like its subscription; nothing owned is entitled.
    { name: "bound node absent from config", boundNodeId: "node-gone",
      requests: [
        { nodeId: JP01, status: 403, code: "NODE_NOT_ENTITLED" },
        { nodeId: "jp-a", status: 403, code: "NODE_NOT_ENTITLED" },
      ] },
  ];
  for (const c of cases) {
    await t.test(c.name, async (t2) => {
      const { env, options, sqlite, protector } = await makeEnv(t2, {
        servers: c.servers ?? POOL,
        boundNodeId: c.boundNodeId,
        extraBoundNodeIds: c.extraBoundNodeIds ?? [],
      });
      c.setup?.(sqlite, protector);
      const { res, device } = await register(env, options);
      assert.equal(res.status, 200, c.name);
      const { device_id } = await res.json();
      for (const r of c.requests) {
        const grant = await applyGrant(env, options, device, device_id,
          { nodeId: r.nodeId });
        const body = await grant.res.json();
        assert.equal(grant.res.status, r.status,
          `${c.name} ${r.nodeId}: ${JSON.stringify(body)}`);
        if (r.status === 200) {
          const projection = JSON.parse(Buffer.from(
            body.config_projection, "base64url").toString());
          assert.equal(projection.endpoint, r.endpoint,
            `${c.name} ${r.nodeId}`);
          assert.ok(projection.engineConfig.includes(
            `proxies: [${JSON.stringify(r.nodeId)}]`),
            `${c.name} ${r.nodeId} label in engine config`);
        } else {
          assert.equal(body.error.code, r.code, `${c.name} ${r.nodeId}`);
        }
      }
    });
  }
});
