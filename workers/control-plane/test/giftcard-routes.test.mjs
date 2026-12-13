// Admin giftcard batch 2: Worker routes + capability + write gate
// + fulfillment (coins/subscription) + expiry tick, against a real
// Miniflare D1 with the real migrations. Synthetic data only; the
// production write gate stays closed in every production-mode
// assertion and no remote resource is touched.
import test from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, webcrypto } from "node:crypto";
import { createWorker } from "./helpers.mjs";
import {
  handleCreateGiftcard,
  handlePublishGiftcard,
  handleRevokeGiftcard,
  handleListGiftcards,
  handleListGiftcardNodes,
  handleGetGiftcard,
  handleExportGiftcard,
  handleRedeemGiftcard,
  handlePreviewGiftcard,
  handleGiftcardRequest,
} from "../src/giftcard-routes.mjs";
import { runGiftcardTickIsolated } from "../src/giftcard-fulfillment.mjs";
import { resetCognitoJwksCacheForTests } from "../src/cognito-verifier.mjs";
import { createPortalTotpSecretProtector } from
  "../../../shared/domain/security/portal-totp-verifier.mjs";

globalThis.crypto ??= webcrypto;

const NOW_MS = Date.UTC(2026, 11, 12, 12, 0, 0);
const NOW_S = Math.floor(NOW_MS / 1000);
const DAY_MS = 86_400_000;
const PORTAL_ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_PortalPool";
const ADMIN_ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_AdminPool";

const SUBS = {
  super: "aaaaaaaa-0000-0000-0000-000000000001",
  plain: "aaaaaaaa-0000-0000-0000-000000000002",
  reader: "aaaaaaaa-0000-0000-0000-000000000003",
  supportSuper: "aaaaaaaa-0000-0000-0000-000000000004",
  supportAgentGiftcard: "aaaaaaaa-0000-0000-0000-000000000005",
  userOld: "bbbbbbbb-0000-0000-0000-000000000001",
  userNew: "bbbbbbbb-0000-0000-0000-000000000002",
  userSub: "bbbbbbbb-0000-0000-0000-000000000003",
  userFresh: "bbbbbbbb-0000-0000-0000-000000000004",
  userRate: "bbbbbbbb-0000-0000-0000-000000000005",
};

