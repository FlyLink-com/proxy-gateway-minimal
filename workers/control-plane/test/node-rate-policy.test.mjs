// Node rate policy phase A contract tests (2026-12-30).
// Synthetic fixture D1 only; no production, no real tokens.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash, webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { splitMigrationStatements } from "./helpers.mjs";
import { handleAdminBackend } from "../src/admin-backend-routes.mjs";
import {
  handleNodeRateDesired, handleNodeRateReceipt,
} from "../src/node-agent-routes.mjs";
import {
  syncRatePolicyAlerts, validateRateRows,
} from "../src/node-rate-policy.mjs";
import { resolveRelayNodeRoute } from "../src/relay-money-entry.mjs";

globalThis.crypto ??= webcrypto;
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const JP = "node-vultr-jp-01";
const OTHER = "node-sim-02";

const CARRIER_DDL = [
  `CREATE TABLE platform_entitlements (
     id TEXT PRIMARY KEY, account_id TEXT, status TEXT,
     plan TEXT, traffic_limit_bytes INTEGER,
     valid_from TEXT, valid_until TEXT)`,
];

async function setup(t, { allowlist = JP } = {}) {
  const f = await fixture(t);
  await f.db.batch([...CARRIER_DDL,
    `CREATE TABLE IF NOT EXISTS checkout_fixture_legacy_mode (
       account_id TEXT, entitlement_id TEXT, mode TEXT,
       version INTEGER, purchase_allowed INTEGER)`,
  ].map((sql) => f.db.prepare(sql)));
  for (const name of ["0009_subscription_metering_slice.sql",
    "0036_node_traffic_metering_slice.sql",
    "0039_node_skeleton_phase1.sql",
    "0040_ops_alerts_phase1.sql",
    "0041_node_rate_policy.sql",
    "0042_node_rate_policy_followup.sql"]) {
    const sql = await readFile(
      new URL("../migrations/" + name, import.meta.url), "utf8");
    await f.db.batch(
      splitMigrationStatements(sql).map((s) => f.db.prepare(s)));
  }
  try {
    await f.db.prepare(
      "ALTER TABLE platform_accounts ADD COLUMN metadata_json TEXT",
    ).run();
  } catch { /* exists */ }
  await f.db.prepare(
    "UPDATE platform_accounts SET metadata_json = ? WHERE id = 'acct'",
  ).bind(JSON.stringify({ node_role: "super_admin" })).run();
  for (const nodeRef of [JP, OTHER]) {
    await f.db.prepare(
      `INSERT INTO platform_node_skeleton
         (node_ref, state, display_name, provider_ref, region_ref,
          created_by, created_at, updated_at)
       VALUES (?, 'ready', ?, 'provider', 'nrt', 'test', ?, ?)`,
    ).bind(nodeRef, nodeRef, iso(NOW), iso(NOW)).run();
  }
  const env = {
    CONTROL_DB: f.db,
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    RATE_POLICY_NODE_ALLOWLIST: allowlist,
    RATE_POLICY_ENABLED: "true",
  };
  const actor = {
    subject: "admin-1", accountRef: "acct", scopes: [],
    authTime: Math.floor(NOW / 1000) - 60,
    expiresAt: Math.floor(NOW / 1000) + 3600,
  };
  const options = { now: NOW, sessionValidator: async () => ({ actor }) };
  const admin = async (path, init = {}, optionsOverride) => {
    const response = await handleAdminBackend(
      new Request(`https://admin.test${path}`, {
        ...init,
        headers: { "content-type": "application/json", ...(init.headers ?? {}) },
      }), env, optionsOverride ?? options);
    return { status: response.status, body: await response.json() };
  };
  const tokenFor = async (nodeRef, scopes) => {
    const token = `napi_test-${nodeRef}-${Math.random()}`;
    const hash = createHash("sha256").update(token).digest("hex");
    await f.db.prepare(
      `INSERT INTO platform_node_api_tokens
         (id, node_ref, token_hash, scopes_json, created_by, created_at)
       VALUES (?, ?, ?, ?, 'test', ?)`,
    ).bind(`tok-${nodeRef}-${scopes.join("-")}`, nodeRef, hash,
      JSON.stringify(scopes), iso(NOW)).run();
    return token;
  };
  return { ...f, env, actor, options, admin, tokenFor };
}

