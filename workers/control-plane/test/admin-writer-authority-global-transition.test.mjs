// Worker fencing batch 3 + route B (Yi 2026-12-12): Admin global
// transition route. Seed is D1/RECOVERY/20; activation is
// RECOVERY -> D1_ACTIVE/21 while the gate is still 0.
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
  "VALUES (1, 'D1', 'RECOVERY', 20, '2026-12-12T00:00:00.000Z', '" + FREEZE + "')";

async function seedRecovery(db, receiptRef = FREEZE) {
  await db.prepare(
    "INSERT INTO platform_writer_authority_global " +
    "(singleton, authority, phase, epoch, changed_at, receipt_ref) " +
    "VALUES (1, 'D1', 'RECOVERY', 20, '2026-12-12T00:00:00.000Z', ?)",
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
      bwh: { authority: "D1", phase: "RECOVERY", epoch: 20 },
      ...receiptOverrides,
    },
    from,
    to,
  };
}

function recoveryToActive(overrides = {}) {
  return body(
    { authority: "D1", phase: "RECOVERY", epoch: 20 },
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
    await seedRecovery(db);
    const env = { CONTROL_DB: db };
    if (flag !== undefined) env.WRITER_AUTHORITY_WRITE_ENABLED = flag;
    const response = await call(recoveryToActive(), env);
    assert.equal(response.status, 503);
    assert.deepEqual(await json(response), { error: "writer_authority_write_not_enabled" });
    // Nothing moved: the row is still the RECOVERY/20 seed.
    assert.deepEqual(await readGlobal(db), {
      authority: "D1", phase: "RECOVERY", epoch: 20, receipt_ref: FREEZE,
    });
  }
});

test("transition route: missing CONTROL_DB refuses before the gate", async (t) => {
  const response = await call(recoveryToActive(), {});
  assert.equal(response.status, 503);
  assert.deepEqual(await json(response), { error: "source_unavailable" });
});