const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
function makeKeys(kid) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    kid, privateKey,
    jwk: { ...publicKey.export({ format: "jwk" }), kid, kty: "RSA", use: "sig", alg: "RS256" },
  };
}
const portal = makeKeys("portal-key");
const admin = makeKeys("admin-key");
function token(key, claims) {
  const h = b64({ alg: "RS256", kid: key.kid, typ: "JWT" });
  const p = b64(claims);
  const sign = createSign("RSA-SHA256");
  sign.update(`${h}.${p}`);
  return `${h}.${p}.${sign.sign(key.privateKey).toString("base64url")}`;
}
function portalToken(sub, clockS = NOW_S) {
  return token(portal, {
    sub, iss: PORTAL_ISSUER, client_id: "test-portal-client", token_use: "access",
    scope: "openid profile", auth_time: clockS - 60, iat: clockS - 60, exp: clockS + 3600,
    username: sub,
  });
}
function adminToken(sub, clockS = NOW_S, authAgeS = 60) {
  return token(admin, {
    sub, iss: ADMIN_ISSUER, client_id: "test-admin-client", token_use: "access",
    scope: "openid profile", auth_time: clockS - authAgeS, iat: clockS - 60,
    exp: clockS + 3600, username: sub, amr: ["mfa"],
  });
}
function fixtureFetch() {
  return async (url) => {
    const keys = url.startsWith(PORTAL_ISSUER) ? [portal.jwk] : [admin.jwk];
    return new Response(JSON.stringify({ keys }), {
      headers: { "content-type": "application/json" },
    });
  };
}
function opts(nowMs = NOW_MS) {
  return {
    fetcher: fixtureFetch(),
    nowSeconds: Math.floor(nowMs / 1000),
    nowMs,
    now: nowMs,
  };
}
function req(path, { method = "GET", jwt = null, body = undefined, ip = null, headers: extra = {} } = {}) {
  const headers = { "content-type": "application/json", ...extra };
  if (jwt) headers.authorization = `Bearer ${jwt}`;
  if (ip) headers["cf-connecting-ip"] = ip;
  return new Request(`https://worker.test${path}`, {
    method, headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function call(handler, request, env, options = opts(), ref = undefined) {
  const res = await handler(request, env, options, ref);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, json, text, headers: res.headers };
}

let mf;
let db;
let env;

async function seedAccount(id, { createdAt, metadata = {} } = {}) {
  await db.prepare(
    `INSERT INTO platform_accounts (id, owner_ref, status, created_at, updated_at, metadata_json)
     VALUES (?, ?, 'active', ?, ?, ?)`,
  ).bind(id, `owner-${id}`, createdAt, createdAt, JSON.stringify(metadata)).run();
}
async function seedBinding(accountId, issuerRef, subjectRef) {
  await db.prepare(
    `INSERT INTO platform_identity_bindings
       (id, account_id, issuer_ref, subject_ref, status, created_at_ms, updated_at_ms, revoked_at_ms)
     VALUES (?, ?, ?, ?, 'active', ?, ?, NULL)`,
  ).bind(`bind-${accountId}`, accountId, issuerRef, subjectRef, NOW_MS, NOW_MS).run();
}

test.before(async () => {
  resetCognitoJwksCacheForTests();
  const worker = await createWorker({ seed: false });
  mf = worker.mf;
  db = worker.db;
  env = {
    CONTROL_DB: db,
    COGNITO_PORTAL_ISSUER: PORTAL_ISSUER,
    COGNITO_PORTAL_CLIENT_IDS: "test-portal-client",
    COGNITO_ADMIN_ISSUER: ADMIN_ISSUER,
    COGNITO_ADMIN_CLIENT_IDS: "test-admin-client",
    COGNITO_ADMIN_REQUIRE_MFA: "true",
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    THIRD_PARTY_SUBSCRIPTION_SECRET_KEY: Buffer.alloc(32, 7).toString("base64url"),
  };
  // Global authority (money gate) post-takeover shape + marker.
  await db.prepare(
    `INSERT INTO platform_writer_authority_global
       (singleton, authority, phase, epoch, changed_at, receipt_ref)
     VALUES (1, 'BWH', 'FROZEN', 20, '2026-12-10T00:00:00.000Z', 'synth-freeze-20')`,
  ).run();
  await db.prepare(
    `UPDATE platform_writer_authority_global
        SET authority='D1', phase='D1_ACTIVE', epoch=21,
            changed_at='2026-12-10T00:00:01.000Z' WHERE singleton=1`,
  ).run();
  await db.prepare(
    "INSERT OR REPLACE INTO checkout_candidate_marker VALUES (1, 'synthetic_only')",
  ).run();

  const old = new Date(NOW_MS - 30 * DAY_MS).toISOString();
  await seedAccount("acct-gc-super", { createdAt: old, metadata: { giftcard_role: "super_admin" } });
  await seedBinding("acct-gc-super", "cognito-admin", SUBS.super);
  await seedAccount("acct-gc-plain", { createdAt: old });
  await seedBinding("acct-gc-plain", "cognito-admin", SUBS.plain);
  await seedAccount("acct-gc-reader", {
    createdAt: old, metadata: { giftcard_capabilities: ["giftcard.read"] },
  });
  await seedBinding("acct-gc-reader", "cognito-admin", SUBS.reader);
  await seedAccount("acct-gc-support-super", {
    createdAt: old, metadata: { support_role: "super_admin" },
  });
  await seedBinding("acct-gc-support-super", "cognito-admin", SUBS.supportSuper);
  // Production shape 2026-12-13: support_agent (empty scopes, never
  // wallet.write) who also holds the explicit giftcard grant.
  await seedAccount("acct-gc-support-agent-giftcard", {
    createdAt: old,
    metadata: {
      support_role: "support_agent",
      giftcard_role: "super_admin",
      giftcard_capabilities: ["giftcard.write", "giftcard.read"],
    },
  });
  await seedBinding("acct-gc-support-agent-giftcard", "cognito-admin", SUBS.supportAgentGiftcard);

  await seedAccount("acct-gc-user-old", { createdAt: old });
  await seedBinding("acct-gc-user-old", "cognito-portal", SUBS.userOld);
  // Registered after a claim window that opens at NOW+1h (audience).
  await seedAccount("acct-gc-user-new", {
    createdAt: new Date(NOW_MS + 30 * 60_000).toISOString(),
  });
  await seedBinding("acct-gc-user-new", "cognito-portal", SUBS.userNew);
  await seedAccount("acct-gc-user-sub", { createdAt: old });
  await seedBinding("acct-gc-user-sub", "cognito-portal", SUBS.userSub);
  await seedAccount("acct-gc-user-fresh", { createdAt: old });
  await seedBinding("acct-gc-user-fresh", "cognito-portal", SUBS.userFresh);
  await seedAccount("acct-gc-user-rate", { createdAt: old });
  await seedBinding("acct-gc-user-rate", "cognito-portal", SUBS.userRate);

  await db.prepare(
    `INSERT INTO platform_edge_registered_nodes
       (node_ref, provider_ref, region_ref, role_ref, channel_refs_json,
        image_manifest_ref, release_ref, lifecycle, status,
        first_boot_packet_ref, registered_at, updated_at, metadata_json)
     VALUES ('node-gc-1','prov','region','edge','["chan-1"]','img','rel',
             'active','active','pkt',?,?, '{}')`,
  ).bind(old, old).run();
});

test.after(async () => {
  if (mf) await mf.dispose();
});

const SUPER = () => adminToken(SUBS.super);
const coinsBody = (overrides = {}) => ({
  kind: "coins", audience: "all", title: "synthetic coins",
  totalCodes: 3, amountUnits: 10, ...overrides,
});

test("write gate closed in production (unset / non-true) rejects admin write and redeem, zero writes", async () => {
  for (const flag of [undefined, "yes", "TRUE", "1"]) {
    const prodEnv = {
      ...env,
      BUSINESS_WRITE_ISOLATION_MODE: "production",
      BUSINESS_WRITE_PRODUCTION_ENABLED: "true",
      MONEY_PAYMENT_PROVIDER: "xsd",
      GIFT_CARD_WRITE_PRODUCTION_ENABLED: flag,
    };
    const created = await call(handleCreateGiftcard,
      req("/v1/admin/giftcards", { method: "POST", jwt: SUPER(), body: coinsBody() }), prodEnv);
    assert.equal(created.status, 503, JSON.stringify(created.json));
    const redeemed = await call(handleRedeemGiftcard,
      req("/v1/me/giftcard/redeem", {
        method: "POST", jwt: portalToken(SUBS.userOld),
        body: { code: "A".repeat(32) },
      }), prodEnv);
    assert.equal(redeemed.status, 503);
  }
  const row = await db.prepare("SELECT COUNT(*) AS n FROM platform_giftcards").first();
  assert.equal(row.n, 0);
  const redemptions = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_giftcard_redemptions").first();
  assert.equal(redemptions.n, 0);
});

test("nodes list: giftcard.read lists registered issuance nodes; plain admin forbidden", async () => {
  const reader = await call(handleListGiftcardNodes,
    req("/v1/admin/giftcards/nodes", { jwt: adminToken(SUBS.reader) }), env);
  assert.equal(reader.status, 200, JSON.stringify(reader.json));
  const node = reader.json.items.find((item) => item.id === "node-gc-1");
  assert.ok(node, JSON.stringify(reader.json));
  assert.equal(node.status, "active");
  assert.equal(node.autoIssuance, false);
  const plain = await call(handleListGiftcardNodes,
    req("/v1/admin/giftcards/nodes", { jwt: adminToken(SUBS.plain) }), env);
  assert.equal(plain.status, 403);
  const viaDispatcher = await call(handleGiftcardRequest,
    req("/v1/admin/giftcards/nodes", { jwt: adminToken(SUBS.reader) }), env);
  assert.equal(viaDispatcher.status, 200);
});

test("capability: plain admin and support super_admin hold nothing; reader reads only; stale MFA rejected", async () => {
  const plainCreate = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", { method: "POST", jwt: adminToken(SUBS.plain), body: coinsBody() }), env);
  assert.equal(plainCreate.status, 403);
  assert.equal(plainCreate.json.error.code, "giftcard_forbidden");
  const plainList = await call(handleListGiftcards,
    req("/v1/admin/giftcards", { jwt: adminToken(SUBS.plain) }), env);
  assert.equal(plainList.status, 403);
  // support_role super_admin does not couple into giftcard.
  const supportCreate = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", { method: "POST", jwt: adminToken(SUBS.supportSuper), body: coinsBody() }), env);
  assert.equal(supportCreate.status, 403);
  const readerList = await call(handleListGiftcards,
    req("/v1/admin/giftcards", { jwt: adminToken(SUBS.reader) }), env);
  assert.equal(readerList.status, 200);
  const readerCreate = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", { method: "POST", jwt: adminToken(SUBS.reader), body: coinsBody() }), env);
  assert.equal(readerCreate.status, 403);
  // Fresh MFA: auth_time 16 minutes ago is outside the 15-minute window.
  const stale = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", {
      method: "POST", jwt: adminToken(SUBS.super, NOW_S, 16 * 60), body: coinsBody(),
    }), env);
  assert.equal(stale.status, 403);
  assert.equal(stale.json.error.code, "admin_fresh_mfa_required");
});

