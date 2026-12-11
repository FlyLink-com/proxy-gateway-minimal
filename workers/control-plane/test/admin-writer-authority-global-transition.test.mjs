// Worker fencing batch 3: Admin global transition route
// (POST /api/admin/writer-authority/global/transition) against a real
// Miniflare D1 with the real migrations applied (0020 global tables,
// empty until seeded). Session is injected (sessionValidator) the same
// way admin-money-routes tests do it; the fresh-MFA unit itself
// (requireAdminMoneySession: stale auth_time -> admin_money_forbidden)
// is covered by admin-auth-bff.test.mjs. No deployment, no remote
// resources, no production state.
import assert from "node:assert/strict";
import test from "node:test";
import { createWorker } from "./helpers.mjs";
import {
  WRITER_AUTHORITY_GLOBAL_TRANSITION_PATH,
  buildGlobalTransitionLogEntry,
  handleAdminWriterAuthorityGlobalTransition,
  validateGlobalTransitionBody,
} from "../src/admin-writer-authority-routes.mjs";
import { WriterAuthorityGlobalRepository } from "../src/writer-authority-global.mjs";

const NOW = Date.parse("2026-12-12T12:00:00.000Z");
const NOW_ISO = new Date(NOW).toISOString();
const FREEZE = "c".repeat(64);
const SNAPSHOT = "b".repeat(64);
const OTHER_DIGEST = "a".repeat(64);
const ACTOR = { accountRef: "acct-admin-1", scopes: ["wallet.write"] };

const SEED_SQL =
  "INSERT INTO platform_writer_authority_global " +
  "(singleton, authority, phase, epoch, changed_at, receipt_ref) " +
  "VALUES (1, 'BWH', 'FROZEN', 20, '2026-12-12T00:00:00.000Z', '" + FREEZE + "')";

async function seedFrozen(db, receiptRef = FREEZE) {
  await db.prepare(
    "INSERT INTO platform_writer_authority_global " +
    "(singleton, authority, phase, epoch, changed_at, receipt_ref) " +
    "VALUES (1, 'BWH', 'FROZEN', 20, '2026-12-12T00:00:00.000Z', ?)",
  ).bind(receiptRef).run();
}

async function readGlobal(db) {
  return db.prepare(
    "SELECT authority, phase, epoch, receipt_ref FROM platform_writer_authority_global WHERE singleton = 1",
  ).first();
}

async function readGate(db) {
  return (await db.prepare(
    "SELECT accepted_epoch FROM platform_writer_gate_global WHERE singleton = 1",
  ).first()).accepted_epoch;
}

function body(from, to, receiptOverrides = {}) {
  return {
    receipt: {
      transitionId: "takeover-global-1",
      approver: "yi",
      freezeDigest: FREEZE,
      snapshotDigest: SNAPSHOT,
      bwh: { authority: "BWH", phase: "FROZEN", epoch: 20 },
      ...receiptOverrides,
    },
    from,
    to,
  };
}

function frozenToActive(overrides = {}) {
  return body(
    { authority: "BWH", phase: "FROZEN", epoch: 20 },
    { authority: "D1", phase: "D1_ACTIVE", epoch: 21 },
    overrides,
  );
}

function call(requestBody, env, options = {}) {
  const request = new Request(
    "https://worker.test" + WRITER_AUTHORITY_GLOBAL_TRANSITION_PATH,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof requestBody === "string" ? requestBody : JSON.stringify(requestBody),
    },
  );
  return handleAdminWriterAuthorityGlobalTransition(request, env, {
    now: NOW,
    sessionValidator: async () => ({ actor: ACTOR }),
    ...options,
  });
}

async function json(response) {
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  return response.json();
}

test("transition route: write gate off refuses with zero writes (unset and 'false')", async (t) => {
  for (const flag of [undefined, "false", "0", "TRUE"]) {
    const { mf, db } = await createWorker({ seed: false });
    t.after(() => mf.dispose());
    await seedFrozen(db);
    const env = { CONTROL_DB: db };
    if (flag !== undefined) env.WRITER_AUTHORITY_WRITE_ENABLED = flag;
    const response = await call(frozenToActive(), env);
    assert.equal(response.status, 503);
    assert.deepEqual(await json(response), { error: "writer_authority_write_not_enabled" });
    // Nothing moved: the row is still the FROZEN/20 seed.
    assert.deepEqual(await readGlobal(db), {
      authority: "BWH", phase: "FROZEN", epoch: 20, receipt_ref: FREEZE,
    });
  }
});

