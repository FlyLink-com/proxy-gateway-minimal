import assert from "node:assert/strict";
import test from "node:test";
import { IdentityBindingRepository } from "../src/repositories/identity-binding-repository.mjs";
import { createEpochFencedD1 } from "../src/epoch-fenced-d1.mjs";
import { WriterAuthorityRepository } from "../src/writer-authority.mjs";
import { createWorker } from "./helpers.mjs";


// F-6 (option A): the Worker/D1 construction. The default createWorker()
// fixture is D1_ACTIVE at epoch 3; every write carries that epoch fresh.
function fencedRepository(db, epoch = 3) {
  const fenced = createEpochFencedD1(db, epoch);
  return new IdentityBindingRepository(fenced, { authority: new WriterAuthorityRepository(fenced) });
}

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

test("identity binding repository stores only opaque references and resolves one active subject", async (t) => {
  const { mf, db } = await createWorker();
  t.after(() => mf.dispose());
  const repository = fencedRepository(db);
  const created = await repository.createActive(record(), { epoch: 3 });
  assert.equal(created.outcome, "created");
  assert.match(created.id, /^idb_[A-Za-z0-9_-]{32}$/);
  assert.deepEqual(await repository.resolve({ issuerRef: "portal", subjectRef: "auth0|portal-synth-101" }), {
    outcome: "resolved",
    accountRef: "acct-pg-101",
    bindingId: created.id,
  });

  const { results } = await db.prepare("SELECT * FROM platform_identity_bindings").all();
  assert.equal(results.length, 1);
  assert.deepEqual(Object.keys(results[0]).sort(), [
    "account_id", "created_at_ms", "id", "issuer_ref", "revoked_at_ms", "status", "subject_ref", "updated_at_ms",
  ]);
  assert.equal(JSON.stringify(results[0]).includes("@"), false);
  assert.equal(JSON.stringify(results[0]).includes("email"), false);
});

test("identity binding planner rejects subject and account collisions; revocation permits a later controlled rebind", async (t) => {
  const { mf, db } = await createWorker();
  t.after(() => mf.dispose());
  const repository = fencedRepository(db);
  const first = await repository.createActive(record(), { epoch: 3 });
  assert.equal(first.outcome, "created");

  assert.deepEqual(await repository.createActive(record(), { epoch: 3 }), {
    outcome: "already_bound",
    accountRef: "acct-pg-101",
  });
  assert.deepEqual(await repository.createActive(record({ accountRef: "acct-pg-102" }), { epoch: 3 }), {
    outcome: "subject_bound_to_other_account",
  });
  assert.deepEqual(await repository.createActive(record({ subjectRef: "auth0|portal-synth-102" }), { epoch: 3 }), {
    outcome: "account_already_bound",
  });

  assert.equal(await repository.revoke({ id: first.id, revokedAtMs: Date.now() }, { epoch: 3 }), true);
  assert.deepEqual(await repository.resolve({ issuerRef: "portal", subjectRef: "auth0|portal-synth-101" }), {
    outcome: "not_found",
  });
  const rebound = await repository.createActive(record({ now: Date.now() + 10 }), { epoch: 3 });
  assert.equal(rebound.outcome, "created");
});


test("concurrent binding attempts cannot create duplicate active subject/account rows", async (t) => {
  const { mf, db } = await createWorker();
  t.after(() => mf.dispose());
  const repository = fencedRepository(db);
  const attempts = await Promise.all([
    repository.createActive(record(), { epoch: 3 }),
    repository.createActive(record(), { epoch: 3 }),
  ]);
  assert.deepEqual(attempts.map((result) => result.outcome).sort(), ["already_bound", "created"]);
  const count = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_identity_bindings WHERE issuer_ref = 'portal' AND subject_ref = 'auth0|portal-synth-101' AND status = 'active'",
  ).first();
  assert.equal(count.n, 1);
});

test("an identity binding row blocks account deletion pending the explicit deletion-proof workflow", async (t) => {
  const { mf, db } = await createWorker();
  t.after(() => mf.dispose());
  const repository = fencedRepository(db);
  await repository.createActive(record(), { epoch: 3 });
  await assert.rejects(
    db.prepare("DELETE FROM platform_accounts WHERE id = 'acct-pg-101'").run(),
  );
});


test("issuer_ref keeps identical subject strings isolated across the approved Portal and Admin tenants", async (t) => {
  const { mf, db } = await createWorker();
  t.after(() => mf.dispose());
  const repository = fencedRepository(db);
  const portal = await repository.createActive(record({ accountRef: "acct-pg-101", subjectRef: "auth0|same-subject" }), { epoch: 3 });
  const admin = await repository.createActive({
    ...record({ accountRef: "acct-pg-102", subjectRef: "auth0|same-subject" }),
    issuerRef: "admin",
  }, { epoch: 3 });
  assert.equal(portal.outcome, "created");
  assert.equal(admin.outcome, "created");
  assert.equal((await repository.resolve({ issuerRef: "portal", subjectRef: "auth0|same-subject" })).accountRef, "acct-pg-101");
  assert.equal((await repository.resolve({ issuerRef: "admin", subjectRef: "auth0|same-subject" })).accountRef, "acct-pg-102");
  assert.deepEqual(await repository.resolve({
    issuerRef: "portal", subjectRef: "auth0|same-subject", expectedAccountRef: "acct-pg-102",
  }), { outcome: "account_mismatch" });
});


test("identity binding repository accepts only the two approved tenant aliases", async (t) => {
  const { mf, db } = await createWorker();
  t.after(() => mf.dispose());
  const repository = fencedRepository(db);
  await assert.rejects(repository.createActive({ ...record(), issuerRef: "support" }, { epoch: 3 }), {
    code: "identity_binding_issuer_invalid",
  });
  await assert.rejects(repository.resolve({ issuerRef: "support", subjectRef: "auth0|unknown" }), {
    code: "identity_binding_issuer_invalid",
  });
});