function rows({ machineOut = 100, hy2Out = 50 } = {}) {
  const out = [];
  for (const protocol of ["all", "vless", "hysteria2", "tuic"]) {
    for (const direction of ["in", "out"]) {
      if (protocol === "all" && direction === "out") {
        out.push({ protocol, direction, enabled: true, mbps: machineOut });
      } else if (protocol === "hysteria2" && direction === "out") {
        out.push({ protocol, direction, enabled: true, mbps: hy2Out });
      } else {
        out.push({ protocol, direction, enabled: false, mbps: null });
      }
    }
  }
  return out;
}
function baseRevisions(revision = 0) {
  const base = {};
  for (const protocol of ["all", "vless", "hysteria2", "tuic"]) {
    for (const direction of ["in", "out"]) {
      base[`${protocol}:${direction}`] = revision;
    }
  }
  return base;
}
const put = async (ctx, nodeRef, body, optionsOverride) => {
  const withVersion = { ...body };
  if (withVersion.baseVersion === undefined) {
    const got = await ctx.admin(
      `/api/admin/platform/nodes/${nodeRef}/rate-policy`);
    withVersion.baseVersion = got.body.version ?? 0;
  }
  return ctx.admin(
    `/api/admin/platform/nodes/${nodeRef}/rate-policy`,
    { method: "PUT", body: JSON.stringify(withVersion) },
    optionsOverride);
};

test("validateRateRows matrix", () => {
  assert.equal(validateRateRows(rows()).length, 8);
  assert.throws(() => validateRateRows(rows({ machineOut: 4 })),
    /invalid_rate_mbps/);
  assert.throws(() => validateRateRows(rows({ machineOut: 10001 })),
    /invalid_rate_mbps/);
  assert.throws(() => validateRateRows(rows({ hy2Out: 200 })),
    /rate_protocol_exceeds_machine/);
  const zero = rows();
  zero[0] = { ...zero[0], enabled: true, mbps: 0 };
  assert.throws(() => validateRateRows(zero), /invalid_rate_mbps/);
  assert.throws(() => validateRateRows(rows().slice(0, 7)),
    /invalid_rate_policy_rows/);
});

