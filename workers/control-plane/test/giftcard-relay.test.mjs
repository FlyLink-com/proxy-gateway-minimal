import assert from "node:assert/strict";
import test from "node:test";

import {
  relayForwardHeaders,
  resolveRelayGiftcardRoute,
  resolveRelayMoneyRoute,
} from "../src/relay-money-entry.mjs";
import { createRelayMoneyHandler } from "../src/relay-money-handler.mjs";

// Giftcard relay contract (batch 2/3/4 follow-up): user redeem +
// Admin giftcard_write entries on the money relay. Synthetic values
// only; the Worker write gate stays default-off and is not touched.
const REF = `gft_${"c".repeat(32)}`;
const env = {
  AGENT_FRONT_SECRET: "synthetic-ingress",
  CF_ACCESS_CLIENT_ID: "synthetic-access-id",
  CF_ACCESS_CLIENT_SECRET: "synthetic-access-secret",
  WORKER_ORIGIN: "https://worker.example.invalid",
};
const BEARER = ["Bearer", "synthetic-token-1"].join(" ");

test("relay giftcard routes resolve exact whitelist and rewrite to Worker paths", () => {
  assert.deepEqual(resolveRelayMoneyRoute("/api/write/v1/me/giftcard/redeem"), {
    workerPath: "/v1/me/giftcard/redeem", kind: "user_write", method: "POST",
  });
  assert.deepEqual(resolveRelayMoneyRoute("/api/write/v1/me/giftcard/gift-email"), {
    workerPath: "/v1/me/giftcard/gift-email", kind: "user_write", method: "POST",
  });
  assert.equal(
    resolveRelayMoneyRoute("/api/write/v1/me/giftcard/gift-email", "?x=1"), null);
  assert.deepEqual(resolveRelayGiftcardRoute("/api/write/v1/admin/giftcards"), {
    workerPath: "/v1/admin/giftcards", kind: "giftcard_write", method: "POST",
  });
  assert.deepEqual(
    resolveRelayGiftcardRoute(`/api/write/v1/admin/giftcards/${REF}/publish`), {
      workerPath: `/v1/admin/giftcards/${REF}/publish`,
      kind: "giftcard_write", method: "POST",
    });
  assert.deepEqual(
    resolveRelayGiftcardRoute(`/api/write/v1/admin/giftcards/${REF}/revoke`), {
      workerPath: `/v1/admin/giftcards/${REF}/revoke`,
      kind: "giftcard_write", method: "POST",
    });
  assert.deepEqual(
    resolveRelayGiftcardRoute(`/api/write/v1/admin/giftcards/${REF}/export.csv`), {
      workerPath: `/v1/admin/giftcards/${REF}/export.csv`,
      kind: "giftcard_write", method: "GET",
    });
  // Non-whitelist shapes never resolve.
  for (const path of [
    "/api/write/v1/admin/giftcards/not-a-ref/publish",
    `/api/write/v1/admin/giftcards/${REF}`,
    `/api/write/v1/admin/giftcards/${REF}/delete`,
    "/api/write/v1/me/giftcard",
    "/api/write/v1/me/giftcard/redeem/extra",
    "/api/admin/giftcards",
  ]) {
    assert.equal(resolveRelayMoneyRoute(path), null, path);
  }
  // No query string on giftcard entries.
  assert.equal(
    resolveRelayMoneyRoute("/api/write/v1/admin/giftcards", "?limit=1"), null);
  assert.equal(
    resolveRelayMoneyRoute("/api/write/v1/me/giftcard/redeem", "?x=1"), null);
});

test("relay giftcard forward headers strip cookie/origin, keep bearer + idempotency", () => {
  const headers = relayForwardHeaders("giftcard_write", {
    authorization: BEARER,
    "idempotency-key": "giftcard-key-0000000001",
    cookie: "session=must-not-forward",
    origin: "https://admin.example.test",
    "x-referral-token": "A".repeat(32),
  });
  assert.equal(headers.authorization, BEARER);
  assert.equal(headers["idempotency-key"], "giftcard-key-0000000001");
  assert.equal(headers.cookie, undefined);
  assert.equal(headers.origin, undefined);
  assert.equal(headers["x-referral-token"], undefined);
  // Admin client sends no idempotency key: header stays absent.
  const noKey = relayForwardHeaders("giftcard_write", { authorization: BEARER });
  assert.equal(noKey["idempotency-key"], undefined);
});