test("support_agent + giftcard grant: fresh MFA writes/reads/exports without wallet.write; stale refused", async () => {
  const agent = () => adminToken(SUBS.supportAgentGiftcard);
  const created = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", { method: "POST", jwt: agent(), body: coinsBody({ totalCodes: 1 }) }), env);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const ref = created.json.giftcard.giftcardRef;
  const list = await call(handleListGiftcards,
    req("/v1/admin/giftcards", { jwt: agent() }), env);
  assert.equal(list.status, 200);
  const exported = await call(handleExportGiftcard,
    req(`/v1/admin/giftcards/${ref}/export.csv`, { jwt: agent() }), env, opts(), ref);
  assert.equal(exported.status, 200);
  // Stale MFA (16 min) refuses write and export alike.
  const staleJwt = adminToken(SUBS.supportAgentGiftcard, NOW_S, 16 * 60);
  const staleCreate = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", { method: "POST", jwt: staleJwt, body: coinsBody() }), env);
  assert.equal(staleCreate.status, 403);
  assert.equal(staleCreate.json.error.code, "admin_fresh_mfa_required");
  const staleExport = await call(handleExportGiftcard,
    req(`/v1/admin/giftcards/${ref}/export.csv`, { jwt: staleJwt }), env, opts(), ref);
  assert.equal(staleExport.status, 403);
  // Cleanup shape: revoke the synthetic draft batch.
  const revoked = await call(handleRevokeGiftcard,
    req(`/v1/admin/giftcards/${ref}/revoke`, {
      method: "POST", jwt: agent(), body: { reason: "synthetic auth test" },
    }), env, opts(), ref);
  assert.equal(revoked.status, 200);
});

test("coins flow: plaintext once, publish, redeem credited, replay idempotent, generic failures", async () => {
  const created = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", { method: "POST", jwt: SUPER(), body: coinsBody() }), env);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const { giftcard, codes, codesCsv } = created.json;
  assert.equal(giftcard.status, "draft");
  assert.equal(codes.length, 3);
  for (const code of codes) assert.match(code, /^[A-Za-z0-9_-]{32}$/);
  assert.ok(codesCsv.startsWith("code\r\n"));
  for (const code of codes) assert.ok(codesCsv.includes(code));
  // Plaintext never lands in D1 (codes, events, batch rows).
  for (const table of ["platform_giftcard_codes", "platform_giftcard_events", "platform_giftcards"]) {
    const { results } = await db.prepare(`SELECT * FROM ${table}`).all();
    const dump = JSON.stringify(results);
    for (const code of codes) assert.ok(!dump.includes(code), `${table} leaked plaintext`);
  }
  const ref = giftcard.giftcardRef;
  // Draft batch cannot be redeemed yet (generic failure).
  const draftRedeem = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userOld), body: { code: codes[0] },
    }), env);
  assert.equal(draftRedeem.status, 400);
  assert.equal(draftRedeem.json.error.code, "giftcard_code_invalid");

  const published = await call(handlePublishGiftcard,
    req(`/v1/admin/giftcards/${ref}/publish`, { method: "POST", jwt: SUPER(), body: {} }),
    env, opts(), ref);
  assert.equal(published.status, 200, JSON.stringify(published.json));
  assert.equal(published.json.giftcard.status, "active");
  assert.ok(!JSON.stringify(published.json).includes(codes[0]));

  const redeemed = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userOld), body: { code: codes[0] },
    }), env);
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed.json));
  assert.equal(redeemed.json.redemption.status, "credited");
  assert.equal(redeemed.json.redemption.amountUnits, 10);
  const lot = await db.prepare(
    "SELECT * FROM platform_coin_lots WHERE source_type='giftcard_coins_grant'",
  ).first();
  assert.equal(lot.coin_type, "bonus_coins");
  assert.equal(lot.available_units, 10);
  assert.equal(lot.expires_at, new Date(NOW_MS + 7 * DAY_MS).toISOString());

  // Replay of one's own code: same redemption, no second lot.
  const replay = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userOld), body: { code: codes[0] },
    }), env);
  assert.equal(replay.status, 200);
  assert.equal(replay.json.redemption.redemptionRef, redeemed.json.redemption.redemptionRef);
  assert.equal(replay.json.redemption.replayed, true);
  const lots = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_coin_lots WHERE source_type='giftcard_coins_grant'",
  ).first();
  assert.equal(lots.n, 1);

  // Second code, same account+batch: generic failure, no intent.
  const second = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userOld), body: { code: codes[1] },
    }), env);
  assert.equal(second.status, 400);
  assert.equal(second.json.error.code, "giftcard_code_invalid");
  // Claimed code presented by another account: same generic failure.
  const other = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userFresh), body: { code: codes[0] },
    }), env);
  assert.equal(other.status, 400);
  assert.equal(other.json.error.code, "giftcard_code_invalid");
  // Unknown code: indistinguishable.
  const unknown = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userFresh), body: { code: "Z".repeat(32) },
    }), env);
  assert.equal(unknown.status, 400);
  assert.deepEqual(unknown.json, other.json);

  // Detail: per-lot usage (C5), masked account, no plaintext.
  const detail = await call(handleGetGiftcard,
    req(`/v1/admin/giftcards/${ref}`, { jwt: adminToken(SUBS.reader) }), env, opts(), ref);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.giftcard.counts.claimedCodes, 1);
  assert.equal(detail.json.redemptions.length, 1);
  assert.equal(detail.json.redemptions[0].usage.consumedUnits, 0);
  assert.equal(detail.json.redemptions[0].usage.availableUnits, 10);
  assert.ok(!detail.text.includes(codes[0]));
  assert.ok(!detail.text.includes("acct-gc-user-old"));

  // Export: fresh MFA + audited; gate closed -> 503.
  const exported = await call(handleExportGiftcard,
    req(`/v1/admin/giftcards/${ref}/export.csv`, { jwt: SUPER() }), env, opts(), ref);
  assert.equal(exported.status, 200);
  assert.ok(exported.text.startsWith("redemption_ref,account_ref,status"));
  const audit = await db.prepare(
    `SELECT COUNT(*) AS n FROM platform_giftcard_events
      WHERE giftcard_ref=? AND event_type='exported'`,
  ).bind(ref).first();
  assert.equal(audit.n, 1);
  const exportedClosed = await call(handleExportGiftcard,
    req(`/v1/admin/giftcards/${ref}/export.csv`, { jwt: SUPER() }),
    { ...env, BUSINESS_WRITE_ISOLATION_MODE: "production" }, opts(), ref);
  assert.equal(exportedClosed.status, 503);

  // Revoke kills unclaimed codes; claimed lot untouched.
  const revoked = await call(handleRevokeGiftcard,
    req(`/v1/admin/giftcards/${ref}/revoke`, {
      method: "POST", jwt: SUPER(), body: { reason: "synthetic revoke" },
    }), env, opts(), ref);
  assert.equal(revoked.status, 200);
  assert.equal(revoked.json.giftcard.status, "revoked");
  const afterRevoke = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userFresh), body: { code: codes[2] },
    }), env);
  assert.equal(afterRevoke.status, 400);
});

