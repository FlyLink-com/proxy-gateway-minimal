import assert from "node:assert/strict";
import test from "node:test";
import {
  createPortalWriteProxyHandler,
  isPortalWriteProxyPath,
} from "../routes/portal-write-proxy.mjs";

function mockRes() {
  return {
    status: 0, headers: {}, body: "",
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; },
  };
}
const env = {
  PORTAL_MONEY_WRITE_ENABLED: "true",
  PORTAL_WRITE_RELAY_INGRESS_KEY: "test-write-ingress-key",
};
const req = (over = {}) => ({
  url: "/api/write/v1/me/checkout/confirm",
  method: "POST",
  headers: {
    authorization: "Bearer test-token",
    "idempotency-key": "confirm-key-0000000001",
  },
  body: { quoteRef: "quote1" },
  ...over,
});

test("whitelisted money write forwards bearer, idempotency key and ingress key", async () => {
  let seen;
  const handler = createPortalWriteProxyHandler({
    env,
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return new Response(JSON.stringify({ order: { ref: "order1" } }), {
        status: 201, headers: { "content-type": "application/json" },
      });
    },
  });
  const res = mockRes();
  await handler(req(), res);
  assert.equal(res.status, 201);
  assert.match(seen.url, /\/api\/write\/v1\/me\/checkout\/confirm$/);
  assert.equal(seen.init.method, "POST");
  assert.equal(seen.init.headers.authorization, "Bearer test-token");
  assert.equal(seen.init.headers["idempotency-key"], "confirm-key-0000000001");
  assert.equal(seen.init.headers["x-flylink-ingress-key"], "test-write-ingress-key");
  assert.deepEqual(JSON.parse(seen.init.body), { quoteRef: "quote1" });
  assert.equal(isPortalWriteProxyPath("/api/write/v1/me/recharge/orders"), true);
  assert.equal(isPortalWriteProxyPath("/api/write/v1/me/checkout/refund"), true);
});

test("fail-closed: disabled, unconfigured, bad shape, upstream failure (no BWH fallback)", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; throw new Error("down"); };
  const cases = [
    [{ env: {}, fetchImpl }, req(), 503],
    [{ env: { PORTAL_WRITE_RELAY_INGRESS_KEY: "k" }, fetchImpl }, req(), 503],
    [{ env: { PORTAL_MONEY_WRITE_ENABLED: "true" }, fetchImpl }, req(), 503],
    [{ env, fetchImpl }, req({ url: "/api/write/v1/internal/referral/settle" }), 404],
    [{ env, fetchImpl }, req({ method: "GET" }), 405],
    [{ env, fetchImpl }, req({ headers: {} }), 401],
    [{ env, fetchImpl }, req({ headers: { authorization: "Bearer t" } }), 400],
    [{ env, fetchImpl }, req({ body: { quoteRef: "q", amount: 1 } }), 400],
    [{ env, fetchImpl }, req({ body: { offerRef: "o" } }), 400],
  ];
  for (const [options, request, expected] of cases) {
    const res = mockRes();
    await createPortalWriteProxyHandler(options)(request, res);
    assert.equal(res.status, expected);
  }
  assert.equal(calls, 0);
  const res = mockRes();
  await createPortalWriteProxyHandler({ env, fetchImpl })(req(), res);
  assert.equal(res.status, 502);
  assert.equal(calls, 1);
});

