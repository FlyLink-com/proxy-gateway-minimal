import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  PORTAL_READ_PROXY_PATHS,
  PORTAL_READ_PROXY_PATTERNS,
  isPortalReadProxyPath,
} from "../routes/portal-read-proxy.mjs";
import { PORTAL_WRITE_PROXY_ROUTES } from "../routes/portal-write-proxy.mjs";

const registry = JSON.parse(readFileSync(
  new URL("../../contracts/portal-contract-registry.json", import.meta.url),
  "utf8",
));

test("registry reads match the read proxy allowlist exactly", () => {
  assert.deepEqual([...registry.reads].sort(), [...PORTAL_READ_PROXY_PATHS].sort());
  assert.equal(registry.readPatterns.length, PORTAL_READ_PROXY_PATTERNS.length);
  for (const template of registry.readPatterns) {
    assert.equal(isPortalReadProxyPath(template.replace("{ref}", "ref-1")), true, template);
    assert.equal(
      isPortalReadProxyPath(`${template.replace("{ref}", "ref-1")}/extra`),
      false, template);
  }
  // Deferred transitions + offer detail (previously client-mapped but
  // proxy-missing,必 404) are registered and allowed.
  assert.equal(isPortalReadProxyPath("/api/read/v1/me/deferred/transitions"), true);
  assert.equal(isPortalReadProxyPath("/api/read/v1/me/deferred/transitions/ref-1"), true);
  assert.equal(isPortalReadProxyPath("/api/read/v1/catalog/offers/ref-1"), true);
});

test("registry writes match the write proxy routes and visibility", () => {
  const registered = registry.writes.map((w) => w.path).sort();
  assert.deepEqual(registered, Object.keys(PORTAL_WRITE_PROXY_ROUTES).sort());
  for (const write of registry.writes) {
    const route = PORTAL_WRITE_PROXY_ROUTES[write.path];
    assert.equal(route.method, write.method, write.path);
    assert.equal(
      route.kind, write.visibility === "admin" ? "admin_write" : "user_write",
      write.path);
    if (write.visibility === "user") {
      assert.equal(write.path.includes("/admin/"), false, write.path);
    }
  }
});
