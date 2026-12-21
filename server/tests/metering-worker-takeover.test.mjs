import test from "node:test";
import assert from "node:assert/strict";
import { createTrafficAccountingService } from "../services/platform/traffic-accounting.mjs";
import {
  createMeteringWorkerRecorder, meteringWorkerRecorderFromEnv,
} from "../services/platform/metering-worker-client.mjs";

// Metering takeover: cumulative observations record only on the
// Worker/D1 when the remote recorder is configured; local sample
// writes must not happen (no dual write), failures do not fall back.

function store(localWrites) {
  return {
    findIssuedSubscriptionBindingByEdgeCredentialRef: () => ({
      nodeId: "chan1", accountId: "acct", entitlementId: "ent1",
      requestId: "req1", portalUserRef: "portal1", trafficLimitBytes: 1000,
    }),
    recordUsageSample: () => { localWrites.push("delta"); throw new Error("local write"); },
    recordCumulativeUsageSample: () => { localWrites.push("cumulative"); throw new Error("local write"); },
  };
}
const observation = {
  accountingMode: "cumulative", sourceRef: "source1", channelRef: "chan1",
  edgeCredentialRef: "cred1", observedAt: "2026-12-09T00:01:00.000Z",
  intervalStartedAt: "2026-12-09T00:00:00.000Z",
  intervalEndedAt: "2026-12-09T00:01:00.000Z",
  uploadBytes: 450, downloadBytes: 560,
};

test("remote cumulative recorder: Worker-only write, quota decision from D1 rollup", async () => {
  const localWrites = [];
  const calls = [];
  const recorder = createMeteringWorkerRecorder({
    origin: "https://worker.example.test",
    writeToken: "synthetic-write-token",
    fetchFn: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ metering: {
        status: "calculated", inserted: true, sampleId: "usage_x",
        quotaBytes: 1000, usedBytes: 1010, remainingBytes: 0,
        exhausted: true, quotaEnforcement: "suspend_required",
        rollup: { uploadBytes: 450, downloadBytes: 560, totalBytes: 1010,
          lastObservedAt: observation.observedAt },
      } }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const accounting = createTrafficAccountingService({
    controlStore: store(localWrites), remoteCumulativeRecorder: recorder,
  });
  const result = await accounting.recordUsageObservation(observation);
  assert.equal(result.ok, true);
  assert.equal(result.status, "over_quota_disable_required");
  assert.equal(result.lifecycleAction, "traffic_supply_suspend_required");
  assert.equal(result.sampleInserted, true);
  assert.equal(result.quota.usedBytes, 1010);
  assert.deepEqual(localWrites, []);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/v1\/internal\/metering\/cumulative$/);
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.cumulativeUploadBytes, 450);
  assert.equal(sent.accountId, "acct");
});

test("remote failure throws with no local fallback; half-open env fails closed", async () => {
  const localWrites = [];
  const accounting = createTrafficAccountingService({
    controlStore: store(localWrites),
    remoteCumulativeRecorder: async () => {
      throw Object.assign(new Error("down"), { code: "metering_worker_unavailable" });
    },
  });
  await assert.rejects(
    accounting.recordUsageObservation(observation),
    (e) => e.code === "metering_worker_unavailable");
  assert.deepEqual(localWrites, []);
  assert.equal(meteringWorkerRecorderFromEnv({}), null);
  assert.throws(
    () => meteringWorkerRecorderFromEnv({ PLATFORM_METERING_WORKER_ORIGIN: "https://w.example.test" }),
    (e) => e.code === "metering_worker_token_required");
});

test("relay origin prefix + ingress key ride the metering write", async () => {
  const calls = [];
  const recorder = meteringWorkerRecorderFromEnv({
    PLATFORM_METERING_WORKER_ORIGIN: "https://relay.example.test/api/write",
    PLATFORM_METERING_WORKER_WRITE_TOKEN: "synthetic-write-token",
    PLATFORM_METERING_WORKER_INGRESS_KEY: "synthetic-ingress-key",
  }, async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ metering: {
      status: "duplicate", inserted: false, quotaBytes: 1000,
      usedBytes: 0, remainingBytes: 1000, exhausted: false,
      quotaEnforcement: "within_quota", rollup: null,
    } }), { status: 200, headers: { "content-type": "application/json" } });
  });
  await recorder({ ...observation, accountId: "acct", entitlementId: "ent1", requestId: "req1" });
  assert.equal(calls[0].url,
    "https://relay.example.test/api/write/v1/internal/metering/cumulative");
  assert.equal(calls[0].init.headers["x-flylink-ingress-key"], "synthetic-ingress-key");
  assert.equal(calls[0].init.headers.authorization, "Bearer synthetic-write-token");
  assert.throws(
    () => meteringWorkerRecorderFromEnv({ PLATFORM_METERING_WORKER_INGRESS_KEY: "x".repeat(16) }),
    (e) => e.code === "metering_worker_origin_invalid");
});