test("transition route: missing CONTROL_DB refuses before the gate", async (t) => {
  const response = await call(frozenToActive(), {});
  assert.equal(response.status, 503);
  assert.deepEqual(await json(response), { error: "source_unavailable" });
});

test("transition route: a rejected session is passed through (stale MFA stand-in), and no-validator delegates to requireAdminMoneySession", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await seedFrozen(db);
  const env = { CONTROL_DB: db, WRITER_AUTHORITY_WRITE_ENABLED: "true" };

  // Stale-MFA session (the validator stands in for requireAdminMoneySession,
  // whose stale-auth_time rejection is unit-covered in admin-auth-bff).
  const denied = await call(frozenToActive(), env, {
    sessionValidator: async () => ({
      response: new Response(JSON.stringify({ error: { code: "admin_money_forbidden" } }), {
        status: 403, headers: { "content-type": "application/json; charset=utf-8" },
      }),
    }),
  });
  assert.equal(denied.status, 403);
  assert.deepEqual(await json(denied), { error: { code: "admin_money_forbidden" } });
  assert.deepEqual(await readGlobal(db), {
    authority: "BWH", phase: "FROZEN", epoch: 20, receipt_ref: FREEZE,
  });

  // No injected validator: the route must go through requireAdminMoneySession,
  // which fails closed here (no Cognito admin config in env) instead of
  // letting the request through.
  const noValidator = await handleAdminWriterAuthorityGlobalTransition(
    new Request("https://worker.test" + WRITER_AUTHORITY_GLOBAL_TRANSITION_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(frozenToActive()),
    }),
    env,
    { now: NOW },
  );
  assert.equal(noValidator.status, 503);
  assert.deepEqual(await json(noValidator), { error: { code: "admin_auth_unavailable" } });
});

test("transition route: non-POST methods are refused", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const env = { CONTROL_DB: db, WRITER_AUTHORITY_WRITE_ENABLED: "true" };
  for (const method of ["GET", "PUT", "DELETE"]) {
    const response = await handleAdminWriterAuthorityGlobalTransition(
      new Request("https://worker.test" + WRITER_AUTHORITY_GLOBAL_TRANSITION_PATH, { method }),
      env,
      { now: NOW, sessionValidator: async () => ({ actor: ACTOR }) },
    );
    assert.equal(response.status, 405);
    assert.deepEqual(await json(response), { error: "method_not_allowed" });
  }
});

test("transition route: malformed bodies are refused before any read", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await seedFrozen(db);
  const env = { CONTROL_DB: db, WRITER_AUTHORITY_WRITE_ENABLED: "true" };
  const badBodies = [
    "not json{",
    { receipt: frozenToActive().receipt, from: { authority: "BWH", phase: "FROZEN", epoch: 20 } },
    frozenToActive({ freezeDigest: "not-hex" }),
    frozenToActive({ snapshotDigest: "b".repeat(63) }),
    frozenToActive({ transitionId: "" }),
    frozenToActive({ approver: "" }),
    // (A BWH snapshot disagreeing with `from` is shape-valid and is
    // refused later as 409 crosscheck_mismatch, not 400 -- see the
    // activation cross-check test below.)
    // Epoch must be exactly +1.
    body({ authority: "BWH", phase: "FROZEN", epoch: 20 }, { authority: "D1", phase: "D1_ACTIVE", epoch: 22 }),
    body({ authority: "BWH", phase: "FROZEN", epoch: 20 }, { authority: "D1", phase: "D1_ACTIVE", epoch: 20 }),
    // Authority must match the phase.
    body({ authority: "D1", phase: "FROZEN", epoch: 20 }, { authority: "D1", phase: "D1_ACTIVE", epoch: 21 }),
    // Illegal pair (RECOVERY -> BWH_ACTIVE is sealed; D1_ACTIVE -> FROZEN
    // is not a legal transition).
    body({ authority: "D1", phase: "D1_ACTIVE", epoch: 21 }, { authority: "BWH", phase: "FROZEN", epoch: 22 }),
    body({ authority: "D1", phase: "RECOVERY", epoch: 22 }, { authority: "BWH", phase: "BWH_ACTIVE", epoch: 23 }),
    // Extra keys are refused (exact-keys body contract).
    { ...frozenToActive(), extra: 1 },
    { ...frozenToActive(), receipt: { ...frozenToActive().receipt, extra: 1 } },
  ];
  for (const bad of badBodies) {
    const response = await call(bad, env);
    assert.equal(response.status, 400, JSON.stringify(bad));
    assert.deepEqual(await json(response), { error: "invalid_body" });
  }
  assert.equal(validateGlobalTransitionBody(frozenToActive())?.to.epoch, 21);
  assert.equal(validateGlobalTransitionBody({}), null);
  // The row is untouched after every refusal.
  assert.deepEqual(await readGlobal(db), {
    authority: "BWH", phase: "FROZEN", epoch: 20, receipt_ref: FREEZE,
  });
});

