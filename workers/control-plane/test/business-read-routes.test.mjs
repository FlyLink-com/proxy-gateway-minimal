import test from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, webcrypto } from "node:crypto";
import { resetCognitoJwksCacheForTests } from "../src/cognito-verifier.mjs";
import { handleMe, handleMyWallet, handleMyEntitlements } from "../src/business-read-routes.mjs";

globalThis.crypto ??= webcrypto;

const now = 1796700000;
const ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_PortalPool";
const SUB = "11111111-2222-3333-4444-555555555555";
const claims = {
  sub: SUB,
  iss: ISSUER,
  client_id: "portalclient123",
  token_use: "access",
  scope: "openid profile",
  iat: now - 60,
  exp: now + 3600,
};
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "portal-key", kty: "RSA", use: "sig", alg: "RS256" };
const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
function jwt(overrides = {}) {
  const h = b64({ alg: "RS256", kid: "portal-key", typ: "JWT" });
  const p = b64({ ...claims, ...overrides });
  const sign = createSign("RSA-SHA256");
  sign.update(`${h}.${p}`);
  return `${h}.${p}.${sign.sign(privateKey).toString("base64url")}`;
}
const fetcher = async () => new Response(JSON.stringify({ keys: [jwk] }), {
  headers: { "content-type": "application/json" },
});
const options = { fetcher, nowSeconds: now };

function fakeDb({ bindings = [], account = null, wallet = null, lots = [], entitlements = [], missingBusinessTables = false } = {}) {
  return {
    prepare(sql) {
      return {
        bind() {
          return {
            async first() {
              if (sql.includes("platform_identity_bindings")) return bindings[0] ?? null;
              if (sql.includes("platform_accounts")) return account;
              if (sql.includes("platform_coin_wallets")) {
                if (missingBusinessTables) throw new Error("no such table");
                return wallet;
              }
              throw new Error(`unexpected first(): ${sql}`);
            },
            async all() {
              if (sql.includes("platform_identity_bindings")) return { results: bindings };
              if (sql.includes("platform_coin_lots")) {
                if (missingBusinessTables) throw new Error("no such table");
                return { results: lots };
              }
              if (sql.includes("platform_entitlements")) {
                if (missingBusinessTables) throw new Error("no such table");
                return { results: entitlements };
              }
              throw new Error(`unexpected all(): ${sql}`);
            },
          };
        },
      };
    },
  };
}

const bindingRow = {
  id: "idb_synth0001",
  account_id: "acct-synth-1",
  issuer_ref: "cognito-portal",
  subject_ref: SUB,
  status: "active",
  created_at_ms: 1000,
  updated_at_ms: 1000,
  revoked_at_ms: null,
};
const accountRow = {
  id: "acct-synth-1",
  status: "active",
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-02T00:00:00.000Z",
};
function envWith(db) {
  return {
    CONTROL_DB: db,
    COGNITO_PORTAL_ISSUER: ISSUER,
    COGNITO_PORTAL_CLIENT_IDS: "portalclient123",
  };
}
function request(token) {
  return new Request("https://worker.test/v1/me", {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

test("GET /v1/me resolves Cognito sub through D1 binding to account", async () => {
  resetCognitoJwksCacheForTests();
  const env = envWith(fakeDb({ bindings: [bindingRow], account: accountRow }));
  const res = await handleMe(request(jwt()), env, options);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.account.id, "acct-synth-1");
  assert.equal(body.account.status, "active");
  assert.ok(!JSON.stringify(body).includes(SUB));
});

test("unbound, revoked, suspended and unauthenticated fail closed", async () => {
  resetCognitoJwksCacheForTests();
  const unbound = await handleMe(
    request(jwt()), envWith(fakeDb({ bindings: [], account: accountRow })), options,
  );
  assert.equal(unbound.status, 403);
  assert.equal((await unbound.json()).error.code, "identity_not_bound");

  const revoked = await handleMe(
    request(jwt()),
    envWith(fakeDb({
      bindings: [{ ...bindingRow, status: "revoked", revoked_at_ms: 2000, updated_at_ms: 2000 }],
      account: accountRow,
    })),
    options,
  );
  assert.equal(revoked.status, 403);

  const suspended = await handleMe(
    request(jwt()),
    envWith(fakeDb({ bindings: [bindingRow], account: { ...accountRow, status: "suspended" } })),
    options,
  );
  assert.equal(suspended.status, 403);
  assert.equal((await suspended.json()).error.code, "account_not_active");

  const anon = await handleMe(request(null), envWith(fakeDb({})), options);
  assert.equal(anon.status, 401);
  const expired = await handleMe(
    request(jwt({ exp: now - 500, iat: now - 1000 })),
    envWith(fakeDb({ bindings: [bindingRow], account: accountRow })),
    options,
  );
  assert.equal(expired.status, 401);
});

test("wallet and entitlements return bound-account projections only", async () => {
  resetCognitoJwksCacheForTests();
  const env = envWith(fakeDb({
    bindings: [bindingRow],
    account: accountRow,
    wallet: {
      wallet_ref: "wallet-synth-1", status: "active", version: 3,
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-03T00:00:00.000Z",
    },
    lots: [
      { coin_type: "paid_coins", available_units: 120, held_units: 5 },
      { coin_type: "bonus_coins", available_units: 10, held_units: 0 },
    ],
    entitlements: [{
      id: "ent-synth-1", plan: "monthly", status: "active",
      valid_from: "2026-01-01T00:00:00.000Z", valid_until: "2026-02-01T00:00:00.000Z",
      max_devices: 3, traffic_limit_bytes: 107374182400,
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
    }],
  }));
  const walletRes = await handleMyWallet(request(jwt()), env, options);
  assert.equal(walletRes.status, 200);
  const walletBody = await walletRes.json();
  assert.equal(walletBody.wallet.ref, "wallet-synth-1");
  assert.deepEqual(walletBody.balances, [
    { coinType: "paid_coins", availableUnits: 120, heldUnits: 5 },
    { coinType: "bonus_coins", availableUnits: 10, heldUnits: 0 },
  ]);

  const entRes = await handleMyEntitlements(request(jwt()), env, options);
  assert.equal(entRes.status, 200);
  const entBody = await entRes.json();
  assert.equal(entBody.entitlements.length, 1);
  assert.equal(entBody.entitlements[0].plan, "monthly");
});

test("missing business tables fail closed 503, never fabricated empty", async () => {
  resetCognitoJwksCacheForTests();
  const env = envWith(fakeDb({
    bindings: [bindingRow], account: accountRow, missingBusinessTables: true,
  }));
  const walletRes = await handleMyWallet(request(jwt()), env, options);
  assert.equal(walletRes.status, 503);
  assert.equal((await walletRes.json()).error.code, "business_source_unavailable");
  const entRes = await handleMyEntitlements(request(jwt()), env, options);
  assert.equal(entRes.status, 503);
});
