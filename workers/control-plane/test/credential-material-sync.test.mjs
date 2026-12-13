import test from "node:test";
import assert from "node:assert/strict";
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
  // Mirrors mihomoMaterialCredentialMap in server/state.mjs.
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
// entries; the Worker's completeness counts (total/eligible) lift
// the majority refusal only when they arithmetically account for
// every runtime entry. Empty set always refused.
test("complete-set proof lifts majority guard for removal and addition", () => {
  const entries = Array.from({ length: 12 }, (_, i) =>
    `    cred${i}: pass${i}`).join("\n");
  const text = `auth:\n  userpass:\n${entries}\n`;
  const materials = new Map([
    ["cred0", { password: "pass0" }],
    ["cred-new", { password: "pass-new" }],
  ]);
  const out = syncHysteria(text, materials, { total: 13, eligible: 2 });
  assert.equal(out.removed, 11);
  assert.equal(out.added, 1);
  assert.match(out.text, /cred-new: pass-new/);
  assert.ok(!out.text.includes("cred1:"));
});

test("complete-set proof mismatch keeps majority guard", () => {
  const entries = Array.from({ length: 12 }, (_, i) =>
    `    cred${i}: pass${i}`).join("\n");
  const text = `auth:\n  userpass:\n${entries}\n`;
  const materials = new Map([
    ["cred0", { password: "pass0" }],
    ["cred-new", { password: "pass-new" }],
  ]);
  for (const proof of [
    { total: 13, eligible: 3 },
    { total: 5, eligible: 2 },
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