test("referral link, admin money writes and touch forward on their own contracts", async () => {
  const seen = [];
  const handler = createPortalWriteProxyHandler({
    env,
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      if (url.includes("/referral/touch/")) {
        return new Response(null, {
          status: 303,
          headers: {
            location: "https://gccwebos.com/#new-user",
            "set-cookie": "__Host-PortalReferral=token; Path=/",
          },
        });
      }
      return Response.json({ ok: true });
    },
  });
  let res = mockRes();
  await handler(req({
    url: "/api/write/v1/me/referral/link", body: {},
  }), res);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(seen.at(-1).init.body), {});

  res = mockRes();
  await handler({
    url: "/api/write/v1/admin/user-commerce/settlement-rate",
    method: "PUT",
    headers: { authorization: "Bearer admin.token-1", origin: "https://admin.example.test" },
    body: { ratePercent: 12.5, effectiveAt: "2026-12-10" },
  }, res);
  assert.equal(res.status, 200);
  assert.equal(seen.at(-1).init.method, "PUT");
  assert.equal(seen.at(-1).init.headers.authorization, "Bearer admin.token-1");
  assert.equal(seen.at(-1).init.headers.cookie, undefined);
  assert.deepEqual(JSON.parse(seen.at(-1).init.body),
    { ratePercent: 12.5, effectiveAt: "2026-12-10" });

  res = mockRes();
  await handler({
    url: "/api/write/v1/admin/user-commerce/reward-clawbacks",
    method: "POST",
    headers: { authorization: "Bearer admin.token-1" },
    body: { accountId: "acct", coins: "4", reason: "test", extra: 1 },
  }, res);
  assert.equal(res.status, 400);

  res = mockRes();
  await handler({
    url: `/api/write/v1/referral/touch/${"A".repeat(32)}`,
    method: "GET",
    headers: {},
  }, res);
  assert.equal(res.status, 303);
  assert.equal(res.headers.location, "https://gccwebos.com/#new-user");
  assert.match(res.headers["set-cookie"], /^__Host-PortalReferral=/);
  assert.equal(isPortalWriteProxyPath("/api/write/v1/me/referral/link"), true);
  assert.equal(isPortalWriteProxyPath(
    "/api/write/v1/admin/user-commerce/settlement-rate"), true);
});

test("ads-consent write forwards exactly { decision }; stray account fields rejected", async () => {
  const seen = [];
  const handler = createPortalWriteProxyHandler({
    env,
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return Response.json({ consent: { decision: "granted" } });
    },
  });
  let res = mockRes();
  await handler(req({
    url: "/api/write/v1/me/ads-consent", body: { decision: "granted" },
  }), res);
  assert.equal(res.status, 200);
  assert.match(seen.at(-1).url, /\/api\/write\/v1\/me\/ads-consent$/);
  assert.deepEqual(JSON.parse(seen.at(-1).init.body), { decision: "granted" });

  for (const body of [
    { decision: "granted", accountRef: "other" },
    { adUserData: true },
    {},
  ]) {
    res = mockRes();
    await handler(req({ url: "/api/write/v1/me/ads-consent", body }), res);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal(seen.length, 1);
  assert.equal(isPortalWriteProxyPath("/api/write/v1/me/ads-consent"), true);
});

test("portal subscription generate/reveal/reset forward exact bodies", async () => {
  const seen = [];
  const handler = createPortalWriteProxyHandler({
    env,
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return Response.json({ request: { id: "req1" } });
    },
  });
  for (const [url, body] of [
    ["/api/write/v1/me/subscription/generate",
      { planId: "monthly_basic", clientTarget: "clash" }],
    ["/api/write/v1/me/subscription/reveal", { requestRef: "req1" }],
    ["/api/write/v1/me/subscription/reset", { requestRef: "req1" }],
  ]) {
    const res = mockRes();
    await handler(req({ url, body }), res);
    assert.equal(res.status, 200, url);
    assert.deepEqual(JSON.parse(seen.at(-1).init.body), body);
    assert.equal(isPortalWriteProxyPath(url), true);
  }
  const bad = mockRes();
  await handler(req({
    url: "/api/write/v1/me/subscription/generate",
    body: { planId: "monthly_basic" },
  }), bad);
  assert.equal(bad.status, 400);
});

// Support Center writes (B-05): independent support_write kind on its
// own flag. Bearer values are built by concatenation (never a literal).
const SUPPORT_ENV = {
  PORTAL_SUPPORT_WRITE_ENABLED: "true",
  PORTAL_WRITE_RELAY_INGRESS_KEY: "test-write-ingress-key",
};
const ADMIN_BEARER = ["Bearer", "test-admin-1"].join(" ");
const supportReq = (over = {}) => ({
  url: "/api/write/v1/admin/support/tickets/supt_abc123/messages",
  method: "POST",
  headers: {
    authorization: ADMIN_BEARER,
    "idempotency-key": "support-key-0000000001",
  },
  body: { message: "您好，已收到您的工单，正在处理中。", visibility: "user" },
  ...over,
});

