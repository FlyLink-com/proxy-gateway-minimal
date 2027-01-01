import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import http2 from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyXrayHotloadOperations,
  encodeAlterInboundRequest
} from "../../shared/edge-node/xray-handler-grpc-client.mjs";
import { createXrayVlessRealityHostRuntimeAdapter } from "../../shared/edge-node/xray-vless-reality-runtime-adapter.mjs";

const CHANNEL = "channel-synthetic-vless-reality";
const UUIDS = {
  edgecred_a: "11111111-1111-4111-8111-111111111111",
  edgecred_b: "22222222-2222-4222-8222-222222222222"
};

test("AlterInbound encoding carries tag, typed operation, email, uuid, flow", () => {
  const add = encodeAlterInboundRequest({
    tag: CHANNEL,
    operation: { kind: "add", email: "edgecred_a", uuid: UUIDS.edgecred_a, flow: "xtls-rprx-vision" }
  }).toString("latin1");
  for (const part of [CHANNEL, "xray.app.proxyman.command.AddUserOperation",
    "xray.proxy.vless.Account", "edgecred_a", UUIDS.edgecred_a, "xtls-rprx-vision"]) {
    assert.ok(add.includes(part), part);
  }
  const remove = encodeAlterInboundRequest({
    tag: CHANNEL, operation: { kind: "remove", email: "edgecred_a" }
  }).toString("latin1");
  assert.ok(remove.includes("xray.app.proxyman.command.RemoveUserOperation"));
  assert.ok(remove.includes("edgecred_a"));
});

