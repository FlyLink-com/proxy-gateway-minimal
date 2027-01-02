// Relay slimming (2026-12-31): the Vercel relay went from 173
// api/*.mjs wrapper files to one catch-all function because the
// Hobby plan caps a deployment at 12 functions and whole-tree
// deploys were being rejected. These tests pin the dispatcher's
// equivalence with the old wrapper tree: same handler selection,
// host checks, transforms and 404s, plus the pending whitelist
// routes (user disable/enable, cost multiplier, rate policy)
// becoming reachable through the real money handler.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRelayDispatcher } from "../relay-vercel/lib/relay-dispatch.mjs";
import { createRelayMoneyHandler } from "../relay-vercel/lib/relay-money-handler.mjs";
import { resolveRelayMoneyRoute } from "../relay-vercel/lib/relay-money-entry.mjs";

const RELAY_DIR = new URL("../relay-vercel/", import.meta.url);

test("relay tree has exactly one function file (Hobby cap is 12)", () => {
  const walk = (dir) => readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => e.isDirectory() ? walk(new URL(e.name + "/", dir)) : [e.name]);
  const apiFiles = walk(new URL("api/", RELAY_DIR));
  assert.deepEqual(apiFiles, ["index.mjs"]);
});

test("relay-money-entry copy is byte-identical to the Worker source", () => {
  const deployed = readFileSync(new URL("lib/relay-money-entry.mjs", RELAY_DIR));
  const source = readFileSync(new URL("../src/relay-money-entry.mjs", import.meta.url));
  assert.ok(deployed.equals(source), "copy relay-vercel/lib/relay-money-entry.mjs from src/ after editing the whitelist");
});

test("vercel.json rewrites every surface into the single index function", () => {
  const { rewrites } = JSON.parse(readFileSync(new URL("vercel.json", RELAY_DIR), "utf8"));
  assert.deepEqual(rewrites, [
    // Agent/sub/pay front doors keep their original /api/...
    // destinations so the /api/:path* rewrite chains as the
    // second hop into the index function. Pointing them straight
    // at /api/index?__relay_path=... gets matched by /api/:path*
    // again and arrives with a duplicate __relay_path
    // (fail-closed 404, rolled back 2026-12-31).
    { source: "/v1/agent/writer-readback", destination: "/api/writer-readback" },
    { source: "/v1/agent/desired-state", destination: "/api/desired-state" },
    { source: "/v1/agent/receipts", destination: "/api/receipts" },
    { source: "/sub/clash.yaml", destination: "/api/sub/clash.yaml" },
    { source: "/sub/a/:artifact/profile.yaml", destination: "/api/sub/a/:artifact/profile.yaml" },
    { source: "/sub/a/:artifact/provider.yaml", destination: "/api/sub/a/:artifact/provider.yaml" },
    { source: "/sub/a/:artifact", destination: "/api/sub/a/:artifact" },
    { source: "/pay/recharge/:ref", destination: "/api/pay/recharge/:ref" },
    // Multi-segment /api/* must reach the function: the previous
    // api/[...all].mjs catch-all only matched one segment in
    // production (platform 404, rolled back 2026-12-31).
    { source: "/api/:path*", destination: "/api/index?__relay_path=:path*" },
  ]);
});

// Recording handlers: report which handler was picked and the exact
// URL it received, so selection + transforms are directly visible.
function recorder() {
  const seen = [];
  const make = (kind) => async (req) => {
    seen.push([kind, new URL(req.url).pathname + new URL(req.url).search]);
    return new Response(kind, { status: 200 });
  };
  const dispatch = createRelayDispatcher({
    money: make("money"), admin: make("admin"), read: make("read"),
    agent: (route) => make("agent:" + route),
  });
  return { seen, dispatch };
}
const req = (path, host = "agent-control.flinkvpn.com", init) =>
  new Request(`https://${host}${path}`, init);

