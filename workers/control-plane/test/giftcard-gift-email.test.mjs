// Giftcard gift-email (2026-12-14): POST /v1/me/giftcard/gift-email
// against a real Miniflare D1 with the real migrations. Synthetic
// data only; the mail provider is always a mock fetch -- no real
// email is sent and no remote resource is touched. Email is an
// optional delivery channel: the claim link carries the code and
// the recipient address never restricts claiming.
import test from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, webcrypto } from "node:crypto";
import { createWorker } from "./helpers.mjs";
import {
  handleCreateGiftcard,
  handlePublishGiftcard,
  handleRedeemGiftcard,
  handleGiftEmailGiftcard,
  handleGiftcardRequest,
  isGiftcardPath,
} from "../src/giftcard-routes.mjs";
import {
  buildGiftcardGiftEmail,
  isValidGiftEmailAddress,
  resolveGiftcardEmailProvider,
} from "../src/giftcard-email.mjs";
import { resetCognitoJwksCacheForTests } from "../src/cognito-verifier.mjs";

globalThis.crypto ??= webcrypto;

const NOW_MS = Date.UTC(2026, 11, 14, 12, 0, 0);
const NOW_S = Math.floor(NOW_MS / 1000);
const DAY_MS = 86_400_000;
const PORTAL_ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_PortalPool";
const ADMIN_ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_AdminPool";
const SUB_SUPER = "aaaaaaaa-0000-0000-0000-000000000101";
const SUB_USER = "bbbbbbbb-0000-0000-0000-000000000101";
const SUB_USER2 = "bbbbbbbb-0000-0000-0000-000000000102";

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
const portalToken = (sub) => token(portal, {
  sub, iss: PORTAL_ISSUER, client_id: "test-portal-client", token_use: "access",
  scope: "openid profile", auth_time: NOW_S - 60, iat: NOW_S - 60, exp: NOW_S + 3600,
  username: sub,
});
const adminToken = (sub) => token(admin, {
  sub, iss: ADMIN_ISSUER, client_id: "test-admin-client", token_use: "access",
  scope: "openid profile", auth_time: NOW_S - 60, iat: NOW_S - 60, exp: NOW_S + 3600,
  username: sub, amr: ["mfa"],
});
function fixtureFetch() {
  return async (url) => {
    const keys = url.startsWith(PORTAL_ISSUER) ? [portal.jwk] : [admin.jwk];
    return new Response(JSON.stringify({ keys }), {
      headers: { "content-type": "application/json" },
    });
  };
}
const opts = (extra = {}) => ({
  fetcher: fixtureFetch(), nowSeconds: NOW_S, nowMs: NOW_MS, now: NOW_MS, ...extra,
});
function req(path, { method = "POST", jwt = null, body = undefined, headers: extra = {} } = {}) {
  const headers = { "content-type": "application/json", ...extra };
  if (jwt) headers.authorization = `Bearer ${jwt}`;
  return new Request(`https://worker.test${path}`, {
    method, headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function call(handler, request, env, options = opts(), ref = undefined) {
  const res = await handler(request, env, options, ref);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text, headers: res.headers };
}

let mf;
let db;
let env;
let codes;

const mailEnv = () => ({
  ...env,
  RESEND_API_KEY: "re_synthetic_test_key",
  GIFTCARD_EMAIL_FROM: "Flink <gift@flinkvpn.com>",
});

function mockProvider(status = 200) {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ id: "synthetic" }), { status });
  };
  return { seen, fetchImpl };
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
  await db.prepare(
    `INSERT INTO platform_writer_authority_global
       (singleton, authority, phase, epoch, changed_at, receipt_ref)
     VALUES (1, 'D1', 'D1_ACTIVE', 21, '2026-12-10T00:00:00.000Z', 'synth-21')`,
  ).run();
  await db.prepare(
    "INSERT OR REPLACE INTO checkout_candidate_marker VALUES (1, 'synthetic_only')",
  ).run();
  const old = new Date(NOW_MS - 30 * DAY_MS).toISOString();
  for (const [id, issuer, sub, metadata] of [
    ["acct-ge-super", "cognito-admin", SUB_SUPER, { giftcard_role: "super_admin" }],
    ["acct-ge-user", "cognito-portal", SUB_USER, {}],
    ["acct-ge-user2", "cognito-portal", SUB_USER2, {}],
  ]) {
    await db.prepare(
      `INSERT INTO platform_accounts (id, owner_ref, status, created_at, updated_at, metadata_json)
       VALUES (?, ?, 'active', ?, ?, ?)`,
    ).bind(id, `owner-${id}`, old, old, JSON.stringify(metadata)).run();
    await db.prepare(
      `INSERT INTO platform_identity_bindings
         (id, account_id, issuer_ref, subject_ref, status, created_at_ms, updated_at_ms, revoked_at_ms)
       VALUES (?, ?, ?, ?, 'active', ?, ?, NULL)`,
    ).bind(`bind-${id}`, id, issuer, sub, NOW_MS, NOW_MS).run();
  }
  const created = await call(handleCreateGiftcard,
    req("/v1/admin/giftcards", {
      jwt: adminToken(SUB_SUPER),
      body: {
        kind: "coins", audience: "all", title: "synthetic <b>gift</b>",
        totalCodes: 6, amountUnits: 25,
      },
    }), env);
  assert.equal(created.status, 201, created.text);
  codes = created.json.codes;
  const published = await call(handlePublishGiftcard,
    req(`/v1/admin/giftcards/${created.json.giftcard.giftcardRef}/publish`,
      { jwt: adminToken(SUB_SUPER), body: {} }),
    env, opts(), created.json.giftcard.giftcardRef);
  assert.equal(published.status, 200, published.text);
});