test("admin get/put, grayscale gate, conflict, audit", async (t) => {
  const ctx = await setup(t);
  const got = await ctx.admin(
    `/api/admin/platform/nodes/${JP}/rate-policy`);
  assert.equal(got.status, 200);
  assert.equal(got.body.grayscale, true);
  assert.equal(got.body.rows.length, 8);

  const saved = await put(ctx, JP, {
    rows: rows(), baseRevisions: baseRevisions(),
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const machine = saved.body.rows.find(
    (r) => r.protocol === "all" && r.direction === "out");
  assert.equal(machine.desiredMbps, 100);
  assert.equal(machine.revision, 1);
  assert.equal(machine.state, "saved");

  // Stale base revision conflicts, never overwrites.
  const conflict = await put(ctx, JP, {
    rows: rows({ machineOut: 200 }), baseRevisions: baseRevisions(),
  });
  assert.equal(conflict.status, 409);

  // Node outside the grayscale allowlist: PUT 403, GET still works.
  const denied = await put(ctx, OTHER, {
    rows: rows(), baseRevisions: baseRevisions(),
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, "rate_policy_not_enabled_for_node");
  const otherGet = await ctx.admin(
    `/api/admin/platform/nodes/${OTHER}/rate-policy`);
  assert.equal(otherGet.status, 200);
  assert.equal(otherGet.body.grayscale, false);

  // Unknown / third-party node ref is refused.
  const unknown = await put(ctx, "tpnode_deadbeef", {
    rows: rows(), baseRevisions: baseRevisions(),
  });
  assert.equal(unknown.status, 400);

  const audit = await ctx.db.prepare(
    `SELECT COUNT(*) AS n FROM platform_node_audit_log
      WHERE action = 'rate_policy.save'`).first();
  assert.equal(audit.n, 1);
});

test("admin write needs fresh MFA", async (t) => {
  const ctx = await setup(t);
  const stale = {
    ...ctx.options,
    sessionValidator: async () => ({
      actor: { ...ctx.actor, authTime: Math.floor(NOW / 1000) - 3600 },
    }),
  };
  const res = await put(ctx, JP, {
    rows: rows(), baseRevisions: baseRevisions(),
  }, stale);
  assert.equal(res.status, 403);
});

test("agent desired/receipt state machine + scope isolation", async (t) => {
  const ctx = await setup(t);
  await put(ctx, JP, { rows: rows(), baseRevisions: baseRevisions() });
  const jpToken = await ctx.tokenFor(JP, ["rate.read", "rate.receipt.write"]);
  const noScope = await ctx.tokenFor(OTHER, ["config.read"]);
  const auth = (token) => ({ authorization: `Bearer ${token}` });

  const denied = await handleNodeRateDesired(new Request(
    "https://x/v1/internal/node/rate-policy/desired",
    { headers: auth(noScope) }), ctx.env);
  assert.equal(denied.status, 403);

  const desiredRes = await handleNodeRateDesired(new Request(
    "https://x/v1/internal/node/rate-policy/desired",
    { headers: auth(jpToken) }), ctx.env);
  assert.equal(desiredRes.status, 200);
  const desired = await desiredRes.json();
  assert.equal(desired.nodeRef, JP);
  const machine = desired.rows.find(
    (r) => r.protocol === "all" && r.direction === "out");
  assert.equal(machine.state, "applying");

  // Receipt naming another node is refused.
  const cross = await handleNodeRateReceipt(new Request(
    "https://x/v1/internal/node/rate-policy/receipt", {
      method: "POST", headers: auth(jpToken),
      body: JSON.stringify({ nodeRef: OTHER, rows: [] }),
    }), ctx.env);
  assert.equal(cross.status, 403);

  // Readback mismatch fails; matching readback applies.
  const receipt = (readbackMbps) => handleNodeRateReceipt(new Request(
    "https://x/v1/internal/node/rate-policy/receipt", {
      method: "POST", headers: auth(jpToken),
      body: JSON.stringify({
        rows: [{
          protocol: "all", direction: "out", appliedRevision: 1,
          readbackMbps, result: "applied",
        }],
      }),
    }), ctx.env);
  const bad = await (await receipt(60)).json();
  assert.equal(bad.outcomes[0].outcome, "failed");
  const good = await (await receipt(100)).json();
  assert.equal(good.outcomes[0].outcome, "applied");
  const appliedRow = good.rows.find(
    (r) => r.protocol === "all" && r.direction === "out");
  assert.equal(appliedRow.appliedMbps, 100);
  assert.ok(appliedRow.watchdogExpiresAt);

  // Stale revision receipt is ignored, not applied.
  const stale = await handleNodeRateReceipt(new Request(
    "https://x/v1/internal/node/rate-policy/receipt", {
      method: "POST", headers: auth(jpToken),
      body: JSON.stringify({
        rows: [{
          protocol: "all", direction: "out", appliedRevision: 99,
          readbackMbps: 5, result: "applied",
        }],
      }),
    }), ctx.env);
  assert.equal((await stale.json()).outcomes[0].outcome, "stale");
});

test("watchdog release + alert sync fires and resolves", async (t) => {
  const ctx = await setup(t);
  await put(ctx, JP, { rows: rows(), baseRevisions: baseRevisions() });
  const token = await ctx.tokenFor(JP, ["rate.receipt.write"]);
  const res = await handleNodeRateReceipt(new Request(
    "https://x/v1/internal/node/rate-policy/receipt", {
      method: "POST", headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({
        rows: [{
          protocol: "all", direction: "out", appliedRevision: 1,
          readbackMbps: null, result: "watchdog_released",
        }],
      }),
    }), ctx.env);
  assert.equal(res.status, 200);

  const fired = await syncRatePolicyAlerts({
    db: ctx.db, env: ctx.env, now: new Date(NOW),
  });
  assert.equal(fired.desiredCount, 1);
  const alert = await ctx.db.prepare(
    `SELECT * FROM platform_ops_alerts
      WHERE kind = 'node_rate_policy' AND state = 'firing'`).first();
  assert.ok(alert);
  assert.equal(alert.severity, "P1");

  // Manual re-save (revision bump) clears the watchdog marker and
  // the next sync resolves the alert.
  const base = baseRevisions();
  base["all:out"] = 1;
  base["hysteria2:out"] = 1;
  const resaved = await put(ctx, JP, { rows: rows(), baseRevisions: base });
  assert.equal(resaved.status, 200, JSON.stringify(resaved.body));
  const resolved = await syncRatePolicyAlerts({
    db: ctx.db, env: ctx.env, now: new Date(NOW + 60_000),
  });
  assert.equal(resolved.desiredCount, 0);
  const after = await ctx.db.prepare(
    `SELECT state FROM platform_ops_alerts
      WHERE kind = 'node_rate_policy'`).first();
  assert.equal(after.state, "resolved");
});

test("old bandwidth route returns explicit 410", async (t) => {
  const ctx = await setup(t);
  const res = await ctx.admin(
    "/api/admin/third-party-subscriptions/distribution/bandwidth",
    { method: "PUT", body: JSON.stringify({}) });
  assert.equal(res.status, 410);
});

test("followup: concurrent whole-order save is atomic", async (t) => {
  const ctx = await setup(t);
  await put(ctx, JP, { rows: rows(), baseRevisions: baseRevisions() });
  const base = baseRevisions();
  base["all:out"] = 1; base["hysteria2:out"] = 1;
  const [a, b] = await Promise.all([
    put(ctx, JP, { rows: rows({ machineOut: 70, hy2Out: 60 }),
      baseRevisions: base, baseVersion: 1 }),
    put(ctx, JP, { rows: rows({ machineOut: 80, hy2Out: 80 }),
      baseRevisions: base, baseVersion: 1 }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const got = await ctx.admin(
    `/api/admin/platform/nodes/${JP}/rate-policy`);
  const machine = got.body.rows.find(
    (r) => r.protocol === "all" && r.direction === "out");
  const hy2 = got.body.rows.find(
    (r) => r.protocol === "hysteria2" && r.direction === "out");
  // Winner's pair only, never the 70/80 mix.
  assert.ok(
    (machine.desiredMbps === 70 && hy2.desiredMbps === 60)
    || (machine.desiredMbps === 80 && hy2.desiredMbps === 80),
    `${machine.desiredMbps}/${hy2.desiredMbps}`);
  assert.equal(got.body.version, 2);
  const audit = await ctx.db.prepare(
    `SELECT COUNT(*) AS n FROM platform_node_audit_log
      WHERE action = 'rate_policy.save'`).first();
  assert.equal(audit.n, 2);
});

test("followup: concurrent first-create, one 409", async (t) => {
  const ctx = await setup(t);
  const [a, b] = await Promise.all([
    put(ctx, JP, { rows: rows(), baseRevisions: baseRevisions(),
      baseVersion: 0 }),
    put(ctx, JP, { rows: rows({ machineOut: 90 }),
      baseRevisions: baseRevisions(), baseVersion: 0 }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const audit = await ctx.db.prepare(
    `SELECT COUNT(*) AS n FROM platform_node_audit_log
      WHERE action = 'rate_policy.save'`).first();
  assert.equal(audit.n, 1);
});

test("followup: revoke on allowlist removal + confirm + alert", async (t) => {
  const ctx = await setup(t);
  await put(ctx, JP, { rows: rows(), baseRevisions: baseRevisions() });
  const token = await ctx.tokenFor(JP, ["rate.read", "rate.receipt.write"]);
  const auth = { authorization: `Bearer ${token}` };
  const applied = await handleNodeRateReceipt(new Request(
    "https://x/v1/internal/node/rate-policy/receipt", {
      method: "POST", headers: auth,
      body: JSON.stringify({ rows: [{
        protocol: "all", direction: "out", appliedRevision: 1,
        readbackMbps: 100, result: "applied" }] }),
    }), ctx.env);
  assert.equal((await applied.json()).outcomes[0].outcome, "applied");
  // Removed from allowlist: desired reads disabled, alert fires
  // until removal is confirmed.
  ctx.env.RATE_POLICY_NODE_ALLOWLIST = "";
  const desired = await (await handleNodeRateDesired(new Request(
    "https://x/v1/internal/node/rate-policy/desired",
    { headers: auth }), ctx.env)).json();
  assert.equal(desired.revoked, true);
  assert.ok(desired.rows.every((r) => r.enabled === false));
  const fired = await syncRatePolicyAlerts({
    db: ctx.db, env: ctx.env, now: new Date(NOW) });
  assert.equal(fired.desiredCount, 1);
  const confirm = await handleNodeRateReceipt(new Request(
    "https://x/v1/internal/node/rate-policy/receipt", {
      method: "POST", headers: auth,
      body: JSON.stringify({ rows: [{
        protocol: "all", direction: "out", appliedRevision: 1,
        readbackMbps: 0, result: "applied" }] }),
    }), ctx.env);
  assert.equal((await confirm.json()).outcomes[0].outcome, "saved");
  const resolved = await syncRatePolicyAlerts({
    db: ctx.db, env: ctx.env, now: new Date(NOW + 60_000) });
  assert.equal(resolved.desiredCount, 0);
});

test("followup: 1Mbps readback 0 is not applied; dup receipt 400",
  async (t) => {
    const ctx = await setup(t);
    const one = rows({ machineOut: 5, hy2Out: 1 });
    await put(ctx, JP, { rows: one, baseRevisions: baseRevisions() });
    const token = await ctx.tokenFor(JP, ["rate.receipt.write"]);
    const auth = { authorization: `Bearer ${token}` };
    const receipt = (rowsBody) => handleNodeRateReceipt(new Request(
      "https://x/v1/internal/node/rate-policy/receipt", {
        method: "POST", headers: auth,
        body: JSON.stringify({ rows: rowsBody }),
      }), ctx.env);
    const zero = await (await receipt([{
      protocol: "hysteria2", direction: "out", appliedRevision: 1,
      readbackMbps: 0, result: "applied" }])).json();
    assert.equal(zero.outcomes[0].outcome, "failed");
    const dup = await receipt([
      { protocol: "hysteria2", direction: "out", appliedRevision: 1,
        readbackMbps: 1, result: "applied" },
      { protocol: "hysteria2", direction: "out", appliedRevision: 1,
        readbackMbps: 1, result: "applied" }]);
    assert.equal(dup.status, 400);
  });

test("followup: watchdog row locked in desired until re-save",
  async (t) => {
    const ctx = await setup(t);
    await put(ctx, JP, { rows: rows(), baseRevisions: baseRevisions() });
    const token = await ctx.tokenFor(JP, ["rate.read", "rate.receipt.write"]);
    const auth = { authorization: `Bearer ${token}` };
    await handleNodeRateReceipt(new Request(
      "https://x/v1/internal/node/rate-policy/receipt", {
        method: "POST", headers: auth,
        body: JSON.stringify({ rows: [{
          protocol: "all", direction: "out", appliedRevision: 1,
          readbackMbps: null, result: "watchdog_released" }] }),
      }), ctx.env);
    const desired = await (await handleNodeRateDesired(new Request(
      "https://x/v1/internal/node/rate-policy/desired",
      { headers: auth }), ctx.env)).json();
    const machine = desired.rows.find(
      (r) => r.protocol === "all" && r.direction === "out");
    assert.equal(machine.enabled, false);
    assert.equal(machine.locked, true);
    assert.equal(machine.storedState, "saved");
  });

test("followup: kill switch + retired node + relay four paths",
  async (t) => {
    const ctx = await setup(t);
    ctx.env.RATE_POLICY_ENABLED = "false";
    const off = await put(ctx, JP,
      { rows: rows(), baseRevisions: baseRevisions(), baseVersion: 0 });
    assert.equal(off.status, 403);
    assert.equal(off.body.error, "rate_policy_disabled");
    ctx.env.RATE_POLICY_ENABLED = "true";
    await ctx.db.prepare(
      "UPDATE platform_node_skeleton SET state = 'retired' WHERE node_ref = ?",
    ).bind(JP).run();
    const retired = await put(ctx, JP,
      { rows: rows(), baseRevisions: baseRevisions(), baseVersion: 0 });
    assert.equal(retired.status, 400);
    assert.equal(retired.body.error, "node_not_active");

    assert.equal(resolveRelayNodeRoute(
      `/api/read/v1/admin/platform/nodes/${JP}/rate-policy`).method, "GET");
    assert.equal(resolveRelayNodeRoute(
      `/api/write/v1/admin/platform/nodes/${JP}/rate-policy`).method, "PUT");
    assert.equal(resolveRelayNodeRoute(
      "/api/read/v1/internal/node/rate-policy/desired").workerPath,
      "/v1/internal/node/rate-policy/desired");
    assert.equal(resolveRelayNodeRoute(
      "/api/write/v1/internal/node/rate-policy/receipt").workerPath,
      "/v1/internal/node/rate-policy/receipt");
    assert.equal(resolveRelayNodeRoute(
      "/api/write/v1/internal/node/rate-policy/evil"), null);
    assert.equal(resolveRelayNodeRoute(
      `/api/read/v1/admin/platform/nodes/${JP}/rate-policy/extra`), null);
  });

test("B batch P2: disabled node receipt revoked like desired",
  async (t) => {
    const ctx = await setup(t);
    await put(ctx, JP, { rows: rows(), baseRevisions: baseRevisions() });
    const token = await ctx.tokenFor(JP,
      ["rate.read", "rate.receipt.write"]);
    const auth = { authorization: `Bearer ${token}` };
    const receipt = async (readbackMbps) => (await handleNodeRateReceipt(
      new Request("https://x/v1/internal/node/rate-policy/receipt", {
        method: "POST", headers: auth,
        body: JSON.stringify({ rows: [{
          protocol: "all", direction: "out", appliedRevision: 1,
          readbackMbps, result: "applied" }] }),
      }), ctx.env)).json();
    assert.equal((await receipt(100)).outcomes[0].outcome, "applied");
    await ctx.db.prepare(
      "UPDATE platform_node_skeleton SET state = 'disabled'"
      + " WHERE node_ref = ?",
    ).bind(JP).run();
    // Still shaping (readback 100) on a disabled node confirms
    // nothing; only zero readback closes the revocation.
    assert.equal((await receipt(100)).outcomes[0].outcome, "failed");
    assert.equal((await receipt(0)).outcomes[0].outcome, "saved");
    // Retired is stricter still: the per-node token itself
    // stops resolving, so no receipt can land at all.
    await ctx.db.prepare(
      "UPDATE platform_node_skeleton SET state = 'retired'"
      + " WHERE node_ref = ?",
    ).bind(JP).run();
    assert.equal((await receipt(0)).error.code, "unauthorized");
  });

test("sweep P1 (#1210): locked row stays locked on any receipt",
  async (t) => {
    const variants = [
      ["applied readback 0",
        { readbackMbps: 0, result: "applied" }],
      ["applied with readback",
        { readbackMbps: 100, result: "applied" }],
      ["failed",
        { readbackMbps: null, result: "failed",
          errorCode: "apply_failed" }],
      ["watchdog_released again",
        { readbackMbps: null, result: "watchdog_released" }],
    ];
    for (const [name, variant] of variants) {
      await t.test(name, async (st) => {
        const ctx = await setup(st);
        await put(ctx, JP,
          { rows: rows(), baseRevisions: baseRevisions() });
        const token = await ctx.tokenFor(JP,
          ["rate.read", "rate.receipt.write"]);
        const auth = { authorization: `Bearer ${token}` };
        const receipt = async (row) => (await handleNodeRateReceipt(
          new Request(
            "https://x/v1/internal/node/rate-policy/receipt", {
              method: "POST", headers: auth,
              body: JSON.stringify({ rows: [row] }),
            }), ctx.env)).json();
        const machine = {
          protocol: "all", direction: "out", appliedRevision: 1,
        };
        // Lock the row, then send the variant receipt: the
        // removal confirmation must not clear the lock.
        await receipt({ ...machine, readbackMbps: null,
          result: "watchdog_released" });
        const outcome = await receipt({ ...machine, ...variant });
        assert.equal(outcome.outcomes[0].outcome, "saved", name);
        const desired = await (await handleNodeRateDesired(
          new Request(
            "https://x/v1/internal/node/rate-policy/desired",
            { headers: auth }), ctx.env)).json();
        const row = desired.rows.find(
          (r) => r.protocol === "all" && r.direction === "out");
        assert.equal(row.enabled, false, name);
        assert.equal(row.locked, true, name);
        assert.equal(row.storedState, "saved", name);
        assert.equal(row.lastError, "watchdog_released", name);
        assert.equal(row.appliedMbps, null, name);
        // One audit row for the lock transition only; the
        // per-minute locked heartbeat adds none.
        const audit = await ctx.db.prepare(
          "SELECT COUNT(*) AS n FROM platform_node_audit_log"
          + " WHERE node_ref = ? AND action LIKE 'rate_policy.%'"
          + " AND action != 'rate_policy.save'",
        ).bind(JP).first();
        assert.equal(audit.n, 1, name);
      });
    }
  });
