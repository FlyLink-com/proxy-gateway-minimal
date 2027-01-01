// Node latency collector (0051): probe body validation,
// verdict thresholds, write-back fail-closed + allowlist,
// trends aggregation (handshake failure rate, null no-sample).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { Miniflare } from "miniflare";
import { splitMigrationStatements } from "./helpers.mjs";
import { latencyVerdict } from "../src/ops-latency.mjs";
import {
  handleLatencyProbeWriteBack, validateLatencyProbeBody,
} from "../src/ops-latency-probe-routes.mjs";
import { opsTrendsProjection } from "../src/admin-ops-trends.mjs";
import { DEFAULT_OBSERVE_KINDS } from "../src/ops-alerts.mjs";

globalThis.crypto ??= webcrypto;
const NOW = new Date("2026-12-31T00:00:00.000Z");
const good = {
  nodeRef: "node-vultr-jp-01", targetHost: "jp2.gccwebos.com",
  targetPort: 443, sampledAt: NOW.toISOString(),
  attempts: 20, successes: 19, failures: 1,
  latencyMsAvg: 80, latencyMsP50: 75, latencyMsP95: 120,
};

test("validate: good body, allowlist, window, counts", () => {
  const ok = validateLatencyProbeBody({ results: [good] },
    { now: NOW, expectedNodes: ["node-vultr-jp-01"] });
  assert.equal(ok.results[0].failureRate, 0.05);
  assert.equal(validateLatencyProbeBody(
    { results: [{ ...good, nodeRef: "node-x" }] },
    { now: NOW, expectedNodes: ["node-vultr-jp-01"] }).error,
  "node_not_allowlisted");
  assert.equal(validateLatencyProbeBody(
    { results: [{ ...good, sampledAt: "2026-12-30T00:00:00Z" }] },
    { now: NOW, expectedNodes: ["node-vultr-jp-01"] }).error,
  "sampled_at_out_of_window");
  assert.equal(validateLatencyProbeBody(
    { results: [{ ...good, failures: 2 }] },
    { now: NOW, expectedNodes: ["node-vultr-jp-01"] }).error,
  "invalid_counts");
});

test("verdict thresholds + stale + observe default", () => {
  const row = (over) => ({
    sampled_at: NOW.toISOString(), attempts: 20, failures: 0,
    latency_ms_p95: 100, ...over,
  });
  assert.equal(latencyVerdict([row({})], NOW).severity, null);
  assert.equal(latencyVerdict(
    [row({ latency_ms_p95: 400 })], NOW).severity, "P3");
  assert.equal(latencyVerdict(
    [row({ failures: 2 })], NOW).severity, "P2");
  assert.equal(latencyVerdict(
    [row({ failures: 5 })], NOW).severity, "P1");
  assert.equal(latencyVerdict([row({
    sampled_at: "2026-12-30T23:00:00.000Z",
  })], NOW).stale, true);
  assert.ok(DEFAULT_OBSERVE_KINDS.includes("node_latency"));
  assert.ok(DEFAULT_OBSERVE_KINDS.includes("node_latency_collection"));
});

test("write-back fail-closed, auth, insert; trends aggregate",
  async (t) => {
    const mf = new Miniflare({
      host: "127.0.0.1", modules: true,
      script: "export default {}",
      d1Databases: { DB: "ops-latency" }, d1Persist: false,
    });
    t.after(() => mf.dispose());
    const db = await mf.getD1Database("DB");
    const sql = await readFile(new URL(
      "../migrations/0051_node_latency_samples.sql",
      import.meta.url), "utf8");
    await db.batch(splitMigrationStatements(sql)
      .map((s) => db.prepare(s)));
    const req = (secret) => new Request(
      "https://x/v1/internal/ops/node-latency", {
        method: "POST",
        headers: secret
          ? { "x-flylink-latency-probe-secret": secret } : {},
        body: JSON.stringify({ results: [good] }),
      });
    assert.equal((await handleLatencyProbeWriteBack(
      req("s".repeat(40)), {}, { db, now: NOW })).status, 503);
    const env = { OPS_LATENCY_PROBE_SECRET: "s".repeat(40) };
    assert.equal((await handleLatencyProbeWriteBack(
      req("wrong"), env, { db, now: NOW })).status, 401);
    assert.equal((await handleLatencyProbeWriteBack(
      req("s".repeat(40)), env, { db, now: NOW })).status, 200);
    const trends = await opsTrendsProjection(db, NOW.toISOString());
    const today = trends.days.at(-1);
    assert.equal(today.beijing_day, "2026-12-31");
    assert.equal(today.latency_samples, 20);
    assert.equal(today.packet_loss_rate, 0.05);
    assert.equal(today.latency_ms_avg, 80);
    assert.equal(trends.days[0].latency_ms_avg, null);
    assert.equal(trends.days[0].packet_loss_rate, null);
  });
