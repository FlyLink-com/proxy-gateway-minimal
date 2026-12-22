import assert from "node:assert/strict";
import test from "node:test";

import { createRelayMoneyHandler } from "../src/relay-money-handler.mjs";
import worker from "../src/index.mjs";
import {
  MONEY_DIGEST_MAPPINGS,
  createMoneyReceiptCodec,
  legacyLoadDigest,
  moneyReceiptCodecFromEnv,
  receiptReadList,
  runtimeDigest,
} from "../src/money-digest-construction.mjs";
import {
  applyMoneyDigestLoadTransform,
  legacyLoadDigestSync,
} from "../../../server/services/platform/money-digest-load-transform.mjs";

const env = {
  AGENT_FRONT_SECRET: "synthetic-ingress-key",
  CF_ACCESS_CLIENT_ID: "synthetic-access-id",
  CF_ACCESS_CLIENT_SECRET: "synthetic-access-secret",
  WORKER_ORIGIN: "https://worker.example.invalid",
};

test("relay handler forwards only whitelisted POST with contract headers", async () => {
  const seen = [];
  const handler = createRelayMoneyHandler({
    env,
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), init });
      return Response.json({ ok: true }, { status: 201 });
    },
  });
  const res = await handler(new Request("https://relay.example.invalid/api/write/v1/me/checkout/quote", {
    method: "POST",
    headers: {
      "x-flylink-ingress-key": env.AGENT_FRONT_SECRET,
      authorization: "Bearer synthetic",
      "idempotency-key": "synthetic-key-0001",
      cookie: "must-not-forward=1",
    },
    body: "{}",
  }));
  assert.equal(res.status, 201);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://worker.example.invalid/v1/me/checkout/quote");
  assert.equal(seen[0].init.headers.authorization, "Bearer synthetic");
  assert.equal(seen[0].init.headers["cf-access-client-id"], env.CF_ACCESS_CLIENT_ID);
  assert.equal(seen[0].init.headers.cookie, undefined);
  assert.equal(seen[0].init.headers["x-flylink-ingress-key"], undefined);
});

test("relay handler rejects non-whitelist, query, GET and bad ingress", async () => {
  let calls = 0;
  const handler = createRelayMoneyHandler({
    env,
    fetchImpl: async () => { calls++; return new Response("x"); },
  });
  const mk = (path, init = {}) => new Request(`https://relay.example.invalid${path}`, {
    method: "POST",
    headers: { "x-flylink-ingress-key": env.AGENT_FRONT_SECRET },
    body: "{}",
    ...init,
  });
  assert.equal((await handler(mk("/api/write/v1/me/other"))).status, 404);
  assert.equal((await handler(mk("/api/write/v1/me/checkout/quote?x=1"))).status, 404);
  assert.equal((await handler(mk("/api/write/v1/me/checkout/quote", { method: "GET", body: undefined }))).status, 404);
  const bad = mk("/api/write/v1/me/checkout/quote", {
    headers: { "x-flylink-ingress-key": "wrong" },
  });
  assert.equal((await handler(bad)).status, 401);
  assert.equal(calls, 0);
});

test("relay callback forwards no authorization and needs no ingress key", async () => {
  const seen = [];
  const handler = createRelayMoneyHandler({
    env,
    fetchImpl: async (url, init) => { seen.push({ url: String(url), init }); return new Response("ok"); },
  });
  const res = await handler(new Request("https://relay.example.invalid/api/callback/v1/recharge/xsd", {
    method: "POST",
    headers: {
      authorization: "Bearer must-not-forward",
    },
    body: "status=1",
  }));
  assert.equal(res.status, 200);
  assert.equal(seen[0].url, "https://worker.example.invalid/v1/internal/recharge/callback/xsd");
  assert.equal(seen[0].init.headers.authorization, undefined);
  assert.equal(seen[0].init.headers["content-type"], "application/x-www-form-urlencoded");
});