test("gRPC client round-trips AlterInbound over h2c loopback", async () => {
  const seen = [];
  const server = http2.createServer();
  server.on("stream", (stream, headers) => {
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("end", () => {
      seen.push({ path: headers[":path"], body: Buffer.concat(chunks).toString("latin1") });
      stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      stream.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const result = await applyXrayHotloadOperations({
      server: `127.0.0.1:${server.address().port}`,
      tag: CHANNEL,
      operations: [
        { kind: "add", email: "edgecred_a", uuid: UUIDS.edgecred_a, flow: "xtls-rprx-vision" },
        { kind: "remove", email: "edgecred_b" }
      ]
    });
    assert.deepEqual(result, { ok: true, applied: 2 });
    assert.equal(seen.length, 2);
    assert.equal(seen[0].path, "/xray.app.proxyman.command.HandlerService/AlterInbound");
    assert.ok(seen[0].body.includes(UUIDS.edgecred_a));
    assert.ok(seen[1].body.includes("RemoveUserOperation"));
  } finally {
    server.close();
  }
});

function payload(refs, revoked = []) {
  return {
    channelRef: CHANNEL,
    desiredStateRef: "synthetic",
    runtime: "xray-vless-reality",
    activationSurface: "explicit-restart",
    actions: [
      ...refs.map((credentialRef) => ({ action: "add", credentialRef })),
      ...revoked.map((credentialRef) => ({ action: "revoke", credentialRef }))
    ]
  };
}

function harness({ hotloadRunner, dest = "example.invalid:443" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "xray-hotload-test-"));
  const calls = [];
  let startedAt = "Thu 1970-01-01 00:00:01.000000 UTC";
  const adapter = createXrayVlessRealityHostRuntimeAdapter({
    activeConfigPath: join(root, "config.json"),
    candidateConfigPath: join(root, "candidate.json"),
    backupDir: join(root, "backups"),
    listener: {
      name: CHANNEL, listen: "127.0.0.1", port: 18443, dest,
      serverNames: ["example.invalid"], privateKey: "synthetic-private-key",
      shortIds: ["abcd1234"], usageStats: { statsServer: "127.0.0.1:10085" },
      validationAttempts: 1, validationRetryDelayMs: 0
    },
    resolveCredentialMaterial: (ref) => ({ uuid: UUIDS[ref] }),
    hotloadRunner,
    commandRunner(command, args) {
      calls.push([command, ...args]);
      if (command === "systemctl" && args[0] === "restart") {
        const started = new Date(Math.ceil(statSync(join(root, "config.json")).mtimeMs) + 1000);
        startedAt = `${started.toUTCString().slice(0, 3)} ${started.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, ".000000 UTC")}`;
        return { exitCode: 0 };
      }
      if (command === "systemctl" && args[0] === "show") {
        return { exitCode: 0, stdout: `ActiveState=active\nMainPID=4321\nExecMainStartTimestamp=${startedAt}\n` };
      }
      if (command === "xray" && args[1] === "statsquery") {
        return { exitCode: 0, stdout: "user>>>edgecred_a>>>traffic>>>downlink: 123\n" };
      }
      if (command === "xray" || command === "systemctl") return { exitCode: 0 };
      if (command === "ss") return { exitCode: 0, stdout: "LISTEN 0 4096 127.0.0.1:18443 0.0.0.0:*" };
      throw new Error("unexpected command");
    }
  });
  return { root, adapter, calls };
}

test("adding a credential hotloads without restart and stays unchanged next pass", () => {
  const hot = [];
  const { root, adapter, calls } = harness({
    hotloadRunner: ({ tag, operations }) => {
      hot.push({ tag, operations });
      return { ok: true, applied: operations.length };
    }
  });
  try {
    assert.equal(adapter.applyCredentialReconciliation(payload(["edgecred_a"])).status, "applied");
    calls.length = 0;
    const receipt = adapter.applyCredentialReconciliation(payload(["edgecred_a", "edgecred_b"]));
    assert.equal(receipt.status, "applied");
    assert.equal(receipt.service.restarted, false);
    assert.deepEqual(receipt.hotload, {
      appliedOperations: 1, added: 1, removed: 0, fallbackRestart: false
    });
    assert.equal(hot.length, 1);
    assert.equal(hot[0].tag, CHANNEL);
    assert.deepEqual(hot[0].operations, [{
      kind: "add", email: "edgecred_b", uuid: UUIDS.edgecred_b, flow: "xtls-rprx-vision"
    }]);
    assert.equal(calls.some(([c, a]) => c === "systemctl" && a === "restart"), false);
    const active = JSON.parse(readFileSync(join(root, "config.json"), "utf8"));
    assert.deepEqual(active.inbounds[0].settings.clients.map((c) => c.email),
      ["edgecred_a", "edgecred_b"]);
    // Next identical pass: disk mtime is newer than process start, the
    // hotload marker proves the runtime state instead of restarting.
    const again = adapter.applyCredentialReconciliation(payload(["edgecred_a", "edgecred_b"]));
    assert.equal(again.status, "unchanged");
    assert.equal(calls.some(([c, a]) => c === "systemctl" && a === "restart"), false);
    // Revoke hotloads as remove.
    const revoked = adapter.applyCredentialReconciliation(payload(["edgecred_a"], ["edgecred_b"]));
    assert.equal(revoked.status, "applied");
    assert.equal(revoked.hotload.removed, 1);
    assert.equal(calls.some(([c, a]) => c === "systemctl" && a === "restart"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hotload failure falls back to restart with pre-restart stats snapshot", () => {
  const { root, adapter, calls } = harness({
    hotloadRunner: () => ({ ok: false, applied: 0 })
  });
  try {
    assert.equal(adapter.applyCredentialReconciliation(payload(["edgecred_a"])).status, "applied");
    calls.length = 0;
    const receipt = adapter.applyCredentialReconciliation(payload(["edgecred_a", "edgecred_b"]));
    assert.equal(receipt.status, "applied");
    assert.equal(receipt.service.restarted, true);
    assert.equal(receipt.hotload.fallbackRestart, true);
    assert.equal(receipt.statsSnapshot.ok, true);
    assert.ok(readdirSync(join(root, "backups"))
      .some((name) => name.startsWith("pre-restart-stats.")));
    const order = calls.map(([c, a, b]) => `${c} ${a} ${b || ""}`);
    assert.ok(order.findIndex((line) => line.includes("statsquery"))
      < order.findIndex((line) => line.includes("restart")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("AlterInbound golden bytes pin the wire format", () => {
  assert.equal(encodeAlterInboundRequest({
    tag: "in",
    operation: { kind: "add", email: "a@b", uuid: "u1", flow: "xtls-rprx-vision" }
  }).toString("hex"),
  "0a02696e12690a2a787261792e6170702e70726f78796d616e2e636f6d6d616e642e416464557365724f7065726174696f6e123b0a3912036140621a320a18787261792e70726f78792e766c6573732e4163636f756e7412160a027531121078746c732d727072782d766973696f6e");
  assert.equal(encodeAlterInboundRequest({
    tag: "in", operation: { kind: "remove", email: "a@b" }
  }).toString("hex"),
  "0a02696e12360a2d787261792e6170702e70726f78796d616e2e636f6d6d616e642e52656d6f7665557365724f7065726174696f6e12050a03614062");
});

test("gRPC client rejects bare HTTP 200 without grpc-status and non-loopback", async () => {
  const server = http2.createServer();
  server.on("stream", (stream) => {
    stream.respond({ ":status": 200, "content-type": "text/plain" });
    stream.end("ok");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await assert.rejects(applyXrayHotloadOperations({
      server: `127.0.0.1:${server.address().port}`, tag: CHANNEL,
      operations: [{ kind: "remove", email: "edgecred_a" }]
    }), /grpc=/);
    await assert.rejects(applyXrayHotloadOperations({
      server: "10.0.0.1:10085", tag: CHANNEL,
      operations: [{ kind: "remove", email: "edgecred_a" }]
    }), /loopback/);
  } finally {
    server.close();
  }
});

test("rotate same credential hotloads remove then add", () => {
  const hot = [];
  const { root, adapter, calls } = harness({
    hotloadRunner: ({ operations }) => {
      hot.push(operations);
      return { ok: true, applied: operations.length };
    }
  });
  try {
    assert.equal(adapter.applyCredentialReconciliation(payload(["edgecred_a"])).status, "applied");
    UUIDS.edgecred_a = "33333333-3333-4333-8333-333333333333";
    calls.length = 0;
    const receipt = adapter.applyCredentialReconciliation(payload(["edgecred_a"]));
    assert.equal(receipt.status, "applied");
    assert.equal(receipt.service.restarted, false);
    assert.deepEqual(hot.at(-1).map((op) => op.kind), ["remove", "add"]);
    assert.equal(hot.at(-1)[1].uuid, UUIDS.edgecred_a);
  } finally {
    UUIDS.edgecred_a = "11111111-1111-4111-8111-111111111111";
    rmSync(root, { recursive: true, force: true });
  }
});
