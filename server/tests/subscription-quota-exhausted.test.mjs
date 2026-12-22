import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { subscriptionRoutes } from "../routes/subscription.mjs";
import { listen } from "./helpers/listen.mjs";

// BWH mirror of the Worker quota-exhausted distribution stop: when
// current-cycle usage reaches the limit, every YAML form returns the
// reject notice with the real subscription-userinfo and no owned or
// third-party endpoints. Legacy rollup history without a cycle
// baseline never enters cycle-sample usage, so it cannot false-stop.

const LIMIT = 50 * 1024 ** 3;
const tenant = { id: "quota-tenant", status: "active", expiresAt: "2027-01-01T00:00:00Z" };
const binding = {
  tenantRef: tenant.id, requestId: "quota-request", accountId: "quota-account",
  entitlementId: "quota-entitlement", edgeCredentialRef: "quota-credential",
  linkId: "quota-link", requestStatus: "issued", entitlementStatus: "active",
  plan: "offerv_plan_30d_50gb_monthly_v1", trafficLimitBytes: LIMIT,
  validFrom: "2026-11-01T00:00:00.000Z", validUntil: tenant.expiresAt
};
const paths = ["/sub/clash.yaml?token=synthetic", "/sub/a/synthetic",
  "/sub/a/synthetic/profile.yaml", "/sub/a/synthetic/provider.yaml"];

async function fixture(t, { samples, rollup }) {
  const controlStore = {
    findUsageBindingByTenantRef: (ref) => (ref === tenant.id ? binding : null),
    getUsageRollupByEdgeCredentialRef: () => rollup,
    listUsageSamples: () => samples
  };
  const proxyConfig = {
    servers: [{ name: "owned-node", host: "192.0.2.1", port: 12345,
      method: "aes-256-gcm", password: "owned-synthetic-only" }]
  };
  const resolve = () => ({ ok: true, tenant, proxyConfig });
  const state = {
    platform: { controlStore, usageNowFn: () => new Date("2026-11-26T00:00:00Z") },
    subscriptions: { core: { resolveSubscriptionToken: resolve, resolveSubscriptionArtifact: resolve } },
    thirdPartySubscriptions: {
      enabled: true,
      available: true,
      store: {
        listActiveServersForPlan: () => [{
          name: "tp-node", displayName: "TP Node", host: "tp.example.com",
          port: 443, protocol: "hysteria2", type: "hysteria2",
          password: "tp-synthetic-only", sni: "tp.example.com",
          countryCode: "JP", thirdParty: true
        }]
      }
    }
  };
  const app = express();
  app.use(subscriptionRoutes(state));
  const { server, baseUrl } = await listen(app);
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { baseUrl };
}

test("quota exhausted: all BWH YAML forms return reject notice, no owned or third-party nodes", async (t) => {
  const upload = 30 * 1024 ** 3;
  const download = 25 * 1024 ** 3;
  const f = await fixture(t, {
    samples: [{ uploadBytes: upload, downloadBytes: download }],
    rollup: { uploadBytes: upload, downloadBytes: download }
  });
  for (const path of paths) {
    const response = await fetch(f.baseUrl + path);
    // Mirrors this path's expired form: 200 so a refresh replaces the
    // client's endpoints with the reject notice.
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("x-subscription-status"), "quota_exhausted", path);
    assert.equal(response.headers.get("profile-update-interval"), "1", path);
    assert.equal(response.headers.get("subscription-userinfo"),
      `upload=${upload}; download=${download}; total=${LIMIT}; expire=${Date.parse(tenant.expiresAt) / 1000}`, path);
    const yaml = await response.text();
    assert.match(yaml, /当前订阅流量已用完/, path);
    assert.match(yaml, /type: reject/, path);
    assert.doesNotMatch(yaml, /owned-node|192\.0\.2\.1|tp\.example\.com|owned-synthetic-only|tp-synthetic-only/, path);
    if (path.endsWith("/provider.yaml")) {
      assert.doesNotMatch(yaml, /proxy-groups:|rules:/, path);
    } else {
      assert.match(yaml, /MATCH,REJECT/, path);
    }
  }
});

test("quota gate: legacy rollup history and under-quota cycle usage do not stop BWH rendering", async (t) => {
  // TB-scale legacy cumulative in the rollup, small current-cycle
  // samples: display caliber is the cycle samples, so no stop.
  const legacy = await fixture(t, {
    samples: [{ uploadBytes: 1000, downloadBytes: 2000 }],
    rollup: { uploadBytes: 4_000_000_000_000, downloadBytes: 16_000_000_000_000 }
  });
  for (const path of paths) {
    const response = await fetch(legacy.baseUrl + path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("x-subscription-status"), null, path);
    assert.equal(response.headers.get("profile-update-interval"), "1", path);
    assert.equal(response.headers.get("subscription-userinfo"),
      `upload=1000; download=2000; total=${LIMIT}; expire=${Date.parse(tenant.expiresAt) / 1000}`, path);
    const yaml = await response.text();
    assert.doesNotMatch(yaml, /当前订阅流量已用完/, path);
    if (!path.endsWith("/profile.yaml")) {
      assert.match(yaml, /owned-node/, path);
      assert.match(yaml, /tp\.example\.com/, path);
    }
  }
});