test.after(async () => {
  if (mf) await mf.dispose();
});

// Each test gets its own minute window so the per-account limiter
// (5/min) never leaks budget between tests.
const atMinute = (minute, extra = {}) => opts({
  nowMs: NOW_MS + minute * 60_000, now: NOW_MS + minute * 60_000,
  nowSeconds: NOW_S + minute * 60, ...extra,
});
const giftEmail = (body, { jwt = portalToken(SUB_USER), mail = mailEnv(), options = opts() } = {}) =>
  call(handleGiftEmailGiftcard, req("/v1/me/giftcard/gift-email", { jwt, body }), mail, options);

test("route is mounted in the giftcard dispatcher", async () => {
  assert.equal(isGiftcardPath("/v1/me/giftcard/gift-email"), true);
  const res = await call(handleGiftcardRequest,
    req("/v1/me/giftcard/gift-email", {
      jwt: portalToken(SUB_USER),
      body: { code: codes[0], email: "friend@example.com" },
    }), env);
  // No provider configured in base env: honest 503, nothing sent.
  assert.equal(res.status, 503);
  assert.equal(res.json.error.code, "email_not_configured");
});

test("unconfigured provider fails closed 503 and never calls fetch", async () => {
  const mock = mockProvider();
  for (const partial of [
    env,
    { ...env, RESEND_API_KEY: "re_synthetic_test_key" },
    { ...env, GIFTCARD_EMAIL_FROM: "Flink <gift@flinkvpn.com>" },
    { ...env, RESEND_API_KEY: "  ", GIFTCARD_EMAIL_FROM: "not-an-address" },
  ]) {
    const res = await giftEmail(
      { code: codes[0], email: "friend@example.com" },
      { mail: partial, options: opts({ emailFetchImpl: mock.fetchImpl }) });
    assert.equal(res.status, 503, res.text);
    assert.equal(res.json.error.code, "email_not_configured");
  }
  assert.equal(mock.seen.length, 0);
  assert.equal(resolveGiftcardEmailProvider(env), null);
});

test("unauthenticated is rejected before anything is sent", async () => {
  const mock = mockProvider();
  const res = await call(handleGiftEmailGiftcard,
    req("/v1/me/giftcard/gift-email", {
      body: { code: codes[0], email: "friend@example.com" },
    }), mailEnv(), opts({ emailFetchImpl: mock.fetchImpl }));
  assert.equal(res.status, 401, res.text);
  assert.equal(mock.seen.length, 0);
});