test("transition route: a rejected session is passed through (stale MFA stand-in), and no-validator delegates to requireAdminMoneySession", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await seedRecovery(db);
  const env = { CONTROL_DB: db, WRITER_AUTHORITY_WRITE_ENABLED: "true" };

  // Stale-MFA session (the validator stands in for requireAdminMoneySession,
  // whose stale-auth_time rejection is unit-covered in admin-auth-bff).
  const denied = await call(recoveryToActive(), env, {
    sessionValidator: async () => ({
      response: new Response(JSON.stringify({ error: { code: "admin_money_forbidden" } }), {
        status: 403, headers: { "content-type": "application/json; charset=utf-8" },
      }),
    }),
  });
  assert.equal(denied.status, 403);
  assert.deepEqual(await json(denied), { error: { code: "admin_money_forbidden" } });
  assert.deepEqual(await readGlobal(db), {
    authority: "D1", phase: "RECOVERY", epoch: 20, receipt_ref: FREEZE,
  });

  // No injected validator: the route must go through requireAdminMoneySession,
  // which fails closed here (no Cognito admin config in env) instead of
  // letting the request through.
  const noValidator = await handleAdminWriterAuthorityGlobalTransition(
    new Request("https://worker.test" + WRITER_AUTHORITY_GLOBAL_TRANSITION_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(recoveryToActive()),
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
  await seedRecovery(db);
  const env = { CONTROL_DB: db, WRITER_AUTHORITY_WRITE_ENABLED: "true" };
  const badBodies = [
    "not json{",
    { receipt: recoveryToActive().receipt, from: { authority: "D1", phase: "RECOVERY", epoch: 20 } },
    recoveryToActive({ freezeDigest: "not-hex" }),
    recoveryToActive({ snapshotDigest: "b".repeat(63) }),
    recoveryToActive({ transitionId: "" }),
    recoveryToActive({ approver: "" }),
    // (A BWH snapshot disagreeing with `from` is shape-valid and is
    // refused later as 409 crosscheck_mismatch, not 400 -- see the
    // activation cross-check test below.)
    // Epoch must be exactly +1.
    body({ authority: "D1", phase: "RECOVERY", epoch: 20 }, { authority: "D1", phase: "D1_ACTIVE", epoch: 22 }),
    body({ authority: "D1", phase: "RECOVERY", epoch: 20 }, { authority: "D1", phase: "D1_ACTIVE", epoch: 20 }),
    // Authority must match the phase.
    body({ authority: "BWH", phase: "RECOVERY", epoch: 20 }, { authority: "D1", phase: "D1_ACTIVE", epoch: 21 }),
    // Illegal pair (RECOVERY -> BWH_ACTIVE is sealed; D1_ACTIVE -> FROZEN
    // is not a legal transition).
    body({ authority: "D1", phase: "D1_ACTIVE", epoch: 21 }, { authority: "BWH", phase: "FROZEN", epoch: 22 }),
    body({ authority: "D1", phase: "RECOVERY", epoch: 22 }, { authority: "BWH", phase: "BWH_ACTIVE", epoch: 23 }),
    // Extra keys are refused (exact-keys body contract).
    { ...recoveryToActive(), extra: 1 },
    { ...recoveryToActive(), receipt: { ...recoveryToActive().receipt, extra: 1 } },
  ];
  for (const bad of badBodies) {
    const response = await call(bad, env);
    assert.equal(response.status, 400, JSON.stringify(bad));
    assert.deepEqual(await json(response), { error: "invalid_body" });
  }
  assert.equal(validateGlobalTransitionBody(recoveryToActive())?.to.epoch, 21);
  assert.equal(validateGlobalTransitionBody({}), null);
  // The row is untouched after every refusal.
  assert.deepEqual(await readGlobal(db), {
    authority: "D1", phase: "RECOVERY", epoch: 20, receipt_ref: FREEZE,
  });
});

test("transition route: empty global table fails closed (takeover not done yet)", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const env = { CONTROL_DB: db, WRITER_AUTHORITY_WRITE_ENABLED: "true" };
  const response = await call(recoveryToActive(), env);
  assert.equal(response.status, 503);
  assert.deepEqual(await json(response), { error: "writer_authority_global_unavailable" });
});

test("transition route: from-state mismatch with the live row refuses (409)", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await seedRecovery(db);
  const env = { CONTROL_DB: db, WRITER_AUTHORITY_WRITE_ENABLED: "true" };
  // The live row is RECOVERY/20; the request claims RECOVERY/19 -> D1_ACTIVE/20.
  const response = await call(body(
    { authority: "D1", phase: "RECOVERY", epoch: 19 },
    { authority: "D1", phase: "D1_ACTIVE", epoch: 20 },
  ), env);
  assert.equal(response.status, 409);
  assert.deepEqual(await json(response), { error: "writer_authority_global_state_mismatch" });
  assert.deepEqual(await readGlobal(db), {
    authority: "D1", phase: "RECOVERY", epoch: 20, receipt_ref: FREEZE,
  });
});

test("transition route: activation cross-check refuses a BWH snapshot that disagrees with the live row", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await seedRecovery(db);
  const env = { CONTROL_DB: db, WRITER_AUTHORITY_WRITE_ENABLED: "true" };
  // Coordinator attests BWH at RECOVERY/19 while the live D1 seed is RECOVERY/20.
  const staleBwh = await call(recoveryToActive({
    bwh: { authority: "D1", phase: "RECOVERY", epoch: 19 },
  }), env);
  assert.equal(staleBwh.status, 409);
  assert.deepEqual(await json(staleBwh), { error: "writer_authority_global_crosscheck_mismatch" });

  // Coordinator attests the right BWH row but a different freeze digest
  // than the seed row's receiptRef.
  const wrongDigest = await call(recoveryToActive({ freezeDigest: OTHER_DIGEST }), env);
  assert.equal(wrongDigest.status, 409);
  assert.deepEqual(await json(wrongDigest), { error: "writer_authority_global_crosscheck_mismatch" });
  assert.deepEqual(await readGlobal(db), {
    authority: "D1", phase: "RECOVERY", epoch: 20, receipt_ref: FREEZE,
  });
});

