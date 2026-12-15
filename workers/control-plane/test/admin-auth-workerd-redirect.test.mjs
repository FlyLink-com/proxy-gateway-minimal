import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.mjs";

// Admin login is AWS Cognito SRP in the browser; the former Auth0
// login/callback redirect routes are gone and must stay 404.
test("legacy Auth0 admin login and callback routes are not mounted", async () => {
  for (const path of ["/v1/auth/admin/login", "/v1/auth/admin/callback"]) {
    const res = await worker.fetch(new Request(`https://worker.test${path}`), {});
    assert.equal(res.status, 404, path);
  }
});

test("admin identity without Cognito configuration fails closed", async () => {
  const res = await worker.fetch(new Request("https://worker.test/v1/auth/admin/identity"), {});
  assert.equal(res.status, 503);
});