test("recharge orders path dispatches POST to creation, not the read 405", async () => {
  const res = await worker.fetch(new Request(
    "https://worker.example.invalid/v1/me/recharge/orders",
    { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
  ), {});
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error.code, "business_write_not_enabled");
});

const KEY = "synthetic-money-digest-key-00000001";

test("legacy load digest is deterministic, labelled and NULL-preserving", async () => {
  const args = {
    key: KEY,
    table: "platform_coin_operation_receipts",
    column: "idempotency_key",
    raw: "synthetic-key-0001",
  };
  const a = await legacyLoadDigest(args);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, await legacyLoadDigest(args));
  const otherTable = await legacyLoadDigest({
    ...args, table: "platform_coin_commerce_operation_receipts",
  });
  assert.notEqual(a, otherTable);
  assert.equal(await legacyLoadDigest({ ...args, raw: null }), null);
  await assert.rejects(
    legacyLoadDigest({ ...args, table: "platform_unknown" }),
    /money_digest_mapping_unknown/,
  );
  assert.equal(Object.keys(MONEY_DIGEST_MAPPINGS).length, 6);
});

test("receipt read list writes runtime digest and reads legacy too", async () => {
  const { write, read } = await receiptReadList({
    key: KEY,
    kind: "confirm_order",
    scope: "portal:synthetic-account",
    raw: "synthetic-key-0001",
    table: "platform_coin_commerce_operation_receipts",
    column: "idempotency_key",
  });
  assert.equal(write, await runtimeDigest({
    key: KEY, kind: "confirm_order",
    scope: "portal:synthetic-account", raw: "synthetic-key-0001",
  }));
  assert.equal(read[0], write);
  assert.equal(read.length, 2);
  assert.equal(new Set(read).size, read.length);
  await assert.rejects(
    runtimeDigest({ key: "short", kind: "k", scope: "s", raw: "r" }),
    /money_digest_key_invalid/,
  );
});

test("ruled codec dual-reads runtime and legacy, wallet writes runtime", async () => {
  const key = "synthetic-money-digest-key-00000001";
  const codec = createMoneyReceiptCodec({ key });
  const commerce = await codec.commerce("portal:acct", "synthetic-key-0001");
  assert.equal(commerce.read.length, 2);
  assert.equal(commerce.read[0], commerce.write);
  assert.equal(commerce.read[1], await legacyLoadDigest({
    key, table: "platform_coin_commerce_operation_receipts",
    column: "idempotency_key", raw: "synthetic-key-0001",
  }));
  const wallet = await codec.wallet("portal:acct", "synthetic-hold-0001");
  assert.match(wallet, /^[0-9a-f]{64}$/);
  assert.notEqual(wallet, commerce.write);
  for (const method of ["cancel", "release", "capture", "paymentOrder", "paymentReceipt"]) {
    const keys = await codec[method]("portal:acct", "synthetic-key-0001");
    assert.equal(keys.read.length, 2, method);
    assert.equal(keys.read[0], keys.write, method);
  }
  assert.equal(moneyReceiptCodecFromEnv({}), null);
  assert.throws(() => moneyReceiptCodecFromEnv({ MONEY_DIGEST_HMAC_KEY: "short" }),
    /money_digest_key_invalid/);
});

test("load transform mirrors legacy digest, NULL stays NULL, raw dropped", async () => {
  const key = "synthetic-money-digest-key-00000001";
  for (const [table, mapping] of Object.entries(MONEY_DIGEST_MAPPINGS)) {
    for (const column of Object.keys(mapping)) {
      assert.equal(
        legacyLoadDigestSync({ key, table, column, raw: "synthetic-key-0001" }),
        await legacyLoadDigest({ key, table, column, raw: "synthetic-key-0001" }),
        `${table}.${column}`,
      );
    }
  }
  const loaded = applyMoneyDigestLoadTransform({
    key, table: "platform_payment_receipts",
    row: { receipt_ref: "r1", event_dedupe_key: null },
  });
  assert.equal(loaded.event_dedupe_key_digest, null);
  assert.equal(Object.hasOwn(loaded, "event_dedupe_key"), false);
  assert.throws(() => applyMoneyDigestLoadTransform({
    key, table: "platform_unknown", row: {},
  }), /money_digest_mapping_unknown/);
});

