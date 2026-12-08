import assert from "node:assert/strict";
import test from "node:test";
import { createPortalReadProxyHandler } from "../routes/portal-read-proxy.mjs";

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
