import assert from "node:assert/strict";
import test from "node:test";
import {
  createPortalReadProxyHandler,
  isPortalReadProxyPath,
  PORTAL_READ_PROXY_PATHS,
} from "../routes/portal-read-proxy.mjs";

function mockRes() {
  return {
    status: 0,
    headers: {},
    body: "",
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(body) {
      this.body = body;
    },
  };
}

const env = { PORTAL_READ_RELAY_INGRESS_KEY: "test-ingress-key" };

test("whitelisted GET forwards bearer + ingress key", async () => {
  let seen;
  const handler = createPortalReadProxyHandler({
    env,
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const res = mockRes();
  await handler(
    { url: "/api/read/v1/me", method: "GET", headers: { authorization: "Bearer abc.def" } },
    res,
  );
  assert.equal(res.status, 200);
  assert.match(seen.url, /\/api\/read\/v1\/me$/);
  assert.equal(seen.init.headers.authorization, "Bearer abc.def");
  assert.equal(seen.init.headers["x-flylink-ingress-key"], "test-ingress-key");
});

test("non-whitelisted path 404, POST 405, no bearer 401", async () => {
  const handler = createPortalReadProxyHandler({
    env,
    fetchImpl: async () => new Response("{}", { status: 200 }),
  });
  for (const [req, expected] of [
    [{ url: "/api/read/v1/accounts", method: "GET", headers: { authorization: "Bearer a.b" } }, 404],
    [{ url: "/api/read/v1/me", method: "POST", headers: { authorization: "Bearer a.b" } }, 405],
    [{ url: "/api/read/v1/me", method: "GET", headers: {} }, 401],
  ]) {
    const res = mockRes();
    await handler(req, res);
    assert.equal(res.status, expected);
  }
});

test("unconfigured ingress key fails closed 503", async () => {
  const handler = createPortalReadProxyHandler({
    env: {},
    fetchImpl: async () => new Response("{}", { status: 200 }),
  });
  const res = mockRes();
  await handler(
    { url: "/api/read/v1/me", method: "GET", headers: { authorization: "Bearer a.b" } },
    res,
  );
  assert.equal(res.status, 503);
});

import { createApp } from "../app.mjs";
import { listen } from "./helpers/listen.mjs";

function appState() {
  return {
    rootDir: new URL("../../", import.meta.url).pathname,
    consoleToken: "secret",
    proxyConfig: { servers: [], pingHosts: [], nginx: {} },
    services: {},
    subscriptions: {},
    security: {},
  };
}

test("app mounts BFF only when ingress key configured", async () => {
  const seen = [];
  const app = createApp(appState(), {
    portalReadProxyEnv: { PORTAL_READ_RELAY_INGRESS_KEY: "test-ingress-key" },
    portalReadProxyFetch: async (url, init) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ account: { id: "acct-synth-1" } }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    },
  });
  const { server, baseUrl } = await listen(app);
  try {
    const ok = await fetch(`${baseUrl}/api/read/v1/me`, {
      headers: { authorization: "Bearer synthetic-token" },
    });
    assert.equal(ok.status, 200);
    assert.equal(seen[0].init.headers["x-flylink-ingress-key"], "test-ingress-key");
    const noBearer = await fetch(`${baseUrl}/api/read/v1/me`);
    assert.equal(noBearer.status, 401);
  } finally {
    server.close();
  }
});

test("app without ingress key does not mount BFF (auth gate answers)", async () => {
  const app = createApp(appState(), { portalReadProxyEnv: {} });
  const { server, baseUrl } = await listen(app);
  try {
    const res = await fetch(`${baseUrl}/api/read/v1/me`, {
      headers: { authorization: "Bearer synthetic-token" },
    });
    assert.notEqual(res.status, 200);
  } finally {
    server.close();
  }
});