test("invalid email / oversized message / stray keys are 400, nothing sent", async () => {
  const mock = mockProvider();
  let minute = 10;
  for (const [body, code] of [
    [{ code: codes[0], email: "not-an-email" }, "invalid_email"],
    [{ code: codes[0], email: "a@b" }, "invalid_email"],
    [{ code: codes[0], email: "a b@example.com" }, "invalid_email"],
    [{ code: codes[0], email: "friend@example.com", message: "x".repeat(201) }, "invalid_body"],
    [{ code: codes[0], email: "friend@example.com", extra: 1 }, "invalid_body"],
    [{ email: "friend@example.com" }, "invalid_body"],
  ]) {
    const res = await giftEmail(body,
      { options: atMinute(minute++, { emailFetchImpl: mock.fetchImpl }) });
    assert.equal(res.status, 400, res.text);
    assert.equal(res.json.error.code, code, res.text);
  }
  assert.equal(mock.seen.length, 0);
  assert.equal(isValidGiftEmailAddress("friend+tag@example.co.uk"), true);
  assert.equal(isValidGiftEmailAddress("friend@example"), false);
});

test("unknown or malformed code is the generic giftcard failure", async () => {
  const mock = mockProvider();
  const options = atMinute(11, { emailFetchImpl: mock.fetchImpl });
  for (const code of ["A".repeat(32), "short", ""]) {
    const res = await giftEmail({ code, email: "friend@example.com" }, { options });
    assert.equal(res.status, 400, res.text);
    assert.equal(res.json.error.code, "giftcard_code_invalid");
  }
  assert.equal(mock.seen.length, 0);
});

test("happy path: provider receives claim link, face, escaped title/message", async () => {
  const mock = mockProvider();
  const res = await giftEmail(
    {
      code: codes[1], email: "friend@example.com",
      message: "生日快乐 <script>alert(1)</script>\n第二行",
    },
    { options: atMinute(12, { emailFetchImpl: mock.fetchImpl }) });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json, { sent: true });
  assert.equal(mock.seen.length, 1);
  const sent = mock.seen[0];
  assert.equal(sent.url, "https://api.resend.com/emails");
  assert.equal(sent.init.headers.authorization, "Bearer re_synthetic_test_key");
  assert.equal(sent.body.from, "Flink <gift@flinkvpn.com>");
  assert.deepEqual(sent.body.to, ["friend@example.com"]);
  assert.match(sent.body.subject, /Flink 礼品卡/);
  const link = `https://web.flinkvpn.com/#portal=redeem&code=${codes[1]}`;
  assert.ok(sent.body.text.includes(link), sent.body.text);
  assert.ok(sent.body.html.includes(link.replaceAll("&", "&amp;")), sent.body.html);
  assert.ok(sent.body.text.includes("25 Coins"));
  // Optional-delivery semantics are stated in the mail itself.
  assert.ok(sent.body.text.includes("不必使用收到这封邮件的邮箱注册"));
  // Title/message are escaped in HTML, verbatim in text.
  assert.ok(sent.body.html.includes("synthetic &lt;b&gt;gift&lt;/b&gt;"));
  assert.ok(!sent.body.html.includes("<script>alert(1)</script>"));
  assert.ok(sent.body.html.includes("&lt;script&gt;alert(1)&lt;/script&gt;<br>第二行"));
  assert.ok(sent.body.text.includes("<script>alert(1)</script>"));
  // The API response never echoes the code or the address.
  assert.ok(!res.text.includes(codes[1]));
  assert.ok(!res.text.includes("friend@example.com"));
});

test("claimed code is refused generically and nothing is sent", async () => {
  const redeemed = await call(handleRedeemGiftcard,
    req("/v1/me/giftcard/redeem", {
      jwt: portalToken(SUB_USER2), body: { code: codes[2], channel: "web" },
    }), env);
  assert.equal(redeemed.status, 200, redeemed.text);
  const mock = mockProvider();
  const res = await giftEmail(
    { code: codes[2], email: "friend@example.com" },
    { options: atMinute(13, { emailFetchImpl: mock.fetchImpl }) });
  assert.equal(res.status, 400, res.text);
  assert.equal(res.json.error.code, "giftcard_code_invalid");
  assert.equal(mock.seen.length, 0);
});

