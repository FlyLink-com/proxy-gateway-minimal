import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { adminAuthRoutes } from "../routes/admin-auth.mjs";
import { listen } from "./helpers/listen.mjs";

// Admin login is AWS Cognito (SRP + forced TOTP in the browser). The
// legacy BWH password/TOTP login endpoints are closed and must never
// invoke the legacy auth service, whatever the source IP headers say.
const LOGIN = "/api/admin-auth/login";
const VERIFY = "/api/admin-auth/totp/verify";
const BOOTSTRAP = "/api/admin-auth/bootstrap/start";
const ENROLLMENT = "/api/admin-auth/totp/enrollment/confirm";

async function serve(t, { publicLogin = true } = {}) {
  const calls = [];
  const fail = (method) => () => {
    calls.push(method);
    throw Object.assign(new Error("synthetic rejection"), { code: "invalid_admin_login" });
  };
  const auth = {
    login: fail("login"),
    verifyTotp: fail("verifyTotp"),
    startBootstrap: fail("startBootstrap"),
    confirmTotpEnrollment: fail("confirmTotpEnrollment"),
    sessionStatus: () => ({ authenticated: false }),
    authenticateCookie: () => null,
    logout: () => ({ clearCookie: "gcc_admin_session=; Max-Age=0" }),
  };
  const app = express();
  app.use(express.json());
  app.use(adminAuthRoutes({ platform: {
    adminAuth: auth,
    adminPublicLoginEnabled: publicLogin,
  } }));
  const { server, baseUrl } = await listen(app);
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { baseUrl, calls };
}

test("legacy BWH admin login endpoints are closed for every source", async (t) => {
  const { baseUrl, calls } = await serve(t);
  for (const path of [LOGIN, VERIFY, BOOTSTRAP, ENROLLMENT]) {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.10" },
      body: "{}",
    });
    assert.equal(response.status, 404, path);
    assert.deepEqual(await response.json(), { error: "not_found" });
  }
  assert.deepEqual(calls, []);
});

test("public anonymous session discloses only unauthenticated cognito mode", async (t) => {
  const { baseUrl } = await serve(t);
  const response = await fetch(`${baseUrl}/api/admin-auth/session`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { authenticated: false, mode: "cognito" });
});