test("audience C3: registered = created before claim_start_at, unregistered = at/after", async () => {
  const claimStartAt = new Date(NOW_MS + 15 * 60_000).toISOString();
  const make = async (audience) => {
    const created = await call(handleCreateGiftcard,
      req("/v1/admin/giftcards", {
        method: "POST", jwt: SUPER(),
        body: coinsBody({ audience, totalCodes: 2, claimStartAt }),
      }), env);
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const ref = created.json.giftcard.giftcardRef;
    const published = await call(handlePublishGiftcard,
      req(`/v1/admin/giftcards/${ref}/publish`, { method: "POST", jwt: SUPER(), body: {} }),
      env, opts(), ref);
    assert.equal(published.status, 200);
    return created.json.codes;
  };
  const redeemAt = opts(NOW_MS + 2 * 3600_000);
  const unregCodes = await make("unregistered");
  const oldOnUnreg = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userOld, NOW_S + 7200),
      body: { code: unregCodes[0] },
    }), env, redeemAt);
  assert.equal(oldOnUnreg.status, 400);
  const newOnUnreg = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userNew, NOW_S + 7200),
      body: { code: unregCodes[0] },
    }), env, redeemAt);
  assert.equal(newOnUnreg.status, 200, JSON.stringify(newOnUnreg.json));

  const regCodes = await make("registered");
  const newOnReg = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userNew, NOW_S + 7200),
      body: { code: regCodes[0] },
    }), env, redeemAt);
  assert.equal(newOnReg.status, 400);
  const oldOnReg = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userOld, NOW_S + 7200),
      body: { code: regCodes[0] },
    }), env, redeemAt);
  assert.equal(oldOnReg.status, 200, JSON.stringify(oldOnReg.json));
});

test("subscription: queued behind existing entitlement, explicit node, vehicle reuse; fresh account gets vehicle", async () => {
  const existingUntil = new Date(NOW_MS + 100 * DAY_MS).toISOString();
  await db.prepare(
    `INSERT INTO platform_entitlements
       (id, account_id, plan, status, valid_from, valid_until,
        max_artifacts, max_devices, traffic_limit_bytes, created_at, updated_at)
     VALUES ('ent-existing-1','acct-gc-user-sub',
             'offerv_plan_365d_200gb_monthly_v1','active',?,?,1,1,?,?,?)`,
  ).bind(new Date(NOW_MS - DAY_MS).toISOString(), existingUntil,
    200 * 1024 ** 3, new Date(NOW_MS).toISOString(), new Date(NOW_MS).toISOString()).run();
  await db.prepare(
    `INSERT INTO subscription_tenants
       (id, display_name, status, expires_at, note, node_id, credential_mode,
        token_hash, token_prefix, last_used_at, created_at, updated_at)
     VALUES ('tenant-existing-1','acct-gc-user-sub','active',?,'','node-gc-1',
             'shared-node','hash-existing','hash-existi',NULL,?,?)`,
  ).bind(existingUntil, new Date(NOW_MS).toISOString(), new Date(NOW_MS).toISOString()).run();
  await db.prepare(
    `INSERT INTO platform_portal_access_requests
       (id, portal_user_ref, plan, client_target, duration_days, quantity,
        status, next_action, note_provided, prior_trial_state, submitted_at,
        updated_at, reviewed_at, reviewed_by_ref, safe_reason_code, expires_at,
        valid_until, entitlement_ref, access_grant_ref, tenant_id, artifact_id,
        subscription_url, event_json)
     VALUES ('portal-existing-1','acct-gc-user-sub','yearly','clash',365,1,
             'issued','subscription_active',0,'none',?,?,?,?,?,?,?,
             'ent-existing-1','grant-1','tenant-existing-1',NULL,NULL,'{}')`,
  ).bind(new Date(NOW_MS).toISOString(), new Date(NOW_MS).toISOString(),
    new Date(NOW_MS).toISOString(), "admin", "seed", existingUntil, existingUntil).run();

  const created = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", {
      method: "POST", jwt: SUPER(),
      body: {
        kind: "subscription", title: "synthetic sub", totalCodes: 2,
        plan: "offerv_plan_30d_50gb_monthly_v1", nodeId: "node-gc-1",
      },
    }), env);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.giftcard.nodeId, "node-gc-1");
  assert.equal(created.json.giftcard.audience, "registered");
  const ref = created.json.giftcard.giftcardRef;
  await call(handlePublishGiftcard,
    req(`/v1/admin/giftcards/${ref}/publish`, { method: "POST", jwt: SUPER(), body: {} }),
    env, opts(), ref);

  const redeemed = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userSub),
      body: { code: created.json.codes[0] },
    }), env);
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed.json));
  const usage = redeemed.json.redemption.usage;
  // C1: month card queues behind the annual card.
  assert.equal(usage.validFrom, existingUntil);
  assert.equal(usage.validUntil,
    new Date(Date.parse(existingUntil) + 30 * DAY_MS).toISOString());
  assert.equal(usage.plan, "offerv_plan_30d_50gb_monthly_v1");
  assert.equal(usage.trafficLimitBytes, 50 * 1024 ** 3);
  const issuance = await db.prepare(
    `SELECT * FROM platform_issuance_requests
      WHERE purpose='giftcard_subscription_grant' AND account_id='acct-gc-user-sub'`,
  ).first();
  assert.equal(issuance.node_id, "node-gc-1");
  assert.equal(issuance.approval_ref, redeemed.json.redemption.redemptionRef);
  assert.equal(issuance.entitlement_id, usage.entitlementRef);
  // Vehicle reused and extended, no second portal request.
  const tenant = await db.prepare(
    "SELECT expires_at FROM subscription_tenants WHERE id='tenant-existing-1'",
  ).first();
  assert.equal(tenant.expires_at, usage.validUntil);
  const portalCount = await db.prepare(
    `SELECT COUNT(*) AS n FROM platform_portal_access_requests
      WHERE portal_user_ref='acct-gc-user-sub'`,
  ).first();
  assert.equal(portalCount.n, 1);
  // Reused vehicle that lacked edge material is repaired in place.
  const repaired = await db.prepare(
    `SELECT COUNT(*) AS n FROM platform_portal_edge_credentials c
       JOIN subscription_credential_materials m
         ON m.credential_ref = c.edge_credential_ref
      WHERE c.request_id='portal-existing-1' AND c.edge_channel_ref='chan-1'`,
  ).first();
  assert.equal(repaired.n, 1);
  // Queued entitlement must not become the tenant's latest link yet.
  const queuedLink = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_issued_subscription_links WHERE request_id=?",
  ).bind(issuance.id).first();
  assert.equal(queuedLink.n, 0);

  // Fresh account: starts at claim time, vehicle created for mint.
  const fresh = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userFresh),
      body: { code: created.json.codes[1] },
    }), env);
  assert.equal(fresh.status, 200, JSON.stringify(fresh.json));
  assert.equal(fresh.json.redemption.usage.validFrom, new Date(NOW_MS).toISOString());
  const freshPortal = await db.prepare(
    `SELECT * FROM platform_portal_access_requests
      WHERE portal_user_ref='acct-gc-user-fresh'`,
  ).first();
  assert.equal(freshPortal.status, "issued");
  assert.equal(freshPortal.plan, "monthly");
  assert.equal(freshPortal.entitlement_ref, fresh.json.redemption.usage.entitlementRef);
  const freshTenant = await db.prepare(
    "SELECT * FROM subscription_tenants WHERE id=?",
  ).bind(freshPortal.tenant_id).first();
  assert.equal(freshTenant.node_id, "node-gc-1");
  assert.equal(freshTenant.expires_at, fresh.json.redemption.usage.validUntil);
});