test("dispatch selects the same handler as the old wrappers", async () => {
  const { seen, dispatch } = recorder();
  const cases = [
    ["/api/admin/platform/accounts", "admin"],                 // domain catch-all
    ["/api/admin/subscription-links/metrics", "admin"],        // pending #1225
    ["/api/admin/subscription-links/abc123", "admin"],        // pending detail
    ["/api/admin/anything/unknown", "admin"],                 // admin whitelist 404s, as before
    ["/api/admin-auth/session", "admin"],
    ["/api/admin-auth/identity", "admin"],
    ["/api/read/healthz", "read"],
    ["/api/read/v1/me/wallet", "read"],
    ["/api/read/v1/me/notifications", "money"],
    ["/api/read/v1/admin/platform/ops-alerts/health", "money"],
    ["/api/read/v1/admin/support/tickets", "admin"],
    ["/api/write/v1/me/checkout/quote", "money"],
    ["/api/write/v1/admin/giftcards", "admin"],
    ["/api/write/v1/admin/support/tickets/t1/messages", "admin"],
    ["/api/me/notifications", "money"],
    ["/api/me/support-requests", "admin"],
    ["/api/desktop/grants", "money"],
    ["/api/telegram/webhook", "money"],
    ["/api/callback/v1/recharge/xsd", "money"],
    ["/api/desired-state", "agent:desired-state"],
    ["/api/writer-readback", "agent:writer-readback"],
    ["/api/receipts", "agent:receipts"],
  ];
  for (const [path, kind] of cases) {
    seen.length = 0;
    const res = await dispatch(req(path));
    assert.equal(res.status, 200, path);
    assert.deepEqual(seen, [[kind, path]], path);
  }
});

test("pending whitelist routes dispatch to the money handler", async () => {
  const { seen, dispatch } = recorder();
  for (const path of [
    "/api/write/v1/admin/platform/user-monitor/accounts/batch-disable",
    "/api/write/v1/admin/platform/user-monitor/accounts/batch-enable",
    "/api/write/v1/admin/platform/user-monitor/accounts/acct_1/disable",
    "/api/write/v1/admin/platform/user-monitor/accounts/acct_1/enable",
    "/api/read/v1/admin/platform/metering/cost-multiplier",
    "/api/read/v1/admin/platform/nodes/node-1/rate-policy",
    "/api/write/v1/admin/platform/nodes/node-1/rate-policy",
    "/api/read/v1/internal/node/rate-policy/desired",
    "/api/write/v1/internal/node/rate-policy/receipt",
  ]) {
    seen.length = 0;
    await dispatch(req(path, undefined, { method: "POST" }));
    assert.deepEqual(seen, [["money", path]], path);
    // The whitelist itself must resolve them (no dead dispatch rows).
    assert.ok(resolveRelayMoneyRoute(path, ""), path);
  }
});

test("unknown paths 404 without reaching a handler", async () => {
  const { seen, dispatch } = recorder();
  for (const path of [
    "/api/admin", "/api/admin-auth", "/api/admin-auth/a/b",
    "/api/read/v1/nope", "/api/write/v1/admin/platform/user-monitor/accounts",
    "/api/write/v1/admin/platform/user-monitor/accounts/batch-delete",
    "/api/me/unknown", "/api/subx", "/other", "/",
    // index.mjs files serve their directory path; the literal
    // /index suffix had no function file and stays 404.
    "/api/write/v1/me/giftcard/my-gifts/index",
  ]) {
    seen.length = 0;
    const res = await dispatch(req(path));
    assert.equal(res.status, 404, path);
    assert.deepEqual(seen, [], path);
  }
});

test("host checks match the wrappers", async () => {
  const { seen, dispatch } = recorder();
  // Money routes: agent-control only.
  assert.equal((await dispatch(req("/api/write/v1/me/checkout/quote", "sub.flinkvpn.com"))).status, 404);
  assert.equal((await dispatch(req("/api/pay/recharge/ref1", "evil.example.com"))).status, 404);
  // Subscription surface: both sub hosts plus agent-control.
  for (const host of ["sub.flinkvpn.com", "sub.gccwebos.com", "agent-control.flinkvpn.com"]) {
    seen.length = 0;
    assert.equal((await dispatch(req("/api/sub/clash.yaml?token=t", host))).status, 200, host);
    assert.equal(seen[0][0], "money", host);
  }
  assert.equal((await dispatch(req("/api/sub/clash.yaml", "evil.example.com"))).status, 404);
});

