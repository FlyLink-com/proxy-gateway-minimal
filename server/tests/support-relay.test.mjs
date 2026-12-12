// Support Center BFF relay tests (06 文档测试矩阵 T-03 的 BFF 部分、
// T-14/T-18/T-20 的 Server 部分)。
//
// 覆盖: Admin 同源入口 /api/admin/platform/support/* 的 capability
// 门禁 + 经 read/write 代理到 relay 的转发 (路径、查询串、
// Idempotency-Key、错误原样透传); 读代理的 support 查询白名单;
// admin-authorization 的 support_agent 角色与六项 capability 铸造。
// Bearer 值用拼接构造 (不在源码里写字面量)。
import assert from "node:assert/strict";
import test from "node:test";
import { createSign, generateKeyPairSync } from "node:crypto";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { adminPlatformRoutes } from "../routes/admin-platform.mjs";
import { createAdminSessionGatewayMiddleware } from "../routes/admin-auth.mjs";
import { resetAdminCognitoJwksCacheForTests } from "../services/platform/admin-cognito-verifier.mjs";
import {
  createPortalReadProxyHandler,
  isPortalReadProxyPath,
} from "../routes/portal-read-proxy.mjs";
import {
  createAdminPrincipal,
  authorizeAdmin,
} from "../services/platform/admin-authorization.mjs";
import { listen } from "./helpers/listen.mjs";

const ADMIN_BEARER = ["Bearer", "test-admin-1"].join(" ");
const RELAY_ENV = {
  PORTAL_SUPPORT_WRITE_ENABLED: "true",
  PORTAL_WRITE_RELAY_INGRESS_KEY: "test-write-ingress-key",
  PORTAL_READ_RELAY_INGRESS_KEY: "test-read-ingress-key",
};

function principal(role) {
  return createAdminPrincipal({
    session: {
      status: "active",
      operatorRef: `op-${role}`,
      sessionRef: `sess-${role}`,
      issuedAt: "2026-12-11T00:00:00.000Z",
      expiresAt: "2026-12-11T01:00:00.000Z",
    },
    role,
  });
}

async function buildApp(t, { testPrincipal, env = RELAY_ENV, upstream = null } = {}) {
  const seen = [];
  let upstreamResponse = upstream ?? { status: 200, body: { ok: true } };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (testPrincipal !== undefined) req.adminPrincipal = testPrincipal;
    // Simulate the session gateway's contract: it preserves the
    // verified Cognito Bearer on req.adminCognitoAuthorization and
    // replaces the Authorization header with the console token. The
    // real gateway is covered by the integration test below.
    if (req.headers.authorization) {
      req.adminCognitoAuthorization = req.headers.authorization;
      req.headers.authorization = ["Bearer", "test-console-token"].join(" ");
    }
    next();
  });
  app.use(adminPlatformRoutes({ platform: {} }, {
    portalProxyEnv: env,
    portalProxyFetch: async (url, init) => {
      seen.push({ url, init });
      return new Response(JSON.stringify(upstreamResponse.body), {
        status: upstreamResponse.status,
        headers: { "content-type": "application/json" },
      });
    },
  }));
  const { server, baseUrl } = await listen(app);
  t.after(() => server.close());
  return {
    baseUrl,
    seen,
    setUpstream(next) { upstreamResponse = next; },
  };
}

async function get(baseUrl, path, { bearer = ADMIN_BEARER } = {}) {
  const headers = {};
  if (bearer) headers.authorization = bearer;
  const res = await fetch(`${baseUrl}${path}`, { headers });
  return { status: res.status, json: await res.json().catch(() => null) };
}

