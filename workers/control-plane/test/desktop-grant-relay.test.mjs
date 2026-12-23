import assert from "node:assert/strict";
import test from "node:test";

import {
  relayForwardHeaders,
  resolveRelayMoneyRoute,
} from "../src/relay-money-entry.mjs";
import { createRelayMoneyHandler } from "../src/relay-money-handler.mjs";

// Desktop Grant relay contract (2026-12-23, Yi approved production
// opening): the desktop client calls the four public paths
// directly with no BFF ingress key; the Worker verifies the
// Cognito Bearer + device proof. iso-login must never resolve.
const env = {
  AGENT_FRONT_SECRET: "synthetic-ingress",
  CF_ACCESS_CLIENT_ID: "synthetic-access-id",
  CF_ACCESS_CLIENT_SECRET: "synthetic-access-secret",
  WORKER_ORIGIN: "https://worker.example.invalid",
};
const BEARER = ["Bearer", "synthetic-token-1"].join(" ");

test("relay desktop_grant routes resolve exact whitelist, iso-login never", () => {
  for (const [path, method] of [
    ["/api/desktop/devices/register", "POST"],
    ["/api/desktop/devices/unregister", "POST"],
    ["/api/desktop/grants", "POST"],
    ["/api/desktop/grant-keys", "GET"],
  ]) {
    assert.deepEqual(resolveRelayMoneyRoute(path), {
      workerPath: path, kind: "desktop_grant", method,
    });
    assert.equal(resolveRelayMoneyRoute(path, "?bogus=1"), null);
  }
  assert.equal(resolveRelayMoneyRoute("/api/desktop/iso-login"), null);
  assert.equal(resolveRelayMoneyRoute("/api/desktop/devices"), null);
});

test("relay desktop_grant forward headers keep Bearer+Idempotency, strip cookie/Origin", () => {
  const headers = relayForwardHeaders("desktop_grant", {
    authorization: BEARER,
    "idempotency-key": "synthetic-key-1",
    cookie: "session=synthetic",
    origin: "https://example.invalid",
    "x-referral-token": "a".repeat(32),
  });
  assert.deepEqual(headers, {
    "content-type": "application/json",
    authorization: BEARER,
    "idempotency-key": "synthetic-key-1",
  });
});

test("relay handler forwards desktop_grant without ingress key, strips cookie", async () => {
  const seen = [];
  const handler = createRelayMoneyHandler({
    env,
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), init });
      return Response.json({ ok: true }, {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    },
  });
  const res = await handler(new Request(
    "https://relay.example.invalid/api/desktop/grants", {
      method: "POST",
      headers: {
        authorization: BEARER,
        "idempotency-key": "synthetic-key-1",
        cookie: "session=synthetic",
        "content-type": "application/json",
      },
      body: "{}",
    }));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /application\/json/);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://worker.example.invalid/api/desktop/grants");
  assert.equal(seen[0].init.headers.authorization, BEARER);
  assert.equal(seen[0].init.headers["idempotency-key"], "synthetic-key-1");
  assert.equal(seen[0].init.headers.cookie, undefined);

  const keys = await handler(new Request(
    "https://relay.example.invalid/api/desktop/grant-keys"));
  assert.equal(keys.status, 200);
  assert.equal(seen[1].url, "https://worker.example.invalid/api/desktop/grant-keys");

  const iso = await handler(new Request(
    "https://relay.example.invalid/api/desktop/iso-login", {
      method: "POST", body: "{}",
      headers: { "content-type": "application/json" },
    }));
  assert.equal(iso.status, 404);
  assert.equal(seen.length, 2);

  const wrongMethod = await handler(new Request(
    "https://relay.example.invalid/api/desktop/grant-keys",
    { method: "POST", body: "{}" }));
  assert.equal(wrongMethod.status, 404);
});