test("queued link activates at valid_from via tick; node mismatch builds its own vehicle", async () => {
  const gate = { mode: "synthetic", epoch: 21 };
  const existingUntil = new Date(NOW_MS + 100 * DAY_MS).toISOString();
  const summary = await runGiftcardTickIsolated({
    db, gate, nowMs: Date.parse(existingUntil) + 1000,
  });
  assert.ok(summary.linksActivated >= 1, JSON.stringify(summary));
  const link = await db.prepare(
    `SELECT l.* FROM platform_issued_subscription_links l
       JOIN platform_issuance_requests r ON r.id = l.request_id
      WHERE r.purpose='giftcard_subscription_grant'
        AND r.account_id='acct-gc-user-sub'`,
  ).first();
  assert.equal(link.status, "active");
  assert.equal(link.tenant_ref, "tenant-existing-1");

  // Batch pinned to node-gc-2 must not reuse the node-gc-1 tenant.
  await db.prepare(
    `INSERT INTO platform_edge_registered_nodes
       (node_ref, provider_ref, region_ref, role_ref, channel_refs_json,
        image_manifest_ref, release_ref, lifecycle, status,
        first_boot_packet_ref, registered_at, updated_at, metadata_json)
     VALUES ('node-gc-2','prov','region','edge','["chan-1"]','img','rel',
             'active','active','pkt',?,?, '{}')`,
  ).bind(new Date(NOW_MS).toISOString(), new Date(NOW_MS).toISOString()).run();
  const created = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", {
      method: "POST", jwt: SUPER(),
      body: {
        kind: "subscription", title: "node two", totalCodes: 1,
        plan: "offerv_plan_30d_50gb_monthly_v1", nodeId: "node-gc-2",
      },
    }), env);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const ref = created.json.giftcard.giftcardRef;
  await call(handlePublishGiftcard,
    req(`/v1/admin/giftcards/${ref}/publish`, { method: "POST", jwt: SUPER(), body: {} }),
    env, opts(), ref);
  const redeemed = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userSub),
      body: { code: created.json.codes[0] },
    }), env);
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed.json));
  const portal = await db.prepare(
    `SELECT * FROM platform_portal_access_requests
      WHERE portal_user_ref='acct-gc-user-sub'
        AND entitlement_ref=?`,
  ).bind(redeemed.json.redemption.usage.entitlementRef).first();
  assert.ok(portal, "node-mismatched vehicle must be newly built");
  const tenant = await db.prepare(
    "SELECT node_id FROM subscription_tenants WHERE id=?",
  ).bind(portal.tenant_id).first();
  assert.equal(tenant.node_id, "node-gc-2");
});

test("hard caps and node validation reject at create", async () => {
  const tooManyCoins = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", {
      method: "POST", jwt: SUPER(),
      body: coinsBody({ totalCodes: 100, amountUnits: 101 }),
    }), env);
  assert.equal(tooManyCoins.status, 400);
  const tooManyAnnual = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", {
      method: "POST", jwt: SUPER(),
      body: {
        kind: "subscription", title: "x", totalCodes: 26,
        plan: "offerv_plan_365d_200gb_monthly_v1", nodeId: "node-gc-1",
      },
    }), env);
  assert.equal(tooManyAnnual.status, 400);
  const badNode = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", {
      method: "POST", jwt: SUPER(),
      body: {
        kind: "subscription", title: "x", totalCodes: 1,
        plan: "offerv_plan_30d_50gb_monthly_v1", nodeId: "node-missing",
      },
    }), env);
  assert.equal(badNode.status, 400);
  assert.equal(badNode.json.error.code, "giftcard_node_unavailable");
});

test("redeem rate limit: per-account fixed window", async () => {
  let last;
  for (let i = 0; i < 11; i += 1) {
    last = await call(handleRedeemGiftcard,
      req("/v1/me/giftcard/redeem", {
        method: "POST", jwt: portalToken(SUBS.userRate),
        body: { code: "Q".repeat(32) },
      }), env);
    if (i < 10) assert.equal(last.status, 400);
  }
  assert.equal(last.status, 429);
  assert.equal(last.json.error.code, "rate_limited");
});

