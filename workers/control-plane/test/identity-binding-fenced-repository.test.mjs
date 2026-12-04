// F-6 (option A) regression: IdentityBindingRepository writes go through a
// gated batch. Uses the same Miniflare + real-migration fixture style as
// identity-binding-repository.test.mjs (createWorker); the default fixture
// is D1_ACTIVE at epoch 3.
//
// A-5 (BWH registration) has no Worker-side route: the BWH caller uses the
// separate better-sqlite3 mirror, so A-5 is verified by the server suite
// (d1-identity-binding-server, d1-callsites-uf8-uf13, portal-authority-login)
// plus the PR diff scope, not by a test in this file.

import assert from "node:assert/strict";
import test from "node:test";
import { IdentityBindingRepository } from "../src/repositories/identity-binding-repository.mjs";
import { createEpochFencedD1 } from "../src/epoch-fenced-d1.mjs";
import { WriterAuthorityRepository } from "../src/writer-authority.mjs";
import { createWorker } from "./helpers.mjs";

function record({ accountRef = "acct-pg-101", subjectRef = "auth0|portal-synth-101", now = Date.now() } = {}) {
  return {
    accountRef,
    issuerRef: "portal",
    subjectRef,
    status: "active",
    createdAtMs: now - 1000,
    updatedAtMs: now - 1000,
    revokedAtMs: null,
  };
}

// D1-side construction: fenced handle + authority, per the option-A design.
function fencedRepository(db, epoch = 3) {
  const fenced = createEpochFencedD1(db, epoch);
  const authority = new WriterAuthorityRepository(fenced);
  return {
    repo: new IdentityBindingRepository(fenced, { authority }),
    fenced,
    authority,
  };
}

// Records every raw D1 batch as [{ sql, params }] per statement, in order.
// Miniflare prepared statements expose `.statement` (SQL) and `.params`.
function recordingDb(db) {
  const batches = [];
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "batch") {
        return async (statements) => {
          batches.push(statements.map((s) => ({ sql: s?.statement, params: s?.params })));
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { proxy, batches };
}

async function bindingCount(db, status = null) {
  const where = status === null ? "" : ` AND status = '${status}'`;
  const row = await db.prepare(
    `SELECT COUNT(*) AS n FROM platform_identity_bindings WHERE 1 = 1${where}`,
  ).first();
  return row.n;
}

async function acceptedEpoch(db) {
  const row = await db.prepare("SELECT accepted_epoch FROM platform_writer_gate").first();
  return row.accepted_epoch;
}

async function flipAuthority(db, phase, epoch) {
  await db.prepare(
    "UPDATE platform_writer_authority SET phase = ?, epoch = ?, "
    + "changed_at = '2026-11-20T00:00:04.000Z' WHERE singleton = 1",
  ).bind(phase, epoch).run();
}

test("A-1 D1_ACTIVE fenced createActive: write succeeds, batch starts with the gate, gate epoch advances", async (t) => {
  const { mf, db } = await createWorker();
  t.after(() => mf.dispose());
  const { proxy, batches } = recordingDb(db);
  const { repo } = fencedRepository(proxy, 3);
  assert.equal(await acceptedEpoch(db), 0);

  const created = await repo.createActive(record(), { epoch: 3 });
  assert.equal(created.outcome, "created");

  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 3);
  assert.match(batches[0][0].sql, /^INSERT INTO platform_writer_gate/);
  assert.deepEqual(batches[0][0].params, [3]);
  assert.match(batches[0][1].sql, /^INSERT INTO platform_writer_gate/);
  assert.deepEqual(batches[0][1].params, [3]);
  assert.match(batches[0][2].sql, /^INSERT INTO platform_identity_bindings/);
  assert.equal(await acceptedEpoch(db), 3);
  assert.equal(await bindingCount(db), 1);
});

test("A-2 RECOVERY fenced createActive: preflight refuses, zero rows, gate epoch untouched", async (t) => {
  const { mf, db } = await createWorker({ writerPhase: "RECOVERY" });
  t.after(() => mf.dispose());
  const { repo } = fencedRepository(db, 3);

  await assert.rejects(repo.createActive(record(), { epoch: 3 }), { code: "writer_authority_not_d1" });
  await assert.rejects(repo.createActive(record(), { epoch: 4 }), { code: "writer_authority_not_d1" });
  assert.equal(await bindingCount(db), 0);
  assert.equal(await acceptedEpoch(db), 0);
});