test("sub and pay transforms match the old wrappers", async () => {
  const { seen, dispatch } = recorder();
  await dispatch(req("/api/sub", "sub.flinkvpn.com"));
  assert.deepEqual(seen.at(-1), ["money", "/api/sub"]);
  await dispatch(req("/api/sub/clash.yaml?artifact=x&token=t", "sub.flinkvpn.com"));
  assert.deepEqual(seen.at(-1), ["money", "/api/sub?token=t&__subpath=clash.yaml"]);
  await dispatch(req("/api/sub/a/art1/profile.yaml?artifact=art1", "sub.gccwebos.com"));
  assert.deepEqual(seen.at(-1), ["money", "/api/sub?__subpath=a%2Fart1%2Fprofile.yaml"]);
  // the sub fallback did not delete ?artifact=.
  await dispatch(req("/api/sub/other/path?artifact=x", "sub.flinkvpn.com"));
  assert.deepEqual(seen.at(-1), ["money", "/api/sub?artifact=x&__subpath=other%2Fpath"]);
  await dispatch(req("/api/pay/recharge/ref1?ref=ref1"));
  assert.deepEqual(seen.at(-1), ["money", "/pay/recharge/ref1"]);
});

test("injected dynamic params are deleted, real query survives", async () => {
  const { seen, dispatch } = recorder();
  await dispatch(req("/api/me/notifications/n1/read?id=n1"));
  assert.deepEqual(seen.at(-1), ["money", "/api/me/notifications/n1/read"]);
  await dispatch(req("/api/read/v1/accounts?status=active&limit=5"));
  assert.deepEqual(seen.at(-1), ["read", "/api/read/v1/accounts?status=active&limit=5"]);
  // admin-auth/[action] never deleted ?action=; preserved.
  await dispatch(req("/api/admin-auth/session?action=session"));
  assert.deepEqual(seen.at(-1), ["admin", "/api/admin-auth/session?action=session"]);
});

test("rewrite __relay_path restores the original multi-segment path", async () => {
  const { seen, dispatch } = recorder();
  // /api/:path* rewrite shape, query preserved, param consumed.
  await dispatch(req("/api/index?__relay_path=read/v1/me/wallet"));
  assert.deepEqual(seen.at(-1), ["read", "/api/read/v1/me/wallet"]);
  await dispatch(req("/api/index?__relay_path=write/v1/admin/platform/user-monitor/accounts/batch-disable"));
  assert.deepEqual(seen.at(-1),
    ["money", "/api/write/v1/admin/platform/user-monitor/accounts/batch-disable"]);
  await dispatch(req("/api/index?limit=5&__relay_path=me/notifications&platform=web"));
  assert.deepEqual(seen.at(-1), ["money", "/api/me/notifications?limit=5&platform=web"]);
  // Agent / sub / pay front-door rewrite shapes.
  await dispatch(req("/api/index?__relay_path=desired-state&nodeRef=n1&channelRefs=c1"));
  assert.deepEqual(seen.at(-1), ["agent:desired-state", "/api/desired-state?nodeRef=n1&channelRefs=c1"]);
  await dispatch(req("/api/index?__relay_path=sub/clash.yaml&token=t", "sub.flinkvpn.com"));
  assert.deepEqual(seen.at(-1), ["money", "/api/sub?token=t&__subpath=clash.yaml"]);
  await dispatch(req("/api/index?__relay_path=sub", "sub.gccwebos.com"));
  assert.deepEqual(seen.at(-1), ["money", "/api/sub"]);
  await dispatch(req("/api/index?__relay_path=pay/recharge/ref1&ref=ref1"));
  assert.deepEqual(seen.at(-1), ["money", "/pay/recharge/ref1"]);
  // Real Vercel shape (debug-preview proven): original pathname
  // plus merged __relay_path/path query injections.
  await dispatch(req("/api/read/v1/me/wallet?__relay_path=read%2Fv1%2Fme%2Fwallet&path=read%2Fv1%2Fme%2Fwallet"));
  assert.deepEqual(seen.at(-1), ["read", "/api/read/v1/me/wallet"]);
  await dispatch(req("/api/write/v1/admin/platform/user-monitor/accounts/batch-disable?__relay_path=write%2Fv1%2Fadmin%2Fplatform%2Fuser-monitor%2Faccounts%2Fbatch-disable&path=write%2Fv1%2Fadmin%2Fplatform%2Fuser-monitor%2Faccounts%2Fbatch-disable", undefined, { method: "POST" }));
  assert.deepEqual(seen.at(-1),
    ["money", "/api/write/v1/admin/platform/user-monitor/accounts/batch-disable"]);
  await dispatch(req("/v1/agent/desired-state?__relay_path=desired-state&path=desired-state&nodeRef=n1&channelRefs=c1"));
  assert.deepEqual(seen.at(-1), ["agent:desired-state", "/api/desired-state?nodeRef=n1&channelRefs=c1"]);
  await dispatch(req("/sub/clash.yaml?__relay_path=sub%2Fclash.yaml&path=sub%2Fclash.yaml&token=t", "sub.flinkvpn.com"));
  assert.deepEqual(seen.at(-1), ["money", "/api/sub?token=t&__subpath=clash.yaml"]);
  await dispatch(req("/pay/recharge/ref1?__relay_path=pay%2Frecharge%2Fref1&path=pay%2Frecharge%2Fref1&ref=ref1"));
  assert.deepEqual(seen.at(-1), ["money", "/pay/recharge/ref1"]);
  // Mismatched caller __relay_path on an /api path is not consumed.
  await dispatch(req("/api/read/v1/me/wallet?__relay_path=evil&path=evil"));
  assert.deepEqual(seen.at(-1), ["read", "/api/read/v1/me/wallet?__relay_path=evil&path=evil"]);
});