test("relay handler forwards giftcard redeem/create/export with ingress, strips cookie", async () => {
  const seen = [];
  const handler = createRelayMoneyHandler({
    env,
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), init });
      if (String(url).endsWith("/export.csv")) {
        return new Response("redemption_ref\r\n", {
          status: 200,
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": `attachment; filename="giftcard-${REF}-redemptions.csv"`,
          },
        });
      }
      return Response.json({ ok: true }, { status: 201 });
    },
  });
  const base = "https://relay.example.invalid";
  const headers = {
    "x-flylink-ingress-key": env.AGENT_FRONT_SECRET,
    authorization: BEARER,
    "idempotency-key": "giftcard-key-0000000001",
    cookie: "session=must-not-forward",
    "content-type": "application/json",
  };
  let res = await handler(new Request(`${base}/api/write/v1/me/giftcard/redeem`, {
    method: "POST", headers, body: JSON.stringify({ code: "D".repeat(32), channel: "web" }),
  }));
  assert.equal(res.status, 201);
  assert.equal(seen.at(-1).url, "https://worker.example.invalid/v1/me/giftcard/redeem");
  assert.equal(seen.at(-1).init.headers.authorization, BEARER);
  assert.equal(seen.at(-1).init.headers["idempotency-key"], "giftcard-key-0000000001");
  assert.equal(seen.at(-1).init.headers.cookie, undefined);
  assert.equal(seen.at(-1).init.headers["x-flylink-ingress-key"], undefined);
  assert.equal(seen.at(-1).init.headers["cf-access-client-id"], env.CF_ACCESS_CLIENT_ID);

  res = await handler(new Request(`${base}/api/write/v1/admin/giftcards`, {
    method: "POST", headers, body: "{}",
  }));
  assert.equal(res.status, 201);
  assert.equal(seen.at(-1).url, "https://worker.example.invalid/v1/admin/giftcards");
  assert.equal(seen.at(-1).init.headers.cookie, undefined);

  res = await handler(new Request(
    `${base}/api/write/v1/admin/giftcards/${REF}/export.csv`,
    { method: "GET", headers }));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/csv/);
  assert.match(res.headers.get("content-disposition"), /redemptions\.csv/);
  assert.equal(seen.at(-1).url,
    `https://worker.example.invalid/v1/admin/giftcards/${REF}/export.csv`);
  assert.equal(seen.at(-1).init.body, undefined);
});

test("relay handler rejects giftcard non-whitelist, wrong method, missing ingress", async () => {
  let calls = 0;
  const handler = createRelayMoneyHandler({
    env,
    fetchImpl: async () => { calls += 1; return Response.json({ ok: true }); },
  });
  const base = "https://relay.example.invalid";
  const good = {
    "x-flylink-ingress-key": env.AGENT_FRONT_SECRET,
    authorization: BEARER,
    "content-type": "application/json",
  };
  const cases = [
    [`${base}/api/write/v1/admin/giftcards/not-a-ref/publish`, { method: "POST", headers: good, body: "{}" }, 404],
    [`${base}/api/write/v1/me/giftcard/redeem`, { method: "GET", headers: good }, 404],
    [`${base}/api/write/v1/admin/giftcards/${REF}/export.csv`, { method: "POST", headers: good, body: "{}" }, 404],
    [`${base}/api/write/v1/admin/giftcards?limit=1`, { method: "POST", headers: good, body: "{}" }, 404],
    // No ingress key (browser-direct on the money surface): 401.
    [`${base}/api/write/v1/me/giftcard/redeem`, {
      method: "POST",
      headers: { authorization: BEARER, "content-type": "application/json" },
      body: "{}",
    }, 401],
    [`${base}/api/write/v1/admin/giftcards`, {
      method: "POST",
      headers: { authorization: BEARER, "content-type": "application/json" },
      body: "{}",
    }, 401],
  ];
  for (const [url, init, expected] of cases) {
    const res = await handler(new Request(url, init));
    assert.equal(res.status, expected, url);
  }
  assert.equal(calls, 0);
});