test("A-3 RECOVERY gated batch with a stale epoch: trigger refuses atomically, zero rows", async (t) => {
  const { mf, db } = await createWorker({ writerPhase: "RECOVERY" });
  t.after(() => mf.dispose());
  const { repo, fenced, authority } = fencedRepository(db, 3);

  // (a) Bypassing the repository preflight, straight at the gated batch:
  // the trigger denial surfaces through the fence taxonomy as
  // writer_epoch_stale (classifyAuthorityBatchFailure, same as the fenced
  // adapter); the whole batch fails and nothing lands.
  const write = fenced.prepare(
    `INSERT INTO platform_identity_bindings
       (id, account_id, issuer_ref, subject_ref, status,
        created_at_ms, updated_at_ms, revoked_at_ms)
     VALUES (?, ?, ?, ?, 'active', ?, ?, NULL)`,
  ).bind("idb_probe_a3a", "acct-pg-101", "portal", "auth0|probe-a3a", 1000, 1000);
  await assert.rejects(
    fenced.batch([authority.gateStatement(3), write]),
    { name: "WriterAuthorityError", code: "writer_epoch_stale" },
  );
  assert.equal(await bindingCount(db), 0);

  // (b) The trigger layer itself, observed on the raw handle: the D1 error
  // carries writer_authority_denied.
  const rawAuthority = new WriterAuthorityRepository(db);
  const rawWrite = db.prepare(
    `INSERT INTO platform_identity_bindings
       (id, account_id, issuer_ref, subject_ref, status,
        created_at_ms, updated_at_ms, revoked_at_ms)
     VALUES (?, ?, ?, ?, 'active', ?, ?, NULL)`,
  ).bind("idb_probe_a3b", "acct-pg-101", "portal", "auth0|probe-a3b", 1000, 1000);
  let triggerError;
  try {
    await db.batch([rawAuthority.gateStatement(3), rawWrite]);
  } catch (error) {
    triggerError = error;
  }
  assert.match(String(triggerError?.message ?? ""), /writer_authority_denied/);
  assert.equal(await bindingCount(db), 0);
  assert.equal(await acceptedEpoch(db), 0);

  // The repository method itself refuses at the preflight in RECOVERY.
  await assert.rejects(repo.createActive(record(), { epoch: 3 }), { code: "writer_authority_not_d1" });
});

test("A-4 RECOVERY callback login read (resolve) still works", async (t) => {
  const { mf, db } = await createWorker();
  t.after(() => mf.dispose());
  const { repo } = fencedRepository(db, 3);
  const created = await repo.createActive(record(), { epoch: 3 });
  assert.equal(created.outcome, "created");

  await flipAuthority(db, "RECOVERY", 4);

  // The OIDC callback path constructs the repository with a raw handle and
  // only calls resolve(); it carries no epoch and no authority.
  const plain = new IdentityBindingRepository(db);
  assert.deepEqual(await plain.resolve({ issuerRef: "portal", subjectRef: "auth0|portal-synth-101" }), {
    outcome: "resolved",
    accountRef: "acct-pg-101",
    bindingId: created.id,
  });
  assert.deepEqual(await repo.resolve({ issuerRef: "portal", subjectRef: "auth0|portal-synth-101" }), {
    outcome: "resolved",
    accountRef: "acct-pg-101",
    bindingId: created.id,
  });
});

