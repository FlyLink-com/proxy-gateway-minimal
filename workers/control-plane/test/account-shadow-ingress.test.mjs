import test from "node:test";
import assert from "node:assert/strict";
import { createAccountShadowIngress } from "../src/account-shadow-ingress.mjs";
const origin = "https://flylink-bwh-account-shadow.gccltd-co2026.workers.dev";
test("account ingress is exact-origin, list-only and fails closed before reading", async () => {
  const reads = [];
  const fn = createAccountShadowIngress({
    authenticate: async (req) => req.headers.get("test") === "allowed",
    readDirectory: async (args) => {
      reads.push(args);
      return { items: [{ id: "fixture", status: "active", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "not returned", secret: "not returned" }], nextCursor: null };
    },
  });
  for (const [url, method, auth, status] of [
    [origin + "/v1/accounts", "GET", false, 403],
    [origin + "/v1/accounts", "POST", true, 404],
    [origin + "/v1/accounts/fixture", "GET", true, 404],
    ["https://example.test/v1/accounts", "GET", true, 404],
    [origin + "/v1/accounts?limit=1&limit=2", "GET", true, 400],
    [origin + "/v1/accounts?accountId=fixture", "GET", true, 400],
  ]) assert.equal((await fn(new Request(url, { method, headers: auth ? { test: "allowed" } : {} }))).status, status);
  assert.deepEqual(reads, []);
  const response = await fn(new Request(origin + "/v1/accounts?limit=1&status=active", { headers: { test: "allowed" } }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { items: [{ id: "fixture", status: "active", createdAt: "2026-01-01T00:00:00.000Z" }], nextCursor: null });
  assert.deepEqual(reads, [{ status: "active", cursor: null, limit: 1 }]);
});
