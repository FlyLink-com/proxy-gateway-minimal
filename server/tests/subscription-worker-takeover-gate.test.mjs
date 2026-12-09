import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../app.mjs";
import { listen } from "./helpers/listen.mjs";

test("worker takeover gate closes BWH public rendering and Admin subscription writes", async (t) => {
  const app = createApp({ platform: {}, rootDir: process.cwd() }, { subscriptionWorkerTakeoverEnabled: true });
  const { baseUrl, server } = await listen(app);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  for (const [method, path] of [
    ["GET", "/sub/a/synthetic-artifact"],
    ["GET", "/sub/clash.yaml?token=synthetic"],
    ["GET", "/api/subscription/status"],
    ["POST", "/api/admin/subscriptions"],
    ["PATCH", "/api/admin/subscriptions/tenant1"],
    ["POST", "/api/admin/subscription-artifacts/art1/revoke"],
    ["PUT", "/api/admin/third-party-subscriptions/sources/src1/nodes"],
    ["PUT", "/api/admin/third-party-subscriptions/distribution"],
  ]) {
    const res = await fetch(baseUrl + path, { method });
    assert.equal(res.status, 410, `${method} ${path}`);
    const body = await res.json();
    assert.equal(body.error.code, "subscription_moved_to_worker");
  }
  // Admin reads are not gated here (auth still applies downstream).
  const read = await fetch(baseUrl + "/api/admin/subscriptions");
  assert.notEqual(read.status, 410);
});
