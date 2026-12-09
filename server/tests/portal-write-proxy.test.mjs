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