test("remote delta recorder: hysteria2 delta records only on Worker, no local write", async () => {
  const localWrites = [];
  const calls = [];
  const recorder = createMeteringWorkerRecorder({
    origin: "https://relay.example.test/api/write",
    writeToken: "synthetic-write-token",
    ingressKey: "synthetic-ingress-key",
    fetchFn: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ metering: {
        status: "calculated", inserted: true, sampleId: "usage_d",
        quotaBytes: 1000, usedBytes: 300, remainingBytes: 700,
        exhausted: false, quotaEnforcement: "within_quota",
        rollup: { uploadBytes: 100, downloadBytes: 200, totalBytes: 300,
          lastObservedAt: observation.observedAt },
      } }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const accounting = createTrafficAccountingService({
    controlStore: store(localWrites), remoteCumulativeRecorder: recorder,
  });
  const result = await accounting.recordUsageObservation({
    ...observation, accountingMode: "delta",
    sourceRef: "hysteria2_traffic_stats", uploadBytes: 100, downloadBytes: 200,
  });
  assert.equal(result.ok, true);
  assert.equal(result.sampleInserted, true);
  assert.deepEqual(localWrites, []);
  assert.equal(calls[0].url,
    "https://relay.example.test/api/write/v1/internal/metering/delta");
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.uploadBytes, 100);
  assert.equal(sent.intervalStartedAt, observation.intervalStartedAt);
});

// Binding resolution segment (2026-12-19): credentials minted in D1
// after C1 have no local BWH row, so the local lookup returns null.
// The observation must be forwarded to the Worker for D1-side
// resolution instead of dropped as unresolved_binding.
function unresolvedStore(localWrites, binding) {
  return {
    findIssuedSubscriptionBindingByEdgeCredentialRef: () => binding,
    recordUsageSample: () => { localWrites.push("delta"); throw new Error("local write"); },
    recordCumulativeUsageSample: () => { localWrites.push("cumulative"); throw new Error("local write"); },
  };
}

test("local binding missing: forwarded without ids, Worker-resolved binding recorded", async () => {
  const localWrites = [];
  const calls = [];
  const recorder = createMeteringWorkerRecorder({
    origin: "https://worker.example.test",
    writeToken: "synthetic-write-token",
    fetchFn: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ metering: {
        status: "calculated", inserted: true, sampleId: "usage_y",
        accountId: "acct-d1", entitlementId: "ent-d1", requestId: "req-d1",
        portalUserRef: "portal-d1",
        quotaBytes: 10000, usedBytes: 1010, remainingBytes: 8990,
        exhausted: false, quotaEnforcement: "within_quota",
        rollup: { uploadBytes: 450, downloadBytes: 560, totalBytes: 1010,
          lastObservedAt: observation.observedAt },
      } }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const accounting = createTrafficAccountingService({
    controlStore: unresolvedStore(localWrites, null),
    remoteCumulativeRecorder: recorder,
  });
  const result = await accounting.recordUsageObservation(observation);
  assert.equal(result.ok, true);
  assert.equal(result.accountId, "acct-d1");
  assert.equal(result.entitlementId, "ent-d1");
  assert.equal(result.requestId, "req-d1");
  assert.equal(result.portalUserRef, "portal-d1");
  assert.equal(result.sampleInserted, true);
  assert.equal(result.quota.trafficLimitBytes, 10000);
  assert.deepEqual(localWrites, []);
  const sent = JSON.parse(calls[0].init.body);
  assert.equal("accountId" in sent, false);
  assert.equal("entitlementId" in sent, false);
  assert.equal("requestId" in sent, false);
  assert.equal(sent.edgeCredentialRef, "cred1");
  assert.equal(sent.channelRef, "chan1");
});

test("local channel mismatch: forwarded for Worker resolution on reported channel", async () => {
  const localWrites = [];
  const accounting = createTrafficAccountingService({
    controlStore: unresolvedStore(localWrites, {
      nodeId: "chan-stale", accountId: "acct-old", entitlementId: "ent-old",
      requestId: "req-old", portalUserRef: null, trafficLimitBytes: 5,
    }),
    remoteCumulativeRecorder: async (record) => {
      assert.equal(record.accountId, undefined);
      return {
        status: "calculated", inserted: true, sample: { id: "usage_z" },
        binding: { accountId: "acct-d1", entitlementId: "ent-d1", requestId: "req-d1" },
        rollup: { uploadBytes: 1, downloadBytes: 2, totalBytes: 3,
          lastObservedAt: observation.observedAt },
        quota: { trafficLimitBytes: 10000, usedBytes: 3 },
      };
    },
  });
  const result = await accounting.recordUsageObservation(observation);
  assert.equal(result.ok, true);
  assert.equal(result.accountId, "acct-d1");
  assert.deepEqual(localWrites, []);
});

test("Worker scope denied: counted unresolved result, not a silent drop or throw", async () => {
  const localWrites = [];
  const recorder = createMeteringWorkerRecorder({
    origin: "https://worker.example.test",
    writeToken: "synthetic-write-token",
    fetchFn: async () => new Response(JSON.stringify({
      error: { code: "metering_scope_denied", message: "denied" },
    }), { status: 403, headers: { "content-type": "application/json" } }),
  });
  const accounting = createTrafficAccountingService({
    controlStore: unresolvedStore(localWrites, null),
    remoteCumulativeRecorder: recorder,
  });
  const result = await accounting.recordUsageObservation(observation);
  assert.equal(result.ok, false);
  assert.equal(result.status, "unresolved_binding");
  assert.equal(result.unresolvedReason, "binding_missing");
  assert.deepEqual(result.blockers, [{ code: "metering_scope_denied" }]);
  assert.equal(result.sampleInserted, false);
  assert.deepEqual(localWrites, []);
});

test("local binding missing and no remote recorder: unresolved as before", async () => {
  const localWrites = [];
  const accounting = createTrafficAccountingService({
    controlStore: unresolvedStore(localWrites, null),
  });
  const result = await accounting.recordUsageObservation(observation);
  assert.equal(result.ok, false);
  assert.equal(result.status, "unresolved_binding");
  assert.equal(result.unresolvedReason, "binding_missing");
  assert.deepEqual(localWrites, []);
});
