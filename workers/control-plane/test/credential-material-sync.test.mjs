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
