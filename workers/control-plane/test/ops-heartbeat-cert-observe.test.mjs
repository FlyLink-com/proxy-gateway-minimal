// Ops A batch (2026-12-31): subscription heartbeat zero-row
// observability, certificate collection coverage/staleness,
// silent observe mode. Local Miniflare D1 only; synthetic rows,
// never production, no real notification (fetch captured).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { Miniflare } from "miniflare";
import { splitMigrationStatements } from "./helpers.mjs";
import {
  isObservedAlert, reconcileOpsAlerts, resolveObserveKinds,
  shouldNotifyOpsAlert,
} from "../src/ops-alerts.mjs";
import {
  evaluateCertificateExpiryAlerts, opsHealthProjection,
  sendP2DigestIfDue,
} from "../src/ops-alert-evaluators.mjs";
import {
  certificateHealth, classifySignalWriteError,
  recordCertificateExpiry, recordCertificateProbeFailure,
  recordRenderOutcome,
  recordSubscriptionRenderHeartbeatDetailed,
  subscriptionHeartbeatEvidence, subscriptionRenderWindow,
} from "../src/ops-health-signals.mjs";
import {
  handleCertificateProbeWriteBack,
  validateCertificateProbeBody,
} from "../src/ops-cert-probe-routes.mjs";

globalThis.crypto ??= webcrypto;

const T0 = Date.parse("2026-12-31T01:00:00.000Z"); // 09:00 Beijing
const iso = (ms) => new Date(ms).toISOString();
const DAY = 86_400_000;
const TG_ENV = {
  OPS_ALERT_CHANNEL: "telegram",
  OPS_ALERT_TELEGRAM_BOT_TOKEN: "test-token",
  OPS_ALERT_TELEGRAM_CHAT_ID: "12345",
};
const EXPECTED = ["a.example.test", "b.example.test"];
const CERT_ENV = {
  ...TG_ENV, OPS_CERT_EXPECTED_DOMAINS: EXPECTED.join(","),
};