test("relay giftcard preview: ingress required, only client IP forwards, retry-after passes", async () => {
  assert.deepEqual(resolveRelayMoneyRoute("/api/write/v1/giftcard/preview"), {
    workerPath: "/v1/giftcard/preview", kind: "giftcard_preview", method: "POST",
  });
  assert.equal(
    resolveRelayMoneyRoute("/api/write/v1/giftcard/preview", "?x=1"), null);
  const headers = relayForwardHeaders("giftcard_preview", {
    authorization: BEARER,
    cookie: "session=browser",
    "idempotency-key": "giftcard-key-0000000001",
    "x-flylink-client-ip": "203.0.113.7",
  });
  assert.equal(headers.authorization, undefined);
  assert.equal(headers.cookie, undefined);
  assert.equal(headers["idempotency-key"], undefined);
  assert.equal(headers["x-flylink-client-ip"], "203.0.113.7");
  // Malformed client IP never forwards.
  assert.equal(relayForwardHeaders("giftcard_preview", {
    "x-flylink-client-ip": "not an ip",
  })["x-flylink-client-ip"], undefined);

  const seen = [];
  const handler = createRelayMoneyHandler({
    env,
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), init });
      return Response.json(
        { error: { code: "rate_limited", message: "rate limit exceeded" } },
        { status: 429, headers: { "retry-after": "60" } });
    },
  });
  const base = "https://relay.example.invalid";
  const res = await handler(new Request(`${base}/api/write/v1/giftcard/preview`, {
    method: "POST",
    headers: {
      "x-flylink-ingress-key": env.AGENT_FRONT_SECRET,
      authorization: BEARER,
      cookie: "session=browser",
      "x-flylink-client-ip": "203.0.113.7",
      "content-type": "application/json",
    },
    body: JSON.stringify({ code: "D".repeat(32) }),
  }));
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "60");
  assert.equal(seen[0].url, "https://worker.example.invalid/v1/giftcard/preview");
  assert.equal(seen[0].init.headers.authorization, undefined);
  assert.equal(seen[0].init.headers.cookie, undefined);
  assert.equal(seen[0].init.headers["x-flylink-client-ip"], "203.0.113.7");
  assert.equal(seen[0].init.headers["x-flylink-ingress-key"], undefined);

  // Browser-direct (no BFF ingress key) and wrong method reject.
  for (const [init, expected] of [
    [{ method: "POST", headers: { "content-type": "application/json" }, body: "{}" }, 401],
    [{ method: "GET", headers: { "x-flylink-ingress-key": env.AGENT_FRONT_SECRET } }, 404],
  ]) {
    const rejected = await handler(
      new Request(`${base}/api/write/v1/giftcard/preview`, init));
    assert.equal(rejected.status, expected);
  }
  assert.equal(seen.length, 1);
});

test("relay giftcard_read routes resolve list/nodes/detail, frontend path never resolves", () => {
  assert.deepEqual(resolveRelayMoneyRoute("/api/read/v1/admin/giftcards"), {
    workerPath: "/v1/admin/giftcards", kind: "giftcard_read", method: "GET",
  });
  assert.deepEqual(resolveRelayMoneyRoute("/api/read/v1/admin/giftcards/nodes"), {
    workerPath: "/v1/admin/giftcards/nodes", kind: "giftcard_read", method: "GET",
  });
  assert.deepEqual(resolveRelayMoneyRoute(`/api/read/v1/admin/giftcards/${REF}`), {
    workerPath: `/v1/admin/giftcards/${REF}`, kind: "giftcard_read", method: "GET",
  });
  // List query: Worker allowlist only, rebuilt in canonical order.
  assert.deepEqual(
    resolveRelayMoneyRoute(
      "/api/read/v1/admin/giftcards",
      "?offset=50&limit=20&status=active&audience=all&kind=coins"),
    {
      workerPath: "/v1/admin/giftcards?kind=coins&audience=all&status=active&limit=20&offset=50",
      kind: "giftcard_read", method: "GET",
    });
  // Embedded-query form resolves identically.
  assert.equal(
    resolveRelayMoneyRoute("/api/read/v1/admin/giftcards?limit=200").workerPath,
    "/v1/admin/giftcards?limit=200");
  for (const [path, search] of [
    // Frontend path is the BFF's to translate; never a relay entry.
    ["/api/admin/giftcards", ""],
    [`/api/admin/giftcards/${REF}`, ""],
    ["/api/read/v1/admin/giftcards/not-a-ref", ""],
    [`/api/read/v1/admin/giftcards/${REF}/export.csv`, ""],
    ["/api/read/v1/admin/giftcards", "?unknown=1"],
    ["/api/read/v1/admin/giftcards", "?kind=other"],
    ["/api/read/v1/admin/giftcards", "?audience=some"],
    ["/api/read/v1/admin/giftcards", "?status=pending"],
    ["/api/read/v1/admin/giftcards", "?limit=0"],
    ["/api/read/v1/admin/giftcards", "?limit=201"],
    ["/api/read/v1/admin/giftcards", "?limit=1e2"],
    ["/api/read/v1/admin/giftcards", "?offset=-1"],
    ["/api/read/v1/admin/giftcards", "?limit=20&limit=30"],
    // Detail/nodes carry no query string.
    [`/api/read/v1/admin/giftcards/${REF}`, "?limit=1"],
    ["/api/read/v1/admin/giftcards/nodes", "?limit=1"],
  ]) {
    assert.equal(resolveRelayMoneyRoute(path, search), null, `${path}${search}`);
  }
});

