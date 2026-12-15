import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createHash, createSign, generateKeyPairSync} from "node:crypto";
import {fixture} from "./fixtures/checkout-fixture.mjs";
import {PortalAuthState} from "../src/portal-auth-state.mjs";
import {createPortalSession,logoutPortalSession} from "../src/portal-auth.mjs";
import {createD1KeyRing,createD1IdempotencyEnvelope}
  from "../../../shared/domain/security/d1-t2-security-primitives.mjs";
import {confirmCheckoutFromPortalSession,fixtureRepositoryReceiptCodec} from "../src/commerce/checkout-portal-isolated.mjs";

const issuer="https://issuer.fixture.test/", audience="https://portal.fixture.test/",
  subject="auth0|checkout-fixture", client="fixtureClient";
const {privateKey,publicKey}=generateKeyPairSync("rsa",{modulusLength:2048});
const jwk={...publicKey.export({format:"jwk"}),kid:"fixture",alg:"RS256",use:"sig"};
const b64=x=>Buffer.from(JSON.stringify(x)).toString("base64url");

function stateNamespace() {
  const objects=new Map();
  return {
    idFromName:x=>x,
    get(id) {
      if(!objects.has(id)) {
        const map=new Map();
        const txn={get:async k=>structuredClone(map.get(k)),
          put:async(k,v)=>{map.set(k,structuredClone(v));},
          delete:async k=>{map.delete(k);}};
        const obj=new PortalAuthState({storage:{...txn,setAlarm:async()=>{},deleteAlarm:async()=>{},
          transaction:async fn=>fn(txn)}},{});
        objects.set(id,obj);
      }
      return {fetch:(url,init)=>objects.get(id).fetch(new Request(url,init))};
    },
  };
}

const old=new Uint8Array(32).fill(1), next=new Uint8Array(32).fill(2);
const oldRing=createD1KeyRing({family:"idempotency-hmac",activeKeyId:"fixture-old",
  readKeyIds:["fixture-old"],keys:{"fixture-old":old}});
const newRing=createD1KeyRing({family:"idempotency-hmac",activeKeyId:"fixture-new",
  readKeyIds:["fixture-new","fixture-old"],keys:{"fixture-old":old,"fixture-new":next}});
const oldCodec=fixtureRepositoryReceiptCodec(oldRing), newCodec=fixtureRepositoryReceiptCodec(newRing);

async function portal(t,opts,prepared) {
  const f=prepared??await fixture(t,opts);
  const sql=readFileSync(new URL("../migrations/0004_identity_bindings_slice.sql",import.meta.url),"utf8");
  if(!prepared)for(const s of sql.replace(/^--.*$/gm,"").split(";"))if(s.trim())await f.db.prepare(s.trim()).run();
  const now=Date.now();
  await f.s(`INSERT INTO platform_identity_bindings
    (id,account_id,issuer_ref,subject_ref,status,created_at_ms,updated_at_ms,revoked_at_ms)
    VALUES('idb-fixture','acct','portal',?,'active',?,?,NULL)`,subject,now,now).run();
  const env={CONTROL_DB:f.db,PORTAL_AUTH_STATE:stateNamespace(),
    AUTH0_PORTAL_ISSUER:issuer,AUTH0_PORTAL_AUDIENCE:audience,AUTH0_PORTAL_ALLOWED_CLIENT_IDS:client};
  const secs=Math.floor(now/1000);
  const input=b64({alg:"RS256",kid:"fixture",typ:"JWT"})+"."+b64({iss:issuer,sub:subject,aud:audience,
    azp:client,scope:"read:portal_identity",iat:secs,exp:secs+600});
  const token=input+"."+createSign("RSA-SHA256").update(input).sign(privateKey).toString("base64url");
  const response=await createPortalSession(new Request("https://worker.fixture.test/v1/auth/portal/session",
     {method:"POST",headers:{authorization:"Bearer "+token}}),env,{now,fetcher:async url=>{
      assert.equal(url,issuer+".well-known/jwks.json");
      return Response.json({keys:[jwk]});
    }});
  assert.equal(response.status,201);
  const {sessionToken}=await response.json();
  const request=(body='{"quoteRef":"quotea"}',key="idem-order",session=sessionToken)=>new Request(
    "https://worker.fixture.test/internal/checkout",{method:"POST",
      headers:{"content-type":"application/json",authorization:"Bearer "+session,"idempotency-key":key},body});
  const confirm=(over={})=>confirmCheckoutFromPortalSession({request:request(),env,epoch:21,receiptCodec:oldCodec,...over});
  return {...f,env,request,confirm,sessionToken};
}

test("verified Portal session, canonical account scope and both separate receipt domains",async t=>{
  const f=await portal(t);
  const result=await f.confirm();
  const receipt=await f.s("SELECT account_id, actor_scope, idempotency_key_digest FROM platform_coin_commerce_operation_receipts").first();
  assert.equal(receipt.account_id,"acct");
  assert.equal(receipt.actor_scope,"portal:acct");
  assert.equal(receipt.idempotency_key_digest,await createD1IdempotencyEnvelope({keyRing:oldRing,
    actorScope:"portal:acct",operationType:"confirm_order",domain:"coin-commerce-operation-receipt/v1",rawKey:"idem-order"}));
  const wallet=await f.s("SELECT idempotency_key_digest FROM platform_coin_operation_receipts WHERE operation_type='create_coin_hold'").first();
  assert.match(wallet.idempotency_key_digest,/^hmac-sha256:v1:fixture-old:/);
  assert.notEqual(wallet.idempotency_key_digest,receipt.idempotency_key_digest);
  assert.equal(result.replayed,false);
  assert.equal((await f.state()).held,55);
});
test("historical repository envelope replays under rotated active key without a second hold",async t=>{
  const f=await portal(t);
  const first=await f.confirm();
  assert.deepEqual(await f.confirm({receiptCodec:newCodec}),{orderRef:first.orderRef,replayed:true});
  await assert.rejects(f.confirm({receiptCodec:newCodec,request:f.request('{"quoteRef":"quoteb"}')}),/idempotency_key_reused/);
  assert.equal((await f.state()).walletReceipts,1);
});
test("cannot supply or shadow the authenticated account, and ambiguous body keys are denied",async t=>{
  const f=await portal(t);
  await assert.rejects(f.confirm({request:f.request('{"quoteRef":"quotea","accountId":"other"}')}),/checkout_request_invalid/);
  await assert.rejects(f.confirm({request:f.request('{"quoteRef":"quotea","quoteRef":"quoteb"}')}),/checkout_request_invalid/);
  await assert.rejects(f.confirm({request:f.request('{"quoteRef":"quotea"}',"idem-order","A".repeat(43))}),/checkout_session_required/);
  assert.equal((await f.state()).orders,0);
});
test("revoked session or absent purchase grant does not write",async t=>{
  const f=await portal(t);
  await f.s("DELETE FROM checkout_fixture_quote_grants").run();
  await assert.rejects(f.confirm(),/purchase_eligibility_denied/);
  const raw=new Request("https://worker.fixture.test/v1/auth/portal/logout",{method:"POST",headers:{authorization:"Bearer "+f.sessionToken}});
  assert.equal((await logoutPortalSession(raw,f.env)).status,200);
  await assert.rejects(f.confirm(),/checkout_session_required/);
  assert.equal((await f.state()).orders,0);
});
test("binding revoked after resolution is checked again atomically before money moves",async t=>{
  const f=await portal(t);let attempts=0;
  const db={prepare:f.db.prepare.bind(f.db),async batch(stmts){
    attempts++;
    const now=Date.now();
    await f.s("UPDATE platform_identity_bindings SET status='revoked', revoked_at_ms=?, updated_at_ms=?",now,now).run();
    return f.db.batch(stmts);
  }};
  await assert.rejects(f.confirm({env:{...f.env,CONTROL_DB:db}}),/checkout_identity_changed/);
  assert.equal(attempts,1);
  assert.equal((await f.state()).held,0);
});

async function l1Portal(t,opts) {
  const f=await portal(t,opts);
  const ddl=JSON.parse(readFileSync(new URL("./fixtures/l1-auth-ddl.json",import.meta.url),"utf8"));
  for(const sql of ddl)await f.db.prepare(sql).run();
  const iso=ms=>new Date(ms).toISOString();
  const at=iso(Date.now()-3000), expiry=iso(Date.now()+3600000);
  const rawTenant="tenant_fixture", rawArtifact="artifact_fixture";
  const hash=(p,v)=>p+"ref_"+createHash("sha256").update(v).digest("hex").slice(0,16);
  const {s}=f;
  await f.db.batch([
    s("INSERT INTO platform_entitlements(id,account_id,plan,status,valid_from,valid_until,created_at,updated_at) VALUES('e1','acct','monthly','active',?,?,?,?)",at,expiry,at,at),
    s("INSERT INTO platform_issuance_requests(id,account_id,entitlement_id,approval_ref,status,quantity,node_id,purpose,requested_by_ref,created_at,updated_at) VALUES('r1','acct','e1','approval','issued',1,'node','fixture','actor',?,?)",at,at),
    s("INSERT INTO platform_issued_subscription_links VALUES('link1','r1',?,?,'active',?,?)",hash("tenant",rawTenant),hash("artifact",rawArtifact),at,at),
    s("INSERT INTO platform_portal_access_requests(id,portal_user_ref,plan,client_target,duration_days,quantity,status,next_action,prior_trial_state,submitted_at,updated_at,expires_at,valid_until,entitlement_ref,tenant_id,artifact_id) VALUES('r1','acct','monthly','clash',30,1,'issued','none','none',?,?,?,?,'e1',?,?)",at,at,expiry,expiry,rawTenant,rawArtifact),
    s("INSERT INTO platform_account_resource_authorities(authority_ref,account_id,resource_request_id,entitlement_id,issued_link_id,status,version,created_at,updated_at,created_by,reason) VALUES('a1','acct','r1','e1','link1','active',1,?,?,'actor','fixture')",at,at),
    s("INSERT INTO platform_commerce_authority_quote_bindings(quote_ref,authority_ref,account_id,authority_version,resource_request_id,entitlement_id,issued_link_id,created_at) VALUES('quotea','a1','acct',1,'r1','e1','link1',?)",at),
    s("DELETE FROM checkout_fixture_quote_grants"), // no fallback to the previous fake grant
  ]);
  const policy=({accountId,offerVersionRef,entitlementPlan})=>
    accountId==="acct" && offerVersionRef==="offerv1" && entitlementPlan==="monthly";
  return {...f,confirm:(over={})=>f.confirm({l1Policy:policy,...over})};
}
test("Portal can confirm through the real L1 authority-table relationships, without a fixture grant",async t=>{
  const f=await l1Portal(t);
  const r=await f.confirm();
  assert.equal(r.replayed,false);
  assert.equal((await f.state()).held,55);
});
test("actual table path refuses missing quote authorization or denied purchase audience",async t=>{
  const f=await l1Portal(t);
  await assert.rejects(f.confirm({l1Policy:()=>false}),/purchase_eligibility_denied/);
  await f.s("DELETE FROM platform_commerce_authority_quote_bindings").run();
  await assert.rejects(f.confirm(),/purchase_eligibility_denied/);
  assert.equal((await f.state()).orders,0);
});
test("L1-shaped access and issued link references must agree with BWH hash rules",async t=>{
  const f=await l1Portal(t);
  await f.s("UPDATE platform_portal_access_requests SET artifact_id='different'").run();
  await assert.rejects(f.confirm(),/purchase_eligibility_denied/);
  assert.equal((await f.state()).held,0);
});
test("L1-shaped resource chain is rechecked inside the actual D1 batch",async t=>{
  const f=await l1Portal(t);let attempted=false;
  const db={prepare:f.db.prepare.bind(f.db),async batch(stmts){
    await f.s("UPDATE platform_issued_subscription_links SET status='revoked'").run();
    attempted=true;
    return f.db.batch(stmts);
  }};
  await assert.rejects(f.confirm({env:{...f.env,CONTROL_DB:db}}),/checkout_not_confirmed/);
  assert.equal(attempted,true);
  assert.equal((await f.state()).orders,0);
  assert.equal((await f.state()).held,0);
});

