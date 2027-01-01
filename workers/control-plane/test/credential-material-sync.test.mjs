import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const idHash = (key) =>
  createHash("sha256").update(String(key), "utf8").digest("hex");
import {
  syncHysteria, syncTuic, syncXray,
} from "../../../agent/credential-material-sync.mjs";

test("sync hysteria updates matched, removes orphan, keeps other keys", () => {
  const text = [
    "listen: :10443",
    "auth:",
    "  type: userpass",
    "  userpass:",
    "    cred1: old-pass",
    "    stale1: stale-pass",
    "trafficStats:",
    "  listen: 127.0.0.1:9999",
    "",
  ].join("\n");
  const byRef = new Map([["cred1", { password: "new-pass" }]]);
  const out = syncHysteria(text, byRef);
  assert.equal(out.changed, 1);
  assert.equal(out.removed, 1);
  assert.match(out.text, /cred1: new-pass/);
  assert.ok(!out.text.includes("stale1"));
  assert.match(out.text, /listen: :10443/);
  assert.match(out.text, /listen: 127\.0\.0\.1:9999/);
});

test("sync refuses orphan removal on empty or majority-orphan material", () => {
  const entries = Array.from({ length: 12 }, (_, i) =>
    `    cred${i}: pass${i}`).join("\n");
  const text = `auth:\n  userpass:\n${entries}\n`;
  const empty = syncHysteria(text, new Map());
  assert.equal(empty.removed, 0);
  assert.equal(empty.text, text);
  const minority = syncHysteria(text,
    new Map([["cred0", { password: "pass0" }]]));
  assert.equal(minority.removed, 0);
  assert.equal(minority.text, text);
});

test("sync tuic updates password by uuid and removes orphan uuid", () => {
  const keep = "11111111-2222-4333-8444-555555555555";
  const stale = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const text = [
    "listeners:",
    "  - name: tuic-in",
    "    type: tuic",
    "    users:",
    `      ${keep}: old-pass`,
    `      "${stale}": stale-pass`,
    "    certificate: /etc/mihomo/cert.pem",
    "",
  ].join("\n");
  const out = syncTuic(text, new Map([[keep, { password: "new-pass" }]]));
  assert.equal(out.changed, 1);
  assert.equal(out.removed, 1);
  assert.match(out.text, new RegExp(`${keep}: new-pass`));
  assert.ok(!out.text.includes(stale));
  assert.match(out.text, /certificate:/);
});

test("sync xray updates uuid by ref and removes orphan client", () => {
  const text = JSON.stringify({ inbounds: [{ settings: { clients: [
    { id: "old-uuid", email: "cred1" },
    { id: "stale-uuid", email: "stale1" },
  ] } }] });
  const out = syncXray(text,
    new Map([["cred1", { uuid: "new-uuid" }]]));
  assert.equal(out.changed, 1);
  assert.equal(out.removed, 1);
  const clients = JSON.parse(out.text).inbounds[0].settings.clients;
  assert.deepEqual(clients, [{ id: "new-uuid", email: "cred1" }]);
});

test("sync adds new users (P1-2) across hysteria/tuic/xray", () => {
  const hy = syncHysteria(
    "auth:\n  userpass:\n    cred1: pass1\ntrafficStats:\n  listen: 127.0.0.1:9999\n",
    new Map([["cred1", { password: "pass1" }], ["cred-new", { password: "pass-new" }]]));
  assert.equal(hy.added, 1);
  assert.match(hy.text, /    cred-new: pass-new\ntrafficStats:/);
  const keep = "11111111-2222-4333-8444-555555555555";
  const fresh = "22222222-3333-4444-8555-666666666666";
  const tu = syncTuic(
    `listeners:\n  - name: tuic-in\n    users:\n      ${keep}: pass1\n    certificate: /etc/mihomo/cert.pem\n`,
    new Map([[keep, { password: "pass1" }], [fresh, { password: "pass-new" }]]));
  assert.equal(tu.added, 1);
  assert.match(tu.text, new RegExp(`      ${fresh}: pass-new\n    certificate:`));
  const xr = syncXray(
    JSON.stringify({ inbounds: [{ settings: { clients: [
      { id: "uuid-1", email: "cred1", flow: "xtls-rprx-vision" },
    ] } }] }),
    new Map([["cred1", { uuid: "uuid-1" }], ["cred-new", { uuid: "uuid-new" }]]));
  assert.equal(xr.added, 1);
  assert.deepEqual(JSON.parse(xr.text).inbounds[0].settings.clients[1],
    { id: "uuid-new", email: "cred-new", flow: "xtls-rprx-vision" });
});