test("support_write forwards bearer + idempotency key on its own flag, money flag off", async () => {
  let seen;
  const handler = createPortalWriteProxyHandler({
    env: SUPPORT_ENV,
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return Response.json({ ticket: { id: "supt_abc123", status: "IN_PROGRESS" } });
    },
  });
  const res = mockRes();
  await handler(supportReq(), res);
  assert.equal(res.status, 200);
  assert.match(seen.url, /\/api\/write\/v1\/admin\/support\/tickets\/supt_abc123\/messages$/);
  assert.equal(seen.init.method, "POST");
  assert.equal(seen.init.headers.authorization, ADMIN_BEARER);
  assert.equal(seen.init.headers["idempotency-key"], "support-key-0000000001");
  assert.equal(seen.init.headers["x-flylink-ingress-key"], "test-write-ingress-key");
  assert.equal(seen.init.headers.cookie, undefined);
  assert.deepEqual(JSON.parse(seen.init.body), {
    message: "您好，已收到您的工单，正在处理中。", visibility: "user",
  });
  assert.equal(isPortalWriteProxyPath("/api/write/v1/admin/support/tickets/supt_abc123/messages"), true);
  assert.equal(isPortalWriteProxyPath("/api/write/v1/admin/support/tickets/supt_abc123/status"), true);
  assert.equal(isPortalWriteProxyPath("/api/write/v1/admin/support/tickets/supt_abc123/assignment"), true);
  assert.equal(isPortalWriteProxyPath("/api/write/v1/admin/support/tickets/supt_abc123/delete"), false);
});

test("support_write validates bodies per action and requires the idempotency key", async () => {
  let calls = 0;
  const handler = createPortalWriteProxyHandler({
    env: SUPPORT_ENV,
    fetchImpl: async () => { calls += 1; return Response.json({ ok: true }); },
  });
  const cases = [
    // close without reason -> 400
    [supportReq({ url: "/api/write/v1/admin/support/tickets/supt_abc123/status", body: { status: "CLOSED", version: 3 } }), 400],
    // close reason=other without detail -> 400
    [supportReq({ url: "/api/write/v1/admin/support/tickets/supt_abc123/status", body: { status: "CLOSED", version: 3, reason: "other" } }), 400],
    // reasonDetail with a non-other reason -> 400
    [supportReq({ url: "/api/write/v1/admin/support/tickets/supt_abc123/status", body: { status: "CLOSED", version: 3, reason: "resolved", reasonDetail: "extra" } }), 400],
    // unknown status -> 400
    [supportReq({ url: "/api/write/v1/admin/support/tickets/supt_abc123/status", body: { status: "DONE", version: 3 } }), 400],
    // extra key -> 400
    [supportReq({ body: { message: "这条消息足够长可以提交。", visibility: "user", extra: 1 } }), 400],
    // short message -> 400
    [supportReq({ body: { message: "太短" } }), 400],
    // missing idempotency key -> 400 invalid_idempotency_key
    [supportReq({ headers: { authorization: ADMIN_BEARER } }), 400],
    // missing bearer -> 401
    [supportReq({ headers: { "idempotency-key": "support-key-0000000001" } }), 401],
    // wrong method on a support path -> 405
    [supportReq({ method: "GET" }), 405],
  ];
  for (const [request, expected] of cases) {
    const res = mockRes();
    await handler(request, res);
    assert.equal(res.status, expected, JSON.stringify(request));
  }
  assert.equal(calls, 0);
  // Valid close + valid assignment forward.
  const res = mockRes();
  await handler(supportReq({
    url: "/api/write/v1/admin/support/tickets/supt_abc123/status",
    body: { status: "CLOSED", version: 3, reason: "other", reasonDetail: "用户要求关闭。" },
  }), res);
  assert.equal(res.status, 200);
  assert.equal(calls, 1);
  const res2 = mockRes();
  await handler(supportReq({
    url: "/api/write/v1/admin/support/tickets/supt_abc123/assignment",
    method: "PATCH",
    body: { assignee: null, version: 4 },
  }), res2);
  assert.equal(res2.status, 200);
  assert.equal(calls, 2);
});