test("relay handler forwards metering cumulative with ingress + write token only", async () => {
  const seen = [];
  const handler = createRelayMoneyHandler({
    env,
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), init });
      return Response.json({ metering: { status: "calculated" } }, { status: 200 });
    },
  });
  const res = await handler(new Request(
    "https://relay.example.invalid/api/write/v1/internal/metering/cumulative", {
      method: "POST",
      headers: {
        "x-flylink-ingress-key": env.AGENT_FRONT_SECRET,
        authorization: "Bearer synthetic-write-token",
        "idempotency-key": "metering:synthetic-0001",
        cookie: "session=synthetic",
      },
      body: "{}",
    }));
  assert.equal(res.status, 200);
  assert.equal(seen[0].url,
    "https://worker.example.invalid/v1/internal/metering/cumulative");
  assert.equal(seen[0].init.headers.authorization, "Bearer synthetic-write-token");
  assert.equal(seen[0].init.headers.cookie, undefined);
  assert.equal(seen[0].init.headers["x-flylink-ingress-key"], undefined);
  const noIngress = await handler(new Request(
    "https://relay.example.invalid/api/write/v1/internal/metering/cumulative", {
      method: "POST", headers: { authorization: "Bearer synthetic-write-token" }, body: "{}",
    }));
  assert.equal(noIngress.status, 401);
  assert.equal(seen.length, 1);
});

test("relay public subscription forwards without ingress and passes lifecycle headers", async () => {
  const { createRelayMoneyHandler } = await import("../src/relay-money-handler.mjs");
  const seen = [];
  const handler = createRelayMoneyHandler({
    env: { AGENT_FRONT_SECRET: "ingress-secret", CF_ACCESS_CLIENT_ID: "id",
      CF_ACCESS_CLIENT_SECRET: "secret", WORKER_ORIGIN: "https://worker.example.com" },
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), headers: init.headers });
      return new Response("proxies: []\n", { status: 200, headers: {
        "content-type": "application/x-yaml; charset=utf-8",
        "subscription-userinfo": "upload=1; download=2; total=3; expire=4",
        "profile-title": "FLINK VPN",
        "profile-update-interval": "1",
        "content-disposition": 'attachment; filename="FLINK VPN.yaml"',
        "cache-control": "no-cache, no-store, must-revalidate",
      } });
    },
  });
  const artifact = await handler(new Request(
    "https://relay.example.com/api/sub?__subpath=a%2Fsynthetic-artifact%2Fprovider.yaml",
    { headers: { "user-agent": "clash-test" } }));
  assert.equal(artifact.status, 200);
  assert.match(artifact.headers.get("subscription-userinfo") || "", /expire=4/);
  assert.equal(artifact.headers.get("profile-title"), "FLINK VPN");
  assert.equal(artifact.headers.get("profile-update-interval"), "1");
  assert.equal(artifact.headers.get("content-disposition"),
    'attachment; filename="FLINK VPN.yaml"');
  assert.equal(seen[0].url, "https://worker.example.com/sub/a/synthetic-artifact/provider.yaml");
  assert.equal(seen[0].headers["cf-access-client-id"], "id");
  assert.equal(seen[0].headers.authorization, undefined);
  const token = await handler(new Request(
    "https://relay.example.com/sub/clash.yaml?token=pgsub_synthetic"));
  assert.equal(token.status, 200);
  assert.equal(seen[1].url, "https://worker.example.com/sub/clash.yaml?token=pgsub_synthetic");
  const bad = await handler(new Request(
    "https://relay.example.com/sub/clash.yaml?token=pgsub_synthetic&extra=1"));
  assert.equal(bad.status, 404);
  const badPath = await handler(new Request(
    "https://relay.example.com/api/sub?__subpath=..%2Fadmin"));
  assert.equal(badPath.status, 404);
});