test("transition route: empty global table fails closed (takeover not done yet)", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const env = { CONTROL_DB: db, WRITER_AUTHORITY_WRITE_ENABLED: "true" };
  const response = await call(frozenToActive(), env);
  assert.equal(response.status, 503);
  assert.deepEqual(await json(response), { error: "writer_authority_global_unavailable" });
});

test("transition route: from-state mismatch with the live row refuses (409)", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await seedFrozen(db);
  const env = { CONTROL_DB: db, WRITER_AUTHORITY_WRITE_ENABLED: "true" };
  // The live row is FROZEN/20; the request claims FROZEN/19 -> D1_ACTIVE/20.
  const response = await call(body(
    { authority: "BWH", phase: "FROZEN", epoch: 19 },
    { authority: "D1", phase: "D1_ACTIVE", epoch: 20 },
  ), env);
  assert.equal(response.status, 409);
  assert.deepEqual(await json(response), { error: "writer_authority_global_state_mismatch" });
  assert.deepEqual(await readGlobal(db), {
    authority: "BWH", phase: "FROZEN", epoch: 20, receipt_ref: FREEZE,
  });
});

test("transition route: activation cross-check refuses a BWH snapshot that disagrees with the live row", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await seedFrozen(db);
  const env = { CONTROL_DB: db, WRITER_AUTHORITY_WRITE_ENABLED: "true" };
  // Coordinator attests BWH at FROZEN/19 while the live D1 seed is FROZEN/20.
  const staleBwh = await call(frozenToActive({
    bwh: { authority: "BWH", phase: "FROZEN", epoch: 19 },
  }), env);
  assert.equal(staleBwh.status, 409);
  assert.deepEqual(await json(staleBwh), { error: "writer_authority_global_crosscheck_mismatch" });

  // Coordinator attests the right BWH row but a different freeze digest
  // than the seed row's receiptRef.
  const wrongDigest = await call(frozenToActive({ freezeDigest: OTHER_DIGEST }), env);
  assert.equal(wrongDigest.status, 409);
  assert.deepEqual(await json(wrongDigest), { error: "writer_authority_global_crosscheck_mismatch" });
  assert.deepEqual(await readGlobal(db), {
    authority: "BWH", phase: "FROZEN", epoch: 20, receipt_ref: FREEZE,
  });
});

test("transition route: FROZEN/20 -> D1_ACTIVE/21 activation succeeds with a pinned coordinator-log entry", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await seedFrozen(db);
  const env = { CONTROL_DB: db, WRITER_AUTHORITY_WRITE_ENABLED: "true" };
  const response = await call(frozenToActive(), env);
  assert.equal(response.status, 200);
  const payload = await json(response);
  const expectedEntry = await buildGlobalTransitionLogEntry({
    previousDigest: FREEZE,
    transitionId: "takeover-global-1",
    from: { authority: "BWH", phase: "FROZEN", epoch: 20 },
    to: { authority: "D1", phase: "D1_ACTIVE", epoch: 21 },
    receiptRef: FREEZE,
    gateRefs: { acceptedEpoch: 0, globalEpoch: 21 },
    createdAt: NOW_ISO,
  });
  assert.deepEqual(payload, {
    ok: true,
    transition: {
      transitionId: "takeover-global-1",
      from: { authority: "BWH", phase: "FROZEN", epoch: 20 },
      to: { authority: "D1", phase: "D1_ACTIVE", epoch: 21 },
      approver: "yi",
      actor: "acct-admin-1",
    },
    coordinatorLog: expectedEntry,
    gate: { acceptedEpoch: 0, globalEpoch: 21 },
  });
  assert.match(payload.coordinatorLog.receiptDigest, /^[0-9a-f]{64}$/);
  // The row moved, the seed receiptRef is preserved, the gate is untouched.
  assert.deepEqual(await readGlobal(db), {
    authority: "D1", phase: "D1_ACTIVE", epoch: 21, receipt_ref: FREEZE,
  });
  assert.equal(await readGate(db), 0);

  // Replaying the same body now refuses: `from` no longer matches the
  // live row (no double activation).
  const replay = await call(frozenToActive(), env);
  assert.equal(replay.status, 409);
  assert.deepEqual(await json(replay), { error: "writer_authority_global_state_mismatch" });
});

