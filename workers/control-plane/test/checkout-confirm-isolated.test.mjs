import test from "node:test";
import assert from "node:assert/strict";
import {fixture} from "./fixtures/checkout-fixture.mjs";
import {canonicalCommerceRequestDigest} from "../../../shared/domain/commerce/coin-commerce-domain.mjs";

const clean={version:0,held:0,orders:0,holds:0,allocations:0,ledger:0,commerceReceipts:0,walletReceipts:0,events:0,consumed:0,gate:0};
const committed={version:1,held:55,orders:1,holds:1,allocations:4,ledger:4,commerceReceipts:1,walletReceipts:1,events:1,consumed:1,gate:21};
test("complete mixed-lot checkout and replay, with canonical request digest",async t=>{
  const {db,call,state}=await fixture(t);
  const {orderRef}=await call();
  assert.deepEqual(await state(),committed);
  assert.deepEqual(await call(),{orderRef,replayed:true});
  await assert.rejects(call({quoteRef:"quoteb"}),/idempotency_key_reused/);
  const r=await db.prepare("SELECT request_digest, actor_scope, idempotency_key_digest FROM platform_coin_commerce_operation_receipts").first();
  assert.equal(r.request_digest,canonicalCommerceRequestDigest("confirm_order",{accountId:"acct",quoteRef:"quotea"}));
  assert.equal(r.actor_scope,"portal:acct");
  assert.match(r.idempotency_key_digest,/^[a-f0-9]{64}$/);
  assert.deepEqual((await db.prepare("SELECT lot_ref, allocated_units FROM platform_coin_hold_allocations ORDER BY allocation_sequence").all()).results,
    [{lot_ref:"bonus_a",allocated_units:12},{lot_ref:"bonus_b",allocated_units:8},{lot_ref:"paid",allocated_units:30},{lot_ref:"reward",allocated_units:5}]);
  const o=await db.prepare("SELECT offer_snapshot_json, cancel_until, created_at FROM platform_coin_commerce_orders").first();
  assert.equal(JSON.parse(o.offer_snapshot_json).delivery.trafficGb,1);
  assert.equal(Date.parse(o.cancel_until)-Date.parse(o.created_at),3000);
});
test("two concurrent checkouts for same wallet cannot both reserve funds",async t=>{
  const {call,state}=await fixture(t);
  const r=await Promise.allSettled([call(),call({quoteRef:"quoteb",idempotencyKey:"rival"})]);
  assert.equal(r.filter(v=>v.status==="fulfilled").length,1);
  assert.deepEqual(await state(),committed);
});
test("late ledger failure rolls back all held units, commerce rows, wallet version and writer gate",async t=>{
  const {db,call,state}=await fixture(t);
  await db.prepare("CREATE TRIGGER fail_late BEFORE INSERT ON platform_coin_ledger_entries WHEN new.lot_ref='reward' BEGIN SELECT RAISE(ABORT,'fixture failure'); END").run();
  await assert.rejects(call(),/checkout_not_confirmed/);
  assert.deepEqual(await state(),clean);
});
for(const [name,sql] of [
 ["authority changed","UPDATE checkout_fixture_account_access SET authority_version=2"],
 ["account activation lost","UPDATE checkout_fixture_account_access SET activated=0"],
 ["catalog approval withdrawn","UPDATE checkout_fixture_purchase_catalog SET eligible=0"],
 ["offer retired","UPDATE platform_coin_commerce_offer_versions SET status='retired',retired_at=published_at"],
 ["quote expired by another writer","UPDATE platform_coin_commerce_quotes SET status='expired' WHERE quote_ref='quotea'"],
 ["plan switch appeared","INSERT INTO checkout_fixture_plan_switch_quotes VALUES('quotea')"],
 ["lot changes","UPDATE platform_coin_lots SET source_ref='new' WHERE lot_ref='paid'"],
]) test(name+" after read blocks all checkout writes",async t=>{
  const f=await fixture(t);
  let mutations=0;
  const db={prepare:f.db.prepare.bind(f.db),async batch(stmts){await f.db.prepare(sql).run();mutations++;return f.db.batch(stmts);}};
  await assert.rejects(f.call({db}),/checkout_not_confirmed/);
  assert.equal(mutations,1,"the raced change must persist before the candidate batch actually runs");
  assert.deepEqual(await f.state(),clean);
});
test("missing authority, cross-account actor and missing marker are rejected before writes",async t=>{
  const {db,call,state}=await fixture(t);
  await assert.rejects(call({actor:{type:"portal_user",accountId:"other"}}),/checkout_actor_denied/);
  await db.prepare("DELETE FROM checkout_fixture_quote_grants").run();
  await assert.rejects(call(),/purchase_eligibility_denied/);
  await db.prepare("DELETE FROM checkout_candidate_marker").run();
  await assert.rejects(call(),/checkout_isolation_required/);
  assert.deepEqual(await state(),clean);
});
test("response loss after actual commit uses one submission and durable readback",async t=>{
  const f=await fixture(t);let batches=0;
  const db={prepare:f.db.prepare.bind(f.db),async batch(s){batches++;await f.db.batch(s);throw Error("discarded simulated response");}};
  assert.equal((await f.call({db})).replayed,true);
  assert.equal(batches,1);
  assert.deepEqual(await f.state(),committed);
});

test("writer authority moves to recovery after preflight, so the batch writes nothing",async t=>{
  const f=await fixture(t);
  const db={prepare:f.db.prepare.bind(f.db),async batch(s){
    // Worker fencing batch 4: the confirm batch is fenced on the
    // GLOBAL row now, so the race is a global-row flip
    // (D1_ACTIVE/21 -> RECOVERY/22), not an Agent-row flip.
    await f.db.prepare("UPDATE platform_writer_authority_global SET phase='RECOVERY', epoch=22").run();
    return f.db.batch(s);
  }};
  await assert.rejects(f.call({db}),/writer_epoch_global_stale/);
  assert.deepEqual(await f.state(),clean);
});
