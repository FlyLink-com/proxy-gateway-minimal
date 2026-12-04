import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { createProtectedAccountDirectoryShadow, accountShadowPageProof, accountShadowReceiptBytes } from "../services/platform/account-directory-shadow-protected.mjs";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const now = 1700000000000;
const query = { limit: "1", status: "active" };
const page = { items: [{ id: "acct-example", status: "active", createdAt: "2023-11-14T00:00:00.000Z" }], nextCursor: null };
function receipt(overrides = {}) {
  const r = { source: "sqlite-fixture", target: "d1-fixture", checkpoint: "a".repeat(64),
    sourceAsOfMs: now, expiresAtMs: now + 30_000, ...accountShadowPageProof(query, page), ...overrides };
  return { ...r, signature: sign(null, accountShadowReceiptBytes(r), privateKey).toString("base64url") };
}
function setup({ r = receipt(), response = () => Response.json(page), nowImpl = () => now } = {}) {
  const reports = [];
  const calls = [];
  const submit = createProtectedAccountDirectoryShadow({
    source: "sqlite-fixture", target: "d1-fixture", workerOrigin: "https://isolated.example",
    readToken: "fixture-only-read-token", publicKey, now: nowImpl,
    loadReceipt: async () => r, observe: (status) => reports.push(status),
    fetchImpl: async (url, init) => { calls.push({ url, init }); return response(); },
  });
  return { submit, reports, calls };
}
test("protected transport accepts only a matching fresh signed page and does not forward caller headers", async () => {
  const { submit, reports, calls } = setup();
  await submit(query, page);
  assert.deepEqual(reports, ["match"]);
  assert.equal(calls[0].url.href, "https://isolated.example/v1/accounts?status=active&limit=1");
  assert.equal(calls[0].init.redirect, "error");
  assert.deepEqual(calls[0].init.headers, {
    authorization: "Bearer fixture-only-read-token", accept: "application/json",
  });
});
test("expired, tampered, wrong-target, wrong-query, missing or source-drift receipts never start a Worker read", async () => {
  for (const [r, q, p] of [
    [receipt({ expiresAtMs: now }), query, page],
    [{ ...receipt(), checkpoint: "b".repeat(64) }, query, page],
    [receipt({ target: "another-target" }), query, page],
    [receipt(), { ...query, limit: "2" }, page],
    [null, query, page],
    [receipt(), query, { ...page, items: [] }],
  ]) {
    const { submit, reports, calls } = setup({ r });
    await submit(q, p);
    assert.deepEqual(reports, ["unverified_freshness"]);
    assert.equal(calls.length, 0);
  }
});
test("target drift and expiry in flight cannot produce a match; HTTP denial and oversized data stay diagnostic", async () => {
  for (const [response, outcome] of [
    [() => Response.json({ ...page, items: [] }), "unverified_freshness"],
    [() => new Response(null, { status: 401 }), "unavailable"],
    [() => new Response("x".repeat(65_537), { headers: { "content-type": "application/json" } }), "unavailable"],
  ]) {
    const { submit, reports } = setup({ response });
    await submit(query, page);
    assert.deepEqual(reports, [outcome]);
  }
  let time = now;
  const { submit, reports } = setup({
    nowImpl: () => time,
    response: () => {
      time += 30_000;
      return Response.json(page);
    },
  });
  await submit(query, page);
  assert.deepEqual(reports, ["unverified_freshness"]);
});

test("Access mode sends only the dedicated machine identity, not an app bearer", async () => {
  const reports = [];
  const submit = createProtectedAccountDirectoryShadow({
    source: "sqlite-fixture", target: "d1-fixture", workerOrigin: "https://isolated.example",
    access: { clientId: "123abc.access", clientSecret: "fixture-dedicated-secret" },
    publicKey, now: () => now, observe: (x) => reports.push(x), loadReceipt: async () => receipt(),
    fetchImpl: async (_, init) => {
      assert.equal(init.headers.authorization, undefined);
      assert.equal(init.headers["CF-Access-Client-Id"], "123abc.access");
      assert.equal(init.headers["CF-Access-Client-Secret"], "fixture-dedicated-secret");
      return Response.json(page);
    },
  });
  await submit(query, page);
  assert.deepEqual(reports, ["match"]);
});