test("spoofed or malformed __relay_path fails closed", async () => {
  const { seen, dispatch } = recorder();
  for (const path of [
    "/api/index",                                            // no param
    "/api/index?__relay_path=",                              // empty
    "/api/index?__relay_path=read/v1/me/wallet&__relay_path=evil", // duplicate spoof
    "/api/index?__relay_path=/read/v1/me/wallet",            // leading slash
    "/api/index?__relay_path=read//wallet",                  // empty segment
    "/api/index?__relay_path=../read/v1/me/wallet",          // traversal
    "/api/index?__relay_path=read/./wallet",                 // dot segment
    "/api/index?__relay_path=read%5Cwallet",                 // backslash
    "/api/index?__relay_path=" + "a".repeat(513),            // overlong
  ]) {
    seen.length = 0;
    const res = await dispatch(req(path));
    assert.equal(res.status, 404, path);
    assert.deepEqual(seen, [], path);
  }
  // A caller-supplied __relay_path on a non-index pathname is not
  // consumed; it reaches the handler whitelist and fails there.
  await dispatch(req("/api/read/v1/me/wallet?__relay_path=evil"));
  assert.deepEqual(seen.at(-1), ["read", "/api/read/v1/me/wallet?__relay_path=evil"]);
  // No catch-all ?all= injection exists any more; it is caller
  // query and is preserved for the whitelist to reject.
  await dispatch(req("/api/index?__relay_path=read/v1/me/wallet&all=evil"));
  assert.deepEqual(seen.at(-1), ["read", "/api/read/v1/me/wallet?all=evil"]);
  // The :path* rewrite injects ?path=<segments>; stripped only
  // when it matches the restored path (production probe lesson:
  // unstripped, whitelists turned 401 into 404/400).
  await dispatch(req("/api/index?__relay_path=read/v1/me/wallet&path=read&path=v1&path=me&path=wallet"));
  assert.deepEqual(seen.at(-1), ["read", "/api/read/v1/me/wallet"]);
  await dispatch(req("/api/index?__relay_path=read/v1/me/wallet&path=read%2Fv1%2Fme%2Fwallet"));
  assert.deepEqual(seen.at(-1), ["read", "/api/read/v1/me/wallet"]);
  await dispatch(req("/api/index?__relay_path=read/v1/me/wallet&path=evil"));
  assert.deepEqual(seen.at(-1), ["read", "/api/read/v1/me/wallet?path=evil"]);
});