async function send(baseUrl, path, { method, body, key = "support-key-0000000001" } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: ADMIN_BEARER,
      "content-type": "application/json",
      "idempotency-key": key,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

test("admin platform support reads relay to the Worker read surface with the query forwarded", async (t) => {
  const { baseUrl, seen } = await buildApp(t, { testPrincipal: principal("super_admin") });
  const res = await get(baseUrl, "/api/admin/platform/support/tickets?status=OPEN&limit=20");
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  assert.match(seen[0].url, /\/api\/read\/v1\/admin\/support\/tickets\?status=OPEN&limit=20$/);
  assert.equal(seen[0].init.method, "GET");
  assert.equal(seen[0].init.headers.authorization, ADMIN_BEARER);
  assert.equal(seen[0].init.headers["x-flylink-ingress-key"], "test-read-ingress-key");
  const detail = await get(baseUrl, "/api/admin/platform/support/tickets/supt_abc123");
  assert.equal(detail.status, 200);
  assert.match(seen[1].url, /\/api\/read\/v1\/admin\/support\/tickets\/supt_abc123$/);
  const events = await get(baseUrl, "/api/admin/platform/support/tickets/supt_abc123/events?limit=5");
  assert.equal(events.status, 200);
  assert.match(seen[2].url, /\/api\/read\/v1\/admin\/support\/tickets\/supt_abc123\/events\?limit=5$/);
});

test("admin platform support writes relay through support_write; Worker errors pass through unchanged", async (t) => {
  const { baseUrl, seen, setUpstream } = await buildApp(t, { testPrincipal: principal("super_admin") });
  const res = await send(baseUrl, "/api/admin/platform/support/tickets/supt_abc123/messages", {
    method: "POST",
    body: { message: "您好，已收到您的工单，正在处理中。", visibility: "user" },
  });
  assert.equal(res.status, 200);
  assert.equal(seen.length, 1);
  assert.match(seen[0].url, /\/api\/write\/v1\/admin\/support\/tickets\/supt_abc123\/messages$/);
  assert.equal(seen[0].init.method, "POST");
  assert.equal(seen[0].init.headers.authorization, ADMIN_BEARER);
  assert.equal(seen[0].init.headers["idempotency-key"], "support-key-0000000001");
  assert.equal(seen[0].init.headers["x-flylink-ingress-key"], "test-write-ingress-key");
  assert.equal(seen[0].init.headers.cookie, undefined);
  assert.deepEqual(JSON.parse(seen[0].init.body), {
    message: "您好，已收到您的工单，正在处理中。", visibility: "user",
  });
  const statusRes = await send(baseUrl, "/api/admin/platform/support/tickets/supt_abc123/status", {
    method: "POST",
    body: { status: "CLOSED", version: 3, reason: "resolved" },
  });
  assert.equal(statusRes.status, 200);
  const assignRes = await send(baseUrl, "/api/admin/platform/support/tickets/supt_abc123/assignment", {
    method: "PATCH",
    body: { assignee: "support_agent:2", version: 4 },
  });
  assert.equal(assignRes.status, 200);
  // Worker 409 passes through verbatim: same status, same body, no
  // bareError rewrite, no downgrade.
  setUpstream({
    status: 409,
    body: { error: { code: "state_conflict", message: "illegal status transition: CLOSED -> RESOLVED" } },
  });
  const conflict = await send(baseUrl, "/api/admin/platform/support/tickets/supt_abc123/status", {
    method: "POST",
    body: { status: "RESOLVED", version: 5 },
  });
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.json, {
    error: { code: "state_conflict", message: "illegal status transition: CLOSED -> RESOLVED" },
  });
});

