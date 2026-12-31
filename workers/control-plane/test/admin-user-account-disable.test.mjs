// Admin user soft-disable/enable against a real Miniflare D1 with
// the real migrations (incl. 0044 audit) applied. Session injected;
// writes run in synthetic_only gate mode through the epoch-fenced
// batch. No deployment, no remote resources, no production data.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Miniflare } from "miniflare";
import { splitMigrationStatements } from "./helpers.mjs";
import { handleAdminBackend } from "../src/admin-backend-routes.mjs";
import {
  relayForwardHeaders, resolveRelayMoneyRoute,
} from "../src/relay-money-entry.mjs";

const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const MIGRATIONS = [
  "0001_accounts_slice.sql", "0002_write_idempotency.sql",
  "0003_agent_protocol_slice.sql", "0004_identity_bindings_slice.sql",
  "0005_writer_authority_guard_slice.sql",
  "0006_writer_authority_insert_guard_slice.sql",
  "0007_c1_delta_progress_guard_slice.sql",
  "0008_cognito_identity_bindings_slice.sql",
  "0011_admin_cognito_binding_per_surface.sql",
  "0020_writer_authority_global_slice.sql",
  "0034_desktop_web_login_slice.sql",
  "0044_account_admin_audit.sql",
];

const FIXTURE_DDL = [
  `CREATE TABLE checkout_candidate_marker (
     singleton INTEGER PRIMARY KEY, mode TEXT NOT NULL)`,
  `INSERT INTO checkout_candidate_marker VALUES (1, 'synthetic_only')`,
];

const ACCT = (id, status, metadata) =>
  `('${id}','owner-${id}','${status}','2026-12-01T00:00:00.000Z',`
  + `'2026-12-01T00:00:00.000Z','${JSON.stringify(metadata)}')`;

const SEED = [
  `INSERT INTO platform_accounts VALUES
     ${ACCT("acct-user-1", "active", { registrationSource: "self_service_portal" })},
     ${ACCT("acct-user-2", "active", { registrationSource: "self_service_cognito" })},
     ${ACCT("acct-suspended", "suspended", { registrationSource: "self_service_portal" })},
     ${ACCT("acct-disabled", "disabled", { registrationSource: "self_service_portal" })},
     ${ACCT("acct-actor", "active", { support_role: "super_admin" })},
     ${ACCT("acct-other-admin", "active", {})},
     ${ACCT("acct-issued", "active", { source: "platform-issue-subscription" })},
     ${ACCT("acct-link-sys", "active", { source: "admin_generated_link" })},
     ${ACCT("portal_user_20260604_009", "active", { registrationSource: "self_service_portal" })}`,
  // acct-other-admin holds an active cognito-admin binding.
  `INSERT INTO platform_identity_bindings
     (id, account_id, issuer_ref, subject_ref, status,
      created_at_ms, updated_at_ms, revoked_at_ms)
   VALUES ('bind-1','acct-other-admin','cognito-admin','sub-1','active',
           ${NOW - 1000}, ${NOW - 1000}, NULL)`,
  // Two live desktop sessions for acct-user-1, one already revoked.
  `INSERT INTO platform_desktop_sessions
     (id, account_id, binding_id, subject_ref, email, access_hash,
      access_expires_at_ms, refresh_hash, prev_refresh_hash,
      refresh_expires_at_ms, revoked_at_ms, created_at_ms, updated_at_ms)
   VALUES
     ('ds-1','acct-user-1','b1','s1','u@example.com','ah1',${NOW + 900000},
      'rh1',NULL,${NOW + 86400000},NULL,${NOW - 1000},${NOW - 1000}),
     ('ds-2','acct-user-1','b1','s1','u@example.com','ah2',${NOW + 900000},
      'rh2',NULL,${NOW + 86400000},NULL,${NOW - 1000},${NOW - 1000}),
     ('ds-3','acct-user-1','b1','s1','u@example.com','ah3',${NOW + 900000},
      'rh3',NULL,${NOW + 86400000},${NOW - 500},${NOW - 1000},${NOW - 500})`,
  `INSERT INTO platform_writer_authority_global
     (singleton, authority, phase, epoch, changed_at, receipt_ref)
   VALUES (1, 'BWH', 'FROZEN', 20, '2026-12-30T00:00:00.000Z', 'synth')`,
  `UPDATE platform_writer_authority_global
      SET authority='D1', phase='D1_ACTIVE', epoch=21,
          changed_at='2026-12-30T00:00:01.000Z' WHERE singleton=1`,
];