test("A-6 revoke through the fenced path: D1_ACTIVE revokes exactly one row, RECOVERY refuses", async (t) => {
  const { mf, db } = await createWorker();
  t.after(() => mf.dispose());
  const { repo } = fencedRepository(db, 3);
  const created = await repo.createActive(record(), { epoch: 3 });
  assert.equal(created.outcome, "created");

  // RECOVERY: the dormant write entry refuses at the preflight; the row stays active.
  await flipAuthority(db, "RECOVERY", 4);
  await assert.rejects(
    repo.revoke({ id: created.id, revokedAtMs: Date.now() }, { epoch: 3 }),
    { code: "writer_authority_not_d1" },
  );
  assert.equal(await bindingCount(db, "active"), 1);
  assert.equal(await bindingCount(db, "revoked"), 0);

  // Back to D1_ACTIVE at the next epoch: revocation succeeds and changes exactly one row.
  await flipAuthority(db, "D1_ACTIVE", 5);
  const repo5 = fencedRepository(db, 5).repo;
  assert.equal(await repo5.revoke({ id: created.id, revokedAtMs: Date.now() }, { epoch: 5 }), true);
  assert.equal(await bindingCount(db, "active"), 0);
  assert.equal(await bindingCount(db, "revoked"), 1);
  assert.equal(await bindingCount(db), 1);
  assert.equal(await acceptedEpoch(db), 5);
});

test("A-7 phase flip between preflight and batch: trigger refuses, no intermediate write lands", async (t) => {
  const { mf, db } = await createWorker();
  t.after(() => mf.dispose());

  // Flip the authority the first time a batch is issued — i.e. after the
  // repository preflight has already read D1_ACTIVE and passed.
  let flipped = false;
  const flipping = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "batch") {
        return async (statements) => {
          if (!flipped) {
            flipped = true;
            await flipAuthority(target, "RECOVERY", 4);
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const { repo } = fencedRepository(flipping, 3);
  await assert.rejects(
    repo.createActive(record(), { epoch: 3 }),
    { name: "WriterAuthorityError", code: "writer_epoch_stale" },
  );
  assert.equal(flipped, true);
  assert.equal(await bindingCount(db), 0);
  assert.equal(await acceptedEpoch(db), 0);
});

test("A-8 raw handle or missing epoch: writes fail closed with writer_unfenced_statement_denied", async (t) => {
  const { mf, db } = await createWorker();
  t.after(() => mf.dispose());
  const { repo } = fencedRepository(db, 3);
  const created = await repo.createActive(record(), { epoch: 3 });
  assert.equal(created.outcome, "created");

  // Raw handle, no authority: both writes refuse. The probe records use
  // fresh account+subject pairs so the planner reaches the write (a
  // colliding pair would return a planner outcome before the fence).
  const raw = new IdentityBindingRepository(db);
  await assert.rejects(
    raw.createActive(record({ accountRef: "acct-pg-102", subjectRef: "auth0|portal-synth-102" }), { epoch: 3 }),
    { code: "writer_unfenced_statement_denied" },
  );
  await assert.rejects(
    raw.revoke({ id: created.id, revokedAtMs: Date.now() }, { epoch: 3 }),
    { code: "writer_unfenced_statement_denied" },
  );

  // Fenced handle but no authority: writes refuse.
  const fenced = createEpochFencedD1(db, 3);
  const noAuthority = new IdentityBindingRepository(fenced);
  await assert.rejects(
    noAuthority.createActive(record({ accountRef: "acct-pg-103", subjectRef: "auth0|portal-synth-103" }), { epoch: 3 }),
    { code: "writer_unfenced_statement_denied" },
  );

  // Authority present but no (or invalid) epoch: writes refuse.
  await assert.rejects(
    repo.createActive(record({ accountRef: "acct-pg-104", subjectRef: "auth0|portal-synth-104" })),
    { code: "writer_unfenced_statement_denied" },
  );
  await assert.rejects(
    repo.createActive(record({ accountRef: "acct-pg-104", subjectRef: "auth0|portal-synth-104" }), { epoch: 0 }),
    { code: "writer_unfenced_statement_denied" },
  );
  await assert.rejects(
    repo.revoke({ id: created.id, revokedAtMs: Date.now() }),
    { code: "writer_unfenced_statement_denied" },
  );

  // Reads never needed the fence and are unaffected.
  assert.equal(
    (await raw.resolve({ issuerRef: "portal", subjectRef: "auth0|portal-synth-101" })).outcome,
    "resolved",
  );
  assert.equal(await bindingCount(db), 1);
  assert.equal(await bindingCount(db, "active"), 1);
});