test("provider failure is a generic 502 without provider detail", async () => {
  const mock = mockProvider(422);
  const res = await giftEmail(
    { code: codes[3], email: "friend@example.com" },
    { options: atMinute(14, { emailFetchImpl: mock.fetchImpl }) });
  assert.equal(res.status, 502, res.text);
  assert.equal(res.json.error.code, "email_send_failed");
  assert.ok(!res.text.includes("422"));
  const throwing = await giftEmail(
    { code: codes[3], email: "friend@example.com" },
    { options: atMinute(14, { emailFetchImpl: async () => { throw new Error("boom-secret"); } }) });
  assert.equal(throwing.status, 502);
  assert.ok(!throwing.text.includes("boom-secret"));
});

test("per-code rate limit: 3 sends per minute, then 429", async () => {
  const mock = mockProvider();
  // Rotate sender accounts would need more fixtures; the account
  // limit (5/min) is above the code limit (3/min), and earlier
  // tests already consumed account budget in this same window, so
  // use a later window for a clean count.
  const later = atMinute(20, { emailFetchImpl: mock.fetchImpl });
  for (let i = 0; i < 3; i++) {
    const res = await giftEmail(
      { code: codes[4], email: `friend${i}@example.com` }, { options: later });
    assert.equal(res.status, 200, res.text);
  }
  const fourth = await giftEmail(
    { code: codes[4], email: "friend4@example.com" }, { options: later });
  assert.equal(fourth.status, 429, fourth.text);
  assert.equal(fourth.json.error.code, "rate_limited");
  assert.equal(fourth.headers.get("retry-after"), "60");
  assert.equal(mock.seen.length, 3);
});

test("per-account rate limit: 5 attempts per minute, then 429", async () => {
  const mock = mockProvider();
  const later = atMinute(21, { emailFetchImpl: mock.fetchImpl });
  // Invalid-email attempts still consume the account budget (the
  // limiter runs before body validation, like redeem).
  for (let i = 0; i < 5; i++) {
    const res = await giftEmail(
      { code: codes[5], email: "not-an-email" }, { options: later });
    assert.equal(res.status, 400, res.text);
  }
  const sixth = await giftEmail(
    { code: codes[5], email: "friend@example.com" }, { options: later });
  assert.equal(sixth.status, 429, sixth.text);
  assert.equal(mock.seen.length, 0);
});

test("idempotency key forwards to the provider for dedupe; malformed does not", async () => {
  const mock = mockProvider();
  const options = atMinute(30, { emailFetchImpl: mock.fetchImpl });
  const res = await call(handleGiftEmailGiftcard,
    req("/v1/me/giftcard/gift-email", {
      jwt: portalToken(SUB_USER),
      body: { code: codes[5], email: "friend@example.com" },
      headers: { "idempotency-key": "giftcard-synthetic-key-0001" },
    }), mailEnv(), options);
  assert.equal(res.status, 200, res.text);
  assert.equal(mock.seen[0].init.headers["idempotency-key"],
    "giftcard-synthetic-key-0001");
  const bad = await call(handleGiftEmailGiftcard,
    req("/v1/me/giftcard/gift-email", {
      jwt: portalToken(SUB_USER),
      body: { code: codes[5], email: "friend@example.com" },
      headers: { "idempotency-key": "bad key with spaces!!" },
    }), mailEnv(), atMinute(31, { emailFetchImpl: mock.fetchImpl }));
  assert.equal(bad.status, 200, bad.text);
  assert.equal(mock.seen[1].init.headers["idempotency-key"], undefined);
});

test("email builder: subscription face and claim-origin override", () => {
  const mail = buildGiftcardGiftEmail({
    env: { GIFTCARD_CLAIM_ORIGIN: "https://web.gccwebos.com" },
    code: "A".repeat(32),
    preview: {
      kind: "subscription", title: "月卡",
      spec: { plan: "basic", monthlyTrafficGb: 100, durationDays: 30 },
      claimEndAt: "2027-01-01T00:00:00.000Z",
    },
    message: "",
  });
  assert.ok(mail.text.includes("100GB/月"));
  assert.ok(mail.text.includes("30 天"));
  assert.ok(mail.text.includes("https://web.gccwebos.com/#portal=redeem&code="));
  assert.ok(mail.text.includes("2027-01-01"));
  assert.ok(!mail.text.includes("朋友留言"));
});