test("the pinned BWH production catalog does not give a data-pack candidate a live purchase path",async t=>{
  const {confirmPackAgainstPinnedBwhCatalog}=await import("../src/commerce/checkout-pack-release-candidate.mjs");
  const {isPackInPinnedProductionCatalog}=await import("../src/commerce/checkout-pack-release-gate.mjs");
  const f=await l1Portal(t);
  assert.equal(isPackInPinnedProductionCatalog("offerv_pack_100gb_v1"),false);
  assert.equal(isPackInPinnedProductionCatalog("offerv_plan_30d_50gb_monthly_v1"),false);
  let policyCalls=0;
  await assert.rejects(confirmPackAgainstPinnedBwhCatalog({
    request:f.request(),env:f.env,epoch:21,receiptCodec:oldCodec,
    accountPolicy:()=>{policyCalls++;return true;}
  }),/purchase_eligibility_denied/);
  assert.equal(policyCalls,0);
  assert.equal((await f.state()).gate,0);
  assert.equal((await f.state()).held,0);
});
test("release preflight distinguishes a database-only listing from published and fulfillable catalog",async t=>{
  const {inspectPackCheckoutPrerequisites}=await import("../src/commerce/checkout-pack-release-gate.mjs");
  const f=await l1Portal(t);
  const r=await inspectPackCheckoutPrerequisites(f.db);
  assert.deepEqual(r.reasons,["no_published_fulfillable_data_pack","data_pack_catalog_drift"]);
  assert.equal(r.counts.database_packs,1);
  assert.equal(r.counts.matching_packs,0);
  assert.equal(r.counts.portal_bindings,1);
  assert.equal(r.counts.resource_grants,1);
  assert.equal(r.counts.quote_bindings,1);
  assert.equal((await f.state()).orders,0);
});
test("preflight identifies absent real records without returning any identifiers",async t=>{
  const {inspectPackCheckoutPrerequisites}=await import("../src/commerce/checkout-pack-release-gate.mjs");
  const f=await l1Portal(t);
  await f.s("DELETE FROM platform_commerce_authority_quote_bindings").run();
  await f.s("DELETE FROM platform_account_resource_authorities").run();
  await f.s("DELETE FROM platform_identity_bindings").run();
  await f.s("UPDATE platform_coin_commerce_offer_versions SET status='retired',retired_at=published_at").run();
  const r=await inspectPackCheckoutPrerequisites(f.db);
  assert.deepEqual(r.reasons,["no_published_fulfillable_data_pack","no_active_portal_binding",
    "no_active_resource_authority","no_quote_authority"]);
  assert.deepEqual(Object.values(r.counts),[0,0,0,0,0]);
  assert.equal((await f.state()).held,0);
});

async function plan50Portal(t,opts) {
  const f=await l1Portal(t,opts);
  const {PLAN50:p}=await import("../src/commerce/checkout-plan50-scope.mjs");
  const now=new Date().toISOString(), expiry=new Date(Date.now()+3600000).toISOString();
  await f.db.batch([
    f.s("CREATE TABLE checkout_fixture_legacy_mode(account_id TEXT PRIMARY KEY,mode TEXT,version INTEGER,purchase_allowed INTEGER,entitlement_id TEXT,expires_at TEXT)"),
    f.s("INSERT INTO checkout_fixture_legacy_mode VALUES('acct','legacy',1,1,'e1',?)",expiry),
    f.s("UPDATE platform_entitlements SET plan=? WHERE id='e1'",p.offerVersionRef),
    f.s(`INSERT INTO platform_coin_commerce_offer_versions
      (offer_version_ref,offer_ref,version,status,category,title_zh,title_en,summary_zh,summary_en,
       important_notices_zh_json,important_notices_en_json,base_coin_units,reference_currency,reference_amount_minor,
       accepted_coin_types_json,delivery_kind,duration_days,monthly_traffic_gb,never_expires,discount_basis_points,created_at,published_at)
       VALUES(?,?,?,'published','plan',?,?,?,?,?,?,?,?,?,?,'subscription_plan',?,?,0,?,?,?)`,
       p.offerVersionRef,p.offerRef,p.version,p.title.zh,p.title.en,p.summary.zh,p.summary.en,
       JSON.stringify(p.importantNotices.zh),JSON.stringify(p.importantNotices.en),p.baseCoinUnits,
       p.referencePrice.currency,p.referencePrice.amountMinor,JSON.stringify(p.acceptedCoinTypes),
       p.delivery.durationDays,p.delivery.monthlyTrafficGb,p.delivery.discountBasisPoints,now,now),
    ...[["quotep",20,0],["quoted",18,1000]].map(([ref,units,discount])=>f.s(`INSERT INTO platform_coin_commerce_quotes
      (quote_ref,account_id,offer_version_ref,wallet_version,amount_units,applied_discount_basis_points,purchase_availability,
       shortfall_units,allocation_json,before_balance_json,after_balance_json,status,created_at,expires_at)
      VALUES(?,'acct',?,0,?,?,'available',0,?,'{}','{}','active',?,?)`,
      ref,p.offerVersionRef,units,discount,JSON.stringify([{coinType:"bonus_coins",amountUnits:units}]),now,expiry)),
  ]);
  const confirm=(opts={})=>confirmCheckoutFromPortalSession({
    request:f.request('{"quoteRef":"quotep"}'),env:f.env,epoch:21,receiptCodec:oldCodec,plan50Renewal:true,...opts
  });
  return {...f,confirm};
}
test("50 GB ordinary same-plan renewal reserves pinned 20 Coins once and preserves plan snapshot",async t=>{
  const f=await plan50Portal(t);
  const first=await f.confirm();
  assert.deepEqual(await f.confirm(),{orderRef:first.orderRef,replayed:true});
  const o=await f.s("SELECT amount_units,offer_snapshot_json,payment_status FROM platform_coin_commerce_orders").first();
  assert.equal(o.amount_units,20);
  assert.equal(o.payment_status,"held");
  assert.equal(JSON.parse(o.offer_snapshot_json).delivery.monthlyTrafficGb,50);
  const state=await f.state();
  assert.equal(state.orders,1);assert.equal(state.held,20);assert.equal(state.ledger,2);
});
test("50 GB candidate denies unknown/deferred account mode, even with the plan entitlement",async t=>{
  const f=await plan50Portal(t);
  await f.s("UPDATE checkout_fixture_legacy_mode SET mode='deferred'").run();
  await assert.rejects(f.confirm(),/plan50_renewal_not_qualified/);
  await f.s("DELETE FROM checkout_fixture_legacy_mode").run();
  await assert.rejects(f.confirm(),/plan50_renewal_not_qualified/);
  assert.equal((await f.state()).held,0);
});
test("50 GB candidate refuses a discounted quote or a different product",async t=>{
  const f=await plan50Portal(t);
  await assert.rejects(f.confirm({request:f.request('{"quoteRef":"quoted"}')}),/plan50_catalog_or_discount_changed/);
  await assert.rejects(f.confirm({request:f.request('{"quoteRef":"quotea"}')}),/checkout_candidate_scope/);
  assert.equal((await f.state()).held,0);
});
test("50 GB mode changes after preflight block the actual write batch",async t=>{
  const f=await plan50Portal(t);let attempts=0;
  const db={prepare:f.db.prepare.bind(f.db),async batch(stmts){
    await f.s("UPDATE checkout_fixture_legacy_mode SET mode='deferred',version=2").run();
    attempts++;
    return f.db.batch(stmts);
  }};
  await assert.rejects(f.confirm({env:{...f.env,CONTROL_DB:db}}),/checkout_not_confirmed/);
  assert.equal(attempts,1);
  assert.equal((await f.state()).held,0);
});

test("generated 50 GB quote is persisted without reserving 20 Coins until confirmed",async t=>{
  const {previewPlan50Isolated}=await import("../src/commerce/checkout-plan50-preview.mjs");
  const f=await plan50Portal(t);
  const p=await previewPlan50Isolated({request:f.request(),env:f.env,epoch:3});
  assert.deepEqual(p.allocation,[{coinType:"bonus_coins",amountUnits:20}]);
  assert.equal(p.amountUnits,20);
  assert.equal((await f.state()).held,0);
  const q=await f.s("SELECT expires_at,created_at FROM platform_coin_commerce_quotes WHERE quote_ref=?",p.quoteRef).first();
  assert.equal(Date.parse(q.expires_at)-Date.parse(q.created_at),300000);
  const {replayed}=await f.confirm({request:f.request(JSON.stringify({quoteRef:p.quoteRef}))});
  assert.equal(replayed,false);
  assert.equal((await f.state()).held,20);
});
test("generated 50 GB preview shows insufficient funds without freezing",async t=>{
  const {previewPlan50Isolated}=await import("../src/commerce/checkout-plan50-preview.mjs");
  const f=await plan50Portal(t);
  await f.s("UPDATE platform_coin_lots SET pending_units=available_units,available_units=0").run();
  const p=await previewPlan50Isolated({request:f.request(),env:f.env,epoch:3});
  assert.equal(p.availability,"insufficient_balance");
  assert.equal(p.shortfallUnits,20);
  assert.deepEqual(p.allocation,[]);
  await assert.rejects(f.confirm({request:f.request(JSON.stringify({quoteRef:p.quoteRef}))}),/insufficient_coins/);
  assert.equal((await f.state()).held,0);
});

