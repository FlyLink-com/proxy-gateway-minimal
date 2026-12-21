// Subscription public origin: production https-only rule unchanged;
// http loopback honoured only in desktop isolated mode.
import assert from "node:assert/strict";
import test from "node:test";
import {
  configuredPublicOrigin, isolatedLoopbackOrigin, publicBaseUrl,
} from "../src/subscription-public-base.mjs";

const PROD = "https://sub.flinkvpn.com";
const env = (base, mode) => ({
  SUBSCRIPTION_PUBLIC_BASE_URL: base,
  ...(mode ? { DESKTOP_GRANT_MODE: mode } : {}),
});

test("https origin honoured with or without isolated mode", () => {
  assert.equal(publicBaseUrl(env("https://sub.example.com")), "https://sub.example.com");
  assert.equal(publicBaseUrl(env("https://sub.example.com", "isolated")),
    "https://sub.example.com");
});

test("unset or malformed base falls back to production", () => {
  assert.equal(publicBaseUrl({}), PROD);
  assert.equal(publicBaseUrl(env("not a url", "isolated")), PROD);
  assert.equal(publicBaseUrl(env("https://sub.example.com/path")), PROD);
  assert.equal(publicBaseUrl(env("https://user@sub.example.com")), PROD);
  assert.equal(publicBaseUrl(env("https://sub.example.com/?x=1")), PROD);
});

test("http loopback honoured only in isolated mode", () => {
  for (const base of ["http://127.0.0.1:18787", "http://localhost:18787",
    "http://[::1]:18787"]) {
    assert.equal(publicBaseUrl(env(base, "isolated")), base);
    assert.equal(publicBaseUrl(env(base)), PROD);
    assert.equal(publicBaseUrl(env(base, "production")), PROD);
  }
});

test("http non-loopback never honoured, even isolated", () => {
  assert.equal(publicBaseUrl(env("http://sub.example.com", "isolated")), PROD);
  assert.equal(publicBaseUrl(env("http://192.168.1.10:18787", "isolated")), PROD);
  assert.equal(publicBaseUrl(env("http://127.0.0.1.evil.example", "isolated")), PROD);
});

test("configuredPublicOrigin null when unacceptable (runtime keeps request origin)", () => {
  assert.equal(configuredPublicOrigin(env("http://127.0.0.1:18787")), null);
  assert.equal(configuredPublicOrigin(env("http://127.0.0.1:18787", "isolated")),
    "http://127.0.0.1:18787");
});

test("isolatedLoopbackOrigin only for isolated http loopback", () => {
  assert.equal(isolatedLoopbackOrigin(env("http://127.0.0.1:18787", "isolated")),
    "http://127.0.0.1:18787");
  assert.equal(isolatedLoopbackOrigin(env("https://sub.example.com", "isolated")), null);
  assert.equal(isolatedLoopbackOrigin(env("http://127.0.0.1:18787")), null);
});