test("capability gates: plain admin reads but cannot write; support_agent cannot assign or write internal notes", async (t) => {
  const { baseUrl, seen } = await buildApp(t, { testPrincipal: principal("admin") });
  const list = await get(baseUrl, "/api/admin/platform/support/tickets");
  assert.equal(list.status, 200);
  const status = await send(baseUrl, "/api/admin/platform/support/tickets/supt_abc123/status", {
    method: "POST",
    body: { status: "IN_PROGRESS", version: 1 },
  });
  assert.equal(status.status, 403);
  assert.equal(status.json.error, "admin_capability_required");
  assert.equal(status.json.capability, "support.tickets.status.write");
  const assign = await send(baseUrl, "/api/admin/platform/support/tickets/supt_abc123/assignment", {
    method: "PATCH",
    body: { assignee: "support_agent:1", version: 1 },
  });
  assert.equal(assign.status, 403);
  assert.equal(seen.length, 1, "blocked writes never reach the relay");

  const agentApp = await buildApp(t, { testPrincipal: principal("support_agent") });
  const reply = await send(agentApp.baseUrl, "/api/admin/platform/support/tickets/supt_abc123/messages", {
    method: "POST",
    body: { message: "您好，正在处理您的工单。" },
  });
  assert.equal(reply.status, 200);
  const internal = await send(agentApp.baseUrl, "/api/admin/platform/support/tickets/supt_abc123/messages", {
    method: "POST",
    body: { message: "内部备注：这条不应该能发。", visibility: "internal" },
  });
  assert.equal(internal.status, 403);
  assert.equal(internal.json.capability, "support.internal_notes.write");
  const agentAssign = await send(agentApp.baseUrl, "/api/admin/platform/support/tickets/supt_abc123/assignment", {
    method: "PATCH",
    body: { assignee: "support_agent:1", version: 1 },
  });
  assert.equal(agentAssign.status, 403);
  assert.equal(agentAssign.json.capability, "support.tickets.assign");
});

test("no admin principal -> 401; support flag off -> 503 for writes only", async (t) => {
  const { baseUrl } = await buildApp(t, { testPrincipal: undefined });
  const res = await get(baseUrl, "/api/admin/platform/support/tickets");
  assert.equal(res.status, 401);
  assert.equal(res.json.error, "admin_authentication_required");

  const offEnv = {
    PORTAL_WRITE_RELAY_INGRESS_KEY: "test-write-ingress-key",
    PORTAL_READ_RELAY_INGRESS_KEY: "test-read-ingress-key",
  };
  const off = await buildApp(t, { testPrincipal: principal("super_admin"), env: offEnv });
  const write = await send(off.baseUrl, "/api/admin/platform/support/tickets/supt_abc123/messages", {
    method: "POST",
    body: { message: "开关关闭时写入必须被拒绝。" },
  });
  assert.equal(write.status, 503);
  assert.equal(write.json.error, "support_write_proxy_not_configured");
  const read = await get(off.baseUrl, "/api/admin/platform/support/tickets");
  assert.equal(read.status, 200, "reads use the independent read ingress key");
});

