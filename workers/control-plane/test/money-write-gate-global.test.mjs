import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { resolveMoneyWriteGate } from "../src/business-write-gate.mjs";
import { confirmCheckoutIsolated } from "../src/commerce/checkout-confirm-isolated.mjs";

// Worker fencing batch 4: resolveMoneyWriteGate reads the GLOBAL
// authority row (platform_writer_authority_global), never the Agent
// singleton row; BUSINESS_WRITE_EXPECTED_EPOCH no longer exists.
// The two rows are deliberately different in every test here
// (global 21 vs Agent 3) so a domain mix-up fails loudly.

function fakeDb({ global = { authority: "D1", phase: "D1_ACTIVE", epoch: 21 },
  agent = { authority: "D1", phase: "D1_ACTIVE", epoch: 3 }, marker = null } = {}) {
  return {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() {
          if (sql.includes("platform_writer_authority_global")) {
            if (global === "missing-table") throw new Error("no such table");
            return global;
          }
          if (sql.includes("platform_writer_authority")) return agent;
          if (sql.includes("checkout_candidate_marker")) {
            if (marker === "missing-table") throw new Error("no such table");
            return marker ? { mode: marker } : null;
          }
          return null;
        },
      };
    },
    async batch() { return []; },
  };
}

const prodEnv = (db, over = {}) => ({
  CONTROL_DB: db,
  BUSINESS_WRITE_ISOLATION_MODE: "production",
  BUSINESS_WRITE_PRODUCTION_ENABLED: "true",
  MONEY_PAYMENT_PROVIDER: "xsd",
  ...over,
});

test("money gate injects the global row epoch, not the Agent epoch", async () => {
  const gate = await resolveMoneyWriteGate(prodEnv(fakeDb()), { allowProduction: true });
  assert.deepEqual(gate, { mode: "production", epoch: 21 });
  // The Agent row says 3; the gate must not see it.
  const other = await resolveMoneyWriteGate(
    prodEnv(fakeDb({ agent: { authority: "D1", phase: "D1_ACTIVE", epoch: 3 } })),
    { allowProduction: true });
  assert.equal(other.epoch, 21);
});

test("money gate fails closed on an empty global table (takeover not done)", async () => {
  await assert.rejects(
    resolveMoneyWriteGate(prodEnv(fakeDb({ global: null })), { allowProduction: true }),
    (error) => error.code === "writer_authority_global_unavailable");
  await assert.rejects(
    resolveMoneyWriteGate(prodEnv(fakeDb({ global: "missing-table" })), { allowProduction: true }),
    (error) => error.code === "writer_authority_global_unavailable");
});

test("money gate fails closed unless the global row is D1/D1_ACTIVE", async () => {
  for (const global of [
    { authority: "BWH", phase: "BWH_ACTIVE", epoch: 21 },
    { authority: "BWH", phase: "FROZEN", epoch: 20 },
    { authority: "D1", phase: "FROZEN", epoch: 20 },
    { authority: "D1", phase: "RECOVERY", epoch: 22 },
  ]) {
    await assert.rejects(
      resolveMoneyWriteGate(prodEnv(fakeDb({ global })), { allowProduction: true }),
      (error) => error.code === "writer_authority_global_not_d1");
  }
});

test("money gate ignores the old env epoch pin entirely", async () => {
  for (const pin of ["3", "4", "999", "x", ""]) {
    const gate = await resolveMoneyWriteGate(
      prodEnv(fakeDb(), { BUSINESS_WRITE_EXPECTED_EPOCH: pin }), { allowProduction: true });
    assert.equal(gate.epoch, 21);
  }
});

test("money gate in synthetic mode also reads the global row", async () => {
  const gate = await resolveMoneyWriteGate(
    { CONTROL_DB: fakeDb({ marker: "synthetic_only" }), BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only" });
  assert.deepEqual(gate, { mode: "synthetic", epoch: 21 });
  await assert.rejects(
    resolveMoneyWriteGate(
      { CONTROL_DB: fakeDb({ global: null, marker: "synthetic_only" }),
        BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only" }),
    (error) => error.code === "writer_authority_global_unavailable");
});

// End to end on a real D1: the fixture seeds the global row at
// D1_ACTIVE/21 and the Agent row at D1_ACTIVE/3. The money write
// fences on the global row and the global gate; the Agent row is
// never read and never changed by the money path.
test("money write fences on the global row and gate; Agent row untouched", async (t) => {
  const f = await fixture(t);
  const { db } = f;
  const env = { CONTROL_DB: db, BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only" };

  const gate = await resolveMoneyWriteGate(env);
  assert.deepEqual(gate, { mode: "synthetic", epoch: 21 });
  assert.deepEqual(
    await db.prepare("SELECT authority, phase, epoch FROM platform_writer_authority WHERE singleton = 1").first(),
    { authority: "D1", phase: "D1_ACTIVE", epoch: 3 });
  assert.deepEqual(
    await db.prepare("SELECT authority, phase, epoch FROM platform_writer_authority_global WHERE singleton = 1").first(),
    { authority: "D1", phase: "D1_ACTIVE", epoch: 21 });

  // Flipping the OLD row changes nothing for the money path: the
  // gate still resolves 21 and the checkout still commits. (The
  // fixture wallet only honours one quote, so the flip must happen
  // before the first checkout, not after it.)
  await db.prepare(
    "UPDATE platform_writer_authority SET phase='RECOVERY', epoch=4 WHERE singleton=1").run();
  assert.deepEqual(await resolveMoneyWriteGate(env), { mode: "synthetic", epoch: 21 });
  const { orderRef } = await f.call();
  assert.equal(typeof orderRef, "string");
  assert.ok(orderRef.length > 0);
  assert.equal((await f.state()).gate, 21);
  assert.deepEqual(
    await db.prepare("SELECT authority, phase, epoch FROM platform_writer_authority_global WHERE singleton = 1").first(),
    { authority: "D1", phase: "D1_ACTIVE", epoch: 21 });

  // The Agent epoch (3) is stale against the global fence now.
  // (The assert runs before the quote read, so the wallet-version
  // mismatch on quoteb cannot mask it.)
  await assert.rejects(
    confirmCheckoutIsolated({ db, epoch: 3, accountId: "acct", quoteRef: "quoteb",
      idempotencyKey: "retry-key-2", actor: { type: "portal_user", accountId: "acct" } }),
    (error) => error.code === "writer_epoch_global_stale");

  // Flipping the GLOBAL row stops the money path.
  await db.prepare(
    "UPDATE platform_writer_authority_global SET phase='RECOVERY', epoch=22 WHERE singleton=1").run();
  await assert.rejects(
    resolveMoneyWriteGate(env),
    (error) => error.code === "writer_authority_global_not_d1");
});