test("whitelist mirrors the full Worker read surface (18 fixed + 7 ref routes)", async () => {
  assert.equal(PORTAL_READ_PROXY_PATHS.length, 18);
  for (const path of [
    "/api/read/v1/me/wallet/ledger",
    "/api/read/v1/catalog/offers",
    "/api/read/v1/me/commerce/orders",
    "/api/read/v1/me/recharge/orders",
    "/api/read/v1/me/referral/profile",
    "/api/read/v1/me/referral/performance",
    "/api/read/v1/me/ads-consent",
    "/api/read/v1/me/plan-switches",
    "/api/read/v1/me/plan-switch/state",
    "/api/read/v1/me/deferred/transitions",
    "/api/read/v1/me/usage",
    "/api/read/v1/me/subscription/requests",
    "/api/read/v1/recharge/offers",
    "/api/read/v1/catalog/offers/offer-1",
    "/api/read/v1/me/commerce/orders/order-1",
    "/api/read/v1/me/recharge/orders/order-1",
    "/api/read/v1/me/deferred/transitions/transition-1",
    // Support Center Admin reads (FL-SUPPORT-CENTER-002).
    "/api/read/v1/admin/support/tickets",
    "/api/read/v1/admin/support/tickets/supt_abc123",
    "/api/read/v1/admin/support/tickets/supt_abc123/events",
    // Support Center user reads (list filters status/category/q).
    "/api/read/v1/me/support-requests",
    "/api/read/v1/me/support-requests/supt_abc123",
  ]) {
    assert.equal(isPortalReadProxyPath(path), true, path);
  }
  for (const path of [
    "/api/read/v1/me/checkout/confirm",
    "/api/read/v1/me/commerce/orders/order-1/subscription",
    "/api/read/v1/accounts",
    "/api/read/v1/me/security/current",
  ]) {
    assert.equal(isPortalReadProxyPath(path), false, path);
  }
  // Expanded route forwards with limit; unknown query is rejected.
  const seen = [];
  const handler = createPortalReadProxyHandler({
    env,
    fetchImpl: async (url) => {
      seen.push(url);
      return new Response(JSON.stringify({ entries: [] }), { status: 200 });
    },
  });
  const ok = mockRes();
  await handler(
    { url: "/api/read/v1/me/wallet/ledger?limit=20", method: "GET", headers: { authorization: "Bearer tok" } },
    ok,
  );
  assert.equal(ok.status, 200);
  assert.match(seen[0], /\/api\/read\/v1\/me\/wallet\/ledger\?limit=20$/);
  for (const url of [
    "/api/read/v1/me/wallet/ledger?limit=0",
    "/api/read/v1/me/wallet/ledger?limit=101",
    "/api/read/v1/me/wallet/ledger?afterEntryRef=x",
    "/api/read/v1/me?accountId=other",
  ]) {
    const res = mockRes();
    await handler({ url, method: "GET", headers: { authorization: "Bearer tok" } }, res);
    assert.equal(res.status, 404, url);
  }
  const post = mockRes();
  await handler(
    { url: "/api/read/v1/me/commerce/orders", method: "POST", headers: { authorization: "Bearer tok" } },
    post,
  );
  assert.equal(post.status, 405);
});

test("commerce orders cursor query forwards, malformed cursor 404", async () => {
  let seen;
  const handler = createPortalReadProxyHandler({
    env,
    fetchImpl: async (url) => {
      seen = url;
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const ok = mockRes();
  await handler({
    url: "/api/read/v1/me/commerce/orders?limit=25&afterCreatedAt=2026-01-02T00%3A00%3A00.000Z&afterOrderRef=ord-1",
    method: "GET", headers: { authorization: "Bearer abc.def" },
  }, ok);
  assert.equal(ok.status, 200);
  assert.match(seen, /afterCreatedAt=2026-01-02T00%3A00%3A00\.000Z&afterOrderRef=ord-1$/);
  const bad = mockRes();
  await handler({
    url: "/api/read/v1/me/commerce/orders?limit=25&afterCreatedAt=nope&afterOrderRef=ord-1",
    method: "GET", headers: { authorization: "Bearer abc.def" },
  }, bad);
  assert.equal(bad.status, 404);
});