test("expiry tick: bonus lot available -> expired with ledger; due intent swept", async () => {
  const gate = { mode: "synthetic", epoch: 21 };
  const before = await db.prepare(
    `SELECT COALESCE(SUM(available_units),0) AS available
       FROM platform_coin_lots WHERE source_type='giftcard_coins_grant'`,
  ).first();
  // An earlier tick at +100d may already have expired these lots;
  // either way this tick leaves none available past expiry.
  const summary = await runGiftcardTickIsolated({
    db, gate, nowMs: NOW_MS + 8 * DAY_MS,
  });
  assert.ok(summary.expiredLots >= 0, JSON.stringify(summary));
  const after = await db.prepare(
    `SELECT COALESCE(SUM(available_units),0) AS available,
            COALESCE(SUM(expired_units),0) AS expired
       FROM platform_coin_lots WHERE source_type='giftcard_coins_grant'
         AND expires_at<=?`,
  ).bind(new Date(NOW_MS + 8 * DAY_MS).toISOString()).first();
  assert.equal(after.available, 0);
  assert.ok(after.expired > 0);
  const ledger = await db.prepare(
    `SELECT COUNT(*) AS n FROM platform_coin_ledger_entries
      WHERE operation='available_to_expired' AND source_type='giftcard_coins_grant'`,
  ).first();
  assert.ok(ledger.n >= 1);
  // Second tick is a no-op for lots (exactly-once expiry).
  const again = await runGiftcardTickIsolated({
    db, gate, nowMs: NOW_MS + 8 * DAY_MS,
  });
  assert.equal(again.expiredLots, 0);
});

test("dispatch mounting: unknown giftcard subpath 404s through the router", async () => {
  const res = await handleGiftcardRequest(
    req("/v1/admin/giftcards/gft_nope/unknown", { jwt: SUPER() }), env, opts());
  assert.equal(res.status, 404);
});

test("subscription audience unified: explicit unregistered/all, invalid rejects, C3 redeem", async () => {
  const claimStartAt = new Date(NOW_MS + 15 * 60_000).toISOString();
  const subBody = (overrides = {}) => ({
    kind: "subscription", title: "synthetic sub audience", totalCodes: 2,
    plan: "offerv_plan_30d_50gb_monthly_v1", nodeId: "node-gc-1",
    claimStartAt, ...overrides,
  });
  for (const audience of ["unregistered", "all"]) {
    const created = await call(handleCreateGiftcard,
      req("/v1/admin/giftcards", {
        method: "POST", jwt: SUPER(), body: subBody({ audience, totalCodes: 1 }),
      }), env);
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.giftcard.audience, audience);
  }
  for (const body of [
    subBody({ audience: "vip" }),
    coinsBody({ audience: "vip" }),
  ]) {
    const rejected = await call(handleCreateGiftcard,
      req("/v1/admin/giftcards", { method: "POST", jwt: SUPER(), body }), env);
    assert.equal(rejected.status, 400, JSON.stringify(rejected.json));
  }
  // Unregistered subscription: old account generic-fails, new claims.
  const created = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", {
      method: "POST", jwt: SUPER(), body: subBody({ audience: "unregistered" }),
    }), env);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const ref = created.json.giftcard.giftcardRef;
  const published = await call(handlePublishGiftcard,
    req(`/v1/admin/giftcards/${ref}/publish`, { method: "POST", jwt: SUPER(), body: {} }),
    env, opts(), ref);
  assert.equal(published.status, 200);
  const redeemAt = opts(NOW_MS + 2 * 3600_000);
  const oldTry = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userOld, NOW_S + 7200),
      body: { code: created.json.codes[0] },
    }), env, redeemAt);
  assert.equal(oldTry.status, 400);
  assert.equal(oldTry.json.error.code, "giftcard_code_invalid");
  const newTry = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userNew, NOW_S + 7200),
      body: { code: created.json.codes[0] },
    }), env, redeemAt);
  assert.equal(newTry.status, 200, JSON.stringify(newTry.json));
  assert.equal(newTry.json.redemption.kind, "subscription");
});

test("preview: unauthenticated face value, generic failures, gate closed, IP limit", async () => {
  const created = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", {
      method: "POST", jwt: SUPER(),
      body: coinsBody({ audience: "unregistered", totalCodes: 2, amountUnits: 25 }),
    }), env);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const ref = created.json.giftcard.giftcardRef;
  const [code, sibling] = created.json.codes;
  const preview = (body, ip, options = opts(), previewEnv = env) =>
    call(handlePreviewGiftcard,
      req("/v1/giftcard/preview", { method: "POST", body, ip }),
      previewEnv, options);

  // Draft batch: generic failure, no face leaked.
  let res = await preview({ code }, "203.0.113.1");
  assert.equal(res.status, 400);
  assert.deepEqual(res.json, {
    error: { code: "giftcard_code_invalid", message: "code is invalid or expired" },
  });

  await call(handlePublishGiftcard,
    req(`/v1/admin/giftcards/${ref}/publish`, { method: "POST", jwt: SUPER(), body: {} }),
    env, opts(), ref);

  // No JWT at all: face only, no refs/node/totals/remaining.
  res = await preview({ code }, "203.0.113.2");
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(Object.keys(res.json.preview).sort(), [
    "amountUnits", "audience", "claimEndAt", "expiryDays", "kind",
    "packagingId", "snapshot", "themeId", "themeVersion", "title",
  ]);
  assert.equal(res.json.preview.kind, "coins");
  assert.equal(res.json.preview.audience, "unregistered");
  assert.equal(res.json.preview.amountUnits, 25);
  assert.equal(res.json.preview.expiryDays, 7);

  // Subscription face.
  const sub = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", {
      method: "POST", jwt: SUPER(),
      body: {
        kind: "subscription", audience: "all", title: "synthetic sub preview",
        totalCodes: 1, plan: "offerv_plan_30d_100gb_monthly_v1", nodeId: "node-gc-1",
      },
    }), env);
  assert.equal(sub.status, 201, JSON.stringify(sub.json));
  await call(handlePublishGiftcard,
    req(`/v1/admin/giftcards/${sub.json.giftcard.giftcardRef}/publish`,
      { method: "POST", jwt: SUPER(), body: {} }),
    env, opts(), sub.json.giftcard.giftcardRef);
  res = await preview({ code: sub.json.codes[0] }, "203.0.113.3");
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(Object.keys(res.json.preview).sort(), [
    "audience", "claimEndAt", "durationDays", "kind",
    "monthlyTrafficGb", "packagingId", "plan", "snapshot",
    "themeId", "themeVersion", "title",
  ]);
  assert.equal(res.json.preview.monthlyTrafficGb, 100);
  assert.equal(res.json.preview.durationDays, 30);

  // Unknown / malformed / extra-field: identical generic body.
  for (const [index, body] of [
    { code: "Z".repeat(32) },
    { code: "short" },
    { code, channel: "web" },
    {},
  ].entries()) {
    res = await preview(body, `203.0.113.${10 + index}`);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.json.error.code, "giftcard_code_invalid");
  }

  // Claimed code stops previewing; sibling still does.
  const redeemed = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userNew),
      body: { code },
    }), env);
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed.json));
  res = await preview({ code }, "203.0.113.20");
  assert.equal(res.status, 400);
  res = await preview({ code: sibling }, "203.0.113.21");
  assert.equal(res.status, 200);

  // Gate closed in production: 503 before any lookup.
  const prodEnv = {
    ...env,
    BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true",
    MONEY_PAYMENT_PROVIDER: "xsd",
    GIFT_CARD_WRITE_PRODUCTION_ENABLED: undefined,
  };
  res = await preview({ code: sibling }, "203.0.113.22", opts(), prodEnv);
  assert.equal(res.status, 503);

  // Per-IP fixed window: 10 allowed, 11th is 429 with retry-after.
  // Malformed attempts count too (limiter runs before validation).
  for (let i = 0; i < 10; i += 1) {
    res = await preview({ code: "short" }, "203.0.113.99");
    assert.equal(res.status, 400, `attempt ${i + 1}`);
  }
  res = await preview({ code: sibling }, "203.0.113.99");
  assert.equal(res.status, 429);
  assert.equal(res.json.error.code, "rate_limited");
  assert.equal(res.headers.get("retry-after"), "60");
  // A different IP is unaffected; forwarded client IP keys the same.
  res = await preview({ code: sibling }, "203.0.113.100");
  assert.equal(res.status, 200);
  const forwarded = await call(handlePreviewGiftcard, new Request(
    "https://worker.test/v1/giftcard/preview", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-flylink-client-ip": "203.0.113.99",
      },
      body: JSON.stringify({ code: sibling }),
    }), env);
  assert.equal(forwarded.status, 429);

  // Dispatch mounting + method guard.
  const dispatched = await call(handleGiftcardRequest,
    req("/v1/giftcard/preview", {
      method: "POST", body: { code: sibling }, ip: "203.0.113.101",
    }), env);
  assert.equal(dispatched.status, 200);
  const wrongMethod = await call(handlePreviewGiftcard,
    req("/v1/giftcard/preview", { method: "GET" }), env);
  assert.equal(wrongMethod.status, 405);
});