test("read proxy support paths: query allowlist enforced at the BFF", async () => {
  function mockRes() {
    return {
      status: 0, headers: {}, body: "",
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(body) { this.body = body; },
    };
  }
  const env = { PORTAL_READ_RELAY_INGRESS_KEY: "test-read-ingress-key" };
  let seen;
  const handler = createPortalReadProxyHandler({
    env,
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return new Response(JSON.stringify({ items: [] }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    },
  });
  const headers = { authorization: ADMIN_BEARER };
  let res = mockRes();
  await handler({ url: "/api/read/v1/admin/support/tickets?status=OPEN&limit=20", method: "GET", headers }, res);
  assert.equal(res.status, 200);
  assert.match(seen.url, /\/api\/read\/v1\/admin\/support\/tickets\?status=OPEN&limit=20$/);
  // Upgrade filters/search (0023) forward in canonical order.
  res = mockRes();
  await handler({ url: "/api/read/v1/admin/support/tickets?urgency=critical&platform=android&q=abc&category=other", method: "GET", headers }, res);
  assert.equal(res.status, 200);
  assert.match(seen.url, /\/api\/read\/v1\/admin\/support\/tickets\?category=other&urgency=critical&platform=android&q=abc$/);
  res = mockRes();
  await handler({ url: "/api/read/v1/admin/support/tickets?urgency=high", method: "GET", headers }, res);
  assert.equal(res.status, 404);
  res = mockRes();
  await handler({ url: "/api/read/v1/admin/support/tickets?platform=linux", method: "GET", headers }, res);
  assert.equal(res.status, 404);
  res = mockRes();
  await handler({ url: "/api/read/v1/admin/support/tickets?foo=bar", method: "GET", headers }, res);
  assert.equal(res.status, 404);
  res = mockRes();
  await handler({ url: "/api/read/v1/admin/support/tickets?status=BOGUS", method: "GET", headers }, res);
  assert.equal(res.status, 404);
  res = mockRes();
  await handler({ url: "/api/read/v1/admin/support/tickets/supt_abc123/events?limit=5", method: "GET", headers }, res);
  assert.equal(res.status, 200);
  assert.match(seen.url, /\/api\/read\/v1\/admin\/support\/tickets\/supt_abc123\/events\?limit=5$/);
  res = mockRes();
  await handler({ url: "/api/read/v1/admin/support/tickets/supt_abc123/events?status=OPEN", method: "GET", headers }, res);
  assert.equal(res.status, 404, "detail/events accept pagination only, not filters");
  assert.equal(isPortalReadProxyPath("/api/read/v1/admin/support/tickets"), true);
  assert.equal(isPortalReadProxyPath("/api/read/v1/admin/support/tickets/supt_abc123/events"), true);
  // User ticket list filters (status/category/q) forward in canonical
  // order; Admin-only keys and bad values fail closed here.
  res = mockRes();
  await handler({ url: "/api/read/v1/me/support-requests?q=abc&category=other&status=OPEN&limit=20", method: "GET", headers }, res);
  assert.equal(res.status, 200);
  assert.match(seen.url, /\/api\/read\/v1\/me\/support-requests\?status=OPEN&category=other&q=abc&limit=20$/);
  res = mockRes();
  await handler({ url: "/api/read/v1/me/support-requests/supt_abc123?limit=5", method: "GET", headers }, res);
  assert.equal(res.status, 200);
  assert.match(seen.url, /\/api\/read\/v1\/me\/support-requests\/supt_abc123\?limit=5$/);
  for (const bad of [
    "/api/read/v1/me/support-requests?urgency=urgent",
    "/api/read/v1/me/support-requests?category=bogus",
    "/api/read/v1/me/support-requests?status=BOGUS",
    "/api/read/v1/me/support-requests/supt_abc123?status=OPEN",
  ]) {
    res = mockRes();
    await handler({ url: bad, method: "GET", headers }, res);
    assert.equal(res.status, 404, bad);
  }
  assert.equal(isPortalReadProxyPath("/api/read/v1/me/support-requests"), true);
  assert.equal(isPortalReadProxyPath("/api/read/v1/me/support-requests/supt_abc123"), true);
});

test("admin-authorization mints the six support capabilities by role; wallet.write never implies support", () => {
  const admin = principal("admin");
  assert.ok(admin.capabilities.includes("support.tickets.read"));
  assert.equal(admin.capabilities.includes("support.tickets.reply"), false);
  assert.equal(admin.capabilities.includes("wallet.write"), false);
  const agent = principal("support_agent");
  assert.deepEqual([...agent.capabilities].sort(), [
    "support.tickets.read",
    "support.tickets.reply",
    "support.tickets.status.write",
  ]);
  assert.equal(agent.capabilities.includes("support.tickets.assign"), false);
  assert.equal(agent.capabilities.includes("support.internal_notes.read"), false);
  const superAdmin = principal("super_admin");
  for (const capability of [
    "support.tickets.read",
    "support.tickets.reply",
    "support.tickets.status.write",
    "support.tickets.assign",
    "support.internal_notes.read",
    "support.internal_notes.write",
    "wallet.write",
  ]) {
    assert.ok(superAdmin.capabilities.includes(capability), capability);
  }
  assert.equal(authorizeAdmin({ principal: agent, capability: "support.tickets.assign" }).allowed, false);
  assert.equal(authorizeAdmin({ principal: agent, capability: "support.tickets.reply" }).allowed, true);
  assert.equal(authorizeAdmin({ principal: admin, capability: "wallet.write" }).allowed, false);
  assert.equal(createAdminPrincipal({
    session: {
      status: "active", operatorRef: "op-x", sessionRef: "sess-x",
      issuedAt: "2026-12-11T00:00:00.000Z", expiresAt: "2026-12-11T01:00:00.000Z",
    },
    role: "viewer",
  }), null);
});

// B-05 regression: through the real session gateway, the support relay
// must forward the original Cognito Admin Bearer (the Worker verifies
// it against the Admin pool + cognito-admin binding), never the BWH
// console token the gateway substitutes into the Authorization header.
const GW_ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_AdminPool";
const GW_SUB = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const gwKeyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const gwJwk = {
  ...gwKeyPair.publicKey.export({ format: "jwk" }),
  kid: "admin-key", kty: "RSA", use: "sig", alg: "RS256",
};
function gwToken() {
  const nowS = Math.floor(Date.now() / 1000);
  const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
  const h = b64({ alg: "RS256", kid: "admin-key", typ: "JWT" });
  const p = b64({
    sub: GW_SUB, iss: GW_ISSUER, client_id: "adminclient123",
    token_use: "access", auth_time: nowS - 60, iat: nowS - 60, exp: nowS + 900,
  });
  const sign = createSign("RSA-SHA256");
  sign.update(`${h}.${p}`);
  return `${h}.${p}.${sign.sign(gwKeyPair.privateKey).toString("base64url")}`;
}

async function buildGatewayApp(t, { adminAuth = null } = {}) {
  const seen = [];
  const app = express();
  app.use(express.json());
  // Rate-limit the test app like production mounts do (CodeQL
  // js/missing-rate-limiting); the gateway performs authorization.
  app.use(rateLimit({ windowMs: 60_000, limit: 100, standardHeaders: "draft-7", legacyHeaders: false }));
  app.use("/api/admin", createAdminSessionGatewayMiddleware({
    adminAuth,
    consoleToken: "test-console-token",
    adminCognitoEnv: {
      COGNITO_ADMIN_ISSUER: GW_ISSUER,
      COGNITO_ADMIN_CLIENT_IDS: "adminclient123",
      COGNITO_ADMIN_SUBJECTS: GW_SUB,
    },
    adminCognitoFetch: async () => new Response(
      JSON.stringify({ keys: [gwJwk] }),
      { headers: { "content-type": "application/json" } },
    ),
  }));
  app.use(adminPlatformRoutes({ platform: {} }, {
    portalProxyEnv: RELAY_ENV,
    portalProxyFetch: async (url, init) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    },
  }));
  const { server, baseUrl } = await listen(app);
  t.after(() => server.close());
  return { baseUrl, seen };
}