// End-to-end through the real money handler + whitelist with a
// fake upstream: the user-disable write route must forward to the
// Worker surface with only Authorization, and fail closed without
// the ingress key (401, not the old platform 404).
test("user-disable write forwards through the real money handler", async () => {
  const upstream = [];
  const money = createRelayMoneyHandler({
    env: {
      AGENT_FRONT_SECRET: "test-ingress-secret-0123456789abcdef",
      CF_ACCESS_CLIENT_ID: "test-client-id",
      CF_ACCESS_CLIENT_SECRET: "test-client-secret",
      WORKER_ORIGIN: "https://worker.example.com",
    },
    fetchImpl: async (url, init) => {
      upstream.push([String(url), init.method, init.headers]);
      return Response.json({ ok: true }, { status: 200 });
    },
  });
  const dispatch = createRelayDispatcher({
    money, admin: money, read: money, agent: () => money,
  });
  const path = "/api/write/v1/admin/platform/user-monitor/accounts/batch-disable";
  const noKey = await dispatch(req(path, undefined, {
    method: "POST", body: "{}", headers: { "content-type": "application/json" },
  }));
  assert.equal(noKey.status, 401);
  assert.equal(upstream.length, 0);

  const ok = await dispatch(req(path, undefined, {
    method: "POST", body: "{}",
    headers: {
      "content-type": "application/json",
      "x-flylink-ingress-key": "test-ingress-secret-0123456789abcdef",
      authorization: "Bearer admin-token",
      cookie: "session=must-not-forward",
    },
  }));
  assert.equal(ok.status, 200);
  assert.equal(upstream.length, 1);
  assert.equal(upstream[0][0],
    "https://worker.example.com/api/admin/platform/user-monitor/accounts/batch-disable");
  assert.equal(upstream[0][1], "POST");
  assert.equal(upstream[0][2].authorization, "Bearer admin-token");
  assert.equal(upstream[0][2].cookie, undefined);

  // Wrong method and query string fail closed at the whitelist.
  const wrongMethod = await dispatch(req(path, undefined, {
    method: "GET",
    headers: { "x-flylink-ingress-key": "test-ingress-secret-0123456789abcdef" },
  }));
  assert.equal(wrongMethod.status, 404);
  const withQuery = await dispatch(req(path + "?x=1", undefined, {
    method: "POST", body: "{}",
    headers: { "x-flylink-ingress-key": "test-ingress-secret-0123456789abcdef" },
  }));
  assert.equal(withQuery.status, 404);
  assert.equal(upstream.length, 1);
});