test("transition route: post-activation D1_ACTIVE/21 -> RECOVERY/22 succeeds without BWH equality (BWH is a frozen mirror now)", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await seedFrozen(db);
  const env = { CONTROL_DB: db, WRITER_AUTHORITY_WRITE_ENABLED: "true" };
  const first = await call(frozenToActive(), env);
  assert.equal(first.status, 200);
  // The receipt still carries the BWH snapshot (FROZEN/20) for audit, but
  // it no longer has to equal the live D1 row: BWH stopped tracking D1
  // epochs at the switch.
  const second = await call(body(
    { authority: "D1", phase: "D1_ACTIVE", epoch: 21 },
    { authority: "D1", phase: "RECOVERY", epoch: 22 },
  ), env);
  assert.equal(second.status, 200);
  const payload = await json(second);
  assert.equal(payload.transition.to.phase, "RECOVERY");
  assert.equal(payload.transition.to.epoch, 22);
  assert.equal(payload.coordinatorLog.previousDigest, FREEZE);
  assert.deepEqual(await readGlobal(db), {
    authority: "D1", phase: "RECOVERY", epoch: 22, receipt_ref: FREEZE,
  });
});

test("transition route: the D1 trigger aborts an illegal transition even if the route pre-check is bypassed", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await seedFrozen(db);
  // Direct UPDATE past the route: FROZEN -> D1_ACTIVE is legal, but
  // jumping the epoch (20 -> 22) and switching to BWH_ACTIVE from
  // D1_ACTIVE are both refused by the trigger itself.
  await assert.rejects(
    db.prepare(
      "UPDATE platform_writer_authority_global SET phase = 'D1_ACTIVE', authority = 'D1', epoch = 22 WHERE singleton = 1",
    ).run(),
    /writer_authority_global_transition_denied/,
  );
  await db.prepare(
    "UPDATE platform_writer_authority_global SET phase = 'D1_ACTIVE', authority = 'D1', epoch = 21 WHERE singleton = 1",
  ).run();
  await assert.rejects(
    db.prepare(
      "UPDATE platform_writer_authority_global SET phase = 'BWH_ACTIVE', authority = 'BWH', epoch = 22 WHERE singleton = 1",
    ).run(),
    /writer_authority_global_transition_denied/,
  );
  // A second seed INSERT is refused exactly-once by the insert guard.
  await assert.rejects(db.prepare(SEED_SQL).run(), /writer_authority_global_insert_denied/);
  assert.deepEqual(await readGlobal(db), {
    authority: "D1", phase: "D1_ACTIVE", epoch: 21, receipt_ref: FREEZE,
  });
});

test("currentGlobalWithReceipt: returns the seed receiptRef, fails closed on an empty table", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new WriterAuthorityGlobalRepository(db);
  await assert.rejects(repo.currentGlobalWithReceipt(), (err) =>
    err.code === "writer_authority_global_unavailable");
  await seedFrozen(db);
  assert.deepEqual(await repo.currentGlobalWithReceipt(), {
    authority: "BWH", phase: "FROZEN", epoch: 20, receiptRef: FREEZE,
  });
  // The batch 2 shape is unchanged by the new reader.
  assert.deepEqual(await repo.currentGlobal(), {
    authority: "BWH", phase: "FROZEN", epoch: 20,
  });
});