test("new-user subscription redeem provisions per-order edge material; replay converges", async () => {
  const old = new Date(NOW_MS - 30 * DAY_MS).toISOString();
  await seedAccount("acct-gc-edge-new", { createdAt: old });
  await seedBinding("acct-gc-edge-new", "cognito-portal",
    "bbbbbbbb-0000-0000-0000-000000000101");
  await seedAccount("acct-gc-edge-nokey", { createdAt: old });
  await seedBinding("acct-gc-edge-nokey", "cognito-portal",
    "bbbbbbbb-0000-0000-0000-000000000102");
  const created = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", {
      method: "POST", jwt: SUPER(),
      body: {
        kind: "subscription", title: "edge provisioning", totalCodes: 2,
        plan: "offerv_plan_30d_50gb_monthly_v1", nodeId: "node-gc-1",
      },
    }), env);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const ref = created.json.giftcard.giftcardRef;
  await call(handlePublishGiftcard,
    req(`/v1/admin/giftcards/${ref}/publish`, { method: "POST", jwt: SUPER(), body: {} }),
    env, opts(), ref);

  const redeemed = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST",
      jwt: portalToken("bbbbbbbb-0000-0000-0000-000000000101"),
      body: { code: created.json.codes[0] },
    }), env);
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed.json));
  assert.equal(redeemed.json.redemption.status, "credited");
  const portal = await db.prepare(
    `SELECT * FROM platform_portal_access_requests
      WHERE portal_user_ref='acct-gc-edge-new'`).first();
  assert.equal(portal.edge_channel_ref, "chan-1");
  assert.ok(portal.edge_credential_ref);
  assert.ok(portal.edge_material_digest?.startsWith("sha256:"));
  const activeRows = await db.prepare(
    `SELECT channel_refs_json FROM platform_edge_registered_nodes WHERE status='active'`,
  ).all();
  const active = { n: new Set(activeRows.results
    .flatMap((r) => JSON.parse(r.channel_refs_json))).size };
  const creds = await db.prepare(
    `SELECT c.edge_channel_ref AS channel, c.edge_credential_ref AS ref,
            c.edge_material_digest AS digest, m.protected_material AS protected
       FROM platform_portal_edge_credentials c
       JOIN subscription_credential_materials m
         ON m.credential_ref = c.edge_credential_ref
      WHERE c.request_id = ? ORDER BY c.ordinal ASC`,
  ).bind(portal.id).all();
  assert.equal(creds.results.length, active.n);
  assert.equal(creds.results[0].channel, "chan-1");
  const protector = createPortalTotpSecretProtector({
    key: env.THIRD_PARTY_SUBSCRIPTION_SECRET_KEY });
  for (const cred of creds.results) {
    const material = JSON.parse(protector.unprotect(cred.protected));
    assert.match(material.uuid, /^[0-9a-f-]{36}$/);
    assert.ok(material.password.length >= 32);
  }
  const digestsBefore = creds.results.map((c) => c.digest).join(",");

  // Replay of the same code: same redemption, no new material, no rotation.
  const replay = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST",
      jwt: portalToken("bbbbbbbb-0000-0000-0000-000000000101"),
      body: { code: created.json.codes[0] },
    }), env);
  assert.equal(replay.status, 200, JSON.stringify(replay.json));
  assert.equal(replay.json.redemption.redemptionRef,
    redeemed.json.redemption.redemptionRef);
  const after = await db.prepare(
    `SELECT GROUP_CONCAT(edge_material_digest, ',') AS digests, COUNT(*) AS n
       FROM (SELECT edge_material_digest FROM platform_portal_edge_credentials
              WHERE request_id = ? ORDER BY ordinal ASC)`,
  ).bind(portal.id).first();
  assert.equal(after.n, active.n);
  assert.equal(after.digests, digestsBefore);

  // Missing protector key: fulfillment must not credit without
  // material; the tick with the key present completes it exactly once.
  const noKeyEnv = { ...env };
  delete noKeyEnv.THIRD_PARTY_SUBSCRIPTION_SECRET_KEY;
  const blocked = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST",
      jwt: portalToken("bbbbbbbb-0000-0000-0000-000000000102"),
      body: { code: created.json.codes[1] },
    }), noKeyEnv);
  assert.notEqual(blocked.json.redemption.status, "credited",
    JSON.stringify(blocked.json));
  const summary = await runGiftcardTickIsolated({
    db, gate: { mode: "synthetic", epoch: 21 },
    nowMs: NOW_MS + 6 * 60_000, env,
  });
  assert.ok(summary.credited >= 1, JSON.stringify(summary));
  const healed = await db.prepare(
    `SELECT COUNT(*) AS n FROM platform_portal_edge_credentials c
       JOIN platform_portal_access_requests p ON p.id = c.request_id
       JOIN subscription_credential_materials m
         ON m.credential_ref = c.edge_credential_ref
      WHERE p.portal_user_ref='acct-gc-edge-nokey'
        AND c.edge_channel_ref='chan-1'`).first();
  assert.equal(healed.n, 1);
});