test("sync additions refused under majority-orphan guard", () => {
  const entries = Array.from({ length: 12 }, (_, i) =>
    `    cred${i}: pass${i}`).join("\n");
  const text = `auth:\n  userpass:\n${entries}\n`;
  const out = syncHysteria(text, new Map([
    ["cred0", { password: "pass0" }],
    ["cred-new", { password: "pass-new" }],
  ]));
  assert.equal(out.added, 0);
  assert.equal(out.removed, 0);
  assert.ok(!out.text.includes("cred-new"));
});

// P1-2: TUIC metering resolves uuid -> credentialRef from the
// protected material store; sync must merge current TUIC materials
// into it (including backfilling already-added runtime users).
import { mergeTuicMaterialRecords } from "../../../agent/credential-material-sync.mjs";

function meteringMap(store, channelRef) {
  // Mirrors mihomoMaterialCredentialMap in scripts/lib/traffic-collector-runtime.mjs.
  const map = {};
  for (const record of store.records) {
    if (record.credentialRef.endsWith(`_${channelRef}`)) {
      map[record.material.uuid] = record.credentialRef;
    }
  }
  return map;
}

test("tuic material merge adds mapping and metering resolves it", () => {
  const uuid = "33333333-4444-4555-8666-777777777777";
  const store = { version: 1, records: [
    { credentialRef: "edgecred_old_channel-vultr-a-tuic",
      materialDigest: "sha256:old",
      material: { uuid: "11111111-2222-4333-8444-555555555555", password: "p0" } },
    { credentialRef: "edgecred_old_channel-sgp-a-tuic",
      materialDigest: "sha256:sgp",
      material: { uuid: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", password: "p1" } },
  ], pending: [{ rotationRef: "rot1" }] };
  const out = mergeTuicMaterialRecords(store, [
    { ref: "edgecred_new_channel-vultr-a-tuic", uuid, password: "p-new" },
  ]);
  assert.equal(out.added, 1);
  assert.equal(out.updated, 0);
  assert.equal(out.next.records.length, 3);
  assert.deepEqual(out.next.pending, [{ rotationRef: "rot1" }]);
  const map = meteringMap(out.next, "channel-vultr-a-tuic");
  assert.equal(map[uuid], "edgecred_new_channel-vultr-a-tuic");
  // Idempotent replay (store owner rewrite + next sync re-add path).
  const replay = mergeTuicMaterialRecords(out.next, [
    { ref: "edgecred_new_channel-vultr-a-tuic", uuid, password: "p-new" },
  ]);
  assert.equal(replay.added, 0);
  assert.equal(replay.updated, 0);
});

test("tuic material merge updates rotated material, never deletes", () => {
  const store = { version: 1, records: [
    { credentialRef: "edgecred_a_channel-vultr-a-tuic",
      materialDigest: "sha256:stale",
      material: { uuid: "11111111-2222-4333-8444-555555555555", password: "old" } },
    { credentialRef: "edgecred_gone_channel-vultr-a-tuic",
      materialDigest: "sha256:gone",
      material: { uuid: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", password: "x" } },
  ], pending: [] };
  const out = mergeTuicMaterialRecords(store, [
    { ref: "edgecred_a_channel-vultr-a-tuic",
      uuid: "22222222-3333-4444-8555-666666666666", password: "new" },
  ]);
  assert.equal(out.added, 0);
  assert.equal(out.updated, 1);
  assert.equal(out.next.records.length, 2);
  const map = meteringMap(out.next, "channel-vultr-a-tuic");
  assert.equal(map["22222222-3333-4444-8555-666666666666"],
    "edgecred_a_channel-vultr-a-tuic");
  assert.equal(map["11111111-2222-4333-8444-555555555555"], undefined);
});

// Entitlement filtering shrinks materials to a minority of runtime
// entries; the Worker's completeness proof lifts the majority
// refusal only when every orphan pending deletion is identity-
// covered by the excluded set (hashes of excluded credentialRefs /
// uuids). Counts alone never lift it. An empty set is refused
// unless the proof authorizes it (see authoritative empty-set
// tests below).
test("complete-set proof lifts majority guard for removal and addition", () => {
  const entries = Array.from({ length: 12 }, (_, i) =>
    `    cred${i}: pass${i}`).join("\n");
  const text = `auth:\n  userpass:\n${entries}\n`;
  const materials = new Map([
    ["cred0", { password: "pass0" }],
    ["cred-new", { password: "pass-new" }],
  ]);
  const excludedRefHashes = Array.from({ length: 11 }, (_, i) =>
    idHash(`cred${i + 1}`));
  const out = syncHysteria(text, materials,
    { total: 13, eligible: 2, excludedRefHashes, excludedUuidHashes: [] });
  assert.equal(out.removed, 11);
  assert.equal(out.added, 1);
  assert.match(out.text, /cred-new: pass-new/);
  assert.ok(!out.text.includes("cred1:"));
});

test("counts-only proof and uncovered orphan keep majority guard", () => {
  const entries = Array.from({ length: 12 }, (_, i) =>
    `    cred${i}: pass${i}`).join("\n");
  const text = `auth:\n  userpass:\n${entries}\n`;
  const materials = new Map([
    ["cred0", { password: "pass0" }],
    ["cred-new", { password: "pass-new" }],
  ]);
  // Counts arithmetically match but no identity set: no lift.
  const countsOnly = syncHysteria(text, materials, { total: 13, eligible: 2 });
  assert.equal(countsOnly.removed, 0);
  assert.equal(countsOnly.added, 0);
  assert.equal(countsOnly.text, text);
  // One orphan (cred11) is unknown to the Worker -- not in the
  // excluded set -- so the whole majority deletion stays refused
  // even though total still covers the entry count.
  const partial = syncHysteria(text, materials, {
    total: 13, eligible: 2,
    excludedRefHashes: Array.from({ length: 10 }, (_, i) =>
      idHash(`cred${i + 1}`)),
    excludedUuidHashes: [],
  });
  assert.equal(partial.removed, 0);
  assert.equal(partial.added, 0);
  assert.equal(partial.text, text);
});

test("tuic proof covers orphans by uuid hash, not by ref hash", () => {
  const keep = "11111111-2222-4333-8444-555555555555";
  const orphans = Array.from({ length: 11 }, (_, i) =>
    `aaaaaaaa-bbbb-4ccc-8ddd-${String(i).padStart(12, "0")}`);
  const text = [
    "listeners:", "  - name: tuic-in", "    users:",
    `      ${keep}: pass0`,
    ...orphans.map((u) => `      ${u}: stale`),
    "    certificate: /etc/mihomo/cert.pem", "",
  ].join("\n");
  const materials = new Map([[keep, { password: "pass0" }]]);
  const byRef = syncTuic(text, materials, {
    total: 12, eligible: 1,
    excludedRefHashes: orphans.map(idHash), excludedUuidHashes: [],
  });
  assert.equal(byRef.removed, 0);
  assert.equal(byRef.text, text);
  const byUuid = syncTuic(text, materials, {
    total: 12, eligible: 1,
    excludedRefHashes: [], excludedUuidHashes: orphans.map(idHash),
  });
  assert.equal(byUuid.removed, 11);
  assert.ok(!byUuid.text.includes(orphans[0]));
  assert.match(byUuid.text, new RegExp(`${keep}: pass0`));
});

test("xray full replacement keeps flow template captured before deletion", () => {
  // Every existing client is an orphan; additions must still carry
  // flow xtls-rprx-vision from the pre-deletion template.
  const clients = Array.from({ length: 12 }, (_, i) => ({
    id: `old-uuid-${i}`, email: `cred${i}`, flow: "xtls-rprx-vision",
  }));
  const text = JSON.stringify({ inbounds: [{ settings: { clients } }] });
  const materials = new Map([["cred-new", { uuid: "uuid-new" }]]);
  const out = syncXray(text, materials, {
    total: 13, eligible: 1,
    excludedRefHashes: clients.map((c) => idHash(c.email)),
    excludedUuidHashes: [],
  });
  assert.equal(out.removed, 12);
  assert.equal(out.added, 1);
  assert.deepEqual(JSON.parse(out.text).inbounds[0].settings.clients,
    [{ flow: "xtls-rprx-vision", id: "uuid-new", email: "cred-new" }]);
  // Fresh config with no client to template from builds the
  // complete vless-reality client explicitly.
  const fresh = syncXray(
    JSON.stringify({ inbounds: [{ settings: { clients: [] } }] }),
    materials);
  assert.equal(fresh.added, 1);
  assert.deepEqual(JSON.parse(fresh.text).inbounds[0].settings.clients,
    [{ flow: "xtls-rprx-vision", id: "uuid-new", email: "cred-new" }]);
});

test("complete-set proof mismatch keeps majority guard", () => {
  const entries = Array.from({ length: 12 }, (_, i) =>
    `    cred${i}: pass${i}`).join("\n");
  const text = `auth:\n  userpass:\n${entries}\n`;
  const materials = new Map([
    ["cred0", { password: "pass0" }],
    ["cred-new", { password: "pass-new" }],
  ]);
  const covered = Array.from({ length: 11 }, (_, i) => idHash(`cred${i + 1}`));
  for (const proof of [
    { total: 13, eligible: 3, excludedRefHashes: covered },
    { total: 5, eligible: 2, excludedRefHashes: covered },
    { total: 0, eligible: 0 },
    null,
    undefined,
  ]) {
    const out = syncHysteria(text, materials, proof);
    assert.equal(out.removed, 0);
    assert.equal(out.added, 0);
    assert.equal(out.text, text);
  }
  const empty = syncHysteria(text, new Map(), { total: 12, eligible: 0 });
  assert.equal(empty.removed, 0);
  assert.equal(empty.text, text);
});

// Authoritative empty set (PR #1164 review P1): when the last
// eligible credential leaves the material set (quota exhausted),
// materialCount is 0 and every runtime entry is an orphan. Removal
// applies only when the proof says eligible === 0 and EVERY orphan
// identity is covered by the excluded set -- at small entry counts
// (below the majority guard) and large ones alike. No proof, an
// incomplete proof, or one uncovered orphan keeps the refusal, and
// empty material never adds.
const emptySetCases = [
  {
    name: "hysteria",
    sync: syncHysteria,
    hashField: "excludedRefHashes",
    keys: (n) => Array.from({ length: n }, (_, i) => `cred${i}`),
    text: (keys) => "auth:\n  userpass:\n"
      + keys.map((k) => `    ${k}: pass`).join("\n")
      + "\ntrafficStats:\n  listen: 127.0.0.1:9999\n",
    emptied: (out, keys) => {
      assert.ok(!keys.some((k) => out.text.includes(`${k}:`)));
      assert.match(out.text, /userpass:/);
      assert.match(out.text, /listen: 127\.0\.0\.1:9999/);
    },
  },
  {
    name: "tuic",
    sync: syncTuic,
    hashField: "excludedUuidHashes",
    keys: (n) => Array.from({ length: n }, (_, i) =>
      `aaaaaaaa-bbbb-4ccc-8ddd-${String(i).padStart(12, "0")}`),
    text: (keys) => "listeners:\n  - name: tuic-in\n    users:\n"
      + keys.map((k) => `      ${k}: pass`).join("\n")
      + "\n    certificate: /etc/mihomo/cert.pem\n",
    emptied: (out, keys) => {
      assert.ok(!keys.some((k) => out.text.includes(k)));
      assert.match(out.text, /certificate:/);
    },
  },
  {
    name: "xray",
    sync: syncXray,
    hashField: "excludedRefHashes",
    keys: (n) => Array.from({ length: n }, (_, i) => `cred${i}`),
    text: (keys) => JSON.stringify({ inbounds: [{ settings: {
      clients: keys.map((k, i) => ({
        id: `uuid-${i}`, email: k, flow: "xtls-rprx-vision" })),
    } }] }),
    emptied: (out) => {
      assert.deepEqual(
        JSON.parse(out.text).inbounds[0].settings.clients, []);
    },
  },
];

for (const { name, sync, hashField, keys, text, emptied } of emptySetCases) {
  for (const count of [1, 3, 12]) {
    test(`authoritative empty set removes all orphans: ${name} x${count}`, () => {
      const orphanKeys = keys(count);
      const proof = {
        total: count, eligible: 0,
        excludedRefHashes: [], excludedUuidHashes: [],
        [hashField]: orphanKeys.map(idHash),
      };
      const out = sync(text(orphanKeys), new Map(), proof);
      assert.equal(out.removed, count);
      assert.equal(out.orphans, count);
      assert.equal(out.added, 0);
      emptied(out, orphanKeys);
    });

    test(`empty set refused without full proof: ${name} x${count}`, () => {
      const orphanKeys = keys(count);
      const covered = orphanKeys.map(idHash);
      const input = text(orphanKeys);
      for (const proof of [
        undefined,
        null,
        // Counts only, no identity set (older Worker).
        { total: count, eligible: 0 },
        // One orphan not covered by the excluded set.
        { total: count, eligible: 0,
          excludedRefHashes: [], excludedUuidHashes: [],
          [hashField]: covered.slice(1) },
        // Proof claims an eligible credential the empty set lacks.
        { total: count, eligible: 1,
          excludedRefHashes: [], excludedUuidHashes: [],
          [hashField]: covered },
        // Total does not cover the runtime entry count.
        { total: count - 1, eligible: 0,
          excludedRefHashes: [], excludedUuidHashes: [],
          [hashField]: covered },
        // Coverage in the wrong identity field does not count.
        { total: count, eligible: 0,
          excludedRefHashes: hashField === "excludedRefHashes" ? [] : covered,
          excludedUuidHashes: hashField === "excludedUuidHashes" ? [] : covered },
      ]) {
        const out = sync(input, new Map(), proof);
        assert.equal(out.removed, 0);
        assert.equal(out.added, 0);
        assert.equal(out.text, input);
      }
    });
  }
}

// ---- VLESS hotload port (credential-material-sync) ----------------
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync }
  from "node:fs";
import http2 from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyXrayCredentialHotload, encodeXrayAlterInboundRequest,
  planXrayCredentialHotload, runCredentialSync,
} from "../../../agent/credential-material-sync.mjs";

const HOT_UUID = {
  a: "11111111-1111-4111-8111-111111111111",
  a2: "33333333-3333-4333-8333-333333333333",
  b: "22222222-2222-4222-8222-222222222222",
};

function xrayConfigText(clients, overrides = {}) {
  return JSON.stringify({
    api: { tag: "api", services: ["HandlerService", "LoggerService", "StatsService"] },
    inbounds: [
      { tag: "api", listen: "127.0.0.1", port: 10085, protocol: "dokodemo-door",
        settings: { address: "127.0.0.1" } },
      { tag: "jp-vless", listen: "0.0.0.0", port: 8443, protocol: "vless",
        settings: { clients, decryption: "none" },
        streamSettings: { network: "tcp", security: "reality" } },
    ],
    routing: { rules: [
      { type: "field", inboundTag: ["api"], outboundTag: "api" },
    ] },
    ...overrides,
  }, null, 2);
}

test("hotload planner: add/remove/rotate diff, tag+server from config", () => {
  const current = xrayConfigText([
    { id: HOT_UUID.a, email: "cred1", flow: "xtls-rprx-vision" },
    { id: HOT_UUID.b, email: "stale1", flow: "xtls-rprx-vision" },
  ]);
  const desired = xrayConfigText([
    { id: HOT_UUID.a2, email: "cred1", flow: "xtls-rprx-vision" },
    { id: HOT_UUID.b, email: "cred2", flow: "xtls-rprx-vision" },
  ]);
  const plan = planXrayCredentialHotload(current, desired);
  assert.equal(plan.eligible, true);
  assert.equal(plan.server, "127.0.0.1:10085");
  assert.equal(plan.tag, "jp-vless");
  assert.deepEqual(plan.operations.map((op) => `${op.kind}:${op.email}`),
    ["remove:cred1", "remove:stale1", "add:cred1", "add:cred2"]);
});

test("hotload planner refuses structure/api/shape doubts", () => {
  const clients = [{ id: HOT_UUID.a, email: "cred1", flow: "xtls-rprx-vision" }];
  const current = xrayConfigText(clients);
  // Structure change (port) keeps server for the restart snapshot.
  const moved = JSON.parse(xrayConfigText(clients));
  moved.inbounds[1].port = 9443;
  const structure = planXrayCredentialHotload(current, JSON.stringify(moved));
  assert.equal(structure.eligible, false);
  assert.equal(structure.reason, "structure_changed");
  assert.equal(structure.server, "127.0.0.1:10085");
  // No HandlerService in the running config.
  const noApi = JSON.parse(current);
  delete noApi.api;
  assert.equal(planXrayCredentialHotload(JSON.stringify(noApi), current).reason,
    "handler_service_absent");
  // Non-loopback API inbound.
  const exposed = JSON.parse(current);
  exposed.inbounds[0].listen = "0.0.0.0";
  assert.equal(planXrayCredentialHotload(JSON.stringify(exposed), current).reason,
    "api_inbound_not_loopback");
  // Unknown client field.
  const leveled = xrayConfigText([{ ...clients[0], level: 1 }]);
  assert.equal(planXrayCredentialHotload(leveled, current).reason, "client_shape");
  // Untagged vless inbound.
  const untagged = JSON.parse(current);
  delete untagged.inbounds[1].tag;
  assert.equal(planXrayCredentialHotload(
    JSON.stringify(untagged), JSON.stringify(untagged)).reason, "inbound_tag");
});

test("embedded AlterInbound encoding matches shared-client golden bytes", () => {
  assert.equal(encodeXrayAlterInboundRequest({
    tag: "in",
    operation: { kind: "add", email: "a@b", uuid: "u1", flow: "xtls-rprx-vision" },
  }).toString("hex"),
  "0a02696e12690a2a787261792e6170702e70726f78796d616e2e636f6d6d616e642e416464557365724f7065726174696f6e123b0a3912036140621a320a18787261792e70726f78792e766c6573732e4163636f756e7412160a027531121078746c732d727072782d766973696f6e");
  assert.equal(encodeXrayAlterInboundRequest({
    tag: "in", operation: { kind: "remove", email: "a@b" },
  }).toString("hex"),
  "0a02696e12360a2d787261792e6170702e70726f78796d616e2e636f6d6d616e642e52656d6f7665557365724f7065726174696f6e12050a03614062");
});

test("embedded gRPC client round-trips and rejects bare HTTP 200", async () => {
  const seen = [];
  const server = http2.createServer();
  server.on("stream", (stream, headers) => {
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("end", () => {
      seen.push(headers[":path"]);
      stream.respond({ ":status": 200, "content-type": "application/grpc" },
        { waitForTrailers: true });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const result = await applyXrayCredentialHotload({
      server: `127.0.0.1:${server.address().port}`, tag: "jp-vless",
      operations: [{ kind: "remove", email: "cred1" }],
    });
    assert.deepEqual(result, { ok: true, applied: 1 });
    assert.deepEqual(seen,
      ["/xray.app.proxyman.command.HandlerService/AlterInbound"]);
  } finally { server.close(); }
  const bare = http2.createServer();
  bare.on("stream", (stream) => {
    stream.respond({ ":status": 200, "content-type": "text/plain" });
    stream.end("ok");
  });
  await new Promise((resolve) => bare.listen(0, "127.0.0.1", resolve));
  try {
    await assert.rejects(applyXrayCredentialHotload({
      server: `127.0.0.1:${bare.address().port}`, tag: "jp-vless",
      operations: [{ kind: "remove", email: "cred1" }],
    }), /grpc=/);
    await assert.rejects(applyXrayCredentialHotload({
      server: "10.0.0.1:10085", tag: "jp-vless",
      operations: [{ kind: "remove", email: "cred1" }],
    }), /loopback/);
  } finally { bare.close(); }
});

const HOT_KEY = Buffer.alloc(32, 7);
function protectMaterial(material) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", HOT_KEY, iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(material), "utf8"), cipher.final(),
  ]);
  return ["v2", "aes-256-gcm", iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url")].join(":");
}

function hotloadHarness({ startedAt, markerFor = null, hotload, envExtra = {} }) {
  const dir = mkdtempSync(join(tmpdir(), "credential-sync-hotload-"));
  const hy2Path = join(dir, "hysteria.yaml");
  const tuicPath = join(dir, "mihomo.yaml");
  const xrayPath = join(dir, "xray.json");
  writeFileSync(hy2Path, "auth:\n  type: userpass\n  userpass:\n");
  writeFileSync(tuicPath, "listeners:\n  - name: tuic-in\n    users:\n");
  const current = xrayConfigText([
    { id: HOT_UUID.a, email: "cred1", flow: "xtls-rprx-vision" },
  ]);
  writeFileSync(xrayPath, current);
  if (markerFor) {
    writeFileSync(`${xrayPath}.hotload-state.json`, JSON.stringify({
      configDigest: createHash("sha256").update(current).digest("hex"),
      processRef: `4321:${startedAt}`,
      appliedAt: "2027-01-01T00:00:00.000Z", operations: 1,
    }));
  }
  const calls = [];
  const env = {
    PLATFORM_METERING_WORKER_ORIGIN: "https://relay.example.com/api/write",
    PLATFORM_METERING_WORKER_WRITE_TOKEN: "synthetic-token",
    PLATFORM_METERING_WORKER_INGRESS_KEY: "synthetic-ingress",
    THIRD_PARTY_SUBSCRIPTION_SECRET_KEY: HOT_KEY.toString("hex"),
    CREDENTIAL_SYNC_HYSTERIA_CONFIG: hy2Path,
    CREDENTIAL_SYNC_MIHOMO_CONFIG: tuicPath,
    CREDENTIAL_SYNC_XRAY_CONFIG: xrayPath,
    ...envExtra,
  };
  const materials = [
    { ref: "cred1", channel: "channel-vultr-a-vless-reality-tcp",
      protected: protectMaterial({ uuid: HOT_UUID.a2, password: "p1" }) },
    { ref: "cred2", channel: "channel-vultr-a-vless-reality-tcp",
      protected: protectMaterial({ uuid: HOT_UUID.b, password: "p2" }) },
  ];
  const run = () => runCredentialSync({
    env,
    fetchFn: async () => ({
      ok: true,
      json: async () => ({ items: materials, completeness: {}, retro: null }),
    }),
    deps: {
      applyXrayCredentialHotload: hotload,
      execFileSync: (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd === "systemctl" && args[0] === "show") {
          return `ActiveState=active\nMainPID=4321\nExecMainStartTimestamp=${startedAt}\n`;
        }
        if (cmd === "systemctl" && args[0] === "is-active") return "active\n";
        if (args[1] === "statsquery") return "user>>>cred1>>>traffic>>>downlink: 123\n";
        return "";
      },
    },
  });
  return { dir, xrayPath, calls, run };
}

const FUTURE_START = "Wed 2099-01-01 00:00:00.000000 UTC";
const PAST_START = "Wed 2020-01-01 00:00:00.000000 UTC";

test("sync hotloads rotate+add without restart when process proof holds", async () => {
  const hot = [];
  const h = hotloadHarness({
    startedAt: FUTURE_START,
    hotload: async ({ server, tag, operations }) => {
      hot.push({ server, tag, operations });
      return { ok: true, applied: operations.length };
    },
  });
  try {
    const result = await h.run();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.xrayHotload, {
      appliedOperations: 3, added: 2, removed: 1, fallbackRestart: false,
    });
    assert.equal(hot[0].server, "127.0.0.1:10085");
    assert.equal(hot[0].tag, "jp-vless");
    assert.equal(h.calls.some(
      ([c, a]) => c === "systemctl" && a === "restart"), false);
    const clients = JSON.parse(readFileSync(h.xrayPath, "utf8"))
      .inbounds[1].settings.clients;
    assert.deepEqual(clients.map((c) => c.email), ["cred1", "cred2"]);
    assert.equal(clients[0].id, HOT_UUID.a2);
    // Marker binds the persisted config to the running process and
    // carries no credential material.
    const marker = readFileSync(`${h.xrayPath}.hotload-state.json`, "utf8");
    assert.ok(!marker.includes(HOT_UUID.a2));
    assert.match(marker, /4321:/);
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("sync hotloads on marker proof even when config is newer than process", async () => {
  const h = hotloadHarness({
    startedAt: PAST_START, markerFor: true,
    hotload: async ({ operations }) => ({ ok: true, applied: operations.length }),
  });
  try {
    const result = await h.run();
    assert.equal(result.xrayHotload.fallbackRestart, false);
    assert.equal(h.calls.some(
      ([c, a]) => c === "systemctl" && a === "restart"), false);
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("sync falls back to restart+snapshot without proof, on failure, when disabled", async () => {
  const cases = [
    { name: "no proof", startedAt: PAST_START,
      hotload: async () => { throw new Error("must not be called"); },
      reason: "no_running_proof" },
    { name: "rpc failure", startedAt: FUTURE_START,
      hotload: async () => { const e = new Error("boom"); e.applied = 1; throw e; },
      reason: undefined },
    { name: "disabled", startedAt: FUTURE_START,
      hotload: async () => { throw new Error("must not be called"); },
      envExtra: { EDGE_XRAY_HOTLOAD_ENABLED: "0" }, reason: "disabled" },
  ];
  for (const c of cases) {
    const h = hotloadHarness(c);
    try {
      const result = await h.run();
      assert.equal(result.ok, true, `${c.name}: ${JSON.stringify(result)}`);
      assert.equal(result.xrayHotload.fallbackRestart, true, c.name);
      assert.equal(result.xrayHotload.reason, c.reason, c.name);
      assert.equal(result.xrayHotload.statsSnapshotOk, true, c.name);
      const order = h.calls.map((call) => call.join(" "));
      assert.ok(order.findIndex((line) => line.includes("statsquery"))
        < order.findIndex((line) => line.includes("restart")), c.name);
      assert.ok(readdirSync(h.dir)
        .some((name) => name.includes(".pre-restart-stats.")), c.name);
      // Desired config persisted before the restart either way.
      const clients = JSON.parse(readFileSync(h.xrayPath, "utf8"))
        .inbounds[1].settings.clients;
      assert.deepEqual(clients.map((x) => x.email), ["cred1", "cred2"], c.name);
    } finally { rmSync(h.dir, { recursive: true, force: true }); }
  }
});

test("planner: StatsService-only keeps snapshot server; api shape enforced", () => {
  const clients = [{ id: HOT_UUID.a, email: "cred1", flow: "xtls-rprx-vision" }];
  const statsOnly = JSON.parse(xrayConfigText(clients));
  statsOnly.api.services = ["StatsService"];
  const plan = planXrayCredentialHotload(
    JSON.stringify(statsOnly), JSON.stringify(statsOnly));
  assert.equal(plan.eligible, false);
  assert.equal(plan.reason, "handler_service_absent");
  assert.equal(plan.server, "127.0.0.1:10085");
  const external = JSON.parse(xrayConfigText(clients));
  external.inbounds[0].settings.address = "203.0.113.10";
  assert.equal(planXrayCredentialHotload(
    JSON.stringify(external), JSON.stringify(external)).reason,
    "api_inbound_shape");
  const unrouted = JSON.parse(xrayConfigText(clients));
  delete unrouted.routing;
  assert.equal(planXrayCredentialHotload(
    JSON.stringify(unrouted), JSON.stringify(unrouted)).reason,
    "api_inbound_shape");
  const spaced = xrayConfigText([{ ...clients[0], email: " cred1 " }]);
  assert.equal(planXrayCredentialHotload(spaced, xrayConfigText(clients)).reason,
    "client_shape");
});

test("sync: hotload success but is-active exit 3 falls back to restart", async () => {
  const h = hotloadHarness({
    startedAt: FUTURE_START,
    hotload: async ({ operations }) => ({ ok: true, applied: operations.length }),
  });
  // Re-run with an exec stub whose first is-active throws (exit 3).
  try {
    let isActiveCalls = 0;
    const dir = h.dir;
    const result = await runCredentialSync({
      env: {
        PLATFORM_METERING_WORKER_ORIGIN: "https://relay.example.com/api/write",
        PLATFORM_METERING_WORKER_WRITE_TOKEN: "synthetic-token",
        PLATFORM_METERING_WORKER_INGRESS_KEY: "synthetic-ingress",
        THIRD_PARTY_SUBSCRIPTION_SECRET_KEY: HOT_KEY.toString("hex"),
        CREDENTIAL_SYNC_HYSTERIA_CONFIG: join(dir, "hysteria.yaml"),
        CREDENTIAL_SYNC_MIHOMO_CONFIG: join(dir, "mihomo.yaml"),
        CREDENTIAL_SYNC_XRAY_CONFIG: h.xrayPath,
      },
      fetchFn: async () => ({
        ok: true,
        json: async () => ({
          items: [
            { ref: "cred1", channel: "channel-vultr-a-vless-reality-tcp",
              protected: protectMaterial({ uuid: HOT_UUID.a2, password: "p1" }) },
          ],
          completeness: {}, retro: null,
        }),
      }),
      deps: {
        applyXrayCredentialHotload: async ({ operations }) =>
          ({ ok: true, applied: operations.length }),
        execFileSync: (cmd, args) => {
          h.calls.push([cmd, ...args]);
          if (cmd === "systemctl" && args[0] === "show") {
            return `ActiveState=active\nMainPID=4321\nExecMainStartTimestamp=${FUTURE_START}\n`;
          }
          if (cmd === "systemctl" && args[0] === "is-active") {
            isActiveCalls += 1;
            if (isActiveCalls === 1) {
              const e = new Error("exit 3"); e.status = 3; throw e;
            }
            return "active\n";
          }
          if (args[1] === "statsquery") return "user>>>cred1>>>traffic>>>downlink: 1\n";
          return "";
        },
      },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.xrayHotload.fallbackRestart, true);
    assert.ok(h.calls.some(([c, a]) => c === "systemctl" && a === "restart"));
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("sync: no-change without running proof reconciles via restart once", async () => {
  const h = hotloadHarness({
    startedAt: PAST_START,
    hotload: async () => { throw new Error("must not be called"); },
  });
  try {
    // Materials already match disk: cred1 with the current uuid.
    const result = await runCredentialSync({
      env: {
        PLATFORM_METERING_WORKER_ORIGIN: "https://relay.example.com/api/write",
        PLATFORM_METERING_WORKER_WRITE_TOKEN: "synthetic-token",
        PLATFORM_METERING_WORKER_INGRESS_KEY: "synthetic-ingress",
        THIRD_PARTY_SUBSCRIPTION_SECRET_KEY: HOT_KEY.toString("hex"),
        CREDENTIAL_SYNC_HYSTERIA_CONFIG: join(h.dir, "hysteria.yaml"),
        CREDENTIAL_SYNC_MIHOMO_CONFIG: join(h.dir, "mihomo.yaml"),
        CREDENTIAL_SYNC_XRAY_CONFIG: h.xrayPath,
      },
      fetchFn: async () => ({
        ok: true,
        json: async () => ({
          items: [
            { ref: "cred1", channel: "channel-vultr-a-vless-reality-tcp",
              protected: protectMaterial({ uuid: HOT_UUID.a, password: "p1" }) },
          ],
          completeness: {}, retro: null,
        }),
      }),
      deps: {
        applyXrayCredentialHotload: async () => {
          throw new Error("must not be called");
        },
        execFileSync: (cmd, args) => {
          h.calls.push([cmd, ...args]);
          if (cmd === "systemctl" && args[0] === "show") {
            return `ActiveState=active\nMainPID=4321\nExecMainStartTimestamp=${PAST_START}\n`;
          }
          if (cmd === "systemctl" && args[0] === "is-active") return "active\n";
          if (args[1] === "statsquery") return "user>>>cred1>>>traffic>>>downlink: 1\n";
          return "";
        },
      },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.xrayHotload.reason, "no_running_proof_reconcile");
    assert.equal(result.xrayHotload.statsSnapshotOk, true);
    assert.ok(h.calls.some(([c, a]) => c === "systemctl" && a === "restart"));
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});
