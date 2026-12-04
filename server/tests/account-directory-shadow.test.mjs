import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createAccountDirectoryShadow } from "../services/platform/account-directory-shadow.mjs";

const instant = 1700000000000;
const primary = { items: [
  { id: "acct-a", status: "active", createdAt: "2023-11-14T00:00:00.000Z", registrationSource: "other" },
], nextCursor: null };
const receipt = { source: "source", target: "target", sourceCheckpoint: "cp1", targetCheckpoint: "cp1", sourceAsOfMs: instant - 50 };
const matching = { checkpoint: "cp1", page: { items: [{ ...primary.items[0], updatedAt: primary.items[0].createdAt }], nextCursor: null } };
function setup(overrides = {}) {
  const outcomes = [];
  const pages = [];
  const submit = createAccountDirectoryShadow({
    source: "source", target: "target", maxAgeMs: 100, now: () => instant,
    readEvidence: async () => receipt,
    readPage: async (args, { checkpoint }) => {
      pages.push({ args, checkpoint });
      return matching;
    },
    observe: (outcome) => outcomes.push(outcome),
    ...overrides,
  });
  return { submit, outcomes, pages };
}

test("same-checkpoint page compares common fields and forwards only directory filters", async () => {
  const { submit, outcomes, pages } = setup();
  await submit({ status: "active", limit: "2", cursor: "synthetic" }, primary);
  assert.deepEqual(outcomes, ["match"]);
  assert.deepEqual(pages, [{ args: { status: "active", limit: "2", cursor: "synthetic" }, checkpoint: "cp1" }]);
  assert.equal(primary.items[0].registrationSource, "other");
});

test("invalid or unbound evidence never starts a D1 read", async () => {
  for (const evidence of [
    null, { ...receipt, sourceAsOfMs: instant - 101 }, { ...receipt, sourceAsOfMs: instant + 1 },
    { ...receipt, target: "other" }, { ...receipt, targetCheckpoint: "cp2" },
  ]) {
    const { submit, outcomes, pages } = setup({ readEvidence: async () => evidence });
    await submit({}, primary);
    assert.deepEqual(outcomes, ["unverified_freshness"]);
    assert.deepEqual(pages, []);
  }
});

test("checkpoint drift, expired timing, mismatched cursor and unhealthy reader stay diagnostic only", async () => {
  for (const [expected, readPage] of [
    ["unverified_freshness", async () => ({ ...matching, checkpoint: "cp2" })],
    ["mismatch", async () => ({ ...matching, page: { ...matching.page, nextCursor: "next" } })],
    ["invalid_shadow", async () => ({ ...matching, page: { items: [null], nextCursor: null } })],
    ["unavailable", async () => { throw new Error("private backend detail"); }],
  ]) {
    const { submit, outcomes } = setup({ readPage });
    await submit({}, primary);
    assert.deepEqual(outcomes, [expected]);
  }
  let time = instant;
  const { submit, outcomes } = setup({
    now: () => time,
    readPage: async () => {
      time += 51;
      return matching;
    },
  });
  await submit({}, primary);
  assert.deepEqual(outcomes, ["unverified_freshness"]);
});

test("accountId-only query is never broadened to an unfiltered Worker read", async () => {
  const { submit, outcomes, pages } = setup();
  await submit({ accountId: "acct-a" }, primary);
  assert.deepEqual(outcomes, ["unsupported_query"]);
  assert.deepEqual(pages, []);
});

test("timeout aborts once and a stuck reader cannot build a queue", async () => {
  let release;
  let requestSignal;
  const { submit, outcomes } = setup({
    timeoutMs: 5,
    readPage: (_, { signal }) => {
      requestSignal = signal;
      return new Promise((resolve) => { release = resolve; });
    },
  });
  const job = submit({}, primary);
  await delay(30);
  assert.equal(requestSignal.aborted, true);
  submit({}, primary);
  assert.deepEqual(outcomes, ["timeout", "busy"]);
  release(matching);
  await job;
  assert.deepEqual(outcomes, ["timeout", "busy"]);
});
