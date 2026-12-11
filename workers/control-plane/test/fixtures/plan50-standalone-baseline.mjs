import {readFileSync} from "node:fs";
import {Miniflare} from "miniflare";
import {PLAN50 as p} from "../../src/commerce/checkout-plan50-scope.mjs";

export async function createStandalonePlan50(t) {
  // No injected binding or remote transport: the launcher always owns a new local D1.
  const mf=new Miniflare({host:"127.0.0.1",modules:true,script:"export default {}",
    d1Databases:{DB:"standalone-synthetic-plan50"},d1Persist:false});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database("DB");
  const s=(sql,...args)=>db.prepare(sql).bind(...args);
  const file=rel=>readFileSync(new URL(rel,import.meta.url),"utf8").replace(/^--.*$/gm,"").trim();
  const blocks=rel=>file(rel).split(/\n[ \t]*\n+/).map(x=>x.trim()).filter(Boolean);
  for(const name of ["0005_writer_authority_guard_slice.sql","0006_writer_authority_insert_guard_slice.sql","0020_writer_authority_global_slice.sql"]){
    const sql=blocks("../../migrations/"+name).flatMap(x=>x.startsWith("CREATE TABLE")?x.split(/;\s*(?=INSERT)/):[x]);
    await db.batch(sql.map(x=>db.prepare(x)));
  }
  await db.batch(blocks("../../rehearsal-plan50/rc0000_plan50_commerce_baseline.sql").map(x=>db.prepare(x)));
  await db.batch(file("../../migrations/0004_identity_bindings_slice.sql").split(";").filter(x=>x.trim())
    .map(x=>db.prepare(x.trim())));
  for(const name of ["rc0001_plan50_receipt_supplements.sql","rc0002_plan50_permits.sql","rc0003_plan50_handoff.sql","rc0004_plan50_order_resource.sql"])
    await db.batch(blocks("../../release-candidate-migrations/"+name).map(x=>db.prepare(x)));
  // Worker fencing batch 4: the confirm batch is fenced on the GLOBAL
  // row now (rc0004 follows it), so this DB needs the global row in
  // the post-takeover shape (FROZEN/20 receipted seed ->
  // D1_ACTIVE/21). The Agent row stays at its 0005 seed
  // (BWH_ACTIVE/1); the test advances it to D1_ACTIVE/3 itself.
  await db.prepare(
    "INSERT INTO platform_writer_authority_global " +
    "(singleton, authority, phase, epoch, changed_at, receipt_ref) " +
    "VALUES (1, 'BWH', 'FROZEN', 20, '2026-12-12T00:00:00.000Z', 'synth-takeover-freeze-20')").run();
  await db.prepare(
    "UPDATE platform_writer_authority_global SET phase='D1_ACTIVE', authority='D1', epoch=21, " +
    "changed_at='2026-12-12T00:00:01.000Z' WHERE singleton=1").run();
  const now=new Date().toISOString(), since=new Date(Date.parse(now)-5000).toISOString(),
    expiry=new Date(Date.parse(now)+3600000).toISOString();
  const seed=()=>db.batch([
    // Singleton and constraints make a second seed fail atomically.
    s("INSERT INTO checkout_candidate_marker VALUES(1,'synthetic_only')"),
    s("INSERT INTO platform_accounts(id,owner_ref,status,created_at,updated_at) VALUES('acct','owner_fixture','active',?,?)",now,now),
    s("INSERT INTO platform_coin_wallets VALUES('wallet','acct','active',0,?,?)",now,now),
    s(`INSERT INTO platform_coin_operation_receipts(operation_ref,wallet_ref,actor_scope,operation_type,
      idempotency_key_digest,request_digest,status,previous_wallet_version,resulting_wallet_version,
      resulting_wallet_status,result_ref,safe_result_code,created_at,completed_at)
      VALUES('seedcredit','wallet','synthetic_baseline','credit_coin','fixture-seed','fixture-credit','succeeded',
      0,0,'active','paid','synthetic_seed',?,?)`,now,now),
    s(`INSERT INTO platform_coin_credit_origins(credit_origin_ref,wallet_ref,coin_type,source_type,source_ref,
      source_digest,operation_ref,lot_ref,created_at) VALUES('origin_paid','wallet','paid_coins','fixture','paid',
      'fixture-origin','seedcredit','paid',?)`,now),
    s(`INSERT INTO platform_coin_lots(lot_ref,wallet_ref,coin_type,credit_origin_ref,issued_units,pending_units,available_units,held_units,
      consumed_units,reversed_units,expired_units,source_type,source_ref,policy_ref,policy_version,expires_at,created_at,updated_at)
      VALUES('paid','wallet','paid_coins','origin_paid',25,0,25,0,0,0,0,'fixture','paid',NULL,NULL,NULL,?,?)`,now,now),
    s(`INSERT INTO platform_entitlements(id,account_id,plan,status,valid_from,valid_until,traffic_limit_bytes,created_at,updated_at)
      VALUES('e1','acct',?,'active',?,?,?, ?,?)`,p.offerVersionRef,since,expiry,50*1024**3,now,now),
    s("INSERT INTO checkout_fixture_legacy_mode VALUES('acct','legacy',1,1,'e1',?)",expiry),
    s(`INSERT INTO platform_coin_commerce_offer_versions
      (offer_version_ref,offer_ref,version,status,category,title_zh,title_en,summary_zh,summary_en,
       important_notices_zh_json,important_notices_en_json,base_coin_units,reference_currency,reference_amount_minor,
       accepted_coin_types_json,delivery_kind,duration_days,monthly_traffic_gb,never_expires,discount_basis_points,created_at,published_at)
       VALUES(?,?,?,'published','plan',?,?,?,?,?,?,?,?,?,?,'subscription_plan',?,?,0,?,?,?)`,
       p.offerVersionRef,p.offerRef,p.version,p.title.zh,p.title.en,p.summary.zh,p.summary.en,
       JSON.stringify(p.importantNotices.zh),JSON.stringify(p.importantNotices.en),p.baseCoinUnits,
       p.referencePrice.currency,p.referencePrice.amountMinor,JSON.stringify(p.acceptedCoinTypes),
       p.delivery.durationDays,p.delivery.monthlyTrafficGb,p.delivery.discountBasisPoints,now,now)
  ]);
  return {db,s,seed};
}
