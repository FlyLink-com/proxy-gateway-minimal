import {readFileSync} from "node:fs";
import {Miniflare} from "miniflare";
import {confirmCheckoutIsolated} from "../../src/commerce/checkout-confirm-isolated.mjs";
export async function fixture(t,{bonusLifetimeMs=3600000, secondBonusUnits=8}={}) {
  const mf=new Miniflare({host:"127.0.0.1",modules:true,script:"export default {}",d1Databases:{DB:"integrated-checkout"},d1Persist:false});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database("DB");
  for (const migration of ["0005_writer_authority_guard_slice.sql", "0006_writer_authority_insert_guard_slice.sql", "0020_writer_authority_global_slice.sql"]) {
    const sql=readFileSync(new URL("../../migrations/"+migration,import.meta.url),"utf8");
    for(const group of sql.replace(/^--.*$/gm,"").trim().split(/\n[ \t]*\n+/)) {
      // The two initial tables are followed by their bootstrap INSERT in the
      // same paragraph. Keep trigger bodies intact.
      const statements=group.startsWith("CREATE TABLE") ? group.split(/;\s*(?=INSERT)/) : [group];
      for(const statement of statements) if(statement.trim()) await db.prepare(statement.trim()).run();
    }
  }
  await db.prepare("UPDATE platform_writer_authority SET phase='FROZEN',epoch=2").run();
  await db.prepare("UPDATE platform_writer_authority SET phase='D1_ACTIVE',authority='D1',epoch=3").run();
  // Worker fencing batch 4: the money domain fences on the GLOBAL row
  // now, so the fixture seeds it in the post-takeover shape
  // (FROZEN/20 receipted seed -> D1_ACTIVE/21), exactly the batch 3
  // takeover path. The Agent singleton row above stays D1_ACTIVE/3:
  // the two epochs are deliberately different (21 vs 3) so a test
  // that confuses the domains fails instead of passing by accident.
  await db.prepare(
    "INSERT INTO platform_writer_authority_global " +
    "(singleton, authority, phase, epoch, changed_at, receipt_ref) " +
    "VALUES (1, 'BWH', 'FROZEN', 20, '2026-12-12T00:00:00.000Z', 'synth-takeover-freeze-20')").run();
  await db.prepare(
    "UPDATE platform_writer_authority_global SET phase='D1_ACTIVE', authority='D1', epoch=21, " +
    "changed_at='2026-12-12T00:00:01.000Z' WHERE singleton=1").run();
  const stmts=JSON.parse(readFileSync(new URL("./checkout-synthetic-schema.json",import.meta.url),"utf8"));
  for(const sql of [
    "CREATE TABLE platform_accounts(id TEXT PRIMARY KEY,status TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT '2026-01-01',updated_at TEXT NOT NULL DEFAULT '2026-01-01')",
    "CREATE TABLE checkout_candidate_marker(singleton INTEGER PRIMARY KEY,mode TEXT NOT NULL)",
    "CREATE TABLE checkout_fixture_quote_grants(quote_ref TEXT PRIMARY KEY,account_id TEXT,offer_version_ref TEXT,authority_ref TEXT,authority_version INTEGER,resource_request_id TEXT,entitlement_id TEXT,issued_link_id TEXT,expires_at TEXT)",
    "CREATE TABLE checkout_fixture_account_access(account_id TEXT PRIMARY KEY,activated INTEGER,authority_ref TEXT,authority_version INTEGER,resource_request_id TEXT,entitlement_id TEXT,issued_link_id TEXT,valid_until TEXT)",
    "CREATE TABLE checkout_fixture_purchase_catalog(offer_version_ref TEXT PRIMARY KEY,eligible INTEGER)",
    "CREATE TABLE checkout_fixture_plan_switch_quotes(quote_ref TEXT PRIMARY KEY)",
    ...stmts,
  ]) await db.prepare(sql).run();
  for(const name of ["rc0001_plan50_receipt_supplements.sql","rc0002_plan50_permits.sql","rc0003_plan50_handoff.sql","rc0004_plan50_order_resource.sql"]){
    const candidate=readFileSync(new URL("../../release-candidate-migrations/"+name,import.meta.url),"utf8");
    await db.batch(candidate.replace(/^--.*$/gm,"").trim().split(/\n[ \t]*\n+/)
      .map(sql=>db.prepare(sql.trim())));
  }

  const s=(sql,...args)=>db.prepare(sql).bind(...args);
  const bonusExpiry=new Date(Date.now()+bonusLifetimeMs).toISOString();
  const now=new Date().toISOString(), expires=new Date(Date.now()+3600000).toISOString();
  const offer=`INSERT INTO platform_coin_commerce_offer_versions
    (offer_version_ref,offer_ref,version,status,category,title_zh,title_en,summary_zh,summary_en,important_notices_zh_json,important_notices_en_json,
     base_coin_units,reference_currency,reference_amount_minor,accepted_coin_types_json,delivery_kind,traffic_gb,never_expires,created_at,published_at)
    VALUES('offerv1','offer1',1,'published','data_pack','pack','pack','pack','pack','["notice"]','["notice"]',61,'CNY',61,'["bonus_coins","paid_coins","reward_coins"]','data_pack',1,1,?,?)`;
  const quotes=`INSERT INTO platform_coin_commerce_quotes
    (quote_ref,account_id,offer_version_ref,wallet_version,amount_units,applied_discount_basis_points,purchase_availability,
    shortfall_units,allocation_json,before_balance_json,after_balance_json,status,created_at,expires_at)
    VALUES(?,'acct','offerv1',0,55,1000,'available',0,
    '[{"coinType":"bonus_coins","amountUnits":20},{"coinType":"paid_coins","amountUnits":30},{"coinType":"reward_coins","amountUnits":5}]',
    '{}','{}','active',?,?)`;
  await db.batch([
    s("INSERT INTO checkout_candidate_marker VALUES(1,'synthetic_only')"),
    s("INSERT INTO platform_accounts(id,status) VALUES('acct','active'),('other','active')"),
    s("INSERT INTO platform_coin_wallets VALUES('wallet','acct','active',0,?,?)",now,now),
    s("INSERT INTO checkout_fixture_account_access VALUES('acct',1,'authority',1,'request','entitlement','link',?)",expires),
    s("INSERT INTO checkout_fixture_purchase_catalog VALUES('offerv1',1)"),
    s(offer,now,now),
    ...["quotea","quoteb"].flatMap(q=>[s(quotes,q,now,expires),
      s("INSERT INTO checkout_fixture_quote_grants VALUES(?,'acct','offerv1','authority',1,'request','entitlement','link',?)",q,expires)]),
    s(`INSERT INTO platform_coin_operation_receipts
      (operation_ref,wallet_ref,actor_scope,operation_type,idempotency_key_digest,request_digest,status,created_at)
      VALUES('seedcredit','wallet','fixture','credit_coin','seed','seed','started',?)`,now),
    ...[["bonus_a","bonus_coins",12,bonusExpiry],["bonus_b","bonus_coins",secondBonusUnits,bonusExpiry],
      ["bonus_old","bonus_coins",100,now],["paid","paid_coins",30,null],["reward","reward_coins",10,null]].flatMap(([id,type,n,e])=>[
      s(`INSERT INTO platform_coin_credit_origins(credit_origin_ref,wallet_ref,coin_type,source_type,source_ref,source_digest,operation_ref,lot_ref,created_at)
        VALUES(?,'wallet',?,'fixture',?,'digest','seedcredit',?,?)`,"origin_"+id,type,id,id,now),
      s(`INSERT INTO platform_coin_lots(lot_ref,wallet_ref,coin_type,credit_origin_ref,issued_units,pending_units,available_units,held_units,
        consumed_units,reversed_units,expired_units,source_type,source_ref,policy_ref,policy_version,expires_at,created_at,updated_at)
        VALUES(?,'wallet',?,?,?,0,?,0,0,0,0,'fixture',?,?,?,?,?,?)`,id,type,"origin_"+id,n,n,id,type==='reward_coins'?'policy':null,type==='reward_coins'?1:null,e,now,now),
    ]),
  ]);
  const call=(over={})=>confirmCheckoutIsolated({db,epoch:21,accountId:"acct",quoteRef:"quotea",
    idempotencyKey:"retry-key",actor:{type:"portal_user",accountId:"acct"},...over});
  const state=()=>s(`SELECT
    (SELECT version FROM platform_coin_wallets) AS version,
    (SELECT sum(held_units) FROM platform_coin_lots) AS held,
    (SELECT count(*) FROM platform_coin_commerce_orders) AS orders,
    (SELECT count(*) FROM platform_coin_holds) AS holds,
    (SELECT count(*) FROM platform_coin_hold_allocations) AS allocations,
    (SELECT count(*) FROM platform_coin_ledger_entries) AS ledger,
    (SELECT count(*) FROM platform_coin_commerce_operation_receipts) AS commerceReceipts,
    (SELECT count(*) FROM platform_coin_operation_receipts WHERE operation_type='create_coin_hold') AS walletReceipts,
    (SELECT count(*) FROM platform_coin_commerce_order_events) AS events,
    (SELECT count(*) FROM platform_coin_commerce_quotes WHERE status='consumed') AS consumed,
    (SELECT accepted_epoch FROM platform_writer_gate_global) AS gate`).first();
  return {db,call,state,s};
}