async function applyMigration(db, name) {
  const sql = await readFile(
    new URL("../migrations/" + name, import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((s) => db.prepare(s)));
}

async function setup(t, { through0050 = true } = {}) {
  const mf = new Miniflare({
    host: "127.0.0.1", modules: true, script: "export default {}",
    d1Databases: { DB: "ops-heartbeat-cert" }, d1Persist: false,
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  await applyMigration(db, "0036_node_traffic_metering_slice.sql");
  await applyMigration(db, "0040_ops_alerts_phase1.sql");
  await applyMigration(db, "0046_ops_health_signals.sql");
  if (through0050) {
    await applyMigration(db, "0050_ops_heartbeat_cert_observe.sql");
  }
  await db.batch([
    `CREATE TABLE platform_payment_orders (
       payment_order_ref TEXT PRIMARY KEY, account_id TEXT,
       payment_method TEXT, status TEXT, provider_order_ref TEXT,
       created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE platform_node_skeleton (
       node_ref TEXT PRIMARY KEY, state TEXT)`,
    `CREATE TABLE platform_subscription_activations (
       id TEXT PRIMARY KEY, state TEXT, activated_at TEXT)`,
    `CREATE TABLE platform_desktop_sessions (
       id TEXT PRIMARY KEY, created_at_ms INTEGER)`,
  ].map((sql) => db.prepare(sql)));
  return { db };
}

function telegramCapture() {
  const sent = [];
  return {
    sent,
    fetchFn: async (url, init) => {
      sent.push(JSON.parse(init.body).text);
      return { ok: true };
    },
  };
}

async function openAlerts(db, kind) {
  const { results } = await db.prepare(
    `SELECT * FROM platform_ops_alerts WHERE kind = ?
      ORDER BY first_fired_at, id`).bind(kind).all();
  return (results ?? []).filter((row) => row.state !== "resolved");
}

test("heartbeat failure classification: missing table/binding/storage",
  async (t) => {
    const { db } = await setup(t, { through0050: false });
    // Drop the 0046 table: the zero-row cause must be named.
    await db.prepare(
      "DROP TABLE platform_subscription_render_heartbeats").run();
    const missing = await recordSubscriptionRenderHeartbeatDetailed(
      db, new Date(T0));
    assert.deepEqual(missing,
      { ok: false, failureClass: "table_missing" });
    const noBinding = await recordSubscriptionRenderHeartbeatDetailed(
      null, new Date(T0));
    assert.equal(noBinding.failureClass, "binding_missing");
    assert.equal(classifySignalWriteError(
      new Error("D1_ERROR: no such table: x")), "table_missing");
    assert.equal(classifySignalWriteError(
      new Error("table t has no column named y")), "column_missing");
    assert.equal(classifySignalWriteError(
      new Error("database is locked")), "storage_error");
  });

test("heartbeat evidence + outcome buckets split by kind/outcome",
  async (t) => {
    const { db } = await setup(t);
    const ok = await recordSubscriptionRenderHeartbeatDetailed(
      db, new Date(T0));
    assert.equal(ok.ok, true);
    const evidence = await subscriptionHeartbeatEvidence(db);
    assert.equal(evidence.lastSuccessAt, iso(T0));
    assert.equal(evidence.lastAttemptAt, iso(T0));
    assert.equal(evidence.lastFailureClass, null);

    // Valid renders, business rejects and system failures are
    // counted separately; profile/provider never merge.
    await recordRenderOutcome(db,
      { kind: "profile", outcome: "rendered", now: new Date(T0) });
    await recordRenderOutcome(db,
      { kind: "provider", outcome: "rendered", now: new Date(T0) });
    await recordRenderOutcome(db,
      { kind: "full", outcome: "business_reject", now: new Date(T0) });
    await recordRenderOutcome(db,
      { kind: "full", outcome: "system_failure", now: new Date(T0) });
    await recordRenderOutcome(db, {
      kind: "full", outcome: "heartbeat_write_failure",
      now: new Date(T0),
    });
    const window = await subscriptionRenderWindow(db,
      { now: new Date(T0 + 60_000) });
    assert.equal(window.rendered, 2);
    assert.equal(window.business_reject, 1);
    assert.equal(window.system_failure, 1);
    assert.equal(window.heartbeat_write_failure, 1);
    assert.equal(window.byKind.profile.rendered, 1);
    assert.equal(window.byKind.provider.rendered, 1);
    // Reserved rate: rejects excluded from the denominator.
    assert.equal(window.successRate, 2 / 3);
    assert.equal(window.successRateDenominator, 3);

    // Health projection exposes freshness + failure evidence.
    const health = await opsHealthProjection(db,
      { now: new Date(T0 + 60_000), env: CERT_ENV });
    assert.equal(health.lights.subscription.state, "green");
    assert.equal(
      health.lights.subscription.heartbeat.lastAttemptAt, iso(T0));
    assert.equal(health.lights.subscription.window15m.rendered, 2);
  });

test("certificate stale/incomplete coverage never reads green",
  async (t) => {
    const { db } = await setup(t);
    // C1 replay: one domain, checked 8 days ago, expiry far out.
    await recordCertificateExpiry(db, {
      domain: "a.example.test", notAfter: iso(T0 + 60 * DAY),
      checkedAt: new Date(T0 - 8 * DAY),
    });
    let rows = (await db.prepare(
      "SELECT * FROM platform_certificate_expiry").all()).results;
    let health = certificateHealth(rows, new Date(T0),
      { expectedDomains: EXPECTED });
    assert.equal(health.state, "unknown");
    assert.equal(health.reason, "certificate_coverage_incomplete");
    assert.deepEqual(health.coverage.missing, ["b.example.test"]);
    assert.deepEqual(health.coverage.stale, ["a.example.test"]);

    // Fresh but single-domain coverage is still not green.
    await recordCertificateExpiry(db, {
      domain: "a.example.test", notAfter: iso(T0 + 60 * DAY),
      checkedAt: new Date(T0),
    });
    rows = (await db.prepare(
      "SELECT * FROM platform_certificate_expiry").all()).results;
    health = certificateHealth(rows, new Date(T0),
      { expectedDomains: EXPECTED });
    assert.equal(health.state, "unknown");

    // Complete fresh coverage greens; failure-only rows do not.
    await recordCertificateProbeFailure(db, {
      domain: "b.example.test", errorClass: "tls_timeout",
      checkedAt: new Date(T0),
    });
    rows = (await db.prepare(
      "SELECT * FROM platform_certificate_expiry").all()).results;
    health = certificateHealth(rows, new Date(T0),
      { expectedDomains: EXPECTED });
    assert.equal(health.state, "unknown");
    const failingRow = rows.find((r) => r.domain === "b.example.test");
    assert.equal(failingRow.not_after, null);
    assert.equal(failingRow.consecutive_failures, 1);
    assert.equal(failingRow.last_error_class, "tls_timeout");

    // Unauthorized-but-observed expiry (expired cert) is kept
    // for the verdict while coverage stays incomplete.
    await recordCertificateProbeFailure(db, {
      domain: "b.example.test", errorClass: "cert_has_expired",
      notAfter: iso(T0 - DAY), checkedAt: new Date(T0),
    });
    rows = (await db.prepare(
      "SELECT * FROM platform_certificate_expiry").all()).results;
    const expiredRow = rows.find((r) => r.domain === "b.example.test");
    assert.equal(expiredRow.not_after, iso(T0 - DAY));
    assert.equal(expiredRow.checked_at, null);
    assert.equal(expiredRow.consecutive_failures, 2);
    health = certificateHealth(rows, new Date(T0),
      { expectedDomains: EXPECTED });
    assert.equal(health.state, "red");
    assert.equal(health.coverage.complete, false);

    await recordCertificateExpiry(db, {
      domain: "b.example.test", notAfter: iso(T0 + 60 * DAY),
      checkedAt: new Date(T0),
    });
    rows = (await db.prepare(
      "SELECT * FROM platform_certificate_expiry").all()).results;
    health = certificateHealth(rows, new Date(T0),
      { expectedDomains: EXPECTED });
    assert.equal(health.state, "green");
    assert.equal(health.coverage.complete, true);
    // Success reset the failure evidence.
    assert.equal(rows.find((r) => r.domain === "b.example.test")
      .consecutive_failures, 0);
  });

test("observe mode: recorded, never sent, digest excludes, "
  + "recovery not fabricated", async (t) => {
    const { db } = await setup(t);
    const tg = telegramCapture();
    // Default observe kinds include both certificate kinds.
    assert.ok(resolveObserveKinds({}).has("certificate_expiry"));
    assert.equal(resolveObserveKinds(
      { OPS_ALERT_OBSERVE_KINDS: "none" }).size, 0);

    // Cert inside 2 days: fires P1 but observe sends nothing.
    await recordCertificateExpiry(db, {
      domain: "a.example.test", notAfter: iso(T0 + 2 * DAY),
      checkedAt: new Date(T0),
    });
    await recordCertificateExpiry(db, {
      domain: "b.example.test", notAfter: iso(T0 + 60 * DAY),
      checkedAt: new Date(T0),
    });
    await evaluateCertificateExpiryAlerts({
      db, env: CERT_ENV, now: new Date(T0), fetchFn: tg.fetchFn,
    });
    let open = await openAlerts(db, "certificate_expiry");
    assert.equal(open.length, 1);
    assert.equal(open[0].severity, "P1");
    assert.equal(isObservedAlert(open[0]), true);
    assert.equal(open[0].delivery_state, "disabled");
    assert.equal(open[0].notify_count, 0);
    assert.equal(tg.sent.length, 0);
    assert.equal(shouldNotifyOpsAlert(open[0], new Date(T0)), false);

    // P2 digest also excludes observed rows.
    await reconcileOpsAlerts({
      db, env: CERT_ENV, now: new Date(T0), fetchFn: tg.fetchFn,
      ownedKinds: ["certificate_collection"],
      desired: [{
        alertKey: "certificate_collection:coverage",
        kind: "certificate_collection",
        subjectRef: "certificate_collection", severity: "P2",
        payload: { missing: ["b.example.test"] },
      }],
    });
    const digest = await sendP2DigestIfDue({
      db, env: CERT_ENV, now: new Date(T0), fetchFn: tg.fetchFn,
    });
    assert.equal(digest.sent, false);
    assert.equal(tg.sent.length, 0);

    // Data disappearing must not fabricate recovery: empty rows
    // skip reconciliation, the observed alert stays open.
    await db.prepare("DELETE FROM platform_certificate_expiry").run();
    const skipped = await evaluateCertificateExpiryAlerts({
      db, env: CERT_ENV, now: new Date(T0 + DAY), fetchFn: tg.fetchFn,
    });
    assert.equal(skipped.skipped, "no_certificate_expiry_source");
    open = await openAlerts(db, "certificate_expiry");
    assert.equal(open.length, 1);
    assert.equal(tg.sent.length, 0);

    // Real renewal resolves silently under observe (recorded,
    // no recovery notice sent).
    await recordCertificateExpiry(db, {
      domain: "a.example.test", notAfter: iso(T0 + 90 * DAY),
      checkedAt: new Date(T0 + DAY),
    });
    await recordCertificateExpiry(db, {
      domain: "b.example.test", notAfter: iso(T0 + 90 * DAY),
      checkedAt: new Date(T0 + DAY),
    });
    await evaluateCertificateExpiryAlerts({
      db, env: CERT_ENV, now: new Date(T0 + DAY), fetchFn: tg.fetchFn,
    });
    assert.equal((await openAlerts(db, "certificate_expiry")).length, 0);
    assert.equal(tg.sent.length, 0);
  });

test("leaving observe sends first formal notification; "
  + "collection alert resolves only on complete coverage",
  async (t) => {
    const { db } = await setup(t);
    const tg = telegramCapture();
    // Only one of two expected domains reports: collection
    // alert fires (observed), expiry does not.
    await recordCertificateExpiry(db, {
      domain: "a.example.test", notAfter: iso(T0 + 60 * DAY),
      checkedAt: new Date(T0),
    });
    await evaluateCertificateExpiryAlerts({
      db, env: CERT_ENV, now: new Date(T0), fetchFn: tg.fetchFn,
    });
    let open = await openAlerts(db, "certificate_collection");
    assert.equal(open.length, 1);
    assert.deepEqual(
      JSON.parse(open[0].payload_json).missing, ["b.example.test"]);
    assert.equal(tg.sent.length, 0);

    // Observe switched off after the observation period: the
    // still-firing alert sends its first formal notification.
    const liveEnv = { ...CERT_ENV, OPS_ALERT_OBSERVE_KINDS: "none" };
    await evaluateCertificateExpiryAlerts({
      db, env: liveEnv, now: new Date(T0 + 3600_000),
      fetchFn: tg.fetchFn,
    });
    open = await openAlerts(db, "certificate_collection");
    assert.equal(open.length, 1);
    assert.equal(isObservedAlert(open[0]), false);
    // P2 never notifies immediately; it enters the daily digest
    // once live (and was excluded from it while observed).
    const digest = await sendP2DigestIfDue({
      db, env: liveEnv, now: new Date(T0 + 3600_000),
      fetchFn: tg.fetchFn,
    });
    assert.equal(digest.sent, true);
    assert.equal(tg.sent.length, 1);
    assert.match(tg.sent[0], /证书采集/);

    // Complete fresh coverage resolves it for real.
    await recordCertificateExpiry(db, {
      domain: "b.example.test", notAfter: iso(T0 + 60 * DAY),
      checkedAt: new Date(T0 + 3600_000),
    });
    await recordCertificateExpiry(db, {
      domain: "a.example.test", notAfter: iso(T0 + 60 * DAY),
      checkedAt: new Date(T0 + 3600_000),
    });
    await evaluateCertificateExpiryAlerts({
      db, env: liveEnv, now: new Date(T0 + 2 * 3600_000),
      fetchFn: tg.fetchFn,
    });
    assert.equal(
      (await openAlerts(db, "certificate_collection")).length, 0);
  });

test("cert probe write-back: auth, allowlist, replay window",
  async (t) => {
    const { db } = await setup(t);
    const env = {
      ...CERT_ENV, OPS_CERT_PROBE_SECRET: "s".repeat(40),
    };
    const post = (body, secret) => handleCertificateProbeWriteBack(
      new Request("https://example.test/v1/internal/ops/certificate-expiry", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(secret
            ? { "x-flylink-cert-probe-secret": secret } : {}),
        },
        body: JSON.stringify(body),
      }), env, { db, now: new Date(T0) });

    // Unconfigured secret fails closed; wrong secret 401.
    const unconfigured = await handleCertificateProbeWriteBack(
      new Request("https://example.test/x", { method: "POST" }),
      CERT_ENV, { db, now: new Date(T0) });
    assert.equal(unconfigured.status, 503);
    const goodBody = {
      source: "external_probe",
      results: [
        { domain: "a.example.test", ok: true,
          notAfter: iso(T0 + 60 * DAY), checkedAt: iso(T0) },
        { domain: "b.example.test", ok: false,
          errorClass: "tls_timeout", checkedAt: iso(T0) },
      ],
    };
    assert.equal((await post(goodBody, "wrong")).status, 401);
    // Non-allowlisted domain and stale replay are rejected.
    assert.equal(validateCertificateProbeBody({
      results: [{ domain: "evil.example.test", ok: true,
        notAfter: iso(T0 + DAY), checkedAt: iso(T0) }],
    }, { now: new Date(T0), expectedDomains: EXPECTED }).error,
    "domain_not_allowlisted");
    assert.equal(validateCertificateProbeBody({
      results: [{ domain: "a.example.test", ok: true,
        notAfter: iso(T0 + DAY), checkedAt: iso(T0 - 3600_000) }],
    }, { now: new Date(T0), expectedDomains: EXPECTED }).error,
    "checked_at_out_of_window");
    // Failure carrying an observed (expired) expiry is kept,
    // range-checked; out-of-range is rejected.
    const failedWithExpiry = validateCertificateProbeBody({
      results: [{ domain: "a.example.test", ok: false,
        errorClass: "cert_has_expired",
        notAfter: iso(T0 - DAY), checkedAt: iso(T0) }],
    }, { now: new Date(T0), expectedDomains: EXPECTED });
    assert.equal(failedWithExpiry.results[0].notAfter,
      iso(T0 - DAY));
    assert.equal(validateCertificateProbeBody({
      results: [{ domain: "a.example.test", ok: false,
        errorClass: "cert_has_expired",
        notAfter: iso(T0 - 400 * DAY), checkedAt: iso(T0) }],
    }, { now: new Date(T0), expectedDomains: EXPECTED }).error,
    "not_after_out_of_range");

    const ok = await post(goodBody, "s".repeat(40));
    assert.equal(ok.status, 200);
    const { results } = await db.prepare(
      `SELECT * FROM platform_certificate_expiry
        ORDER BY domain`).all();
    assert.equal(results.length, 2);
    assert.equal(results[0].source, "external_probe");
    assert.equal(results[1].consecutive_failures, 1);
    assert.equal(results[1].last_error_class, "tls_timeout");
  });

test("migration 0050 preserves 0046 rows", async (t) => {
  const { db } = await setup(t, { through0050: false });
  await recordCertificateExpiry(db, {
    domain: "a.example.test", notAfter: iso(T0 + 30 * DAY),
    checkedAt: new Date(T0),
  });
  await applyMigration(db, "0050_ops_heartbeat_cert_observe.sql");
  const row = await db.prepare(
    "SELECT * FROM platform_certificate_expiry").first();
  assert.equal(row.domain, "a.example.test");
  assert.equal(row.not_after, iso(T0 + 30 * DAY));
  assert.equal(row.consecutive_failures, 0);
});
