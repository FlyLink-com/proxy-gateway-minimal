// Ads consent write surface (2026-12-14 audit P1-2): POST
// /v1/me/ads-consent records the Cognito-bound account's decision in
// platform_ads_consent_decisions (migration 0032, applied verbatim
// here), the GET read surface projects the same row, replay is
// idempotent, accounts are isolated, and unauthenticated or
// malformed calls write nothing. Synthetic fixture D1 only; no real
// account's consent is touched.
import test from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { splitMigrationStatements } from "./helpers.mjs";
import { resetCognitoJwksCacheForTests } from "../src/cognito-verifier.mjs";
import { handleMyAdsConsent } from "../src/business-read-routes.mjs";
import { handleRecordMyAdsConsent } from "../src/ads-consent-routes.mjs";
import { resolveRelayMoneyRoute } from "../src/relay-money-entry.mjs";

globalThis.crypto ??= webcrypto;

const ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_PortalPool";
const SUB = "11111111-2222-3333-4444-555555555555";
const SUB_OTHER = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "portal-key", kty: "RSA", use: "sig", alg: "RS256" };
const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
function jwt(sub = SUB) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    sub, iss: ISSUER, client_id: "portalclient123", token_use: "access",
    scope: "openid profile", iat: now - 60, exp: now + 3600,
  };
  const h = b64({ alg: "RS256", kid: "portal-key", typ: "JWT" });
  const p = b64(claims);
  const sign = createSign("RSA-SHA256");
  sign.update(`${h}.${p}`);
  return `${h}.${p}.${sign.sign(privateKey).toString("base64url")}`;
}
const fetcher = async () => new Response(JSON.stringify({ keys: [jwk] }), {
  headers: { "content-type": "application/json" },
});
const options = { fetcher };

async function setup(t) {
  const f = await fixture(t);
  const migration = await readFile(
    new URL("../migrations/0032_ads_consent_decisions_slice.sql", import.meta.url),
    "utf8");
  for (const statement of splitMigrationStatements(migration)) {
    await f.db.prepare(statement).run();
  }
  // Re-applying 0032 is a no-op (production may already carry the
  // table from the C1 load).
  for (const statement of splitMigrationStatements(migration)) {
    await f.db.prepare(statement).run();
  }
  await f.db.prepare(`CREATE TABLE platform_identity_bindings (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, issuer_ref TEXT NOT NULL,
    subject_ref TEXT NOT NULL, status TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
    revoked_at_ms INTEGER)`).run();
  const nowMs = Date.now();
  await f.db.batch([
    f.db.prepare(`INSERT INTO platform_identity_bindings VALUES
      ('idb_synth0001','acct','cognito-portal',?,'active',?,?,NULL)`)
      .bind(SUB, nowMs, nowMs),
    f.db.prepare(`INSERT INTO platform_identity_bindings VALUES
      ('idb_synth0002','other','cognito-portal',?,'active',?,?,NULL)`)
      .bind(SUB_OTHER, nowMs, nowMs),
  ]);
  const env = {
    CONTROL_DB: f.db,
    COGNITO_PORTAL_ISSUER: ISSUER,
    COGNITO_PORTAL_CLIENT_IDS: "portalclient123",
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
  };
  return { ...f, env };
}

