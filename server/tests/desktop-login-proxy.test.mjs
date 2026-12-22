// Desktop web-login callback on the BWH write proxy
// (2026-12-22 contract): independent DESKTOP_WEB_LOGIN_ENABLED
// flag (money flag neither opens nor is required), confirm
// forwards Bearer + Idempotency-Key, redeem/refresh/revoke
// forward neither Bearer nor cookie, field whitelist per action.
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
  DESKTOP_WEB_LOGIN_ENABLED: "true",
  PORTAL_WRITE_RELAY_INGRESS_KEY: "test-write-ingress-key",
};
const B64 = Buffer.alloc(32, 7).toString("base64url");
const confirmBody = {
  state: B64, codeChallenge: Buffer.alloc(32, 8).toString("base64url"),
  redirectPort: 49152, email: "user@example.com",
};
const req = (over = {}) => ({
  url: "/api/write/v1/desktop-login/confirm",
  method: "POST",
  headers: {
    authorization: "Bearer cognito-token",
    "idempotency-key": "confirm-key-0000000001",
    cookie: "session=secret",
  },
  body: confirmBody,
  ...over,
});
const okFetch = (seen) => async (url, init) => {
  seen.push({ url, init });
  return Response.json({ ok: true });
};

test("confirm forwards bearer + idempotency + ingress, strips cookie", async () => {
  const seen = [];
  const handler = createPortalWriteProxyHandler({ env, fetchImpl: okFetch(seen) });
  const res = mockRes();
  await handler(req(), res);
  assert.equal(res.status, 200);
  assert.match(seen[0].url, /\/api\/write\/v1\/desktop-login\/confirm$/);
  assert.equal(seen[0].init.headers.authorization, "Bearer cognito-token");
  assert.equal(seen[0].init.headers["idempotency-key"], "confirm-key-0000000001");
  assert.equal(seen[0].init.headers["x-flylink-ingress-key"],
    "test-write-ingress-key");
  assert.equal(seen[0].init.headers.cookie, undefined);
  assert.deepEqual(JSON.parse(seen[0].init.body), confirmBody);
  for (const action of ["confirm", "redeem", "refresh", "revoke"]) {
    assert.equal(isPortalWriteProxyPath(
      `/api/write/v1/desktop-login/${action}`), true, action);
  }
  assert.equal(isPortalWriteProxyPath("/api/write/v1/desktop-login/other"), false);
});

test("redeem/refresh/revoke forward no bearer, cookie or idempotency", async () => {
  const seen = [];
  const handler = createPortalWriteProxyHandler({ env, fetchImpl: okFetch(seen) });
  const cases = [
    ["/api/write/v1/desktop-login/redeem",
      { code: B64, codeVerifier: B64, state: B64 }],
    ["/api/write/v1/desktop-login/refresh", { refreshToken: `fldtr_${B64}` }],
    ["/api/write/v1/desktop-login/revoke", { refreshToken: `fldtr_${B64}` }],
  ];
  for (const [url, body] of cases) {
    const res = mockRes();
    // Even a caller that sends auth headers gets none forwarded.
    await handler(req({ url, body }), res);
    assert.equal(res.status, 200, url);
    const { headers } = seen.at(-1).init;
    assert.equal(headers.authorization, undefined, url);
    assert.equal(headers.cookie, undefined, url);
    assert.equal(headers["idempotency-key"], undefined, url);
    assert.equal(headers["x-flylink-ingress-key"],
      "test-write-ingress-key", url);
    assert.deepEqual(JSON.parse(seen.at(-1).init.body), body, url);
  }
});

test("flag independence and fail-closed shapes", async () => {
  const seen = [];
  const fetchImpl = okFetch(seen);
  const cases = [
    // Money flag on, desktop flag off: still closed.
    [{ env: { PORTAL_MONEY_WRITE_ENABLED: "true",
        PORTAL_WRITE_RELAY_INGRESS_KEY: "k" }, fetchImpl }, req(), 503],
    // Desktop flag on, ingress key missing: closed.
    [{ env: { DESKTOP_WEB_LOGIN_ENABLED: "true" }, fetchImpl }, req(), 503],
    [{ env, fetchImpl }, req({ method: "GET" }), 405],
    [{ env, fetchImpl }, req({ headers: {} }), 401],
    [{ env, fetchImpl },
      req({ headers: { authorization: "Bearer cognito-token" } }), 400],
    [{ env, fetchImpl },
      req({ body: { ...confirmBody, redirectPort: 80 } }), 400],
    [{ env, fetchImpl },
      req({ body: { ...confirmBody, accountId: "other" } }), 400],
    [{ env, fetchImpl }, req({
      url: "/api/write/v1/desktop-login/redeem",
      body: { code: B64, codeVerifier: "short", state: B64 },
    }), 400],
    [{ env, fetchImpl }, req({
      url: "/api/write/v1/desktop-login/refresh",
      body: { refreshToken: `fldt_${B64}` },
    }), 400],
  ];
  for (const [options, request, expected] of cases) {
    const res = mockRes();
    await createPortalWriteProxyHandler(options)(request, res);
    assert.equal(res.status, expected, request.url);
  }
  assert.equal(seen.length, 0);
});