async function claimedPlan50(t,opts) {
  const f=await plan50Portal(t,opts);
  const {orderRef}=await f.confirm();
  const {capturePlan50ClaimedIsolated}=await import("../src/commerce/checkout-plan50-capture.mjs");
  const call=(db=f.db)=>capturePlan50ClaimedIsolated({db,epoch:3,orderRef,receiptCodec:oldCodec});
  await assert.rejects(call(),/capture_not_claimed_or_expired/);
  const {cancel_until}=await f.s("SELECT cancel_until FROM platform_coin_commerce_orders WHERE order_ref=?",orderRef).first();
  await new Promise(resolve=>setTimeout(resolve,Math.max(Date.parse(cancel_until)-Date.now()+20,0)));
  // Fixture sets the existing BWH-equivalent durable claim stage. This is not a scheduler.
  await f.s("UPDATE platform_coin_commerce_orders SET payment_status='capture_pending' WHERE order_ref=?",orderRef).run();
  return {...f,orderRef,call};
}
test("50 GB capture lost response returns exactly one persisted debit, event, and command",async t=>{
  const f=await claimedPlan50(t,{bonusLifetimeMs:6500});let batches=0;
  const db={prepare:f.db.prepare.bind(f.db),async batch(stmts){
    batches++;await f.db.batch(stmts);throw new Error("discarded ack");
  }};
  // Bonus units expire after reservation; successful capture consumes the original lots.
  const {expires_at}=await f.s("SELECT expires_at FROM platform_coin_lots WHERE lot_ref='bonus_a'").first();
  await new Promise(resolve=>setTimeout(resolve,Math.max(Date.parse(expires_at)-Date.now()+30,0)));
  const r=await f.call(db);
  assert.equal(batches,1);assert.equal(r.replayed,true);
  assert.deepEqual(await f.call(),r);
  assert.equal((await f.state()).held,0);
  assert.equal((await f.s("SELECT sum(consumed_units) AS n FROM platform_coin_lots").first()).n,20);
  assert.equal((await f.s("SELECT count(*) AS n FROM platform_coin_commerce_order_events WHERE event_type='payment_captured'").first()).n,1);
  assert.equal((await f.s("SELECT count(*) AS n FROM platform_coin_commerce_fulfillment_commands").first()).n,1);
  assert.equal((await f.s("SELECT payment_status FROM platform_coin_commerce_orders").first()).payment_status,"captured");
  const cmd=await f.s("SELECT status,payload_json FROM platform_coin_commerce_fulfillment_commands").first();
  assert.equal(cmd.status,"pending");assert.equal(JSON.parse(cmd.payload_json).delivery.monthlyTrafficGb,50);
});
test("50 GB outbox failure rolls back the debit, payment state and wallet receipt",async t=>{
  const f=await claimedPlan50(t);
  const before=await f.state();
  await f.s("CREATE TRIGGER abort_outbox BEFORE INSERT ON platform_coin_commerce_fulfillment_commands BEGIN SELECT raise(ABORT,'test'); END").run();
  await assert.rejects(f.call(),/capture_not_confirmed/);
  assert.deepEqual(await f.state(),before);
  assert.equal((await f.s("SELECT payment_status FROM platform_coin_commerce_orders").first()).payment_status,"capture_pending");
  assert.equal((await f.s("SELECT sum(consumed_units) AS n FROM platform_coin_lots").first()).n,0);
});

async function lifecycle(t,opts) {
  const f=await plan50Portal(t,opts);
  const api=await import("../src/commerce/checkout-plan50-lifecycle.mjs");
  const codec=api.fixtureLifecycleReceiptCodec(oldRing);
  return {...f,api,codec};
}
const atDb=(db,at)=>({
  prepare:(sql)=>db.prepare(sql.replaceAll("strftime('%Y-%m-%dT%H:%M:%fZ','now')","'"+at+"'")),
  batch:db.batch.bind(db),
});
test("50 GB scheduler claims at cancellation deadline and concurrent claimers create one event",async t=>{
  const f=await lifecycle(t);
  const {orderRef}=await f.confirm();
  const {cancel_until}=await f.s("SELECT cancel_until FROM platform_coin_commerce_orders WHERE order_ref=?",
    orderRef).first();
  const tick=(at)=>f.api.claimPlan50DueIsolated({db:atDb(f.db,at),epoch:3});
  assert.deepEqual(await tick(new Date(Date.parse(cancel_until)-1).toISOString()),[]);
  const a=await Promise.all([tick(cancel_until),tick(cancel_until)]);
  assert.deepEqual(a.flat(),[orderRef]);
  assert.equal((await f.s("SELECT count(*) AS n FROM platform_coin_commerce_order_events WHERE event_type='capture_claimed'").first()).n,1);
  const run=await f.api.runPlan50LifecycleTick({db:atDb(f.db,cancel_until),epoch:3,receiptCodec:f.codec});
  assert.equal(run.outcomes[0].orderRef,orderRef);
  assert.equal((await f.s("SELECT count(*) AS n FROM platform_coin_commerce_fulfillment_commands").first()).n,1);
});
test("50 GB cancellation returns held units once, and prevents later capture",async t=>{
  const f=await lifecycle(t);
  const {orderRef}=await f.confirm();
  const cancel=()=>f.api.cancelPlan50Isolated({request:f.request("{}", "cancel-test"),env:f.env,epoch:3,
    orderRef,receiptCodec:f.codec});
  assert.deepEqual(await cancel(),{orderRef,status:"cancelled",replayed:false});
  assert.deepEqual(await cancel(),{orderRef,status:"cancelled",replayed:true});
  const x=await f.state();assert.equal(x.held,0);assert.equal(x.version,2);
  assert.equal((await f.s("SELECT sum(available_units) AS n FROM platform_coin_lots WHERE lot_ref IN ('bonus_a','bonus_b')").first()).n,20);
  const {cancel_until}=await f.s("SELECT cancel_until FROM platform_coin_commerce_orders WHERE order_ref=?",
    orderRef).first();
  assert.deepEqual(await f.api.claimPlan50DueIsolated({db:atDb(f.db,cancel_until),epoch:3}),[]);
});
test("50 GB expired-hold recovery at exact equality preserves failed capture receipt and releases once",async t=>{
  const f=await lifecycle(t);
  const {orderRef}=await f.confirm();
  const {expires_at}=await f.s("SELECT expires_at FROM platform_coin_holds").first();
  const expiredDb=atDb(f.db,expires_at);let batches=0;
  const db={prepare:expiredDb.prepare,async batch(stmts){
    batches++;await expiredDb.batch(stmts);throw new Error("discarded recovery response");
  }};
  const r=await f.api.recoverExpiredPlan50Isolated({db,epoch:3,orderRef,receiptCodec:f.codec});
  assert.deepEqual(r,{orderRef,status:"reconciliation_required",replayed:true});
  assert.equal(batches,1);
  const p=await f.s("SELECT status,safe_result_code,previous_wallet_version,resulting_wallet_version FROM platform_coin_operation_receipts WHERE operation_type='capture_coin_hold'").first();
  assert.deepEqual(p,{status:"failed",safe_result_code:"hold_expired",previous_wallet_version:1,resulting_wallet_version:1});
  assert.equal((await f.s("SELECT sum(expired_units) AS n FROM platform_coin_lots WHERE lot_ref IN ('bonus_a','bonus_b')").first()).n,20);
  assert.equal((await f.s("SELECT count(*) AS n FROM platform_coin_commerce_fulfillment_commands").first()).n,0);
  assert.equal((await f.state()).held,0);assert.equal((await f.state()).version,2);
});
test("50 GB release failure rolls back held coins and terminal order state",async t=>{
  const f=await lifecycle(t);
  const {orderRef}=await f.confirm();
  const clean=await f.state();
  await f.s("CREATE TRIGGER abort_cancel BEFORE INSERT ON platform_coin_commerce_order_events WHEN new.event_type='order_cancelled' BEGIN SELECT raise(ABORT,'test'); END").run();
  await assert.rejects(f.api.cancelPlan50Isolated({request:f.request("{}", "cancel-test"),env:f.env,epoch:3,
    orderRef,receiptCodec:f.codec}),/lifecycle_not_confirmed/);
  assert.deepEqual(await f.state(),clean);
  assert.equal((await f.s("SELECT payment_status FROM platform_coin_commerce_orders").first()).payment_status,"held");
});
test("50 GB exact bonus-expiry cancellation expires bonus and restores paid units in one transaction",async t=>{
  const {previewPlan50Isolated}=await import("../src/commerce/checkout-plan50-preview.mjs");
  const f=await lifecycle(t,{secondBonusUnits:3,bonusLifetimeMs:60000});
  const {expires_at}=await f.s("SELECT expires_at FROM platform_coin_lots WHERE lot_ref='bonus_a'").first();
  const before=new Date(Date.parse(expires_at)-1000).toISOString();
  const preEnv={...f.env,CONTROL_DB:atDb(f.db,before)};
  const quote=await previewPlan50Isolated({request:f.request(),env:preEnv,epoch:3});
  assert.deepEqual(quote.allocation,[{coinType:"bonus_coins",amountUnits:15},{coinType:"paid_coins",amountUnits:5}]);
  const {orderRef}=await f.confirm({request:f.request(JSON.stringify({quoteRef:quote.quoteRef})),env:preEnv});
  assert.equal((await f.state()).held,20);
  await f.api.cancelPlan50Isolated({request:f.request("{}", "cancel-mixed"),
    env:{...f.env,CONTROL_DB:atDb(f.db,expires_at)},epoch:3,orderRef,receiptCodec:f.codec});
  assert.deepEqual((await f.s("SELECT available_units,held_units,expired_units FROM platform_coin_lots WHERE lot_ref='paid'").first()),
    {available_units:30,held_units:0,expired_units:0});
  assert.deepEqual((await f.s("SELECT sum(available_units) AS available,sum(held_units) AS held,sum(expired_units) AS expired FROM platform_coin_lots WHERE lot_ref IN ('bonus_a','bonus_b')").first()),
    {available:0,held:0,expired:15});
  assert.deepEqual((await f.s("SELECT operation,sum(amount_units) AS units FROM platform_coin_ledger_entries WHERE operation LIKE 'held_to_%' GROUP BY operation ORDER BY operation").all()).results,
    [{operation:"held_to_available",units:5},{operation:"held_to_expired",units:15}]);
});

async function plan50Dispatch(t) {
  const f=await lifecycle(t);
  const {dispatchPlan50FulfillmentIsolated}=await import("../src/commerce/checkout-plan50-fulfillment.mjs");
  const {syntheticBwhRenewal}=await import("./fixtures/checkout-plan50-bwh.mjs");
  const {orderRef}=await f.confirm();
  const {cancel_until:at}=await f.s("SELECT cancel_until FROM platform_coin_commerce_orders").first();
  const {valid_from,valid_until}=await f.s("SELECT valid_from,valid_until FROM platform_entitlements").first();
  const due=atDb(f.db,at), next=new Date(Date.parse(at)+60_000).toISOString();
  await f.api.claimPlan50DueIsolated({db:due,epoch:3});
  await f.api.runPlan50LifecycleTick({db:due,epoch:3,receiptCodec:f.codec});
  const bwh=syntheticBwhRenewal(t,{validFrom:valid_from,validUntil:valid_until,now:at});
  const invoke=({port=bwh,db=due,epoch=3}={})=>dispatchPlan50FulfillmentIsolated({db,epoch,orderRef,bwh:port});
  const state=()=>f.s(`SELECT c.status,c.attempt_count AS attempts,
    (SELECT count(*) FROM platform_coin_commerce_fulfillment_receipts) AS receipts,
    (SELECT count(*) FROM platform_coin_commerce_order_events WHERE event_type='fulfillment_delivered') AS events
    FROM platform_coin_commerce_fulfillment_commands c`).first();
  const expected=new Date(Date.parse(valid_until)+30*86400_000).toISOString();
  return {...f,bwh,orderRef,at,due,next,invoke,state,expected};
}