test("support_write flag is independent of the money flag in both directions", async () => {
  const fetchImpl = async () => Response.json({ ok: true });
  // Money flag on, support flag off: money forwards, support is 503.
  const moneyOnly = createPortalWriteProxyHandler({ env, fetchImpl });
  const supportRes = mockRes();
  await moneyOnly(supportReq(), supportRes);
  assert.equal(supportRes.status, 503);
  assert.equal(JSON.parse(supportRes.body).error, "support_write_proxy_not_configured");
  const moneyRes = mockRes();
  await moneyOnly(req(), moneyRes);
  assert.equal(moneyRes.status, 200);
  // Support flag on, money flag off: support forwards, money is 503.
  const supportOnly = createPortalWriteProxyHandler({ env: SUPPORT_ENV, fetchImpl });
  const moneyRes2 = mockRes();
  await supportOnly(req(), moneyRes2);
  assert.equal(moneyRes2.status, 503);
  assert.equal(JSON.parse(moneyRes2.body).error, "write_proxy_not_configured");
  const supportRes2 = mockRes();
  await supportOnly(supportReq(), supportRes2);
  assert.equal(supportRes2.status, 200);
});

// Giftcard BFF (batch 2/3/4 follow-up): user redeem user_write +
// Admin giftcard_write. Bearer values built by concatenation.
const GIFT_REF = `gft_${"b".repeat(32)}`;
const GIFT_CODE = "C".repeat(32);
const giftReq = (over = {}) => ({
  url: "/api/write/v1/me/giftcard/redeem",
  method: "POST",
  headers: {
    authorization: ["Bearer", "test-user-1"].join(" "),
    "idempotency-key": "giftcard-key-0000000001",
    cookie: "session=must-not-forward",
  },
  body: { code: GIFT_CODE, channel: "web" },
  ...over,
});
const giftAdminReq = (over = {}) => ({
  url: "/api/write/v1/admin/giftcards",
  method: "POST",
  headers: {
    authorization: ADMIN_BEARER,
    cookie: "session=must-not-forward",
    origin: "https://admin.example.test",
  },
  body: {
    kind: "coins", audience: "all", title: "synthetic batch",
    totalCodes: 2, amountUnits: 100, claimWindowDays: 30,
  },
  ...over,
});

test("giftcard redeem forwards bearer + idempotency, strips cookie, passes retry-after", async () => {
  const seen = [];
  const handler = createPortalWriteProxyHandler({
    env,
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return Response.json(
        { error: { code: "giftcard_rate_limited", message: "slow down" } },
        { status: 429, headers: { "retry-after": "17" } });
    },
  });
  const res = mockRes();
  await handler(giftReq(), res);
  assert.equal(res.status, 429);
  assert.equal(res.headers["retry-after"], "17");
  assert.match(seen[0].url, /\/api\/write\/v1\/me\/giftcard\/redeem$/);
  assert.equal(seen[0].init.headers.authorization, ["Bearer", "test-user-1"].join(" "));
  assert.equal(seen[0].init.headers["idempotency-key"], "giftcard-key-0000000001");
  assert.equal(seen[0].init.headers["x-flylink-ingress-key"], "test-write-ingress-key");
  assert.equal(seen[0].init.headers.cookie, undefined);
  assert.deepEqual(JSON.parse(seen[0].init.body), { code: GIFT_CODE, channel: "web" });
  assert.equal(isPortalWriteProxyPath("/api/write/v1/me/giftcard/redeem"), true);
  // Code-only body (channel optional on the Worker) also forwards.
  const res2 = mockRes();
  await handler(giftReq({ body: { code: GIFT_CODE } }), res2);
  assert.equal(res2.status, 429);
  assert.deepEqual(JSON.parse(seen.at(-1).init.body), { code: GIFT_CODE });
});

