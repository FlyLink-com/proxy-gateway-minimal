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
import { DatabaseSync } from "node:sqlite";
import {
  configIntentHash, grantProofPayload, handleDesktopGrant,
  registrationProofPayload, bumpDesktopGrantAccountEpoch,
} from "../src/desktop-grant-routes.mjs";

globalThis.crypto ??= webcrypto;
const NOW = Date.parse("2026-12-19T12:00:00Z");
const PROJECTION = JSON.stringify({
  version: 1, endpoint: "203.0.113.7", dns: ["1.1.1.1"],
  tun: { name: "FlyLinkTun", mode: "engine", address4: "172.19.0.1/30", mtu: 1400 },
  killSwitch: false, allowLan: true,
  engineConfig: "tun:\n  enable: true\n  device: FlyLinkTun\n  auto-route: false\n",
});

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
  entitlement = "active", trafficLimit = 0, usedBytes = 0 } = {}) {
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
  `);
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
  };
  const options = {
    nowMs: NOW,
    authenticator: async () => ({ account: { id: "acct", status: "active" } }),
    projectionBuilder: async () => PROJECTION,
  };
  return { env, options, sqlite, db };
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
  assert.equal(projection.toString(), PROJECTION);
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
    nodeId: "node-2", idempotencyKey: first.idem,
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
  let builds = 0;
  options.projectionBuilder = async () => {
    builds++;
    // Non-deterministic builder: second build differs (rotated
    // credential / time field). Replay must not return a Grant
    // whose config_hash binds different bytes than the projection.
    return PROJECTION.replace("203.0.113.7", `203.0.113.${builds}`);
  };
  const { res, device } = await register(env, options);
  const { device_id } = await res.json();
  const first = await applyGrant(env, options, device, device_id);
  assert.equal(first.res.status, 200);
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