test("50 GB captured D1 order renews both actual BWH SQLite stores and records one fulfillment receipt",async t=>{
  const f=await plan50Dispatch(t);
  const first=await f.invoke();
  assert.equal(first.status,"delivered");assert.equal(first.replayed,false);
  const {readPlan50FulfillmentStatusIsolated}=await import("../src/commerce/checkout-plan50-fulfillment.mjs");
  const projection=await readPlan50FulfillmentStatusIsolated({db:f.db,orderRef:f.orderRef});
  assert.equal(projection.status,"delivered");assert.equal(projection.source,"canonical");
  assert.equal(projection.commandStatus,"delivered");assert.equal(projection.paymentStatus,"captured");
  f.bwh.reopen();
  assert.deepEqual(f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
  assert.deepEqual(await f.state(),{status:"delivered",attempts:1,receipts:1,events:1});
  assert.deepEqual(await f.invoke({port:{execute(){assert.fail("replay must not contact BWH");}}}),{...first,replayed:true});
});

test("50 GB lost BWH acknowledgment recovers after lease expiry without a second extension",async t=>{
  const f=await plan50Dispatch(t);
  await assert.rejects(f.invoke({port:{async execute(input,verify){
    await f.bwh.execute(input,verify);throw new Error("lost_bwh_reply");
  }}}),/lost_bwh_reply/);
  assert.deepEqual(await f.state(),{status:"processing",attempts:1,receipts:0,events:0});
  assert.equal((await f.invoke()).status,"not_claimed");
  f.bwh.reopen();
  assert.deepEqual(f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
  assert.equal((await f.invoke({db:atDb(f.db,f.next)})).status,"delivered");
  assert.deepEqual(f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
  assert.deepEqual(await f.state(),{status:"delivered",attempts:2,receipts:1,events:1});
});

test("50 GB stale lease loses to new generation and a live lease excludes concurrent callers",async t=>{
  const f=await plan50Dispatch(t);
  let arrive,release;
  const arrived=new Promise(resolve=>{arrive=resolve;});
  const released=new Promise(resolve=>{release=resolve;});
  const first=f.invoke({port:{async execute(input,verify){
    const proof=await f.bwh.execute(input,verify);arrive();await released;return proof;
  }}});
  const rejection=assert.rejects(first,/fulfillment_completion_unconfirmed/);
  try {
    await Promise.race([arrived,first]);
    assert.equal((await f.invoke()).status,"not_claimed");
    assert.equal((await f.invoke({db:atDb(f.db,f.next)})).status,"delivered");
  }finally{release();}
  // Completion from first caller must see that its lease is stale even with its initial clock.
  await rejection;
  assert.deepEqual(f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
  assert.deepEqual(await f.state(),{status:"delivered",attempts:2,receipts:1,events:1});
});

test("50 GB rejects wrong payload, stale epoch and mismatched BWH proof",async t=>{
  const f=await plan50Dispatch(t);
  await assert.rejects(f.invoke({epoch:2}),/writer_epoch/);
  const {payload_json}=await f.s("SELECT payload_json FROM platform_coin_commerce_fulfillment_commands").first();
  await f.s("UPDATE platform_coin_commerce_fulfillment_commands SET payload_json='{}'").run();
  assert.equal((await f.invoke({port:{execute(){assert.fail("invalid payload reached BWH");}}})).status,"not_claimed");
  await f.s("UPDATE platform_coin_commerce_fulfillment_commands SET payload_json=?",payload_json).run();
  await assert.rejects(f.invoke({port:{execute(input,verify){
    return f.bwh.execute({...input,accountId:"another_account"},verify);
  }}}),/bwh_command_mismatch/);
  assert.deepEqual(f.bwh.state(),{entitlement:f.bwh.validUntil,runtime:f.bwh.validUntil});
  await assert.rejects(f.invoke({db:atDb(f.db,f.next),port:{execute(input){return {...input,status:"delivered",effectRef:"invalid"};}}}),/fulfillment_proof_mismatch/);
  assert.deepEqual(await f.state(),{status:"processing",attempts:2,receipts:0,events:0});
});

test("50 GB late D1 event failure rolls back receipt and completion; retry converges once",async t=>{
  const f=await plan50Dispatch(t);
  await f.s(`CREATE TRIGGER fixture_abort_delivery BEFORE INSERT ON platform_coin_commerce_order_events
    WHEN new.event_type='fulfillment_delivered' BEGIN SELECT raise(ABORT,'fixture'); END`).run();
  await assert.rejects(f.invoke(),/fulfillment_completion_unconfirmed/);
  assert.deepEqual(await f.state(),{status:"processing",attempts:1,receipts:0,events:0});
  assert.deepEqual(f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
  await f.s("DROP TRIGGER fixture_abort_delivery").run();
  assert.equal((await f.invoke({db:atDb(f.db,f.next)})).status,"delivered");
  assert.deepEqual(f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
});

test("50 GB BWH restart reconciles a committed control effect when runtime update initially fails",async t=>{
  const f=await plan50Dispatch(t);
  f.bwh.failRuntimeOnce();
  await assert.rejects(f.invoke(),error=>error.code==="coin_commerce_fulfillment_retryable");
  assert.deepEqual(f.bwh.state(),{entitlement:f.expected,runtime:f.bwh.validUntil});
  assert.deepEqual(await f.state(),{status:"processing",attempts:1,receipts:0,events:0});
  f.bwh.reopen();
  assert.equal((await f.invoke({db:atDb(f.db,f.next)})).status,"delivered");
  assert.deepEqual(f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
  assert.deepEqual(await f.state(),{status:"delivered",attempts:2,receipts:1,events:1});
});

test("50 GB D1 completion acknowledgment lost after commit is recovered from one receipt and event",async t=>{
  const f=await plan50Dispatch(t);
  let batches=0;
  const db={prepare:f.due.prepare,async batch(stmts){
    const output=await f.due.batch(stmts);
    if(++batches===2)throw new Error("fixture_lost_d1_reply");
    return output;
  }};
  assert.equal((await f.invoke({db})).replayed,true);
  assert.equal(batches,2);
  assert.deepEqual(f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
  assert.deepEqual(await f.state(),{status:"delivered",attempts:1,receipts:1,events:1});
});

async function wireDispatch(t,options={}) {
  const f=await lifecycle(t);
  const {dispatchPlan50FulfillmentIsolated}=await import("../src/commerce/checkout-plan50-fulfillment.mjs");
  const {startPlan50Loopback}=await import("./fixtures/plan50-loopback-transport.mjs");
  const {orderRef}=await f.confirm();
  const {cancel_until:at}=await f.s("SELECT cancel_until FROM platform_coin_commerce_orders").first();
  const {valid_from,valid_until}=await f.s("SELECT valid_from,valid_until FROM platform_entitlements").first();
  const due=atDb(f.db,at), next=new Date(Date.parse(at)+60_000).toISOString();
  await f.api.claimPlan50DueIsolated({db:due,epoch:3});
  await f.api.runPlan50LifecycleTick({db:due,epoch:3,receiptCodec:f.codec});
  const bwh=await startPlan50Loopback(t,{validFrom:valid_from,validUntil:valid_until,now:at,failInitialRuntime:options.failInitialRuntime,receiverEpoch:options.receiverEpoch},
    {...options,durableDb:options.durable?due:undefined,beforeDecision:()=>options.beforeDecision?.(f,at)});
  const invoke=(db=due)=>dispatchPlan50FulfillmentIsolated({db,epoch:3,orderRef,bwh});
  const receipts=()=>f.s("SELECT count(*) AS n FROM platform_coin_commerce_fulfillment_receipts").first("n");
  return {...f,bwh,orderRef,due,invoke,receipts,validUntil:valid_until,expected:new Date(Date.parse(valid_until)+30*86400_000).toISOString(),
    nextDb:atDb(f.db,next)};
}

test("50 GB wire authenticates a real loopback HTTP renewal to child process and records one receipt",async t=>{
  const f=await wireDispatch(t);
  const result=await f.invoke();
  assert.equal(result.status,"delivered");
  assert.equal(await f.receipts(),1);
  assert.deepEqual(await f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
  assert.deepEqual(await f.invoke(),{...result,replayed:true});
});

test("50 GB wire refuses unsigned and modified requests plus replay of a used signed permit",async t=>{
  let replay;
  const f=await wireDispatch(t,{async deliver(url,options){
    const changed=JSON.stringify({...JSON.parse(options.body),fence:{epoch:99,generation:1,entitlementId:"e1"}});
    const tampered=await fetch(url,{...options,body:changed});
    assert.equal(tampered.status,401);await tampered.body.cancel();
    const original=await fetch(url,options);
    replay=await fetch(url,options);
    return original;
  }});
  const noAuth=await fetch(f.bwh.url,{method:"POST",headers:{"content-type":"application/json"},body:"{}"});
  assert.equal(noAuth.status,401);await noAuth.body.cancel();
  assert.deepEqual(await f.bwh.state(),{entitlement:f.validUntil,runtime:f.validUntil});
  assert.equal((await f.invoke()).status,"delivered");
  assert.equal(replay.status,409);await replay.body.cancel();
  assert.equal(await f.receipts(),1);
  assert.deepEqual(await f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
});

test("50 GB wire revalidates exact lease at receiver before any BWH change",async t=>{
  let denyOnce=true;
  const f=await wireDispatch(t,{async beforeDecision(f,at){
    if(!denyOnce)return;
    denyOnce=false;
    await f.s("UPDATE platform_coin_commerce_fulfillment_commands SET lease_until=?",at).run();
  }});
  await assert.rejects(f.invoke(),/fulfillment_wire_rejected_409/);
  assert.deepEqual(await f.bwh.state(),{entitlement:f.validUntil,runtime:f.validUntil});
  assert.equal(await f.receipts(),0);
  assert.equal((await f.invoke(f.nextDb)).status,"delivered");
  assert.equal(await f.receipts(),1);
});

test("50 GB wire rejects tampered receipt and old valid receipt on retry, then converges once",async t=>{
  let calls=0,oldBody,oldHeaders;
  const f=await wireDispatch(t,{async deliver(url,options){
    const res=await fetch(url,options), n=++calls;
    if(n===1){
      oldBody=await res.text();oldHeaders=res.headers;
      return new Response(oldBody.replace('"delivered"','"unknown"'),{headers:oldHeaders});
    }
    if(n===2){await res.body.cancel();return new Response(oldBody,{headers:oldHeaders});}
    return res;
  }});
  await assert.rejects(f.invoke(),/fulfillment_wire_receipt_invalid/);
  assert.equal(await f.receipts(),0);
  assert.deepEqual(await f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
  await assert.rejects(f.invoke(f.nextDb),/fulfillment_wire_receipt_invalid/);
  assert.equal(await f.receipts(),0);
  const third=atDb(f.db,new Date(Date.parse((await f.s("SELECT lease_until FROM platform_coin_commerce_fulfillment_commands").first()).lease_until)).toISOString());
  assert.equal((await f.invoke(third)).status,"delivered");
  assert.equal(await f.receipts(),1);
  assert.deepEqual(await f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
});

test("50 GB wire lost response after child commits does not extend a second time",async t=>{
  let drop=true;
  const f=await wireDispatch(t,{async deliver(url,options){
    const res=await fetch(url,options);
    if(drop){drop=false;assert.equal(res.status,200);await res.body.cancel();throw new Error("fixture_wire_ack_lost");}
    return res;
  }});
  await assert.rejects(f.invoke(),/fixture_wire_ack_lost/);
  assert.equal(await f.receipts(),0);
  assert.deepEqual(await f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
  assert.equal((await f.invoke(f.nextDb)).status,"delivered");
  assert.equal(await f.receipts(),1);
  assert.deepEqual(await f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
});

test("50 GB wire refuses a claim when D1 authority moves to recovery after signing",async t=>{
  const f=await wireDispatch(t,{async beforeDecision(f){
    await f.s("UPDATE platform_writer_authority SET phase='RECOVERY',epoch=4").run();
  }});
  await assert.rejects(f.invoke(),/fulfillment_wire_rejected_409/);
  assert.equal(await f.receipts(),0);
  assert.deepEqual(await f.bwh.state(),{entitlement:f.validUntil,runtime:f.validUntil});
});

test("50 GB lease callback is HTTP authenticated and unavailable callback fails closed",async t=>{
  const f=await wireDispatch(t,{
    async beforeDecision(){throw new Error("fixture permit source unavailable");}
  });
  const unsigned=await fetch(f.bwh.permitUrl,{method:"POST",headers:{"content-type":"application/json"},body:"{}"});
  assert.equal(unsigned.status,401);await unsigned.body.cancel();
  await assert.rejects(f.invoke(),/fulfillment_wire_rejected_409/);
  assert.equal(await f.receipts(),0);
  assert.deepEqual(await f.bwh.state(),{entitlement:f.validUntil,runtime:f.validUntil});
});

test("50 GB five unconfirmed retries enter reconciliation once, with captured coins and unknown effect preserved",async t=>{
  const {listPlan50ReconciliationIsolated}=await import("../src/commerce/checkout-plan50-fulfillment.mjs");
  let count=0;
  const f=await wireDispatch(t,{async deliver(url,options){
    count++;
    const response=await fetch(url,options);
    assert.equal(response.status,200);
    await response.body.cancel();
    throw new Error("fixture_ack_discarded");
  }});
  const currentExpiry=async()=> (await f.s("SELECT lease_until FROM platform_coin_commerce_fulfillment_commands").first()).lease_until;
  let retryDb;
  for(let i=0;i<5;i++){
    await assert.rejects(retryDb?f.invoke(retryDb):f.invoke(),/fixture_ack_discarded/);
    retryDb=atDb(f.db,await currentExpiry());
  }
  const justBefore=new Date(Date.parse(await currentExpiry())-1).toISOString();
  assert.equal((await f.invoke(atDb(f.db,justBefore))).status,"not_claimed");
  assert.deepEqual(await listPlan50ReconciliationIsolated({db:f.db}),[]);
  const queued=await Promise.all([f.invoke(retryDb),f.invoke(retryDb)]);
  assert.deepEqual(queued[0],queued[1]);
  assert.equal(queued[0].status,"reconciliation_required");
  assert.equal(queued[0].reason,"fulfillment_attempt_limit");assert.equal(count,5);
  const [entry]=await listPlan50ReconciliationIsolated({db:f.db,limit:1});
  assert.equal(entry.order_ref,queued[0].orderRef);assert.equal(entry.attempts,5);
  assert.deepEqual(await listPlan50ReconciliationIsolated({db:f.db,after:entry.order_ref}),[]);
  assert.equal((await f.s("SELECT count(*) AS n FROM platform_coin_commerce_order_events WHERE event_type='reconciliation_required'").first()).n,1);
  assert.equal((await f.s("SELECT sum(consumed_units) AS n FROM platform_coin_lots").first()).n,20);
  assert.equal((await f.s("SELECT payment_status FROM platform_coin_commerce_orders").first()).payment_status,"captured");
  assert.equal(await f.receipts(),0);
  assert.deepEqual(await f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
  const {inspectPlan50ReconciliationIsolated}=await import("../src/commerce/checkout-plan50-fulfillment.mjs");
  const result=await inspectPlan50ReconciliationIsolated({db:f.db,bwh:f.bwh,orderRef:entry.order_ref});
  assert.equal(result.status,"confirmed_effect");
  assert.equal(await f.receipts(),0);
  assert.equal((await listPlan50ReconciliationIsolated({db:f.db})).length,1);
});

test("50 GB reconciliation transition rolls back partial evidence and reads back a lost commit response",async t=>{
  let sends=0;
  const f=await wireDispatch(t,{deliver(){sends++;throw new Error("database test must not deliver");}});
  const {listPlan50ReconciliationIsolated}=await import("../src/commerce/checkout-plan50-fulfillment.mjs");
  await f.s(`UPDATE platform_coin_commerce_fulfillment_commands SET status='processing',attempt_count=5,
    lease_generation=5,lease_token_hash='fixture',lease_until='2026-01-01T00:00:00.000Z'`).run();
  await f.s(`CREATE TRIGGER fixture_stop_reconciliation BEFORE UPDATE OF status ON platform_coin_commerce_fulfillment_commands
    WHEN new.status='failed' BEGIN SELECT raise(ABORT,'fixture'); END`).run();
  await assert.rejects(f.invoke(),/fulfillment_exhaustion_unconfirmed/);
  assert.equal((await f.s("SELECT status FROM platform_coin_commerce_fulfillment_commands").first()).status,"processing");
  assert.equal((await f.s("SELECT count(*) AS n FROM platform_coin_commerce_order_events WHERE event_type='reconciliation_required'").first()).n,0);
  await f.s("DROP TRIGGER fixture_stop_reconciliation").run();
  let batches=0;
  const db={prepare:f.nextDb.prepare,async batch(stmts){
    const results=await f.nextDb.batch(stmts);
    if(++batches===2)throw new Error("fixture queue ACK discarded");
    return results;
  }};
  assert.equal((await f.invoke(db)).status,"reconciliation_required");
  assert.equal((await listPlan50ReconciliationIsolated({db:f.db})).length,1);
  assert.equal(await f.receipts(),0);assert.equal(sends,0);
  assert.deepEqual(await f.bwh.state(),{entitlement:f.validUntil,runtime:f.validUntil});
});

const evidenceInspect=async f=>{
  const {inspectPlan50ReconciliationIsolated}=await import("../src/commerce/checkout-plan50-fulfillment.mjs");
  return inspectPlan50ReconciliationIsolated({db:f.db,bwh:f.bwh,orderRef:f.orderRef});
};
async function lastFixtureLease(f,attempt){
  await f.s(`UPDATE platform_coin_commerce_fulfillment_commands SET status='processing',attempt_count=?,
    lease_generation=?,lease_token_hash='fixture',lease_until='2026-01-01T00:00:00.000Z'`,attempt,attempt).run();
}
test("50 GB evidence refuses an unqueued order and reads a queued order with no recorded effect",async t=>{
  const f=await wireDispatch(t);
  assert.deepEqual(await evidenceInspect(f),{orderRef:f.orderRef,status:"not_queued"});
  const unsigned=await fetch(f.bwh.evidenceUrl,{method:"POST",headers:{"content-type":"application/json"},body:"{}"});
  assert.equal(unsigned.status,401);await unsigned.body.cancel();
  await lastFixtureLease(f,5);
  assert.equal((await f.invoke()).status,"reconciliation_required");
  assert.equal((await evidenceInspect(f)).status,"no_recorded_effect");
  assert.deepEqual(await f.bwh.state(),{entitlement:f.validUntil,runtime:f.validUntil});
  assert.equal(await f.receipts(),0);
  assert.equal((await f.s("SELECT sum(consumed_units) AS n FROM platform_coin_lots").first()).n,20);
});
test("50 GB evidence reveals committed control effect with runtime still unchanged",async t=>{
  const f=await wireDispatch(t,{failInitialRuntime:true});
  await lastFixtureLease(f,4);
  await assert.rejects(f.invoke(),/fulfillment_wire_rejected_422/);
  assert.equal((await f.invoke(f.nextDb)).status,"reconciliation_required");
  assert.equal((await evidenceInspect(f)).status,"partial_effect");
  assert.deepEqual(await f.bwh.state(),{entitlement:f.expected,runtime:f.validUntil});
  assert.equal(await f.receipts(),0);
});
test("50 GB evidence does not trust a modified response, replayed status, or an unavailable reader",async t=>{
  let call=0,oldBody,oldHeaders;
  const f=await wireDispatch(t,{async readEvidence(url,options){
    const i=++call;
    if(i===4)throw new Error("fixture read outage");
    const r=await fetch(url,options);
    if(i===1){oldBody=await r.text();oldHeaders=r.headers;return new Response(oldBody,{headers:oldHeaders});}
    await r.body.cancel();
    return new Response(i===2?oldBody:oldBody.replace("no_recorded_effect","confirmed_effect"),{headers:oldHeaders});
  }});
  await lastFixtureLease(f,5);
  assert.equal((await f.invoke()).status,"reconciliation_required");
  assert.equal((await evidenceInspect(f)).status,"no_recorded_effect");
  for(let i=0;i<3;i++)assert.equal((await evidenceInspect(f)).status,"unknown");
  assert.equal(await f.receipts(),0);
  assert.deepEqual(await f.bwh.state(),{entitlement:f.validUntil,runtime:f.validUntil});
});

async function confirmedQueue(t,options={}){
  let sends=0;
  const f=await wireDispatch(t,{...options,async deliver(url,input){
    sends++;
    const r=await fetch(url,input);
    assert.equal(r.status,200);
    await r.body.cancel();throw new Error("fixture_ack_lost_for_supplement");
  }});
  await lastFixtureLease(f,4);
  await assert.rejects(f.invoke(),/fixture_ack_lost_for_supplement/);
  assert.equal((await f.invoke(f.nextDb)).status,"reconciliation_required");
  const api=await import("../src/commerce/checkout-plan50-fulfillment.mjs");
  return {...f,api,sends:()=>sends,supplement:(db=f.db,bwh=f.bwh,epoch=3)=>
    api.supplementPlan50ReceiptIsolated({db,bwh,epoch,orderRef:f.orderRef})};
}

test("50 GB supplement records one auditable receipt by concurrent calls and leaves payment untouched",async t=>{
  const f=await confirmedQueue(t);
  const before=await f.state();
  const results=await Promise.all([f.supplement(),f.supplement()]);
  assert.deepEqual(results.map(x=>x.status),["receipt_supplemented","receipt_supplemented"]);
  assert.deepEqual(results.map(x=>x.replayed).sort(),[false,true]);
  assert.equal(await f.receipts(),0);
  assert.equal((await f.s("SELECT count(*) AS n FROM checkout_plan50_receipt_supplements").first()).n,1);
  assert.deepEqual(await f.api.listPlan50ReconciliationIsolated({db:f.db}),[]);
  assert.equal((await f.s("SELECT actor_ref FROM platform_coin_commerce_order_events WHERE event_type='fulfillment_delivered'").first()).actor_ref,"coin_commerce_reconciliation");
  assert.equal((await f.s("SELECT count(*) AS n FROM platform_coin_commerce_order_events WHERE event_type='reconciliation_required'").first()).n,1);
  assert.equal((await f.s("SELECT payment_status FROM platform_coin_commerce_orders").first()).payment_status,"captured");
  assert.deepEqual(await f.state(),{...before,events:before.events+1});
  assert.deepEqual(await f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
  assert.equal(f.sends(),1);
  assert.equal((await f.invoke()).status,"delivered");
  await assert.rejects(f.s("UPDATE checkout_plan50_receipt_supplements SET writer_epoch=9").run(),/supplement_immutable/);
  await assert.rejects(f.s("DELETE FROM checkout_plan50_receipt_supplements").run(),/supplement_immutable/);
  const replay=await f.supplement(f.db,{inspect(){assert.fail("replay must not read BWH");}});
  assert.equal(replay.replayed,true);
});

test("50 GB supplement leaves missing, invalid and partial evidence in queue",async t=>{
  const f=await wireDispatch(t,{failInitialRuntime:true});
  const api=await import("../src/commerce/checkout-plan50-fulfillment.mjs");
  const call=(bwh=f.bwh)=>api.supplementPlan50ReceiptIsolated({db:f.db,bwh,epoch:3,orderRef:f.orderRef});
  assert.equal((await call({inspect(){assert.fail("unqueued request must not read BWH");}})).status,"not_queued");
  await lastFixtureLease(f,4);
  await assert.rejects(f.invoke(),/fulfillment_wire_rejected_422/);
  await f.invoke(f.nextDb);
  assert.equal((await call()).evidence,"partial_effect");
  assert.equal((await call({inspect(){return {status:"confirmed_effect",effectRef:"forged"};}})).evidence,"unknown");
  assert.equal(await f.receipts(),0);
  assert.equal((await api.listPlan50ReconciliationIsolated({db:f.db})).length,1);
});

test("50 GB supplement denies changed D1 projection, then fences authority change after proof",async t=>{
  const f=await confirmedQueue(t);
  await assert.rejects(f.supplement(f.db,{async inspect(input){
    const proof=await f.bwh.inspect(input);
    await f.s("UPDATE checkout_fixture_legacy_mode SET version=version+1").run();
    return proof;
  }}),/receipt_supplement_unconfirmed/);
  assert.equal(await f.receipts(),0);
  const fresh=await confirmedQueue(t);
  await assert.rejects(fresh.supplement(fresh.db,{async inspect(input){
    const proof=await fresh.bwh.inspect(input);
    await fresh.s("UPDATE platform_writer_authority SET phase='RECOVERY',epoch=4").run();
    return proof;
  }}),/writer_epoch_stale/);
  assert.equal(await fresh.receipts(),0);
  assert.equal(fresh.sends(),1);
});

test("50 GB supplement rejects expired proof and rolls back a late event error, then recovers a lost commit reply",async t=>{
  const f=await confirmedQueue(t);
  const stale={prepare(sql){return f.db.prepare(sql.replace("julianday('now')-?","julianday('now','+10 seconds')-?"));},batch:f.db.batch.bind(f.db)};
  await assert.rejects(f.supplement(stale),/receipt_supplement_unconfirmed/);
  await f.s(`CREATE TRIGGER fixture_stop_supplement BEFORE INSERT ON platform_coin_commerce_order_events
    WHEN new.actor_ref='coin_commerce_reconciliation' BEGIN SELECT raise(ABORT,'fixture'); END`).run();
  await assert.rejects(f.supplement(),/receipt_supplement_unconfirmed/);
  assert.equal(await f.receipts(),0);
  assert.equal((await f.api.listPlan50ReconciliationIsolated({db:f.db})).length,1);
  await f.s("DROP TRIGGER fixture_stop_supplement").run();
  const lost={prepare:f.db.prepare.bind(f.db),async batch(stmts){await f.db.batch(stmts);throw new Error("fixture supplement ACK lost");}};
  assert.equal((await f.supplement(lost)).replayed,true);
  assert.equal(await f.receipts(),0);
  assert.equal((await f.s("SELECT count(*) AS n FROM checkout_plan50_receipt_supplements").first()).n,1);
  assert.equal(f.sends(),1);
});

test("50 GB release status distinguishes effective delivery without rewriting failed history",async t=>{
  const f=await confirmedQueue(t);
  const status=()=>f.api.readPlan50FulfillmentStatusIsolated({db:f.db,orderRef:f.orderRef});
  const queued=await status();
  assert.equal(queued.status,"reconciliation_required");
  assert.equal(queued.commandStatus,"failed");
  assert.equal(queued.paymentStatus,"captured");
  await f.supplement();
  const resolved=await status();
  assert.equal(resolved.status,"delivered");assert.equal(resolved.source,"supplement");
  assert.equal(resolved.commandStatus,"failed");assert.equal(resolved.paymentStatus,"captured");
  assert.deepEqual(await f.api.listPlan50ReconciliationIsolated({db:f.db}),[]);
  assert.equal((await f.invoke()).status,"delivered");
});

test("50 GB release migration rejects noncurrent epoch inserts and readers surface broken evidence",async t=>{
  const f=await confirmedQueue(t);
  const {commandRef}=await f.api.readPlan50FulfillmentStatusIsolated({db:f.db,orderRef:f.orderRef});
  const insert=epoch=>f.s(`INSERT INTO checkout_plan50_receipt_supplements
    (receipt_ref,command_ref,order_ref,effect_ref,event_ref,writer_epoch,recorded_at)
    VALUES('test_receipt',?,?,'test_effect','missing_event',?,'2026-01-01T00:00:00.000Z')`,
    commandRef,f.orderRef,epoch).run();
  await assert.rejects(insert(2),/supplement_writer_denied/);
  // Failure injection models corrupted local evidence; there must be no delivery inference or redispatch.
  await insert(3);
  const row=await f.api.readPlan50FulfillmentStatusIsolated({db:f.db,orderRef:f.orderRef});
  assert.equal(row.status,"evidence_conflict");
  assert.equal((await f.api.listPlan50ReconciliationIsolated({db:f.db}))[0].status,"evidence_conflict");
  await assert.rejects(f.invoke(),/fulfillment_reconciliation_required/);
  assert.equal((await f.supplement(f.db,{inspect(){assert.fail("conflict must not query BWH");}})).status,"evidence_conflict");
  assert.equal((await evidenceInspect(f)).status,"evidence_conflict");
  assert.equal(f.sends(),1);
});

test("50 GB HTTPS requires certificate trust and uses encrypted fulfillment and lease calls",
  {skip:process.env.PLAN50_TEST_TLS_CERT?false:"run isolated TLS launcher"},async t=>{
  const f=await wireDispatch(t,{useTls:true});
  assert.match(f.bwh.url,/^https:/);assert.match(f.bwh.permitUrl,/^https:/);
  const {request}=await import("node:https");
  await assert.rejects(new Promise((resolve,reject)=>{
    const req=request(f.bwh.url,{method:"POST",ca:[],timeout:3000},response=>{response.resume();resolve(response.statusCode);});
    req.on("timeout",()=>req.destroy(new Error("TLS test timeout")));
    req.on("error",reject);req.end("{}");
  }),{code:"DEPTH_ZERO_SELF_SIGNED_CERT"});
  assert.equal((await f.invoke()).status,"delivered");
  assert.equal(await f.receipts(),1);
  assert.deepEqual(await f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
});

test("50 GB standalone baseline stays single-scope and supports one complete synthetic renewal",async t=>{
  const {createStandalonePlan50}=await import("./fixtures/plan50-standalone-baseline.mjs");
  const {previewPlan50Isolated}=await import("../src/commerce/checkout-plan50-preview.mjs");
  const {runPlan50LifecycleTick,fixtureLifecycleReceiptCodec,claimPlan50DueIsolated}=await import("../src/commerce/checkout-plan50-lifecycle.mjs");
  const {dispatchPlan50FulfillmentIsolated,readPlan50FulfillmentStatusIsolated}=await import("../src/commerce/checkout-plan50-fulfillment.mjs");
  const {startPlan50Loopback}=await import("./fixtures/plan50-loopback-transport.mjs");
  const dbf=await createStandalonePlan50(t);
  const {s,db}=dbf;
  await dbf.seed();
  await assert.rejects(dbf.seed(),/CONSTRAINT/);
  assert.deepEqual(await s("SELECT authority,phase,epoch FROM platform_writer_authority").first(),
    {authority:"BWH",phase:"BWH_ACTIVE",epoch:1});
  assert.equal((await s("SELECT accepted_epoch FROM platform_writer_gate").first()).accepted_epoch,0);
  assert.deepEqual((await s("SELECT base_coin_units,monthly_traffic_gb,duration_days FROM platform_coin_commerce_offer_versions").all()).results,
    [{base_coin_units:20,monthly_traffic_gb:50,duration_days:30}]);
  assert.equal((await s("SELECT count(*) AS n FROM platform_coin_commerce_quotes").first()).n,0);
  const f=await portal(t,undefined,dbf);
  await assert.rejects(previewPlan50Isolated({request:f.request(),env:f.env,epoch:3}),/writer_authority_not_d1/);
  // Explicit synthetic rehearsal transitions, excluded from baseline/seed.
  await s("UPDATE platform_writer_authority SET phase='FROZEN',epoch=2").run();
  await s("UPDATE platform_writer_authority SET phase='D1_ACTIVE',authority='D1',epoch=3").run();
  const quote=await previewPlan50Isolated({request:f.request(),env:f.env,epoch:3});
  const {orderRef}=await f.confirm({request:f.request(JSON.stringify({quoteRef:quote.quoteRef})),plan50Renewal:true});
  const {cancel_until:at}=await s("SELECT cancel_until FROM platform_coin_commerce_orders").first();
  const {valid_from:validFrom,valid_until:validUntil}=await s("SELECT valid_from,valid_until FROM platform_entitlements").first();
  const due=atDb(db,at);
  assert.deepEqual(await claimPlan50DueIsolated({db:due,epoch:3}),[orderRef]);
  await runPlan50LifecycleTick({db:due,epoch:3,receiptCodec:fixtureLifecycleReceiptCodec(oldRing)});
  const bwh=await startPlan50Loopback(t,{validFrom,validUntil,now:at,receiverEpoch:3},{useTls:!!process.env.PLAN50_TEST_TLS_CERT,durableDb:due});
  assert.equal((await dispatchPlan50FulfillmentIsolated({db:due,epoch:3,orderRef,bwh})).status,"delivered");
  assert.equal((await readPlan50FulfillmentStatusIsolated({db,orderRef})).source,"canonical");
  assert.deepEqual(await s("SELECT available_units,held_units,consumed_units FROM platform_coin_lots").first(),
    {available_units:5,held_units:0,consumed_units:20});
  assert.equal((await s("SELECT count(*) AS n FROM platform_coin_commerce_fulfillment_receipts").first()).n,1);
  const expected=new Date(Date.parse(validUntil)+30*86400_000).toISOString();
  assert.deepEqual(await bwh.state(),{entitlement:expected,runtime:expected});
});

test("50 GB durable permit survives sender interruption and only one stateless receiver consumes it",async t=>{
  let resend;
  const f=await wireDispatch(t,{durable:true,async deliver(url,options){
    resend=()=>fetch(url,options);
    throw new Error("fixture_sender_stopped_before_send");
  }});
  await assert.rejects(f.invoke(),/fixture_sender_stopped_before_send/);
  assert.deepEqual(await f.s("SELECT count(*) AS n,count(consumed_at) AS spent FROM checkout_plan50_permits").first(),{n:1,spent:0});
  // Each HTTP callback invokes a new stateless handler; registration's call
  // stack has already unwound and no in-memory permit entry exists.
  const responses=await Promise.all([resend(),resend()]);
  assert.deepEqual(responses.map(x=>x.status).sort(),[200,409]);
  for(const r of responses)await r.body.cancel();
  assert.deepEqual(await f.s("SELECT count(*) AS n,count(consumed_at) AS spent FROM checkout_plan50_permits").first(),{n:1,spent:1});
  assert.deepEqual(await f.bwh.state(),{entitlement:f.expected,runtime:f.expected});
  assert.equal(await f.receipts(),0);
  const replay=await resend();assert.equal(replay.status,409);await replay.body.cancel();
});

test("50 GB durable permit refuses stale epoch and changed projection before BWH mutation",async t=>{
  const f=await wireDispatch(t,{durable:true,async beforeDecision(f){
    await f.s("UPDATE checkout_fixture_legacy_mode SET version=2").run();
  }});
  await assert.rejects(f.invoke(),/fulfillment_wire_rejected_409/);
  assert.equal((await f.s("SELECT count(consumed_at) AS n FROM checkout_plan50_permits").first()).n,0);
  assert.deepEqual(await f.bwh.state(),{entitlement:f.validUntil,runtime:f.validUntil});
  const f2=await wireDispatch(t,{durable:true,async beforeDecision(f){
    await f.s("UPDATE platform_writer_authority SET phase='RECOVERY',epoch=4").run();
  }});
  await assert.rejects(f2.invoke(),/fulfillment_wire_rejected_409/);
  assert.equal((await f2.s("SELECT count(consumed_at) AS n FROM checkout_plan50_permits").first()).n,0);
  assert.deepEqual(await f2.bwh.state(),{entitlement:f2.validUntil,runtime:f2.validUntil});
});

test("50 GB BWH receiver fences a D1 permit consumed before the receiver drains",async t=>{
  let f;
  f=await wireDispatch(t,{durable:true,receiverEpoch:3,async afterDecision(){
    assert.equal((await f.s("SELECT count(consumed_at) AS n FROM checkout_plan50_permits").first()).n,1);
    assert.deepEqual(await f.bwh.receiver("begin"),{epoch:3,phase:"draining",unresolved:0});
    assert.deepEqual(await f.bwh.receiver("finish"),{epoch:3,phase:"drained",unresolved:0});
  }});
  await assert.rejects(f.invoke(),/fulfillment_wire_rejected_409/);
  assert.equal(await f.receipts(),0);
  assert.deepEqual(await f.bwh.state(),{entitlement:f.validUntil,runtime:f.validUntil});
  assert.deepEqual(await f.bwh.receiver("state"),{epoch:3,phase:"drained",unresolved:0});
  await assert.rejects(f.bwh.receiver("begin",2),/receiver_operation_denied/);
});

test("50 GB BWH partial application blocks drained acknowledgment after reopening SQLite",async t=>{
  const f=await wireDispatch(t,{durable:true,receiverEpoch:3,failInitialRuntime:true});
  await assert.rejects(f.invoke(),/fulfillment_wire_rejected_422/);
  assert.deepEqual(await f.bwh.state(),{entitlement:f.expected,runtime:f.validUntil});
  assert.equal(await f.receipts(),0);
  assert.deepEqual(await f.bwh.receiver("begin"),{epoch:3,phase:"draining",unresolved:1});
  assert.deepEqual(await f.bwh.receiver("finish"),{epoch:3,phase:"draining",unresolved:1});
});

test("50 GB BWH crashed apply leaves durable in-flight marker and blocks drain on restart",async t=>{
  const {mkdtempSync,rmSync}=await import("node:fs");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  const {spawnSync}=await import("node:child_process");
  const {randomUUID}=await import("node:crypto");
  const module=new URL("../../../server/services/platform/rehearsal/plan50-bwh-receiver-fence.mjs",import.meta.url);
  const {openPlan50ReceiverFence}=await import(module);
  const dir=mkdtempSync(join(tmpdir(),"plan50-fence-crash-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,"fence.sqlite");
  openPlan50ReceiverFence({path,initializeEpoch:3}).close();
  const script=`import {openPlan50ReceiverFence as open} from ${JSON.stringify(module.href)};
    const f=open({path:${JSON.stringify(path)}});
    f.run({id:${JSON.stringify(randomUUID())},commandRef:"coincmd_fixture",epoch:3,generation:1,until:Date.now()+5000},
      ()=>process.exit(23));`;
  const exited=spawnSync(process.execPath,["--input-type=module","--eval",script],{encoding:"utf8",timeout:5000});
  assert.equal(exited.status,23,exited.stderr);
  const restarted=openPlan50ReceiverFence({path});
  try{
    assert.deepEqual(restarted.beginDrain(3),{epoch:3,phase:"draining",unresolved:1});
    assert.deepEqual(restarted.finishDrain(3),{epoch:3,phase:"draining",unresolved:1});
    assert.throws(()=>restarted.run({id:randomUUID(),commandRef:"coincmd_fixture",epoch:3,generation:2,until:Date.now()+5000},
      ()=>assert.fail("no apply during drain")),/bwh_receiver_fenced/);
  }finally{restarted.close();}
});

async function handoffFixture(t,settings={}){
  const f=await wireDispatch(t,{durable:true,receiverEpoch:3,useTls:!!process.env.PLAN50_TEST_TLS_CERT,...settings});
  const {coordinatePlan50HandoffIsolated}=await import("../src/commerce/checkout-plan50-handoff.mjs");
  const options={db:f.db,epoch:3,handoffId:crypto.randomUUID(),receiverId:"receiver_fixture",
    receiver:f.bwh,proofKeyHex:f.bwh.proofKeyHex};
  const transition=over=>coordinatePlan50HandoffIsolated({...options,...over});
  const authority=()=>f.s("SELECT authority,phase,epoch FROM platform_writer_authority").first();
  return {...f,options,transition,authority};
}

test("50 GB coordinated handoff durably stops D1 before receiver proof and advances once to recovery",async t=>{
  const f=await handoffFixture(t);
  assert.equal((await f.invoke()).status,"delivered");
  const wrapped={async drain(input){
    assert.equal((await f.s("SELECT count(*) AS n FROM checkout_plan50_handoffs").first()).n,1);
    await assert.rejects(f.s("UPDATE platform_writer_authority SET phase='RECOVERY',epoch=4").run(),/plan50_drain_required/);
    return f.bwh.drain(input);
  }};
  assert.deepEqual(await f.transition({receiver:wrapped}),{status:"recovery",epoch:4,replayed:false});
  assert.deepEqual(await f.authority(),{authority:"D1",phase:"RECOVERY",epoch:4});
  assert.deepEqual(await f.transition({receiver:{drain(){assert.fail("durable retry must not drain again");}}}),
    {status:"recovery",epoch:4,replayed:true});
  assert.equal((await f.s("SELECT count(*) AS n FROM checkout_plan50_drain_receipts").first()).n,1);
});

test("50 GB coordinated handoff blocks unresolved BWH even with the correct signed receiver state",async t=>{
  const f=await handoffFixture(t,{failInitialRuntime:true});
  await assert.rejects(f.invoke(),/fulfillment_wire_rejected_422/);
  assert.deepEqual(await f.transition(),{status:"bwh_drain_pending",epoch:3,unresolved:1});
  assert.equal((await f.authority()).epoch,3);
  assert.equal((await f.s("SELECT count(*) AS n FROM checkout_plan50_drain_receipts").first()).n,0);
});

test("50 GB coordinated handoff rejects proof replay and keeps captured D1 work visible after BWH drains",async t=>{
  let sendOnce;
  const f=await handoffFixture(t,{async deliver(url,options){
    sendOnce=()=>fetch(url,options);throw new Error("fixture_sender_lost_before_send");
  }});
  await assert.rejects(f.invoke(),/fixture_sender_lost_before_send/);
  let proof;
  assert.deepEqual(await f.transition({receiver:{async drain(input){proof=await f.bwh.drain(input);return proof;}}}),
    {status:"d1_reconciliation_pending",epoch:3});
  await assert.rejects(f.transition({receiver:{drain(){return proof;}}}),/plan50_drain_proof_invalid/);
  await assert.rejects(f.transition({handoffId:crypto.randomUUID()}),/plan50_handoff_identity_mismatch/);
  const late=await sendOnce();assert.equal(late.status,409);await late.body.cancel();
  assert.equal((await f.s("SELECT count(consumed_at) AS n FROM checkout_plan50_permits").first()).n,0);
  assert.equal((await f.authority()).phase,"D1_ACTIVE");
  assert.deepEqual(await f.bwh.state(),{entitlement:f.validUntil,runtime:f.validUntil});
});

test("50 GB coordinated handoff leaves no receipt on failed transition and recovers lost commit reply",async t=>{
  const f=await handoffFixture(t);
  assert.equal((await f.invoke()).status,"delivered");
  await f.s(`CREATE TRIGGER fixture_abort_handoff BEFORE UPDATE ON platform_writer_authority
    WHEN new.phase='RECOVERY' BEGIN SELECT raise(ABORT,'fixture_handoff'); END`).run();
  await assert.rejects(f.transition(),/fixture_handoff/);
  assert.equal((await f.s("SELECT count(*) AS n FROM checkout_plan50_drain_receipts").first()).n,0);
  assert.equal((await f.authority()).epoch,3);
  await f.s("DROP TRIGGER fixture_abort_handoff").run();
  const lost={prepare:f.db.prepare.bind(f.db),async batch(stmts){
    await f.db.batch(stmts);throw new Error("fixture_handoff_ACK_lost");
  }};
  assert.deepEqual(await f.transition({db:lost}),{status:"recovery",epoch:4,replayed:true});
  assert.equal((await f.s("SELECT count(*) AS n FROM checkout_plan50_drain_receipts").first()).n,1);
});

test("50 GB remote drain rejects unsigned and modified requests before touching BWH",async t=>{
  const f=await handoffFixture(t,{async fetchDrain(url,init){
    return fetch(url,{...init,body:init.body.replace('"epoch":3','"epoch":4')});
  }});
  const unsigned=await fetch(f.bwh.drainUrl,{method:"POST",headers:{"content-type":"application/json"},body:"{}"});
  assert.equal(unsigned.status,401);await unsigned.body.cancel();
  assert.equal((await f.bwh.receiver("state")).phase,"open");
  assert.equal((await f.invoke()).status,"delivered");
  await assert.rejects(f.transition(),/drain_http_rejected_401/);
  assert.equal((await f.bwh.receiver("state")).phase,"open");
  assert.equal((await f.authority()).phase,"D1_ACTIVE");
  assert.equal((await f.s("SELECT count(*) AS n FROM checkout_plan50_drain_receipts").first()).n,0);
});

test("50 GB remote drain corrupted proof cannot advance D1 even if BWH is drained",async t=>{
  const f=await handoffFixture(t,{async fetchDrain(url,init){
    const r=await fetch(url,init);
    const value=await r.json();
    value.body=value.body.replace('"unresolved":0','"unresolved":1');
    return Response.json(value);
  }});
  assert.equal((await f.invoke()).status,"delivered");
  await assert.rejects(f.transition(),/plan50_drain_proof_invalid/);
  assert.equal((await f.bwh.receiver("state")).phase,"drained");
  assert.equal((await f.authority()).epoch,3);
});

test("50 GB order resource is recorded with checkout, immutable, and cannot be recaptured after version drift",async t=>{
  const f=await lifecycle(t);
  const {orderRef}=await f.confirm();
  const pinned=await f.s("SELECT entitlement_id,projection_version,valid_until FROM checkout_plan50_order_resources WHERE order_ref=?",orderRef).first();
  assert.equal(pinned.entitlement_id,"e1");assert.equal(pinned.projection_version,1);
  assert.equal(pinned.valid_until,(await f.s("SELECT valid_until FROM platform_entitlements").first()).valid_until);
  await assert.rejects(f.s("UPDATE checkout_plan50_order_resources SET projection_version=2").run(),/plan50_order_resource_immutable/);
  const {cancel_until:at}=await f.s("SELECT cancel_until FROM platform_coin_commerce_orders").first();
  const due=atDb(f.db,at);
  await f.api.claimPlan50DueIsolated({db:due,epoch:3});
  await f.s("UPDATE checkout_fixture_legacy_mode SET version=2").run();
  const {capturePlan50ClaimedIsolated}=await import("../src/commerce/checkout-plan50-capture.mjs");
  await assert.rejects(capturePlan50ClaimedIsolated({db:due,epoch:3,orderRef,receiptCodec:f.codec}),/capture_order_resource_drift/);
  assert.equal((await f.s("SELECT sum(consumed_units) AS n FROM platform_coin_lots").first()).n,0);
  assert.equal((await f.s("SELECT count(*) AS n FROM platform_coin_commerce_fulfillment_commands").first()).n,0);
});

test("50 GB captured order cannot be rebound to a replacement entitlement before dispatch",async t=>{
  const f=await handoffFixture(t);
  await f.db.batch([
    f.s("UPDATE platform_entitlements SET status='revoked' WHERE id='e1'"),
    f.s(`INSERT INTO platform_entitlements(id,account_id,plan,status,valid_from,valid_until,created_at,updated_at)
      SELECT 'e2',account_id,plan,'active',valid_from,valid_until,created_at,updated_at
      FROM platform_entitlements WHERE id='e1'`),
    f.s("UPDATE checkout_fixture_legacy_mode SET entitlement_id='e2',version=2"),
  ]);
  assert.equal((await f.invoke()).status,"entitlement_reconciliation_required");
  assert.equal((await f.s("SELECT count(*) AS n FROM checkout_plan50_permits").first()).n,0);
  assert.equal(await f.receipts(),0);
  assert.deepEqual(await f.bwh.state(),{entitlement:f.validUntil,runtime:f.validUntil});
  assert.equal((await f.s("SELECT payment_status FROM platform_coin_commerce_orders").first()).payment_status,"captured");
  assert.deepEqual(await f.transition(),{status:"d1_reconciliation_pending",epoch:3});
});

test("50 GB standalone service uses Worker authorization and preserves fulfillment and drain across restart",
 {skip:process.env.PLAN50_TEST_TLS_CERT?false:"run isolated TLS launcher"},async t=>{
  const {spawn,spawnSync}=await import("node:child_process");
  const {once}=await import("node:events");
  const {mkdtempSync,rmSync}=await import("node:fs");
  const {join}=await import("node:path");
  const {tmpdir}=await import("node:os");
  const {fileURLToPath}=await import("node:url");
  const {randomBytes,randomUUID}=await import("node:crypto");
  const {sign,requestDomain,responseDomain,route,evidenceRoute,evidenceDomain,evidenceReplyDomain}=await import("./fixtures/plan50-wire-contract.mjs");
  const {createPlan50DrainClientIsolated}=await import("../src/commerce/checkout-plan50-drain-client.mjs");
  const {dispatchPlan50FulfillmentIsolated}=await import("../src/commerce/checkout-plan50-fulfillment.mjs");
  const f=await wireDispatch(t,{useTls:true,durable:true});
  const path=fileURLToPath(new URL("../../../server/services/platform/rehearsal/plan50-bwh-service.mjs",import.meta.url));
  const parent=mkdtempSync(join(tmpdir(),"plan50-standalone-test-"));
  const directory=join(parent,"plan50-isolated-fixture");
  t.after(()=>rmSync(parent,{recursive:true,force:true}));
  const {valid_from,valid_until}=await f.s("SELECT valid_from,valid_until FROM platform_entitlements").first();
  const permitOrigin=new URL(f.bwh.permitUrl).origin;
  const env={NODE_EXTRA_CA_CERTS:process.env.NODE_EXTRA_CA_CERTS,PLAN50_TLS_CERT:process.env.PLAN50_TEST_TLS_CERT,
    PLAN50_TLS_KEY:process.env.PLAN50_TEST_TLS_KEY,PLAN50_STATE_DIR:directory,PLAN50_ISOLATION_MODE:"synthetic_only",
    PLAN50_BIND_PORT:"0",PLAN50_PERMIT_ORIGIN:permitOrigin,PLAN50_RECEIVER_ID:"receiver_service",PLAN50_RECEIVER_EPOCH:"3",
    PLAN50_FIXTURE_VALID_FROM:valid_from,PLAN50_FIXTURE_VALID_UNTIL:valid_until,
    PLAN50_PERMIT_HMAC_HEX:f.bwh.testPermitKeyHex};
  for(const name of ["FULFILL_REQUEST","FULFILL_PROOF","EVIDENCE","DRAIN_PROOF","DRAIN_REQUEST"])
    env["PLAN50_"+name+"_HMAC_HEX"]=randomBytes(32).toString("hex");
  const k=x=>Buffer.from(env["PLAN50_"+x+"_HMAC_HEX"],"hex");
  const cli=(action,over={})=>spawnSync(process.execPath,[path,action],{env:{...env,...over},encoding:"utf8",timeout:5000});
  assert.equal(cli("init",{PLAN50_ISOLATION_MODE:"production"}).status,1);
  assert.equal(cli("init").status,0);
  assert.equal(cli("init").status,1); // no destructive reinitialization
  assert.equal(cli("serve",{PLAN50_PERMIT_ORIGIN:"http://127.0.0.1"}).status,1);

  async function start(){
    const proc=spawn(process.execPath,[path,"serve"],{env,stdio:["ignore","pipe","pipe"]});
    const stop=async()=>{if(proc.exitCode===null&&proc.signalCode===null){
      const exited=once(proc,"exit");proc.kill("SIGTERM");const kill=setTimeout(()=>proc.kill("SIGKILL"),3000);
      try{await exited;}finally{clearTimeout(kill);}
    }};
    t.after(stop);
    const data=await new Promise((resolve,reject)=>{
      let out="";
      const timer=setTimeout(()=>reject(new Error("isolated_receiver_start_timeout")),5000);
      proc.stdout.on("data",chunk=>{out+=chunk;if(out.includes("\n")){clearTimeout(timer);resolve(JSON.parse(out.split("\n")[0]));}});
      proc.once("exit",()=>{clearTimeout(timer);reject(new Error("isolated_receiver_exited"));});
    });
    assert.equal(data.status,"isolated_receiver_ready");
    return {origin:"https://127.0.0.1:"+data.port,stop};
  }
  let service=await start();
  assert.equal((await fetch(service.origin+"/healthz")).status,200);
  let requestInput;
  const bwh={async executeDurable(input,fence,register){
    requestInput=input;
    const id=randomUUID(),until=Date.now()+5000,body=JSON.stringify({id,until,input,fence});
    const mac=sign(k("FULFILL_REQUEST"),requestDomain,body);
    await register({id,until,mac});
    const response=await fetch(service.origin+route,{method:"POST",body,
      headers:{"content-type":"application/json","x-plan50-signature":mac}});
    assert.equal(response.status,200);
    const reply=await response.text();
    assert.equal(response.headers.get("x-plan50-receipt"),sign(k("FULFILL_PROOF"),responseDomain(mac),reply));
    return JSON.parse(reply);
  }};
  const result=await dispatchPlan50FulfillmentIsolated({db:f.due,epoch:3,orderRef:f.orderRef,bwh});
  assert.equal(result.status,"delivered");assert.equal(await f.receipts(),1);
  await service.stop();
  service=await start();
  const body=JSON.stringify({id:randomUUID(),until:Date.now()+5000,input:{orderRef:f.orderRef,
    commandRef:requestInput.commandRef,accountId:"acct",entitlementId:"e1"}});
  const mac=sign(k("EVIDENCE"),evidenceDomain,body);
  const evidence=await fetch(service.origin+evidenceRoute,{method:"POST",body,headers:{"content-type":"application/json","x-plan50-signature":mac}});
  const reply=await evidence.text();
  assert.equal(evidence.headers.get("x-plan50-evidence"),sign(k("EVIDENCE"),evidenceReplyDomain(mac),reply));
  assert.equal(JSON.parse(reply).status,"confirmed_effect");

  const {coordinatePlan50HandoffIsolated}=await import("../src/commerce/checkout-plan50-handoff.mjs");
  const handoffId=randomUUID();
  const receiver=()=>createPlan50DrainClientIsolated({origin:service.origin,keyHex:env.PLAN50_DRAIN_REQUEST_HMAC_HEX});
  assert.equal((await coordinatePlan50HandoffIsolated({db:f.db,epoch:3,handoffId,
    receiverId:"receiver_service",receiver:receiver(),proofKeyHex:env.PLAN50_DRAIN_PROOF_HMAC_HEX})).status,"recovery");
  await service.stop();
  service=await start();
  const proof=await receiver().drain({epoch:3,handoffId,receiverId:"receiver_service",challenge:randomUUID()});
  assert.equal(JSON.parse(proof.body).phase,"drained");
  await assert.rejects(receiver().drain({epoch:3,handoffId:randomUUID(),receiverId:"receiver_service",challenge:randomUUID()}),/drain_http_rejected_409/);
  await service.stop();
});