test("gateway integration: support relay forwards the Cognito Bearer, not the console token", async (t) => {
  resetAdminCognitoJwksCacheForTests();
  const { baseUrl, seen } = await buildGatewayApp(t);
  const cognitoBearer = ["Bearer", gwToken()].join(" ");
  const list = await get(baseUrl, "/api/admin/platform/support/tickets", { bearer: cognitoBearer });
  assert.equal(list.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].init.headers.authorization, cognitoBearer);
  const reply = await fetch(`${baseUrl}/api/admin/platform/support/tickets/supt_abc123/messages`, {
    method: "POST",
    headers: {
      authorization: cognitoBearer,
      "content-type": "application/json",
      "idempotency-key": "support-key-0000000002",
    },
    body: JSON.stringify({ message: "您好，已收到您的工单，正在处理中。" }),
  });
  assert.equal(reply.status, 200);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].init.headers.authorization, cognitoBearer);
  assert.ok(!JSON.stringify(seen).includes("test-console-token"));
});

test("gateway integration: cookie-only session cannot relay support (no Cognito Bearer)", async (t) => {
  resetAdminCognitoJwksCacheForTests();
  const cookieSession = {
    status: "active",
    operatorRef: "op-cookie",
    sessionRef: "sess-cookie",
    issuedAt: "2026-12-11T00:00:00.000Z",
    expiresAt: "2026-12-11T01:00:00.000Z",
  };
  const { baseUrl, seen } = await buildGatewayApp(t, {
    adminAuth: { authenticateCookie: () => cookieSession },
  });
  const res = await fetch(`${baseUrl}/api/admin/platform/support/tickets`, {
    headers: { cookie: "session=test-cookie" },
  });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "admin_cognito_bearer_required" });
  assert.equal(seen.length, 0, "console token is never relayed to the Worker");
});
