// Certificate probe write-back relay contract (2026-12-31).
// The external probe posts to the relay write entry; the relay
// forwards exactly one POST path to the Worker internal route,
// carrying only content-type + the dedicated secret header. The
// Worker verifies the secret (503 fail-closed until configured),
// the domain allowlist and the checkedAt window itself. No
// ingress key: the probe is not a BFF caller. Synthetic values
// only; nothing here configures a production secret.
import test from "node:test";
import assert from "node:assert/strict";
import {
  relayForwardHeaders, resolveRelayMoneyRoute,
} from "../src/relay-money-entry.mjs";
import { createRelayMoneyHandler } from "../src/relay-money-handler.mjs";
import { createRelayDispatcher } from "../relay-vercel/lib/relay-dispatch.mjs";
import {
  createRelayMoneyHandler as createVercelRelayMoneyHandler,
} from "../relay-vercel/lib/relay-money-handler.mjs";

const RELAY_PATH = "/api/write/v1/internal/ops/certificate-expiry";
const WORKER_PATH = "/v1/internal/ops/certificate-expiry";
const SECRET = "synthetic-cert-probe-secret-value-0123456789";

test("relay whitelist: exact cert probe write only, no query", () => {
  assert.deepEqual(resolveRelayMoneyRoute(RELAY_PATH, ""), {
    workerPath: WORKER_PATH, kind: "cert_probe_write", method: "POST",
  });
  for (const [path, search] of [
    [RELAY_PATH, "?x=1"],
    [RELAY_PATH + "/extra", ""],
    ["/api/write/v1/internal/ops/certificate-expiry2", ""],
    ["/api/read/v1/internal/ops/certificate-expiry", ""],
    [WORKER_PATH, ""],
  ]) {
    assert.equal(resolveRelayMoneyRoute(path, search), null, `${path}${search}`);
  }
});

test("relay forward headers: only content-type + cert secret", () => {
  assert.deepEqual(relayForwardHeaders("cert_probe_write", {
    "x-flylink-cert-probe-secret": SECRET,
    authorization: "Bearer should-not-forward",
    cookie: "session=should-not-forward",
    origin: "https://example.invalid",
    "x-flylink-ingress-key": "should-not-forward",
    "idempotency-key": "should-not-forward",
  }), {
    "content-type": "application/json",
    "x-flylink-cert-probe-secret": SECRET,
  });
  // Missing secret forwards content-type only; the Worker then
  // rejects (401, or 503 while unconfigured) -- never a relay 200.
  assert.deepEqual(relayForwardHeaders("cert_probe_write", {}),
    { "content-type": "application/json" });
});

function recordingUpstream(calls) {
  return async (url, init) => {
    calls.push({ url: String(url), init });
    return Response.json({ written: [] }, { status: 200 });
  };
}

const ENV = {
  // Deliberately no AGENT_FRONT_SECRET: cert_probe_write must not
  // require the BFF ingress key.
  CF_ACCESS_CLIENT_ID: "cf-id",
  CF_ACCESS_CLIENT_SECRET: "cf-secret",
  WORKER_ORIGIN: "https://worker.example.com",
};

test("relay handler forwards cert write without ingress key", async () => {
  for (const create of [createRelayMoneyHandler, createVercelRelayMoneyHandler]) {
    const calls = [];
    const handler = create({ env: ENV, fetchImpl: recordingUpstream(calls) });
    const body = JSON.stringify({ source: "external_probe", results: [] });
    const res = await handler(new Request(
      `https://agent-control.flinkvpn.com${RELAY_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-flylink-cert-probe-secret": SECRET,
          authorization: "Bearer should-not-forward",
          cookie: "session=should-not-forward",
        },
        body,
      }));
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `https://worker.example.com${WORKER_PATH}`);
    assert.equal(calls[0].init.method, "POST");
    assert.equal(calls[0].init.body, body);
    assert.equal(
      calls[0].init.headers["x-flylink-cert-probe-secret"], SECRET);
    assert.equal(calls[0].init.headers.authorization, undefined);
    assert.equal(calls[0].init.headers.cookie, undefined);
    assert.equal(calls[0].init.headers["cf-access-client-id"], "cf-id");
  }
});

test("relay handler rejects non-POST and query before upstream", async () => {
  const calls = [];
  const handler = createVercelRelayMoneyHandler({
    env: ENV, fetchImpl: recordingUpstream(calls),
  });
  for (const [path, method] of [
    [RELAY_PATH, "GET"],
    [RELAY_PATH, "PUT"],
    [`${RELAY_PATH}?x=1`, "POST"],
    [`${RELAY_PATH}/extra`, "POST"],
  ]) {
    const res = await handler(new Request(
      `https://agent-control.flinkvpn.com${path}`, {
        method,
        headers: { "x-flylink-cert-probe-secret": SECRET },
        ...(method === "GET" ? {} : { body: "{}" }),
      }));
    assert.equal(res.status, 404, `${method} ${path}`);
  }
  assert.equal(calls.length, 0);
});

test("dispatcher routes cert write to money handler on relay host only", async () => {
  const seen = [];
  const make = (kind) => async (req) => {
    seen.push([kind, new URL(req.url).pathname]);
    return new Response(kind, { status: 200 });
  };
  const dispatch = createRelayDispatcher({
    money: make("money"), admin: make("admin"), read: make("read"),
    agent: (route) => make("agent:" + route),
  });
  const ok = await dispatch(new Request(
    `https://agent-control.flinkvpn.com${RELAY_PATH}`,
    { method: "POST", body: "{}" }));
  assert.equal(ok.status, 200);
  assert.deepEqual(seen, [["money", RELAY_PATH]]);

  seen.length = 0;
  const wrongHost = await dispatch(new Request(
    `https://sub.flinkvpn.com${RELAY_PATH}`,
    { method: "POST", body: "{}" }));
  assert.equal(wrongHost.status, 404);
  assert.deepEqual(seen, []);
});
