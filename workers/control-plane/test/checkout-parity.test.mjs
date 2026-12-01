import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { readCheckoutLotPlan } from "../src/commerce/checkout-lot-parity.mjs";
import { projectDataPackQuote } from "../src/commerce/checkout-quote-parity.mjs";
import { createEpochFencedD1 } from "../src/epoch-fenced-d1.mjs";

const at="2026-11-29T10:00:00.000Z", created="2026-11-28T00:00:00.000Z";
async function fixture(t) {
  const mf=new Miniflare({host:"127.0.0.1",modules:true,script:"export default {}",d1Databases:{DB:"parity"},d1Persist:false});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database("DB");
  for (const migration of ["0005_writer_authority_guard_slice.sql", "0006_writer_authority_insert_guard_slice.sql"]) {
    const sql=readFileSync(new URL("../migrations/"+migration,import.meta.url),"utf8");
    for(const group of sql.replace(/^--.*$/gm,"").trim().split(/\n[ \t]*\n+/)) {
      // The two initial tables are followed by their bootstrap INSERT in the
      // same paragraph. Keep trigger bodies intact.
      const statements=group.startsWith("CREATE TABLE") ? group.split(/;\s*(?=INSERT)/) : [group];
      for(const statement of statements) if(statement.trim()) await db.prepare(statement.trim()).run();
    }
  }
  await db.prepare("UPDATE platform_writer_authority SET phase='FROZEN',epoch=2").run();
  await db.prepare("UPDATE platform_writer_authority SET phase='D1_ACTIVE',authority='D1',epoch=3").run();
  for(const sql of [
    "CREATE TABLE platform_coin_lots(lot_ref TEXT PRIMARY KEY,wallet_ref TEXT,coin_type TEXT,available_units INTEGER,held_units INTEGER,pending_units INTEGER,expires_at TEXT,created_at TEXT,source_type TEXT,source_ref TEXT)",
    "CREATE TABLE synthetic_checkout_receipt(digest TEXT NOT NULL)"
  ]) await db.prepare(sql).run();
  const add=(id,type,available,expiry=null)=>db.prepare("INSERT INTO platform_coin_lots VALUES(?,'wallet',?,?,0,0,?,?,'fixture',?)").bind(id,type,available,expiry,created,id).run();
  await add("expired","bonus_coins",99,at);
  await add("late","bonus_coins",20,"2026-12-01T00:00:00.000Z");
  await add("early_b","bonus_coins",5,"2026-11-30T00:00:00.000Z");
  await add("early_a","bonus_coins",10,"2026-11-30T00:00:00.000Z");
  await add("paid","paid_coins",10);
  await add("reward","reward_coins",20);
  return {db,add};
}
const base={
  walletRef:"wallet",at,amountUnits:50,
  acceptedCoinTypes:["reward_coins","paid_coins","bonus_coins"],
  quotedAllocation:[{coinType:"bonus_coins",amountUnits:35},{coinType:"paid_coins",amountUnits:10},{coinType:"reward_coins",amountUnits:5}]
};
async function write(db, plan, epoch=3) {
  const f=createEpochFencedD1(db,epoch);
  await f.batch([
    f.prepare(`INSERT INTO synthetic_checkout_receipt VALUES(CASE WHEN ${plan.guard.sql} THEN 'ready' ELSE NULL END)`).bind(...plan.guard.args),
    ...plan.mutations.map(x=>f.prepare("UPDATE platform_coin_lots SET available_units=?,held_units=? WHERE lot_ref=?").bind(x.afterAvailable,x.afterHeld,x.lotRef))
  ]);
}
test("BWH allocation order, same-time tie-break, expired bonus, and mixed partial lots persist together",async t=>{
  const {db}=await fixture(t);
  const plan=await readCheckoutLotPlan(db,base);
  assert.deepEqual(plan.mutations.map(x=>[x.lotRef,x.allocationSequence,x.allocatedUnits,x.afterAvailable]),[
    ["early_a",1,10,0],["early_b",2,5,0],["late",3,20,0],["paid",4,10,0],["reward",5,5,15]]);
  await write(db,plan);
  assert.deepEqual(await db.prepare("SELECT sum(held_units) AS held FROM platform_coin_lots").first(),{held:50});
  assert.equal((await db.prepare("SELECT available_units FROM platform_coin_lots WHERE lot_ref='expired'").first()).available_units,99);
});
for(const kind of ["edit","insert","remove","late failure"])test("D1 refuses "+kind+" without consuming a lot or advancing the gate",async t=>{
  const {db,add}=await fixture(t);
  const plan=await readCheckoutLotPlan(db,base);
  if(kind==="edit")await db.prepare("UPDATE platform_coin_lots SET source_ref='changed' WHERE lot_ref='late'").run();
  if(kind==="insert")await add("extra","paid_coins",100);
  if(kind==="remove")await db.prepare("DELETE FROM platform_coin_lots WHERE lot_ref='paid'").run();
  if(kind==="late failure")await db.prepare("CREATE TRIGGER abort_hold BEFORE UPDATE ON platform_coin_lots WHEN OLD.lot_ref='reward' BEGIN SELECT RAISE(ABORT,'test late rollback'); END").run();
  await assert.rejects(write(db,plan));
  assert.equal((await db.prepare("SELECT count(*) AS n FROM synthetic_checkout_receipt").first()).n,0);
  assert.equal((await db.prepare("SELECT sum(held_units) AS n FROM platform_coin_lots").first()).n,0);
  assert.equal((await db.prepare("SELECT accepted_epoch FROM platform_writer_gate").first()).accepted_epoch,0);
});
test("same total but different coin composition is not accepted",async t=>{
  const {db}=await fixture(t);
  await assert.rejects(readCheckoutLotPlan(db,{...base,quotedAllocation:[{coinType:"bonus_coins",amountUnits:50}]}),/quote_allocation_changed/);
});
test("unaccepted coins and expired bonuses do not make up an insufficient balance",async t=>{
  const {db}=await fixture(t);
  await assert.rejects(readCheckoutLotPlan(db,{...base,acceptedCoinTypes:["bonus_coins"]}),/insufficient_coins/);
});
const row={category:"data_pack",delivery_kind:"data_pack",offer_version_ref:"offerv1",offer_ref:"offer1",version:1,title_zh:"流量包",title_en:"Pack",summary_zh:"流量包",summary_en:"Pack",important_notices_zh_json:'["提示"]',important_notices_en_json:'["Notice"]',base_coin_units:61,reference_currency:"CNY",reference_amount_minor:61,accepted_coin_types_json:'["paid_coins","bonus_coins"]',duration_days:null,monthly_traffic_gb:null,traffic_gb:1,never_expires:1,discount_basis_points:null};
const quote={offer_version_ref:"offerv1",amount_units:55,applied_discount_basis_points:1000};
test("BWH offer projection, rounded discounted amount and default deadlines",()=>{
  const result=projectDataPackQuote({quote,row,at});
  assert.deepEqual(result.offer.acceptedCoinTypes,["bonus_coins","paid_coins"]);
  assert.equal(result.offer.delivery.trafficGb,1);
  assert.equal(result.cancelUntil,"2026-11-29T10:00:03.000Z");
  assert.equal(result.holdExpiresAt,"2026-11-30T10:00:03.000Z");
});
test("wrong offer version, wrong price and non-data-pack type are refused",()=>{
  assert.throws(()=>projectDataPackQuote({quote:{...quote,amount_units:54},row,at}),/quote_amount_mismatch/);
  assert.throws(()=>projectDataPackQuote({quote:{...quote,offer_version_ref:"offerv2"},row,at}),/checkout_candidate_scope/);
  assert.throws(()=>projectDataPackQuote({quote,row:{...row,category:"plan"},at}),/checkout_candidate_scope/);
});

test("pinned D1 fence refuses a stale writer in the allocation batch",async t=>{
  const {db}=await fixture(t);
  const plan=await readCheckoutLotPlan(db,base);
  await assert.rejects(write(db,plan,2),/writer_epoch_stale/);
  assert.equal((await db.prepare("SELECT sum(held_units) AS n FROM platform_coin_lots").first()).n,0);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM synthetic_checkout_receipt").first()).n,0);
});
