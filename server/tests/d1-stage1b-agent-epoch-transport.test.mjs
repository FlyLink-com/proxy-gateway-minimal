// D1 Stage 1B — Agent transport writer-epoch forwarding.
//
// Synthetic fixtures only (throwaway Ed25519 keys, fake node/channel
// refs, in-memory stub transport), mirroring server/tests/
// agent-g4-contract.test.mjs. Nothing here connects to BWH, a Worker,
// or any real control plane. The writer epoch is only ever supplied by
// a test-controlled coordinator receipt provider; it is never guessed
// or defaulted by the client.

import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import test from "node:test";

import {
  createAgentClient,
  createMemoryLock,
  createMemoryStateStore,
  isValidWriterEpoch,
  writerErrorCode,
} from "../../agent/g4/agent-client.mjs";
import {
  createManifestVerifier,
  desiredStateDigest,
  signManifest,
} from "../../agent/g4/manifest.mjs";
import { buildChannelReceipt } from "../../agent/g4/receipt.mjs";

const NOW = Date.parse("2026-06-11T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const KEY_ID = "manifest-key-synth-1";
const NODE = "node-synth-01";
const CHANNELS = ["chan-synth-hy2", "chan-synth-vless"];

const MATERIAL_A = Buffer.from("synthetic-material-a");
const MATERIAL_B = Buffer.from("synthetic-material-b");
const MATERIALS = [
  { channelRef: "chan-synth-hy2", edgeCredentialRef: "cred-synth-a", bytes: MATERIAL_A },
  { channelRef: "chan-synth-vless", edgeCredentialRef: "cred-synth-b", bytes: MATERIAL_B },
];

let replayCounter = 0;
function makeDesired({ generation = "gen-1", writerEpoch } = {}) {
  const materials = MATERIALS.map((m) => ({
    channelRef: m.channelRef,
    edgeCredentialRef: m.edgeCredentialRef,
    digest: createHash("sha256").update(m.bytes).digest("hex"),
  }));
  const manifest = {
    nodeRef: NODE,
    channelRefs: [...CHANNELS],
    generation,
    desiredStateRef: `desired-${generation}`,
    desiredStateDigest: desiredStateDigest({
      nodeRef: NODE,
      channelRefs: CHANNELS,
      generation,
      desiredStateRef: `desired-${generation}`,
      materials,
    }),
    issuedAt: iso(NOW - 60_000),
    expiresAt: iso(NOW + 600_000),
    antiReplayId: `arp-synth-${(replayCounter += 1)}`,
    keyId: KEY_ID,
    ...(writerEpoch !== undefined ? { writerEpoch } : {}),
  };
  return {
    manifest,
    signature: signManifest(manifest, privateKey),
    materials,
    ...(writerEpoch !== undefined ? { writerEpoch } : {}),
  };
}

function makeVerifier() {
  return createManifestVerifier({
    publicKeys: new Map([[KEY_ID, publicKey]]),
    now: () => new Date(NOW),
  });
}

function writerError(code, statusCode) {
  const error = new Error(code);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function makeClient(overrides = {}) {
  const calls = { apply: 0, fetchHeaders: [], submitted: [], fetchCalls: 0 };
  const transport = overrides.transport ?? {
    async fetchDesiredState(args) {
      calls.fetchCalls += 1;
      calls.fetchHeaders.push(args?.headers ?? {});
      return makeDesired({ generation: "gen-1" });
    },
    async submitReceipt(receipt, { headers } = {}) {
      calls.submitted.push({ receipt, headers: headers ?? {} });
    },
  };
  const client = createAgentClient({
    nodeRef: NODE,
    channelRefs: CHANNELS,
    transport,
    materialStore: overrides.materialStore ?? {
      async resolve(ref) {
        const found = MATERIALS.find((m) => m.edgeCredentialRef === ref);
        if (!found) throw new Error(`unknown ref ${ref}`);
        return found.bytes;
      },
    },
    verifier: overrides.verifier ?? makeVerifier(),
    stateStore: overrides.stateStore ?? createMemoryStateStore(),
    lock: overrides.lock ?? createMemoryLock(),
    apply: overrides.apply ?? (async () => { calls.apply += 1; }),
    config: overrides.config ?? { dryRun: false, applyEnabled: true },
    ...(overrides.epochProvider !== undefined ? { epochProvider: overrides.epochProvider } : {}),
    ...(overrides.writerEpochForwarding !== undefined
      ? { writerEpochForwarding: overrides.writerEpochForwarding }
      : {}),
    ...(overrides.serverWriterEpoch !== undefined
      ? { serverWriterEpoch: overrides.serverWriterEpoch }
      : {}),
  });
  return { client, calls };
}

function durableStore(initial = null) {
  const inner = createMemoryStateStore(initial);
  return { durable: true, load: () => inner.load(), save: (next) => inner.save(next) };
}

test("S1B-AGT-1: writer-epoch forwarding is off by default and sends no header", async () => {
  const { client, calls } = makeClient();
  const result = await client.runOnce();
  assert.equal(result.status, "applied");
  assert.equal(calls.fetchHeaders.length, 1);
  assert.ok(!("x-writer-epoch" in calls.fetchHeaders[0]), "no epoch header without forwarding");
  assert.equal(calls.submitted.length, 2);
  for (const { headers } of calls.submitted) {
    assert.ok(!("x-writer-epoch" in headers), "no epoch header without forwarding");
  }
});

test("S1B-AGT-2: forwarding attaches the coordinator epoch to fetch and receipt calls", async () => {
  const { client, calls } = makeClient({
    writerEpochForwarding: true,
    epochProvider: () => "3",
  });
  const result = await client.runOnce();
  assert.equal(result.status, "applied");
  assert.equal(calls.fetchHeaders[0]["x-writer-epoch"], "3");
  assert.equal(calls.submitted.length, 2);
  for (const { headers } of calls.submitted) {
    assert.equal(headers["x-writer-epoch"], "3");
  }
});

test("S1B-AGT-3: forwarding without an available epoch fails closed before any call", async () => {
  const stateStore = createMemoryStateStore();
  const { client, calls } = makeClient({
    stateStore,
    writerEpochForwarding: true,
    epochProvider: () => null,
  });
  const result = await client.runOnce();
  assert.equal(result.status, "retry_later");
  assert.equal(result.stage, "fetch");
  assert.equal(result.code, "writer_epoch_required");
  assert.equal(calls.fetchCalls, 0, "no transport call may be made without an epoch");
  assert.equal(calls.apply, 0);
  const state = await stateStore.load();
  assert.equal(state, null, "no unbound claim is created before an epoch is available");
});

test("S1B-AGT-4: malformed coordinator epochs fail closed without a transport call", async () => {
  for (const badEpoch of ["007", "0", "2147483648", "abc", "1.5", ""]) {
    const { client, calls } = makeClient({
      writerEpochForwarding: true,
      epochProvider: () => badEpoch,
    });
    const result = await client.runOnce();
    assert.equal(result.status, "retry_later", `epoch ${JSON.stringify(badEpoch)}`);
    assert.equal(result.code, "writer_epoch_invalid", `epoch ${JSON.stringify(badEpoch)}`);
    assert.equal(calls.fetchCalls, 0, `epoch ${JSON.stringify(badEpoch)}`);
    assert.equal(calls.apply, 0);
  }
});

test("S1B-AGT-5: a stale epoch on fetch retries later with the code preserved", async () => {
  const stateStore = createMemoryStateStore();
  const transport = {
    async fetchDesiredState() {
      throw writerError("writer_epoch_stale", 409);
    },
    async submitReceipt() {},
  };
  const { client, calls } = makeClient({
    stateStore,
    transport,
    writerEpochForwarding: true,
    epochProvider: () => "2",
  });
  const result = await client.runOnce();
  assert.equal(result.status, "retry_later");
  assert.equal(result.stage, "fetch");
  assert.equal(result.code, "writer_epoch_stale");
  assert.equal(calls.apply, 0);
  const state = await stateStore.load();
  assert.ok(state.pendingClaim, "the pending claim is preserved after a stale epoch");
  assert.equal(state.generation, undefined, "no generation is recorded on a rejected fetch");
});

test("S1B-AGT-6: frozen authority on fetch retries later with no local fallback", async () => {
  const stateStore = createMemoryStateStore();
  const transport = {
    async fetchDesiredState() {
      throw writerError("writer_authority_not_d1", 503);
    },
    async submitReceipt() {},
  };
  const { client, calls } = makeClient({
    stateStore,
    transport,
    writerEpochForwarding: true,
    epochProvider: () => "3",
  });
  const result = await client.runOnce();
  assert.equal(result.status, "retry_later");
  assert.equal(result.stage, "fetch");
  assert.equal(result.code, "writer_authority_not_d1");
  assert.equal(calls.apply, 0, "frozen authority must not trigger a local apply");
  const state = await stateStore.load();
  assert.equal(state.generation, undefined);
});

test("S1B-AGT-7: a lost receipt acknowledgment retries with the same idempotency key", async () => {
  const stateStore = createMemoryStateStore();
  let epoch = "3";
  let fetchAttempts = 0;
  let submitAttempts = 0;
  const submittedKeys = [];
  const transport = {
    async fetchDesiredState(args) {
      fetchAttempts += 1;
      return makeDesired({ generation: "gen-1" });
    },
    async submitReceipt(receipt, { headers } = {}) {
      submitAttempts += 1;
      submittedKeys.push(receipt.idempotencyKey);
      assert.equal(headers["x-writer-epoch"], "3", "recovered receipts also carry the epoch");
      assert.equal(Object.hasOwn(receipt, "writerEpoch"), false, "queue metadata is not on the wire");
      if (submitAttempts === 1) throw new Error("synthetic ack lost");
    },
  };
  const { client, calls } = makeClient({
    stateStore,
    transport,
    writerEpochForwarding: true,
    epochProvider: () => epoch,
  });
  const first = await client.runOnce();
  assert.equal(first.status, "retry_later");
  assert.equal(first.stage, "receipt");
  assert.equal(calls.apply, 1, "apply runs exactly once despite the lost ack");
  const midState = await stateStore.load();
  assert.equal(midState.pendingReceipts.length, 2, "receipts stay pending after a lost ack");
  assert.ok(midState.pendingReceipts.every((receipt) => receipt.writerEpoch === "3"));

  const restarted = makeClient({
    stateStore, transport, writerEpochForwarding: true, epochProvider: () => epoch,
  });
  epoch = "4";
  const blocked = await restarted.client.runOnce();
  assert.equal(blocked.status, "retry_later");
  assert.equal(blocked.stage, "receipt");
  assert.equal(blocked.code, "writer_epoch_stale");
  assert.equal(submitAttempts, 1);
  assert.equal(fetchAttempts, 1);
  assert.equal(restarted.calls.apply, 0);
  assert.deepEqual(await stateStore.load(), midState);

  epoch = "3";
  const second = await restarted.client.runOnce();
  assert.equal(second.status, "unchanged", "the generation is already recorded");
  assert.equal(second.receiptsRecovered, 2);
  assert.equal(calls.apply, 1, "the retry must not re-apply");
  assert.equal(restarted.calls.apply, 0, "the restarted client does not re-apply");
  assert.equal(submitAttempts, 3, "two pending receipts are resubmitted once each");
  assert.equal(submittedKeys[1], submittedKeys[0], "resubmission reuses the receipt idempotency key");
  assert.notEqual(submittedKeys[2], submittedKeys[0], "the other channel has its own idempotency key");
  const endState = await stateStore.load();
  assert.deepEqual(endState.pendingReceipts, []);
});

test("S1B-AGT-8: legacy receipts stay pending until their epoch is established", async () => {
  const receipt = buildChannelReceipt({
    nodeRef: NODE,
    channelRef: CHANNELS[0],
    generation: "gen-1",
    desiredStateRef: "desired-gen-1",
    materialDigests: [{
      channelRef: CHANNELS[0],
      edgeCredentialRef: "cred-synth-a",
      digest: createHash("sha256").update(MATERIAL_A).digest("hex"),
    }],
    idempotencyKey: "receipt-synth-recovery-1",
    status: "applied",
    detail: { mode: "apply" },
  });
  const stateStore = createMemoryStateStore({
    pendingReceipts: [receipt],
    deferredReceipts: [],
  });
  const submitted = [];
  const transport = {
    async fetchDesiredState() {
      return makeDesired({ generation: "gen-1" });
    },
    async submitReceipt(receiptArg, { headers } = {}) {
      submitted.push({ receipt: receiptArg, headers });
    },
  };
  const { client } = makeClient({
    stateStore,
    transport,
    writerEpochForwarding: true,
    epochProvider: () => "5",
  });
  const result = await client.runOnce();
  assert.equal(result.status, "retry_later");
  assert.equal(result.stage, "receipt");
  assert.equal(result.code, "writer_epoch_required");
  assert.equal(submitted.length, 0);
  assert.deepEqual((await stateStore.load()).pendingReceipts, [receipt]);

  const legacyClient = makeClient({ stateStore, transport });
  const legacyResult = await legacyClient.client.runOnce();
  assert.equal(legacyResult.status, "applied");
  assert.equal(submitted.length, 3, "forwarding off retains receipt recovery and new apply");
  assert.equal(submitted[0].receipt.idempotencyKey, "receipt-synth-recovery-1");
  assert.equal(Object.hasOwn(submitted[0].headers, "x-writer-epoch"), false);
});

test("S1B-AGT-9: isValidWriterEpoch accepts only the wire format", () => {
  for (const valid of ["1", "2147483647", "42"]) assert.equal(isValidWriterEpoch(valid), true);
  for (const invalid of ["0", "01", "2147483648", "-1", "1.5", "", "abc", null, undefined, 1, 1.5, {}, []]) {
    assert.equal(isValidWriterEpoch(invalid), false, `expected invalid: ${JSON.stringify(invalid)}`);
  }
  assert.equal(writerErrorCode({ code: "writer_epoch_stale" }), "writer_epoch_stale");
  assert.equal(writerErrorCode({ code: "writer_authority_not_d1" }), "writer_authority_not_d1");
  assert.equal(writerErrorCode({ code: "claim_expired" }), null);
  assert.equal(writerErrorCode(new Error("plain")), null);
  assert.equal(writerErrorCode(null), null);
});

test("S1B-AGT-10: a stale epoch on receipt submission keeps receipts pending", async () => {
  const stateStore = createMemoryStateStore();
  const transport = {
    async fetchDesiredState() {
      return makeDesired({ generation: "gen-1" });
    },
    async submitReceipt() {
      throw writerError("writer_epoch_stale", 409);
    },
  };
  const { client, calls } = makeClient({
    stateStore,
    transport,
    writerEpochForwarding: true,
    epochProvider: () => "2",
  });
  const result = await client.runOnce();
  assert.equal(result.status, "retry_later");
  assert.equal(result.stage, "receipt");
  assert.equal(result.code, "writer_epoch_stale");
  assert.equal(calls.apply, 1);
  const state = await stateStore.load();
  assert.equal(state.pendingReceipts.length, 2, "receipts stay pending after a stale epoch");
});

test("S1B-AGT-11: a numeric coordinator epoch is normalized to the wire header", async () => {
  // The coordinator receipt carries the epoch as a number; the wire
  // header is always its decimal ASCII string.
  const { client, calls } = makeClient({
    writerEpochForwarding: true,
    epochProvider: () => 3,
  });
  await client.runOnce();
  assert.equal(calls.fetchHeaders[0]["x-writer-epoch"], "3");
  assert.ok(calls.fetchCalls > 0, "the fetch ran with the normalized epoch");
  // Non-integer / out-of-range numbers stay invalid.
  for (const badEpoch of [0, 1.5, 2147483648, -1]) {
    const rejected = makeClient({
      writerEpochForwarding: true,
      epochProvider: () => badEpoch,
    });
    const outcome = await rejected.client.runOnce();
    assert.equal(outcome.status, "retry_later", `epoch ${badEpoch}`);
    assert.equal(outcome.code, "writer_epoch_invalid", `epoch ${badEpoch}`);
    assert.equal(rejected.calls.fetchCalls, 0, `epoch ${badEpoch}`);
  }
});

test("S1B-AGT-12: a pending claim keeps its idempotency key and epoch across restart", async () => {
  const stateStore = createMemoryStateStore();
  const calls = [];
  let epoch = "3";
  const transport = {
    async fetchDesiredState({ headers, idempotencyKey }) {
      calls.push({ epoch: headers["x-writer-epoch"], idempotencyKey });
      if (calls.length === 1) throw new Error("synthetic claim response lost");
      return makeDesired();
    },
    async submitReceipt() {},
  };
  const start = () => makeClient({
    stateStore, transport, writerEpochForwarding: true, epochProvider: () => epoch,
  });
  assert.equal((await start().client.runOnce()).status, "retry_later");
  const firstState = await stateStore.load();
  assert.equal(firstState.pendingClaim.writerEpoch, "3");
  assert.equal(firstState.pendingClaim.idempotencyKey, calls[0].idempotencyKey);
  assert.equal(calls[0].epoch, "3");

  epoch = "4";
  const blocked = start();
  const outcome = await blocked.client.runOnce();
  assert.equal(outcome.status, "retry_later");
  assert.equal(outcome.stage, "fetch");
  assert.equal(outcome.code, "writer_epoch_stale");
  assert.equal(blocked.calls.apply, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(await stateStore.load(), firstState);

  epoch = "3";
  assert.equal((await start().client.runOnce()).status, "applied");
  assert.deepEqual(calls, [calls[0], calls[0]]);
});

test("S1B-AGT-13: an existing legacy claim cannot be assigned the current epoch", async () => {
  const stateStore = createMemoryStateStore();
  const legacy = makeClient({
    stateStore,
    transport: { async fetchDesiredState() { throw new Error("synthetic claim response lost"); } },
  });
  assert.equal((await legacy.client.runOnce()).status, "retry_later");
  const legacyState = await stateStore.load();
  assert.ok(legacyState.pendingClaim);
  assert.equal(Object.hasOwn(legacyState.pendingClaim, "writerEpoch"), false);

  const enabled = makeClient({ stateStore, writerEpochForwarding: true, epochProvider: () => "3" });
  const result = await enabled.client.runOnce();
  assert.equal(result.status, "retry_later");
  assert.equal(result.stage, "fetch");
  assert.equal(result.code, "writer_epoch_required");
  assert.equal(enabled.calls.fetchCalls, 0);
  assert.equal(enabled.calls.apply, 0);
  assert.deepEqual(await stateStore.load(), legacyState);
});

test("S1B-AGT-14: receipts from one claim never switch epoch within a run", async () => {
  const stateStore = createMemoryStateStore();
  let epoch = "3";
  const submittedEpochs = [];
  const transport = {
    async fetchDesiredState({ headers }) {
      assert.equal(headers["x-writer-epoch"], "3");
      return makeDesired();
    },
    async submitReceipt(receipt, { headers }) {
      submittedEpochs.push(headers["x-writer-epoch"]);
      epoch = "4";
    },
  };
  const { client, calls } = makeClient({
    stateStore, transport, writerEpochForwarding: true, epochProvider: () => epoch,
  });
  const result = await client.runOnce();
  assert.equal(result.status, "retry_later");
  assert.equal(result.stage, "receipt");
  assert.equal(result.code, "writer_epoch_stale");
  assert.equal(calls.apply, 1);
  assert.deepEqual(submittedEpochs, ["3"]);
  const state = await stateStore.load();
  assert.deepEqual(state.pendingReceipts.map((receipt) => receipt.writerEpoch), ["3", "3"]);
});


test("UF16-AGT-1: server epoch bootstraps once, then binds claim and receipts", async () => {
  const stateStore = durableStore();
  const fetchEpochs = [];
  const receiptEpochs = [];
  const transport = {
    async fetchDesiredState({ headers }) {
      fetchEpochs.push(headers["x-writer-epoch"] ?? null);
      return makeDesired({ writerEpoch: "3" });
    },
    async submitReceipt(receipt, { headers }) {
      receiptEpochs.push(headers["x-writer-epoch"] ?? null);
      assert.equal(Object.hasOwn(receipt, "writerEpoch"), false);
    },
  };
  const { client, calls } = makeClient({
    stateStore,
    transport,
    serverWriterEpoch: true,
    config: { dryRun: false, applyEnabled: true, applyIntentEnabled: true },
  });
  const first = await client.runOnce();
  assert.equal(first.status, "applied");
  assert.deepEqual(fetchEpochs, [null], "first claim bootstraps without a guessed epoch");
  assert.deepEqual(receiptEpochs, ["3", "3"]);
  const state = await stateStore.load();
  assert.equal(state.lastClaim.writerEpoch, "3");
  assert.equal(state.pendingClaim, null);
  assert.equal(Object.hasOwn(state, "pendingApply"), false, "intent cleared after successful apply");
  assert.deepEqual(state.pendingReceipts, []);

  const second = await client.runOnce();
  assert.equal(second.status, "unchanged");
  assert.deepEqual(fetchEpochs, [null, "3"], "later claims present the recorded epoch");
  assert.equal(calls.apply, 1);
});

test("UF16-AGT-2: authority flip rejects the recorded claim and retains local state", async () => {
  const stateStore = durableStore();
  let flipped = false;
  const transport = {
    async fetchDesiredState({ headers }) {
      if (flipped) {
        assert.equal(headers["x-writer-epoch"], "3");
        throw writerError("writer_epoch_stale", 409);
      }
      return makeDesired({ writerEpoch: "3" });
    },
    async submitReceipt() {},
  };
  const make = () => makeClient({
    stateStore,
    transport,
    serverWriterEpoch: true,
    config: { dryRun: false, applyEnabled: true, applyIntentEnabled: true },
  });
  assert.equal((await make().client.runOnce()).status, "applied");
  const before = await stateStore.load();
  flipped = true;
  const blocked = make();
  const result = await blocked.client.runOnce();
  assert.equal(result.status, "retry_later");
  assert.equal(result.stage, "fetch");
  assert.equal(result.code, "writer_epoch_stale");
  assert.equal(blocked.calls.apply, 0);
  assert.deepEqual(await stateStore.load(), before, "old claim is retained, never relabelled");
});

test("UF16-AGT-3: missing or mismatched server epoch fails closed before apply", async () => {
  for (const desired of [
    makeDesired(),
    { ...makeDesired({ writerEpoch: "3" }), writerEpoch: "4" },
    { ...makeDesired({ writerEpoch: "3" }), writerEpoch: "007" },
  ]) {
    const stateStore = durableStore();
    const transport = {
      async fetchDesiredState() { return desired; },
      async submitReceipt() { throw new Error("must not submit"); },
    };
    const { client, calls } = makeClient({
      stateStore,
      transport,
      serverWriterEpoch: true,
      config: { dryRun: false, applyEnabled: true, applyIntentEnabled: true },
    });
    const result = await client.runOnce();
    assert.equal(result.status, "retry_later");
    assert.equal(result.stage, "fetch");
    assert.ok(["writer_epoch_required", "writer_epoch_invalid", "writer_epoch_stale"].includes(result.code));
    assert.equal(calls.apply, 0);
    const state = await stateStore.load();
    assert.ok(state.pendingClaim, "claim retained for reconciliation");
    assert.equal(Object.hasOwn(state.pendingClaim, "writerEpoch"), false);
  }
});

test("UF16-AGT-4: unbound legacy receipts never bootstrap across an epoch flip", async () => {
  const receipt = buildChannelReceipt({
    nodeRef: NODE,
    channelRef: CHANNELS[0],
    generation: "gen-1",
    desiredStateRef: "desired-gen-1",
    materialDigests: [{
      channelRef: CHANNELS[0],
      edgeCredentialRef: "cred-synth-a",
      digest: createHash("sha256").update(MATERIAL_A).digest("hex"),
    }],
    idempotencyKey: "receipt-synth-uf16-legacy",
    status: "applied",
    detail: { mode: "apply" },
  });
  const stateStore = durableStore({ pendingReceipts: [receipt], deferredReceipts: [] });
  let submitted = 0;
  let fetched = 0;
  const transport = {
    async fetchDesiredState() { fetched += 1; return makeDesired({ writerEpoch: "4" }); },
    async submitReceipt() { submitted += 1; },
  };
  const { client } = makeClient({ stateStore, transport, serverWriterEpoch: true });
  const result = await client.runOnce();
  assert.equal(result.status, "retry_later");
  assert.equal(result.stage, "receipt");
  assert.equal(result.code, "writer_epoch_required");
  assert.equal(submitted, 0);
  assert.equal(fetched, 0);
  assert.deepEqual((await stateStore.load()).pendingReceipts, [receipt]);
});

test("UF16-AGT-5: production apply intent records epoch and blocks restart after failure", async () => {
  const stateStore = durableStore();
  const transport = {
    async fetchDesiredState() { return makeDesired({ writerEpoch: "3" }); },
    async submitReceipt() { throw new Error("must not submit after failed apply"); },
  };
  const failing = makeClient({
    stateStore,
    transport,
    serverWriterEpoch: true,
    config: { dryRun: false, applyEnabled: true, applyIntentEnabled: true },
    apply: async () => { throw new Error("synthetic partial apply"); },
  });
  const result = await failing.client.runOnce();
  assert.equal(result.status, "rejected");
  assert.equal(result.code, "apply_reconciliation_required");
  const state = await stateStore.load();
  assert.equal(state.pendingApply.writerEpoch, "3");
  assert.equal(state.pendingClaim.writerEpoch, "3");
  assert.equal(state.pendingClaim.idempotencyKey, state.pendingApply.claimIdempotencyKey);

  const restarted = makeClient({
    stateStore,
    transport,
    serverWriterEpoch: true,
    config: { dryRun: false, applyEnabled: true, applyIntentEnabled: true },
  });
  const blocked = await restarted.client.runOnce();
  assert.equal(blocked.status, "rejected");
  assert.equal(blocked.code, "apply_reconciliation_required");
  assert.equal(restarted.calls.fetchCalls, 0);
  assert.equal(restarted.calls.apply, 0);
});

test("UF16-AGT-6: apply intent needs durable state, not epoch forwarding", async () => {
  const nonDurable = makeClient({
    config: { dryRun: false, applyEnabled: true, applyIntentEnabled: true },
  });
  const rejected = await nonDurable.client.runOnce();
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.code, "durable_apply_intent_required");
  assert.equal(nonDurable.calls.fetchCalls, 0);

  const stateStore = durableStore();
  const durable = makeClient({
    stateStore,
    config: { dryRun: false, applyEnabled: true, applyIntentEnabled: true },
  });
  assert.equal((await durable.client.runOnce()).status, "applied");
  assert.equal(Object.hasOwn(await stateStore.load(), "pendingApply"), false);
});

test("UF16-AGT-7: claim_expired clearing never erases the recorded fence epoch", async () => {
  const stateStore = durableStore();
  let mode = "apply";
  const fetchEpochs = [];
  const transport = {
    async fetchDesiredState({ headers }) {
      fetchEpochs.push(headers["x-writer-epoch"] ?? null);
      if (mode === "expired") {
        const error = new Error("claim_expired");
        error.code = "claim_expired";
        error.statusCode = 410;
        throw error;
      }
      if (mode === "flipped") throw writerError("writer_epoch_stale", 409);
      return makeDesired({ writerEpoch: "3" });
    },
    async submitReceipt() {},
  };
  const make = () => makeClient({
    stateStore,
    transport,
    serverWriterEpoch: true,
    config: { dryRun: false, applyEnabled: true, applyIntentEnabled: true },
  });
  assert.equal((await make().client.runOnce()).status, "applied");
  assert.equal((await stateStore.load()).writerEpoch, "3");

  mode = "expired";
  const expired = await make().client.runOnce();
  assert.equal(expired.status, "retry_later");
  assert.equal(expired.code, "claim_expired");
  const cleared = await stateStore.load();
  assert.equal(cleared.pendingClaim, null);
  assert.equal(cleared.lastClaim, null);
  assert.equal(cleared.writerEpoch, "3", "fence epoch survives claim clearing");

  // Restart after the clear (crash window included): the next claim must
  // present epoch 3, not bootstrap into a flipped epoch.
  mode = "flipped";
  const blocked = make();
  const result = await blocked.client.runOnce();
  assert.equal(result.status, "retry_later");
  assert.equal(result.code, "writer_epoch_stale");
  assert.equal(blocked.calls.apply, 0);
  assert.equal(fetchEpochs.at(-1), "3");
  assert.equal((await stateStore.load()).writerEpoch, "3");
});