test("relay giftcard_read forward headers keep bearer only", () => {
  assert.deepEqual(
    relayForwardHeaders("giftcard_read", {
      authorization: BEARER,
      "idempotency-key": "giftcard-key-0000000001",
      cookie: "session=must-not-forward",
      origin: "https://admin.example.test",
      "x-referral-token": "A".repeat(32),
    }),
    { "content-type": "application/json", authorization: BEARER });
});

test("relay handler forwards giftcard_read with ingress, rejects wrong method/no ingress/bad query", async () => {
  const seen = [];
  const handler = createRelayMoneyHandler({
    env,
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), init });
      return Response.json({ items: [] });
    },
  });
  const base = "https://relay.example.invalid";
  const headers = {
    "x-flylink-ingress-key": env.AGENT_FRONT_SECRET,
    authorization: BEARER,
    "idempotency-key": "giftcard-key-0000000001",
    cookie: "session=must-not-forward",
    origin: "https://admin.example.test",
  };
  let res = await handler(new Request(
    `${base}/api/read/v1/admin/giftcards?status=active&limit=20`,
    { method: "GET", headers }));
  assert.equal(res.status, 200);
  assert.equal(seen.at(-1).url,
    "https://worker.example.invalid/v1/admin/giftcards?status=active&limit=20");
  assert.equal(seen.at(-1).init.method, "GET");
  assert.equal(seen.at(-1).init.body, undefined);
  assert.equal(seen.at(-1).init.headers.authorization, BEARER);
  assert.equal(seen.at(-1).init.headers["idempotency-key"], undefined);
  assert.equal(seen.at(-1).init.headers.cookie, undefined);
  assert.equal(seen.at(-1).init.headers.origin, undefined);
  assert.equal(seen.at(-1).init.headers["x-flylink-ingress-key"], undefined);
  assert.equal(seen.at(-1).init.headers["cf-access-client-id"], env.CF_ACCESS_CLIENT_ID);

  res = await handler(new Request(
    `${base}/api/read/v1/admin/giftcards/${REF}`, { method: "GET", headers }));
  assert.equal(res.status, 200);
  assert.equal(seen.at(-1).url, `https://worker.example.invalid/v1/admin/giftcards/${REF}`);

  res = await handler(new Request(
    `${base}/api/read/v1/admin/giftcards/nodes`, { method: "GET", headers }));
  assert.equal(res.status, 200);
  assert.equal(seen.at(-1).url, "https://worker.example.invalid/v1/admin/giftcards/nodes");

  const calls = seen.length;
  for (const [url, init, expected] of [
    [`${base}/api/read/v1/admin/giftcards`, { method: "POST", headers, body: "{}" }, 404],
    [`${base}/api/read/v1/admin/giftcards?unknown=1`, { method: "GET", headers }, 404],
    [`${base}/api/admin/giftcards`, { method: "GET", headers }, 404],
    // Browser-direct (no BFF ingress key): 401.
    [`${base}/api/read/v1/admin/giftcards`,
      { method: "GET", headers: { authorization: BEARER } }, 401],
  ]) {
    const rejected = await handler(new Request(url, init));
    assert.equal(rejected.status, expected, url);
  }
  assert.equal(seen.length, calls);
});