test("theme: create defaults/pairings, unknown+mismatch 400, list/detail/preview/redeem snapshot", async () => {
  // Unknown theme, unknown packaging, mismatched pairing: all 400
  // giftcard_theme_invalid and no batch is created.
  const countBefore = await db.prepare("SELECT COUNT(*) AS n FROM platform_giftcards").first();
  for (const body of [
    coinsBody({ themeId: "neon-2099" }),
    coinsBody({ packagingId: "nope-box" }),
    coinsBody({ themeId: "cute-flink", packagingId: "blackgold-box" }),
    coinsBody({ themeId: 42 }),
  ]) {
    const rejected = await call(handleCreateGiftcard,
      req("/v1/admin/giftcards", { method: "POST", jwt: SUPER(), body }), env);
    assert.equal(rejected.status, 400, JSON.stringify(rejected.json));
    assert.equal(rejected.json.error.code, "giftcard_theme_invalid");
  }
  const countAfter = await db.prepare("SELECT COUNT(*) AS n FROM platform_giftcards").first();
  assert.equal(countAfter.n, countBefore.n);

  // Default: tech-future snapshot generated by the backend.
  const defaulted = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", { method: "POST", jwt: SUPER(), body: coinsBody() }), env);
  assert.equal(defaulted.status, 201, JSON.stringify(defaulted.json));
  assert.equal(defaulted.json.giftcard.themeId, "tech-future");
  assert.equal(defaulted.json.giftcard.snapshot.packagingId, "tech-hologram");
  assert.equal(defaulted.json.giftcard.snapshot.animationId, "tech-unbox");
  assert.equal(defaulted.json.giftcard.themeLockedAt, null);

  // Explicit black-gold pairing flows through publish (lock),
  // list, detail, preview and redeem unchanged.
  const created = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", {
      method: "POST", jwt: SUPER(),
      body: coinsBody({ themeId: "black-gold", packagingId: "blackgold-box" }),
    }), env);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const ref = created.json.giftcard.giftcardRef;
  const code = created.json.codes[0];
  assert.deepEqual(created.json.giftcard.snapshot, {
    themeId: "black-gold", themeVersion: "v1",
    packagingId: "blackgold-box", packagingVersion: "v1",
    animationId: "blackgold-unbox", animationVersion: "v1",
    effectsId: "blackgold-spark", effectsVersion: "v1",
    soundId: "blackgold-chime", soundVersion: "v1",
  });
  const published = await call(handlePublishGiftcard,
    req(`/v1/admin/giftcards/${ref}/publish`, { method: "POST", jwt: SUPER() }), env, opts(), ref);
  assert.equal(published.status, 200, JSON.stringify(published.json));
  assert.ok(published.json.giftcard.themeLockedAt);
  assert.equal(published.json.giftcard.themeLockedAt, published.json.giftcard.publishedAt);
  assert.equal(published.json.giftcard.snapshot.themeId, "black-gold");

  const listed = await call(handleListGiftcards,
    req("/v1/admin/giftcards?limit=200", { jwt: adminToken(SUBS.reader) }), env);
  assert.equal(listed.status, 200);
  const item = listed.json.items.find((entry) => entry.giftcardRef === ref);
  assert.equal(item.snapshot.packagingId, "blackgold-box");
  assert.equal(item.themeId, "black-gold");

  const detail = await call(handleGetGiftcard,
    req(`/v1/admin/giftcards/${ref}`, { jwt: adminToken(SUBS.reader) }), env, opts(), ref);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.giftcard.snapshot.soundId, "blackgold-chime");

  const preview = await call(handlePreviewGiftcard,
    req("/v1/giftcard/preview", {
      method: "POST", ip: "203.0.113.77", body: { code },
    }), env);
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.preview.themeId, "black-gold");
  assert.equal(preview.json.preview.themeVersion, "v1");
  assert.equal(preview.json.preview.packagingId, "blackgold-box");
  assert.equal(preview.json.preview.snapshot.effectsId, "blackgold-spark");

  const redeemed = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      method: "POST", jwt: portalToken(SUBS.userOld), body: { code, channel: "web" },
    }), env);
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed.json));
  assert.equal(redeemed.json.redemption.themeId, "black-gold");
  assert.equal(redeemed.json.redemption.snapshot.packagingId, "blackgold-box");
  assert.equal(redeemed.json.redemption.snapshot.animationVersion, "v1");
});

test("create idempotency: same key replay returns batch without codes, different body 409", async () => {
  const headers = { "idempotency-key": "gc-create-test-0001" };
  const body = coinsBody({ totalCodes: 2, title: "idempotent batch" });
  const first = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", { method: "POST", jwt: SUPER(), body, headers }), env);
  assert.equal(first.status, 201, JSON.stringify(first.json));
  assert.equal(first.json.codes.length, 2);
  const ref = first.json.giftcard.giftcardRef;
  const replay = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", { method: "POST", jwt: SUPER(), body, headers }), env);
  assert.equal(replay.status, 200, JSON.stringify(replay.json));
  assert.equal(replay.json.giftcard.giftcardRef, ref);
  assert.deepEqual(replay.json.codes, []);
  assert.equal(replay.json.idempotentReplay, true);
  const codeCount = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_giftcard_codes WHERE giftcard_ref=?",
  ).bind(ref).first();
  assert.equal(codeCount.n, 2);
  const conflict = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", {
      method: "POST", jwt: SUPER(), headers,
      body: coinsBody({ totalCodes: 2, title: "different batch" }),
    }), env);
  assert.equal(conflict.status, 409, JSON.stringify(conflict.json));
  assert.equal(conflict.json.error.code, "giftcard_idempotency_conflict");
  const badKey = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", {
      method: "POST", jwt: SUPER(), body,
      headers: { "idempotency-key": "x" },
    }), env);
  assert.equal(badKey.status, 400);
});
