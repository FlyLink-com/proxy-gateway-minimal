import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  PORTAL_READ_PROXY_PATHS,
  PORTAL_READ_PROXY_PATTERNS,
  isPortalReadProxyPath,
} from "../routes/portal-read-proxy.mjs";
import {
  PORTAL_WRITE_PROXY_ROUTES,
  PORTAL_SUPPORT_WRITE_TEMPLATES,
  PORTAL_GIFTCARD_WRITE_TEMPLATES,
  resolveSupportWriteRoute,
  resolveGiftcardWriteRoute,
} from "../routes/portal-write-proxy.mjs";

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
      route.kind,
      write.visibility === "admin" ? "admin_write"
        : write.visibility === "public" ? "giftcard_preview"
          : write.visibility === "desktop" ? "desktop_login" : "user_write",
      write.path);
    if (write.visibility === "user" || write.visibility === "public") {
      assert.equal(write.path.includes("/admin/"), false, write.path);
    }
    // Desktop-login entries are never user-visible BFF writes:
    // only confirm may be allowlisted by the portal, and
    // redeem/refresh/revoke belong to the desktop client alone.
    if (write.visibility === "desktop") {
      assert.equal(write.path.startsWith("/api/write/v1/desktop-login/"), true,
        write.path);
    }
  }
});

test("registry writePatterns match the support_write routes (independent kind, never admin_write)", () => {
  const templates = [...PORTAL_SUPPORT_WRITE_TEMPLATES,
    ...PORTAL_GIFTCARD_WRITE_TEMPLATES].sort();
  const registered = registry.writePatterns.map((w) => w.path).sort();
  assert.deepEqual(registered, templates);
  for (const pattern of registry.writePatterns
    .filter((w) => w.path.includes("/support/"))) {
    assert.equal(pattern.visibility, "admin", pattern.path);
    assert.equal(pattern.path.includes("/admin/"), true, pattern.path);
    const route = resolveSupportWriteRoute(pattern.path.replace("{ref}", "supt_abc123"));
    assert.ok(route, pattern.path);
    assert.equal(route.kind, "support_write", pattern.path);
    assert.equal(route.method, pattern.method, pattern.path);
    assert.notEqual(route.kind, "admin_write", pattern.path);
  }
});

test("registry readPatterns include the support admin read templates", () => {
  for (const template of [
    "/api/read/v1/admin/support/tickets/{ref}",
    "/api/read/v1/admin/support/tickets/{ref}/events",
  ]) {
    assert.ok(registry.readPatterns.includes(template), template);
    assert.equal(isPortalReadProxyPath(template.replace("{ref}", "ref-1")), true, template);
    assert.equal(
      isPortalReadProxyPath(`${template.replace("{ref}", "ref-1")}/extra`),
      false, template);
  }
  assert.equal(isPortalReadProxyPath("/api/read/v1/admin/support/tickets"), true);
});

test("registry writePatterns match the giftcard_write routes (independent kind, never admin_write)", () => {
  const ref = `gft_${"a".repeat(32)}`;
  for (const pattern of registry.writePatterns
    .filter((w) => w.path.includes("/giftcards"))) {
    assert.equal(pattern.visibility, "admin", pattern.path);
    assert.equal(pattern.path.includes("/admin/"), true, pattern.path);
    const route = resolveGiftcardWriteRoute(pattern.path.replace("{ref}", ref));
    assert.ok(route, pattern.path);
    assert.equal(route.kind, "giftcard_write", pattern.path);
    assert.equal(route.method, pattern.method, pattern.path);
    assert.notEqual(route.kind, "admin_write", pattern.path);
  }
  // User redeem is a user-visible write, never an admin pattern.
  const redeem = registry.writes.find((w) => w.path === "/api/write/v1/me/giftcard/redeem");
  assert.deepEqual(redeem, {
    path: "/api/write/v1/me/giftcard/redeem", method: "POST", visibility: "user",
  });
  // Face-value preview is the one public (unauthenticated) write.
  const preview = registry.writes.find((w) => w.path === "/api/write/v1/giftcard/preview");
  assert.deepEqual(preview, {
    path: "/api/write/v1/giftcard/preview", method: "POST", visibility: "public",
  });
  assert.equal(
    registry.writes.filter((w) => w.visibility === "public").length, 1);
});
