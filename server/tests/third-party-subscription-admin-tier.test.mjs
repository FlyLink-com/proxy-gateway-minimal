import assert from "node:assert/strict";
import test from "node:test";
import { resolveThirdPartyPlanIdFromBinding } from "../services/platform/third-party-subscription-tier.mjs";

const GIB = 1024 ** 3;
const admin = trafficLimitBytes => ({ plan: "admin_generated_link", trafficLimitBytes });

test("admin_generated_link total quota maps to third-party tiers at the 50/100 GiB boundaries", () => {
  assert.equal(resolveThirdPartyPlanIdFromBinding(admin(1), "active"), "monthly_basic");
  assert.equal(resolveThirdPartyPlanIdFromBinding(admin(50 * GIB - 1), "active"), "monthly_basic");
  assert.equal(resolveThirdPartyPlanIdFromBinding(admin(50 * GIB), "active"), "monthly_basic");
  assert.equal(resolveThirdPartyPlanIdFromBinding(admin(50 * GIB + 1), "active"), "monthly_plus");
  assert.equal(resolveThirdPartyPlanIdFromBinding(admin(100 * GIB - 1), "active"), "monthly_plus");
  assert.equal(resolveThirdPartyPlanIdFromBinding(admin(100 * GIB), "active"), "monthly_plus");
  assert.equal(resolveThirdPartyPlanIdFromBinding(admin(100 * GIB + 1), "active"), "yearly");
  assert.equal(resolveThirdPartyPlanIdFromBinding(admin(200 * GIB), "active"), "yearly");
  assert.equal(resolveThirdPartyPlanIdFromBinding(admin(500 * GIB), "expiring"), "yearly");
});

test("admin_generated_link zero quota is explicit unlimited and takes the top tier", () => {
  assert.equal(resolveThirdPartyPlanIdFromBinding(admin(0), "active"), "yearly");
  assert.equal(resolveThirdPartyPlanIdFromBinding(admin(0), "expiring"), "yearly");
});

test("admin_generated_link rejects negative or non-integer quotas without coercion", () => {
  for (const quota of [-1, -50 * GIB, undefined, null, "", "0", String(50 * GIB), false, true, [], {}, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(resolveThirdPartyPlanIdFromBinding(admin(quota), "active"), null);
  }
  for (const status of [undefined, "", "expired", "disabled", "revoked", "unknown"]) {
    assert.equal(resolveThirdPartyPlanIdFromBinding(admin(50 * GIB), status), null);
  }
});

test("admin tier derivation does not rewrite the stored plan or total quota", () => {
  const binding = Object.freeze(admin(80 * GIB));
  assert.equal(resolveThirdPartyPlanIdFromBinding(binding, "active"), "monthly_plus");
  assert.deepEqual(binding, { plan: "admin_generated_link", trafficLimitBytes: 80 * GIB });
});

test("legacy and offer tiers do not regress", () => {
  assert.equal(resolveThirdPartyPlanIdFromBinding({ plan: "monthly", trafficLimitBytes: 0 }, "active"), "monthly_basic");
  assert.equal(resolveThirdPartyPlanIdFromBinding({ plan: "monthly", trafficLimitBytes: 50 * GIB }, "active"), "monthly_basic");
  assert.equal(resolveThirdPartyPlanIdFromBinding({ plan: "monthly", trafficLimitBytes: 100 * GIB }, "active"), "monthly_plus");
  assert.equal(resolveThirdPartyPlanIdFromBinding({ plan: "monthly", trafficLimitBytes: 51 * GIB }, "active"), null);
  assert.equal(resolveThirdPartyPlanIdFromBinding({ plan: "yearly", trafficLimitBytes: 0 }, "active"), "yearly");
  assert.equal(resolveThirdPartyPlanIdFromBinding({ plan: "yearly", trafficLimitBytes: 200 * GIB }, "active"), "yearly");
  assert.equal(resolveThirdPartyPlanIdFromBinding({ plan: "yearly", trafficLimitBytes: 100 * GIB }, "active"), null);
  assert.equal(resolveThirdPartyPlanIdFromBinding({ plan: "offerv_plan_30d_50gb_monthly_v1", trafficLimitBytes: 50 * GIB }, "active"), "monthly_basic");
  assert.equal(resolveThirdPartyPlanIdFromBinding({ plan: "offerv_plan_30d_100gb_monthly_v1", trafficLimitBytes: 100 * GIB }, "active"), "monthly_plus");
  assert.equal(resolveThirdPartyPlanIdFromBinding({ plan: "offerv_plan_365d_200gb_monthly_v1", trafficLimitBytes: 200 * GIB }, "active"), "yearly");
  assert.equal(resolveThirdPartyPlanIdFromBinding({ plan: "trial", trafficLimitBytes: 50 * GIB }, "active"), null);
});