test("transition route route B: RECOVERY/20 -> D1_ACTIVE/21 activation succeeds with a pinned coordinator-log entry", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await seedRecovery(db);
  const env = { CONTROL_DB: db, WRITER_AUTHORITY_WRITE_ENABLED: "true" };
  const response = await call(recoveryToActive(), env);
  assert.equal(response.status, 200);
  const payload = await json(response);
  const expectedEntry = await buildGlobalTransitionLogEntry({
    previousDigest: FREEZE,
    transitionId: "takeover-global-1",
    from: { authority: "D1", phase: "RECOVERY", epoch: 20 },
    to: { authority: "D1", phase: "D1_ACTIVE", epoch: 21 },
    receiptRef: FREEZE,
    gateRefs: { acceptedEpoch: 0, globalEpoch: 21 },
    createdAt: NOW_ISO,
  });
  assert.deepEqual(payload, {
    ok: true,
    transition: {
      transitionId: "takeover-global-1",
      from: { authority: "D1", phase: "RECOVERY", epoch: 20 },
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
  const replay = await call(recoveryToActive(), env);
  assert.equal(replay.status, 409);
  assert.deepEqual(await json(replay), { error: "writer_authority_global_state_mismatch" });
});

test("transition route: post-activation RECOVERY round-trip succeeds without BWH equality once the gate has advanced (BWH is a RECOVERY/20 mirror now)", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await seedRecovery(db);
  const env = { CONTROL_DB: db, WRITER_AUTHORITY_WRITE_ENABLED: "true" };
  const first = await call(recoveryToActive(), env);
  assert.equal(first.status, 200);
  // First money write under the global domain advances the gate to 21
  // (gate update guard pins it to the live D1_ACTIVE epoch).
  await db.prepare(
    "UPDATE platform_writer_gate_global SET accepted_epoch = 21 WHERE singleton = 1",
  ).run();
  // The receipt still carries the BWH snapshot (RECOVERY/20) for audit,
  // but it no longer has to equal the live D1 row: BWH stopped tracking
  // D1 epochs at the switch.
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
  // Ordinary recovery RECOVERY/22 -> D1_ACTIVE/23: gate is 21 (not the
  // initial 0), so this is NOT takeover activation and the stale BWH
  // snapshot (RECOVERY/20) does not block it.
  const third = await call(body(
    { authority: "D1", phase: "RECOVERY", epoch: 22 },
    { authority: "D1", phase: "D1_ACTIVE", epoch: 23 },
  ), env);
  assert.equal(third.status, 200);
  assert.deepEqual(await readGlobal(db), {
    authority: "D1", phase: "D1_ACTIVE", epoch: 23, receipt_ref: FREEZE,
  });
});

test("transition route: the D1 trigger aborts an illegal transition even if the route pre-check is bypassed", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  await seedRecovery(db);
  // Direct UPDATE past the route: RECOVERY -> D1_ACTIVE is legal, but
  // jumping the epoch (20 -> 22), RECOVERY -> BWH_ACTIVE, and switching
  // to BWH_ACTIVE from D1_ACTIVE are all refused by the trigger itself.
  await assert.rejects(
    db.prepare(
      "UPDATE platform_writer_authority_global SET phase = 'BWH_ACTIVE', authority = 'BWH', epoch = 21 WHERE singleton = 1",
    ).run(),
    /writer_authority_global_transition_denied/,
  );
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
  await seedRecovery(db);
  assert.deepEqual(await repo.currentGlobalWithReceipt(), {
    authority: "D1", phase: "RECOVERY", epoch: 20, receiptRef: FREEZE,
  });
  // The batch 2 shape is unchanged by the new reader.
  assert.deepEqual(await repo.currentGlobal(), {
    authority: "D1", phase: "RECOVERY", epoch: 20,
  });
});