test("giftcard redeem rejects non-whitelist, wrong method, unauthenticated, bad shape", async () => {
  let calls = 0;
  const handler = createPortalWriteProxyHandler({
    env,
    fetchImpl: async () => { calls += 1; return Response.json({ ok: true }); },
  });
  const cases = [
    [giftReq({ url: "/api/write/v1/me/giftcard/redeem/extra" }), 404],
    [giftReq({ url: "/api/write/v1/me/giftcard" }), 404],
    [giftReq({ method: "GET" }), 405],
    [giftReq({ headers: { "idempotency-key": "giftcard-key-0000000001" } }), 401],
    [giftReq({ headers: { authorization: ["Bearer", "test-user-1"].join(" ") } }), 400],
    [giftReq({ body: { code: "short", channel: "web" } }), 400],
    [giftReq({ body: { code: GIFT_CODE, channel: "tv" } }), 400],
    [giftReq({ body: { code: GIFT_CODE, channel: "web", extra: 1 } }), 400],
    [giftReq({ body: { channel: "web" } }), 400],
  ];
  for (const [request, expected] of cases) {
    const res = mockRes();
    await handler(request, res);
    assert.equal(res.status, expected, JSON.stringify(request));
  }
  assert.equal(calls, 0);
});

test("giftcard gift-email forwards bearer + idempotency, strips cookie, validates shape", async () => {
  const seen = [];
  const handler = createPortalWriteProxyHandler({
    env,
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return Response.json(
        { error: { code: "email_not_configured", message: "not configured" } },
        { status: 503 });
    },
  });
  const res = mockRes();
  await handler(giftReq({
    url: "/api/write/v1/me/giftcard/gift-email",
    body: { code: GIFT_CODE, email: "friend@example.com", message: "hi" },
  }), res);
  assert.equal(res.status, 503);
  assert.match(seen[0].url, /\/api\/write\/v1\/me\/giftcard\/gift-email$/);
  assert.equal(seen[0].init.headers.authorization, ["Bearer", "test-user-1"].join(" "));
  assert.equal(seen[0].init.headers["x-flylink-ingress-key"], "test-write-ingress-key");
  assert.equal(seen[0].init.headers.cookie, undefined);
  assert.deepEqual(JSON.parse(seen[0].init.body),
    { code: GIFT_CODE, email: "friend@example.com", message: "hi" });
  assert.equal(isPortalWriteProxyPath("/api/write/v1/me/giftcard/gift-email"), true);
  // Bad shapes never reach the relay.
  for (const body of [
    { code: "short", email: "friend@example.com" },
    { code: GIFT_CODE, email: "not-an-email" },
    { code: GIFT_CODE, email: "friend@example.com", message: "x".repeat(201) },
    { code: GIFT_CODE, email: "friend@example.com", extra: 1 },
    { code: GIFT_CODE },
  ]) {
    const bad = mockRes();
    await handler(giftReq({ url: "/api/write/v1/me/giftcard/gift-email", body }), bad);
    assert.equal(bad.status, 400, JSON.stringify(body));
  }
  assert.equal(seen.length, 1);
});

test("giftcard_write create/publish/revoke/export forward bearer only, strip cookie/origin", async () => {
  const seen = [];
  const handler = createPortalWriteProxyHandler({
    env,
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      if (url.endsWith("/export.csv")) {
        return new Response("redemption_ref,account_ref,status,created_at,credited_at\r\n", {
          status: 200,
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": `attachment; filename="giftcard-${GIFT_REF}-redemptions.csv"`,
          },
        });
      }
      return Response.json({ ok: true }, { status: 201 });
    },
  });
  let res = mockRes();
  await handler(giftAdminReq(), res);
  assert.equal(res.status, 201);
  assert.match(seen.at(-1).url, /\/api\/write\/v1\/admin\/giftcards$/);
  assert.equal(seen.at(-1).init.headers.authorization, ADMIN_BEARER);
  assert.equal(seen.at(-1).init.headers.cookie, undefined);
  assert.equal(seen.at(-1).init.headers.origin, undefined);
  assert.equal(seen.at(-1).init.headers["idempotency-key"], undefined);
  assert.deepEqual(JSON.parse(seen.at(-1).init.body), giftAdminReq().body);

  // Subscription create + caller idempotency key forwards when valid.
  res = mockRes();
  await handler(giftAdminReq({
    headers: {
      authorization: ADMIN_BEARER,
      "idempotency-key": "giftcard-admin-key-00001",
      cookie: "session=must-not-forward",
    },
    body: {
      kind: "subscription", title: "synthetic sub", totalCodes: 1,
      plan: "offerv_plan_30d_50gb_monthly_v1", nodeId: "node_sg",
    },
  }), res);
  assert.equal(res.status, 201);
  assert.equal(seen.at(-1).init.headers["idempotency-key"], "giftcard-admin-key-00001");
  assert.equal(seen.at(-1).init.headers.cookie, undefined);

  res = mockRes();
  await handler(giftAdminReq({
    url: `/api/write/v1/admin/giftcards/${GIFT_REF}/publish`, body: {},
  }), res);
  assert.equal(res.status, 201);
  assert.deepEqual(JSON.parse(seen.at(-1).init.body), {});

  res = mockRes();
  await handler(giftAdminReq({
    url: `/api/write/v1/admin/giftcards/${GIFT_REF}/revoke`,
    body: { reason: "synthetic revoke" },
  }), res);
  assert.equal(res.status, 201);
  assert.deepEqual(JSON.parse(seen.at(-1).init.body), { reason: "synthetic revoke" });

  res = mockRes();
  await handler(giftAdminReq({
    url: `/api/write/v1/admin/giftcards/${GIFT_REF}/export.csv`,
    method: "GET", body: undefined,
  }), res);
  assert.equal(res.status, 200);
  assert.match(res.headers["content-type"], /text\/csv/);
  assert.match(res.headers["content-disposition"], /redemptions\.csv/);
  assert.equal(seen.at(-1).init.method, "GET");
  assert.equal(seen.at(-1).init.body, undefined);
  assert.equal(seen.at(-1).init.headers.cookie, undefined);
  assert.equal(isPortalWriteProxyPath("/api/write/v1/admin/giftcards"), true);
  assert.equal(isPortalWriteProxyPath(`/api/write/v1/admin/giftcards/${GIFT_REF}/publish`), true);
  assert.equal(isPortalWriteProxyPath(`/api/write/v1/admin/giftcards/${GIFT_REF}/export.csv`), true);
});