async function setup(actorOverrides = {}) {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } };",
    d1Databases: ["CONTROL_DB"],
  });
  const db = await mf.getD1Database("CONTROL_DB");
  try {
    for (const name of MIGRATIONS) {
      const sql = await readFile(
        new URL(`../migrations/${name}`, import.meta.url), "utf8");
      await db.batch(splitMigrationStatements(sql).map((s) => db.prepare(s)));
    }
    await db.batch([...FIXTURE_DDL, ...SEED].map((s) => db.prepare(s)));
  } catch (error) {
    await mf.dispose();
    throw error;
  }
  const env = {
    CONTROL_DB: db,
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
  };
  const actor = {
    subject: "admin-subject-1", accountRef: "acct-actor",
    scopes: ["wallet.write"], supportRole: "super_admin",
    authTime: Math.floor(NOW / 1000) - 60,
    expiresAt: Math.floor(NOW / 1000) + 3600,
    ...actorOverrides,
  };
  const options = { now: NOW, sessionValidator: async () => ({ actor }) };
  const call = async (path, body, init = {}) => {
    const response = await handleAdminBackend(
      new Request(`https://admin.test${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        ...init,
      }),
      env, options,
    );
    return { status: response.status, body: await response.json() };
  };
  const statusOf = async (id) => (await db.prepare(
    "SELECT status FROM platform_accounts WHERE id = ?").bind(id).first())?.status;
  const auditRows = async () => (await db.prepare(
    "SELECT * FROM platform_account_admin_audit ORDER BY created_at, account_id")
    .all()).results;
  return { mf, db, call, statusOf, auditRows };
}

const ROOT = "/api/admin/platform/user-monitor/accounts";

test("single disable flips status, revokes desktop sessions, audits; enable restores", async (t) => {
  const { mf, db, call, statusOf, auditRows } = await setup();
  t.after(() => mf.dispose());
  const off = await call(`${ROOT}/acct-user-1/disable`, { reason: "滥用举报核实" });
  assert.equal(off.status, 200);
  assert.deepEqual(off.body, {
    accountId: "acct-user-1", status: "disabled",
    previousStatus: "active", changed: true, sessionsRevoked: 2,
  });
  assert.equal(await statusOf("acct-user-1"), "disabled");
  const live = await db.prepare(
    `SELECT COUNT(*) AS n FROM platform_desktop_sessions
      WHERE account_id = 'acct-user-1' AND revoked_at_ms IS NULL`).first();
  assert.equal(live.n, 0);
  // Idempotent re-disable: no-op, no second audit row.
  const again = await call(`${ROOT}/acct-user-1/disable`, {});
  assert.equal(again.status, 200);
  assert.equal(again.body.changed, false);
  const on = await call(`${ROOT}/acct-user-1/enable`);
  assert.equal(on.status, 200);
  assert.deepEqual(on.body, {
    accountId: "acct-user-1", status: "active",
    previousStatus: "disabled", changed: true, sessionsRevoked: 0,
  });
  assert.equal(await statusOf("acct-user-1"), "active");
  const audit = await auditRows();
  assert.equal(audit.length, 2);
  assert.equal(audit[0].action, "disable");
  assert.equal(audit[0].actor_account_ref, "acct-actor");
  assert.equal(audit[0].previous_status, "active");
  assert.equal(audit[0].new_status, "disabled");
  assert.equal(audit[0].reason, "滥用举报核实");
  assert.equal(audit[0].sessions_revoked, 2);
  assert.equal(audit[1].action, "enable");
});

test("protected accounts refuse single disable with reason", async (t) => {
  const { mf, call, statusOf, auditRows } = await setup();
  t.after(() => mf.dispose());
  const cases = [
    ["acct-actor", "self"],
    ["portal_user_20260604_009", "protected_account"],
    ["acct-other-admin", "protected_admin"],
    ["acct-issued", "protected_issuance"],
    ["acct-link-sys", "protected_issuance"],
  ];
  for (const [id, reason] of cases) {
    const res = await call(`${ROOT}/${id}/disable`, {});
    assert.equal(res.status, 403, id);
    assert.deepEqual(res.body, { error: "account_protected", reason });
    assert.equal(await statusOf(id), "active", id);
  }
  assert.equal((await auditRows()).length, 0);
});

test("batch disable skips protected/not-found and reports each", async (t) => {
  const { mf, call, statusOf, auditRows } = await setup();
  t.after(() => mf.dispose());
  const res = await call(`${ROOT}/batch-disable`, {
    accountIds: [
      "acct-user-1", "acct-user-2", "acct-actor", "acct-issued",
      "portal_user_20260604_009", "acct-missing", "acct-user-1",
      "acct-disabled",
    ],
    reason: "批量治理",
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.action, "disable");
  assert.deepEqual(res.body.summary, {
    requested: 7, changed: 2, unchanged: 1, skipped: 4,
  });
  assert.deepEqual(
    res.body.skipped.map((s) => [s.accountId, s.reason]),
    [
      ["acct-actor", "self"],
      ["acct-issued", "protected_issuance"],
      ["portal_user_20260604_009", "protected_account"],
      ["acct-missing", "not_found"],
    ],
  );
  const byId = new Map(res.body.results.map((r) => [r.accountId, r]));
  assert.equal(byId.get("acct-user-1").status, "disabled");
  assert.equal(byId.get("acct-user-1").changed, true);
  assert.equal(byId.get("acct-disabled").changed, false);
  assert.equal(await statusOf("acct-user-2"), "disabled");
  assert.equal(await statusOf("acct-actor"), "active");
  assert.equal((await auditRows()).length, 2);
  // Batch enable restores both.
  const back = await call(`${ROOT}/batch-enable`, {
    accountIds: ["acct-user-1", "acct-user-2", "acct-suspended"],
  });
  assert.equal(back.status, 200);
  assert.deepEqual(back.body.summary, {
    requested: 3, changed: 2, unchanged: 0, skipped: 1,
  });
  assert.deepEqual(back.body.skipped, [
    { accountId: "acct-suspended", reason: "account_suspended" },
  ]);
  assert.equal(await statusOf("acct-user-1"), "active");
});

test("suspended: disable allowed, enable is 409", async (t) => {
  const { mf, call, statusOf } = await setup();
  t.after(() => mf.dispose());
  const enable = await call(`${ROOT}/acct-suspended/enable`, {});
  assert.equal(enable.status, 409);
  assert.deepEqual(enable.body, { error: "account_suspended" });
  const disable = await call(`${ROOT}/acct-suspended/disable`, {});
  assert.equal(disable.status, 200);
  assert.equal(disable.body.previousStatus, "suspended");
  assert.equal(await statusOf("acct-suspended"), "disabled");
});

test("fresh MFA and role gates fail closed with zero writes", async (t) => {
  const stale = await setup({ authTime: Math.floor(NOW / 1000) - 3600 });
  t.after(() => stale.mf.dispose());
  const res = await stale.call(`${ROOT}/acct-user-1/disable`, {});
  assert.equal(res.status, 403);
  assert.deepEqual(res.body, { error: "admin_fresh_mfa_required" });
  assert.equal(await stale.statusOf("acct-user-1"), "active");

  const support = await setup({ supportRole: "support_agent", scopes: [] });
  t.after(() => support.mf.dispose());
  const denied = await support.call(`${ROOT}/acct-user-1/disable`, {});
  assert.equal(denied.status, 403);
  assert.deepEqual(denied.body, { error: "user_admin_forbidden" });
  assert.equal(await support.statusOf("acct-user-1"), "active");
  assert.equal((await support.auditRows()).length, 0);
});

test("validation: unknown account, bad body, wrong method", async (t) => {
  const { mf, call } = await setup();
  t.after(() => mf.dispose());
  const missing = await call(`${ROOT}/acct-nope/disable`, {});
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, { error: "account_not_found" });
  const badKey = await call(`${ROOT}/acct-user-1/disable`, { hard: true });
  assert.equal(badKey.status, 400);
  const emptyBatch = await call(`${ROOT}/batch-disable`, { accountIds: [] });
  assert.equal(emptyBatch.status, 400);
  const hugeBatch = await call(`${ROOT}/batch-disable`, {
    accountIds: Array.from({ length: 101 }, (_, i) => `acct-${i}`),
  });
  assert.equal(hugeBatch.status, 400);
  const get = await call(`${ROOT}/acct-user-1/disable`, undefined, { method: "GET" });
  assert.equal(get.status, 405);
});

test("relay whitelist: exact user_admin_write entries only", () => {
  const single = resolveRelayMoneyRoute(
    "/api/write/v1/admin/platform/user-monitor/accounts/acct-1/disable", "");
  assert.deepEqual(single, {
    workerPath: "/api/admin/platform/user-monitor/accounts/acct-1/disable",
    kind: "user_admin_write", method: "POST",
  });
  const batch = resolveRelayMoneyRoute(
    "/api/write/v1/admin/platform/user-monitor/accounts/batch-disable", "");
  assert.equal(batch.kind, "user_admin_write");
  assert.equal(
    batch.workerPath,
    "/api/admin/platform/user-monitor/accounts/batch-disable");
  // No query, no other actions, no read entry.
  assert.equal(resolveRelayMoneyRoute(
    "/api/write/v1/admin/platform/user-monitor/accounts/acct-1/disable",
    "?x=1"), null);
  assert.equal(resolveRelayMoneyRoute(
    "/api/write/v1/admin/platform/user-monitor/accounts/acct-1/delete",
    ""), null);
  assert.equal(resolveRelayMoneyRoute(
    "/api/read/v1/admin/platform/user-monitor/accounts/acct-1/disable",
    ""), null);
  const headers = relayForwardHeaders("user_admin_write", {
    authorization: "Bearer x", cookie: "session=y", origin: "https://a",
  });
  assert.deepEqual(headers, {
    "content-type": "application/json", authorization: "Bearer x",
  });
});