const LEGACY_ROUTES = [
  ["/api/desired-state", "agent", "handler-internal"],
  ["/api/receipts", "agent", "handler-internal"],
  ["/api/sub", "money", "sub3"],
  ["/api/writer-readback", "agent", "handler-internal"],
  ["/api/admin-auth/sample1", "admin", "handler-internal"],
  ["/api/admin-auth/identity", "admin", "handler-internal"],
  ["/api/admin/seg1/seg2", "admin", "handler-internal"],
  ["/api/admin/giftcards", "admin", "handler-internal"],
  ["/api/admin/subscription-links", "admin", "handler-internal"],
  ["/api/admin/giftcards/sample1", "admin", "handler-internal"],
  ["/api/admin/giftcards/nodes", "admin", "handler-internal"],
  ["/api/admin/giftcards/sample1/export.csv", "admin", "handler-internal"],
  ["/api/admin/giftcards/sample1/publish", "admin", "handler-internal"],
  ["/api/admin/giftcards/sample1/revoke", "admin", "handler-internal"],
  ["/api/admin/operations/dashboard-summary", "admin", "handler-internal"],
  ["/api/admin/platform/accounts", "admin", "handler-internal"],
  ["/api/admin/platform/entitlements", "admin", "handler-internal"],
  ["/api/admin/platform/subscription-usage-monitor", "admin", "handler-internal"],
  ["/api/admin/platform/traffic-collector-status", "admin", "handler-internal"],
  ["/api/admin/platform/user-monitor/accounts", "admin", "handler-internal"],
  ["/api/admin/platform/user-monitor/growth", "admin", "handler-internal"],
  ["/api/admin/platform/user-monitor/registrations", "admin", "handler-internal"],
  ["/api/admin/platform/user-monitor/stats", "admin", "handler-internal"],
  ["/api/admin/platform/user-monitor/usage-ledger-summary", "admin", "handler-internal"],
  ["/api/admin/platform/user-monitor/accounts/sample1/coins", "admin", "handler-internal"],
  ["/api/admin/platform/user-monitor/accounts/sample1/detail", "admin", "handler-internal"],
  ["/api/admin/platform/user-monitor/accounts/sample1/traffic", "admin", "handler-internal"],
  ["/api/admin/recharge-ledger/orders", "admin", "handler-internal"],
  ["/api/admin/recharge-ledger/orders/export.csv", "admin", "handler-internal"],
  ["/api/admin/support/assignees", "admin", "handler-internal"],
  ["/api/admin/support/tickets", "admin", "handler-internal"],
  ["/api/admin/support/tickets/sample1", "admin", "handler-internal"],
  ["/api/admin/support/tickets/sample1/assignment", "admin", "handler-internal"],
  ["/api/admin/support/tickets/sample1/events", "admin", "handler-internal"],
  ["/api/admin/support/tickets/sample1/messages", "admin", "handler-internal"],
  ["/api/admin/support/tickets/sample1/status", "admin", "handler-internal"],
  ["/api/admin/telegram/conversations", "admin", "handler-internal"],
  ["/api/admin/telegram/conversations/sample1/messages", "admin", "handler-internal"],
  ["/api/admin/third-party-subscriptions/distribution", "admin", "handler-internal"],
  ["/api/admin/third-party-subscriptions/sources", "admin", "handler-internal"],
  ["/api/admin/third-party-subscriptions/distribution/owned", "admin", "handler-internal"],
  ["/api/admin/third-party-subscriptions/distribution/supply", "admin", "handler-internal"],
  ["/api/admin/third-party-subscriptions/sources/sample1", "admin", "handler-internal"],
  ["/api/admin/third-party-subscriptions/sources/sample1/enable", "admin", "handler-internal"],
  ["/api/admin/third-party-subscriptions/sources/sample1/nodes", "admin", "handler-internal"],
  ["/api/admin/third-party-subscriptions/sources/sample1/nodes/sample1", "admin", "handler-internal"],
  ["/api/admin/user-commerce/ledger", "admin", "handler-internal"],
  ["/api/admin/user-commerce/orders", "admin", "handler-internal"],
  ["/api/admin/user-commerce/settlement", "admin", "handler-internal"],
  ["/api/admin/user-commerce/recharge-bonus-policy", "admin", "handler-internal"],
  ["/api/admin/user-commerce/share-users", "admin", "handler-internal"],
  ["/api/admin/subscription-links/sample1", "admin", "handler-internal"],
  ["/api/admin/subscription-links/metrics", "admin", "handler-internal"],
  ["/api/admin/subscription-links/sample1/collection-self-test", "admin", "handler-internal"],
  ["/api/admin/subscription-links/sample1/disable", "admin", "handler-internal"],
  ["/api/admin/subscription-links/sample1/enable", "admin", "handler-internal"],
  ["/api/admin/subscription-links/sample1/terms", "admin", "handler-internal"],
  ["/api/me/notifications", "money", "agent-control"],
  ["/api/me/support-requests", "admin", "handler-internal"],
  ["/api/me/notifications/read-all", "money", "agent-control"],
  ["/api/me/notifications/unread-count", "money", "agent-control"],
  ["/api/me/notifications/sample1/read", "money", "agent-control"],
  ["/api/me/support-assistant/respond", "money", "agent-control"],
  ["/api/me/support-requests/sample1", "admin", "handler-internal"],
  ["/api/me/support-requests/sample1/messages", "admin", "handler-internal"],
  ["/api/read/healthz", "read", "handler-internal"],
  ["/api/read/v1/accounts", "read", "handler-internal"],
  ["/api/read/v1/me", "read", "handler-internal"],
  ["/api/read/v1/me/ads-consent", "read", "handler-internal"],
  ["/api/read/v1/me/entitlements", "read", "handler-internal"],
  ["/api/read/v1/me/notifications", "money", "agent-control"],
  ["/api/read/v1/me/plan-switches", "read", "handler-internal"],
  ["/api/read/v1/me/support-requests", "admin", "handler-internal"],
  ["/api/read/v1/me/usage", "read", "handler-internal"],
  ["/api/read/v1/me/wallet", "read", "handler-internal"],
  ["/api/read/v1/me/notifications/unread-count", "money", "agent-control"],
  ["/api/read/v1/me/commerce/orders", "read", "handler-internal"],
  ["/api/read/v1/me/commerce/orders/sample1", "read", "handler-internal"],
  ["/api/read/v1/me/deferred/transitions", "read", "handler-internal"],
  ["/api/read/v1/me/deferred/transitions/sample1", "read", "handler-internal"],
  ["/api/read/v1/me/plan-switch/state", "read", "handler-internal"],
  ["/api/read/v1/me/recharge/orders", "read", "handler-internal"],
  ["/api/read/v1/me/recharge/orders/sample1", "read", "handler-internal"],
  ["/api/read/v1/me/referral/performance", "read", "handler-internal"],
  ["/api/read/v1/me/referral/profile", "read", "handler-internal"],
  ["/api/read/v1/me/subscription/requests", "read", "handler-internal"],
  ["/api/read/v1/me/wallet/ledger", "read", "handler-internal"],
  ["/api/read/v1/me/support-requests/sample1", "admin", "handler-internal"],
  ["/api/read/v1/admin/giftcards", "money", "agent-control"],
  ["/api/read/v1/admin/giftcards/sample1", "money", "agent-control"],
  ["/api/read/v1/admin/giftcards/nodes", "money", "agent-control"],
  ["/api/read/v1/admin/platform/nodes", "money", "agent-control"],
  ["/api/read/v1/admin/platform/ops-alerts", "money", "agent-control"],
  ["/api/read/v1/admin/platform/nodes/sample1", "money", "agent-control"],
  ["/api/read/v1/admin/platform/ops-alerts/banner", "money", "agent-control"],
  ["/api/read/v1/admin/platform/ops-alerts/health", "money", "agent-control"],
  ["/api/read/v1/admin/platform/ops-alerts/payment-health", "money", "agent-control"],
  ["/api/read/v1/admin/support/assignees", "admin", "handler-internal"],
  ["/api/read/v1/admin/support/tickets", "admin", "handler-internal"],
  ["/api/read/v1/admin/support/tickets/sample1", "admin", "handler-internal"],
  ["/api/read/v1/admin/support/tickets/sample1/events", "admin", "handler-internal"],
  ["/api/read/v1/accounts/sample1", "read", "handler-internal"],
  ["/api/read/v1/internal/node/config", "money", "agent-control"],
  ["/api/read/v1/catalog/offers", "read", "handler-internal"],
  ["/api/read/v1/catalog/offers/sample1", "read", "handler-internal"],
  ["/api/read/v1/recharge/offers", "read", "handler-internal"],
  ["/api/write/v1/admin/giftcards", "admin", "handler-internal"],
  ["/api/write/v1/admin/notifications", "money", "agent-control"],
  ["/api/write/v1/admin/platform/nodes", "money", "agent-control"],
  ["/api/write/v1/admin/platform/node-version-targets/sample1", "money", "agent-control"],
  ["/api/write/v1/admin/platform/nodes/sample1/adopt", "money", "agent-control"],
  ["/api/write/v1/admin/platform/nodes/sample1/backfill", "money", "agent-control"],
  ["/api/write/v1/admin/platform/nodes/sample1/disable", "money", "agent-control"],
  ["/api/write/v1/admin/platform/nodes/sample1/enable", "money", "agent-control"],
  ["/api/write/v1/admin/platform/nodes/sample1/install-token", "money", "agent-control"],
  ["/api/write/v1/admin/platform/nodes/sample1/retire", "money", "agent-control"],
  ["/api/write/v1/admin/platform/nodes/sample1/backfill/run", "money", "agent-control"],
  ["/api/write/v1/admin/platform/nodes/sample1/protector/rotate", "money", "agent-control"],
  ["/api/write/v1/admin/platform/nodes/sample1/token/rotate", "money", "agent-control"],
  ["/api/write/v1/admin/platform/nodes/sample1/token/sample1/revoke", "money", "agent-control"],
  ["/api/write/v1/admin/platform/ops-alerts/sample1/ack", "money", "agent-control"],
  ["/api/write/v1/admin/user-commerce/reward-clawbacks", "money", "agent-control"],
  ["/api/write/v1/admin/user-commerce/settlement-rate", "money", "agent-control"],
  ["/api/write/v1/admin/user-commerce/recharge-bonus-policy", "money", "agent-control"],
  ["/api/write/v1/admin/giftcards/sample1/export.csv", "admin", "handler-internal"],
  ["/api/write/v1/admin/giftcards/sample1/publish", "admin", "handler-internal"],
  ["/api/write/v1/admin/giftcards/sample1/revoke", "admin", "handler-internal"],
  ["/api/write/v1/admin/support/tickets/sample1/assignment", "admin", "handler-internal"],
  ["/api/write/v1/admin/support/tickets/sample1/messages", "admin", "handler-internal"],
  ["/api/write/v1/admin/support/tickets/sample1/status", "admin", "handler-internal"],
  ["/api/write/v1/desktop-login/confirm", "money", "agent-control"],
  ["/api/write/v1/desktop-login/redeem", "money", "agent-control"],
  ["/api/write/v1/desktop-login/refresh", "money", "agent-control"],
  ["/api/write/v1/desktop-login/revoke", "money", "agent-control"],
  ["/api/write/v1/giftcard/preview", "money", "agent-control"],
  ["/api/write/v1/me/ads-consent", "money", "agent-control"],
  ["/api/write/v1/me/checkout/cancel", "money", "agent-control"],
  ["/api/write/v1/me/checkout/confirm", "money", "agent-control"],
  ["/api/write/v1/me/checkout/quote", "money", "agent-control"],
  ["/api/write/v1/me/checkout/refund", "money", "agent-control"],
  ["/api/write/v1/me/giftcard/gift-email", "money", "agent-control"],
  ["/api/write/v1/me/giftcard/purchase", "money", "agent-control"],
  ["/api/write/v1/me/giftcard/redeem", "money", "agent-control"],
  ["/api/write/v1/me/giftcard/my-gifts", "money", "agent-control"], // index.mjs served the directory path
  ["/api/write/v1/me/giftcard/my-gifts/sample1/reissue", "money", "agent-control"],
  ["/api/write/v1/me/notifications/read-all", "money", "agent-control"],
  ["/api/write/v1/me/notifications/sample1/read", "money", "agent-control"],
  ["/api/write/v1/me/recharge/orders", "money", "agent-control"],
  ["/api/write/v1/me/referral/link", "money", "agent-control"],
  ["/api/write/v1/me/registration/provision", "money", "agent-control"],
  ["/api/write/v1/me/subscription/generate", "money", "agent-control"],
  ["/api/write/v1/me/subscription/reset", "money", "agent-control"],
  ["/api/write/v1/me/subscription/reveal", "money", "agent-control"],
  ["/api/write/v1/me/support-assistant/respond", "money", "agent-control"],
  ["/api/write/v1/internal/metering/cumulative", "money", "agent-control"],
  ["/api/write/v1/internal/metering/delta", "money", "agent-control"],
  ["/api/write/v1/internal/metering/node-counters", "money", "agent-control"],
  ["/api/write/v1/internal/node/enroll", "money", "agent-control"],
  ["/api/write/v1/internal/node/receipts", "money", "agent-control"],
  ["/api/write/v1/internal/node/backfill/run", "money", "agent-control"],
  ["/api/write/v1/internal/notifications/version-update", "money", "agent-control"],
  ["/api/write/v1/internal/subscription/credential-materials", "money", "agent-control"],
  ["/api/write/v1/referral/touch/sample1", "money", "agent-control"],
  ["/api/callback/v1/recharge/xsd", "money", "agent-control"],
  ["/api/desktop/grant-keys", "money", "agent-control"],
  ["/api/desktop/grants", "money", "agent-control"],
  ["/api/desktop/devices/register", "money", "agent-control"],
  ["/api/desktop/devices/unregister", "money", "agent-control"],
  ["/api/telegram/webhook", "money", "agent-control"],
  ["/api/pay/recharge/sample1", "money", "agent-control"],
  ["/api/sub/seg1/seg2", "money", "sub3"],
  ["/api/sub/clash.yaml", "money", "sub3"],
  ["/api/sub/a/sample1", "money", "sub3"],
  ["/api/sub/a/sample1/profile.yaml", "money", "sub3"],
  ["/api/sub/a/sample1/provider.yaml", "money", "sub3"],
];

// Exhaustive equivalence: every one of the 173 wrapper files in
// the pre-slimming tree, instantiated with a sample segment, must
// dispatch to the same handler kind the wrapper imported. Host
// follows the wrapper's host rule (sub hosts for the subscription
// surface, agent-control otherwise).
test("all 173 legacy routes dispatch to their original handler", async () => {
  const { seen, dispatch } = recorder();
  for (const [path, kind, host] of LEGACY_ROUTES) {
    seen.length = 0;
    const res = await dispatch(req(path, host === "sub3" ? "sub.flinkvpn.com" : undefined));
    assert.equal(res.status, 200, path);
    assert.equal(seen[0][0].split(":")[0], kind, path);
  }
});