test("giftcard_write rejects non-whitelist, wrong method, unauthenticated, bad shape", async () => {
  let calls = 0;
  const handler = createPortalWriteProxyHandler({
    env,
    fetchImpl: async () => { calls += 1; return Response.json({ ok: true }); },
  });
  const cases = [
    [giftAdminReq({ url: "/api/write/v1/admin/giftcards/not-a-ref/publish", body: {} }), 404],
    [giftAdminReq({ url: `/api/write/v1/admin/giftcards/${GIFT_REF}/delete`, body: {} }), 404],
    [giftAdminReq({ url: `/api/write/v1/admin/giftcards/${GIFT_REF}`, method: "GET", body: undefined }), 404],
    [giftAdminReq({ method: "GET", body: undefined }), 405],
    [giftAdminReq({ url: `/api/write/v1/admin/giftcards/${GIFT_REF}/export.csv`, method: "POST", body: {} }), 405],
    [giftAdminReq({ headers: {} }), 401],
    [giftAdminReq({ headers: { authorization: ADMIN_BEARER, "idempotency-key": "bad" } }), 400],
    [giftAdminReq({ body: { kind: "coins", title: "x", totalCodes: 0, amountUnits: 1 } }), 400],
    [giftAdminReq({ body: { kind: "coins", title: "x", totalCodes: 1 } }), 400],
    [giftAdminReq({ body: { kind: "coins", title: "x", totalCodes: 1, amountUnits: 1, plan: "p" } }), 400],
    [giftAdminReq({ body: { kind: "subscription", title: "x", totalCodes: 1, plan: "p" } }), 400],
    [giftAdminReq({ body: { ...giftAdminReq().body, extra: 1 } }), 400],
    [giftAdminReq({ url: `/api/write/v1/admin/giftcards/${GIFT_REF}/publish`, body: { x: 1 } }), 400],
    [giftAdminReq({ url: `/api/write/v1/admin/giftcards/${GIFT_REF}/revoke`, body: {} }), 400],
  ];
  for (const [request, expected] of cases) {
    const res = mockRes();
    await handler(request, res);
    assert.equal(res.status, expected, JSON.stringify(request));
  }
  assert.equal(calls, 0);
  // Money flag off: giftcard_write is fail-closed like admin_write.
  const off = createPortalWriteProxyHandler({
    env: { PORTAL_WRITE_RELAY_INGRESS_KEY: "k" },
    fetchImpl: async () => { calls += 1; return Response.json({ ok: true }); },
  });
  const res = mockRes();
  await off(giftAdminReq(), res);
  assert.equal(res.status, 503);
  assert.equal(calls, 0);
});

