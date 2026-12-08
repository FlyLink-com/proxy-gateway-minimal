import assert from "node:assert/strict";
import test from "node:test";

import { createRelayMoneyHandler } from "../src/relay-money-handler.mjs";
import {
  MONEY_DIGEST_MAPPINGS,
  legacyLoadDigest,
  receiptReadList,
  runtimeDigest,
} from "../src/money-digest-construction.mjs";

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

test("relay callback forwards no authorization", async () => {
  const seen = [];
  const handler = createRelayMoneyHandler({
    env,
    fetchImpl: async (url, init) => { seen.push({ url: String(url), init }); return new Response("ok"); },
  });
  const res = await handler(new Request("https://relay.example.invalid/api/callback/v1/recharge/xsd", {
    method: "POST",
    headers: {
      "x-flylink-ingress-key": env.AGENT_FRONT_SECRET,
      authorization: "Bearer must-not-forward",
    },
    body: "status=1",
  }));
  assert.equal(res.status, 200);
  assert.equal(seen[0].url, "https://worker.example.invalid/v1/internal/recharge/callback/xsd");
  assert.equal(seen[0].init.headers.authorization, undefined);
  assert.equal(seen[0].init.headers["content-type"], "application/x-www-form-urlencoded");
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
  assert.equal(Object.keys(MONEY_DIGEST_MAPPINGS).length, 5);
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