function getRequest(sub = SUB) {
  return new Request("https://worker.test/v1/me/ads-consent", {
    headers: { authorization: `Bearer ${jwt(sub)}` },
  });
}
function postRequest(body, sub = SUB) {
  return new Request("https://worker.test/v1/me/ads-consent", {
    method: "POST",
    headers: {
      authorization: `Bearer ${jwt(sub)}`,
      "content-type": "application/json",
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("consent lifecycle: unknown -> granted -> denied, read/write same table", async (t) => {
  resetCognitoJwksCacheForTests();
  const { env, db } = await setup(t);

  const unknown = await handleMyAdsConsent(getRequest(), env, options);
  assert.equal(unknown.status, 200);
  assert.deepEqual(await unknown.json(), { consent: null });

  const granted = await handleRecordMyAdsConsent(
    postRequest({ decision: "granted" }), env, { ...options, nowMs: 1000 });
  assert.equal(granted.status, 200);
  assert.deepEqual(await granted.json(), {
    consent: {
      decision: "granted", adUserData: true,
      adPersonalization: false, updatedAt: 1000,
    },
  });

  const readGranted = await handleMyAdsConsent(getRequest(), env, options);
  assert.equal(readGranted.status, 200);
  assert.deepEqual((await readGranted.json()).consent, {
    decision: "granted", adUserData: true,
    adPersonalization: false, updatedAt: 1000,
  });

  // Idempotent replay: same decision, later clock, row unchanged.
  const replay = await handleRecordMyAdsConsent(
    postRequest({ decision: "granted" }), env, { ...options, nowMs: 2000 });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).consent.updatedAt, 1000);

  const denied = await handleRecordMyAdsConsent(
    postRequest({ decision: "denied" }), env, { ...options, nowMs: 3000 });
  assert.equal(denied.status, 200);
  assert.deepEqual((await denied.json()).consent, {
    decision: "denied", adUserData: false,
    adPersonalization: false, updatedAt: 3000,
  });

  const readDenied = await handleMyAdsConsent(getRequest(), env, options);
  assert.deepEqual((await readDenied.json()).consent, {
    decision: "denied", adUserData: false,
    adPersonalization: false, updatedAt: 3000,
  });

  const rows = await db.prepare(
    "SELECT account_ref, decision, ad_user_data, ad_personalization, updated_at"
    + " FROM platform_ads_consent_decisions").all();
  assert.deepEqual(rows.results, [{
    account_ref: "acct", decision: "denied", ad_user_data: 0,
    ad_personalization: 0, updated_at: 3000,
  }]);
});

test("cross-account isolation: other account sees and writes only its own row", async (t) => {
  resetCognitoJwksCacheForTests();
  const { env, db } = await setup(t);
  await handleRecordMyAdsConsent(
    postRequest({ decision: "granted" }), env, { ...options, nowMs: 1000 });

  const otherRead = await handleMyAdsConsent(getRequest(SUB_OTHER), env, options);
  assert.equal(otherRead.status, 200);
  assert.deepEqual(await otherRead.json(), { consent: null });

  const otherWrite = await handleRecordMyAdsConsent(
    postRequest({ decision: "denied" }, SUB_OTHER), env,
    { ...options, nowMs: 2000 });
  assert.equal(otherWrite.status, 200);

  const mine = await handleMyAdsConsent(getRequest(), env, options);
  assert.equal((await mine.json()).consent.decision, "granted");
  const count = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_ads_consent_decisions").first();
  assert.equal(count.n, 2);
});

test("unauthenticated, malformed and account-smuggling bodies write nothing", async (t) => {
  resetCognitoJwksCacheForTests();
  const { env, db } = await setup(t);

  const anon = await handleRecordMyAdsConsent(new Request(
    "https://worker.test/v1/me/ads-consent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "granted" }),
    }), env, options);
  assert.equal(anon.status, 401);

  for (const body of [
    {},
    { decision: "unknown" },
    { decision: true },
    { adUserData: true },
    { decision: "granted", accountRef: "other" },
    { decision: "granted", accountId: "other" },
    "not json",
    "[]",
  ]) {
    const res = await handleRecordMyAdsConsent(postRequest(body), env, options);
    assert.equal(res.status, 400, JSON.stringify(body));
  }

  const wrongMethod = await handleRecordMyAdsConsent(getRequest(), env, options);
  assert.equal(wrongMethod.status, 405);

  const count = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_ads_consent_decisions").first();
  assert.equal(count.n, 0);
});

test("closed write gate fails closed with zero writes", async (t) => {
  resetCognitoJwksCacheForTests();
  const { env, db } = await setup(t);
  const closed = await handleRecordMyAdsConsent(
    postRequest({ decision: "granted" }),
    { ...env, BUSINESS_WRITE_ISOLATION_MODE: "production" }, options);
  assert.equal(closed.status, 503);
  const count = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_ads_consent_decisions").first();
  assert.equal(count.n, 0);
});

test("relay whitelist maps the consent write to the Worker route", () => {
  assert.deepEqual(resolveRelayMoneyRoute("/api/write/v1/me/ads-consent", ""), {
    workerPath: "/v1/me/ads-consent", kind: "user_write", method: "POST",
  });
  assert.equal(resolveRelayMoneyRoute("/api/write/v1/me/ads-consent", "?x=1"), null);
});