test("giftcard preview forwards unauthenticated, sets resolved client IP, strips browser headers", async () => {
  const seen = [];
  const handler = createPortalWriteProxyHandler({
    env,
    resolveClientIpFn: () => "203.0.113.7",
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return Response.json(
        { error: { code: "rate_limited", message: "rate limit exceeded" } },
        { status: 429, headers: { "retry-after": "60" } });
    },
  });
  const res = mockRes();
  await handler({
    url: "/api/write/v1/giftcard/preview",
    method: "POST",
    headers: {
      authorization: ["Bearer", "browser-token"].join(" "),
      cookie: "session=browser",
      "idempotency-key": "browser-key-0000000001",
      "x-flylink-client-ip": "198.51.100.9",
    },
    body: { code: GIFT_CODE },
  }, res);
  assert.equal(res.status, 429);
  assert.equal(res.headers["retry-after"], "60");
  assert.match(seen[0].url, /\/api\/write\/v1\/giftcard\/preview$/);
  assert.equal(seen[0].init.headers.authorization, undefined);
  assert.equal(seen[0].init.headers.cookie, undefined);
  assert.equal(seen[0].init.headers["idempotency-key"], undefined);
  // Resolved IP wins; the browser-supplied header is never copied.
  assert.equal(seen[0].init.headers["x-flylink-client-ip"], "203.0.113.7");
  assert.equal(seen[0].init.headers["x-flylink-ingress-key"], "test-write-ingress-key");
  assert.deepEqual(JSON.parse(seen[0].init.body), { code: GIFT_CODE });
  assert.equal(isPortalWriteProxyPath("/api/write/v1/giftcard/preview"), true);
});

test("giftcard preview generic bad shape, wrong method, flag off; subscription audience unified", async () => {
  let calls = 0;
  const handler = createPortalWriteProxyHandler({
    env,
    resolveClientIpFn: () => "203.0.113.8",
    fetchImpl: async () => { calls += 1; return Response.json({ ok: true }, { status: 201 }); },
  });
  for (const body of [{ code: "short" }, { code: GIFT_CODE, extra: 1 }, {}]) {
    const res = mockRes();
    await handler({
      url: "/api/write/v1/giftcard/preview", method: "POST", headers: {}, body,
    }, res);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.deepEqual(JSON.parse(res.body), {
      error: { code: "giftcard_code_invalid", message: "code is invalid or expired" },
    });
  }
  const wrongMethod = mockRes();
  await handler({
    url: "/api/write/v1/giftcard/preview", method: "GET", headers: {}, body: undefined,
  }, wrongMethod);
  assert.equal(wrongMethod.status, 405);
  assert.equal(calls, 0);

  // Money flag off: preview absent/fail-closed like redeem.
  const off = createPortalWriteProxyHandler({
    env: { PORTAL_WRITE_RELAY_INGRESS_KEY: "k" },
    fetchImpl: async () => { calls += 1; return Response.json({ ok: true }); },
  });
  const offRes = mockRes();
  await off({
    url: "/api/write/v1/giftcard/preview", method: "POST",
    headers: {}, body: { code: GIFT_CODE },
  }, offRes);
  assert.equal(offRes.status, 503);
  assert.equal(calls, 0);

  // Subscription create with unregistered/all audience forwards;
  // unknown audience rejects at the BFF for both kinds.
  for (const audience of ["unregistered", "all", "registered"]) {
    const res = mockRes();
    await handler(giftAdminReq({
      body: {
        kind: "subscription", audience, title: "synthetic sub", totalCodes: 1,
        plan: "offerv_plan_30d_50gb_monthly_v1", nodeId: "node_sg",
      },
    }), res);
    assert.equal(res.status, 201, audience);
  }
  for (const body of [
    { kind: "subscription", audience: "vip", title: "x", totalCodes: 1,
      plan: "offerv_plan_30d_50gb_monthly_v1", nodeId: "node_sg" },
    { kind: "coins", audience: "vip", title: "x", totalCodes: 1, amountUnits: 1 },
  ]) {
    const res = mockRes();
    await handler(giftAdminReq({ body }), res);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
});
