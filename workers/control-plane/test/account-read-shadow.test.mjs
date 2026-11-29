import assert from "node:assert/strict";
import test from "node:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createProtectedAccountDirectoryShadow, accountShadowPageProof, accountShadowReceiptBytes } from "../../../server/services/platform/account-directory-shadow-protected.mjs";
import { createAdminUserMonitorService } from "../../../server/services/platform/admin-user-monitor.mjs";
import { createWorker, authHeaders, FIXTURE_ACCOUNTS } from "./helpers.mjs";

test("synthetic BWH directory contract compares paginated Worker D1 results without serving them", async (t) => {
  const { mf } = await createWorker({ withAgent: false, withWriteToken: false, writerPhase: "BWH_ACTIVE" });
  t.after(() => mf.dispose());
  const sorted = [...FIXTURE_ACCOUNTS].sort((a, b) =>
    a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.id > b.id) ? -1 : 1);
  const service = createAdminUserMonitorService({
    controlStore: {
      listUserMonitorAccountDirectory({ status, afterCreatedAt, afterId, limit }) {
        return sorted.filter((row) =>
          (!status || row.status === status) &&
          (!afterId || row.createdAt < afterCreatedAt || (row.createdAt === afterCreatedAt && row.id < afterId))
        ).slice(0, limit).map((row) => ({ ...row, registrationSource: "other" }));
      },
    },
  });
  const outcomes = [];
  const now = Date.now();
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const checkpoint = createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
  const receipts = new Map();
  const submit = createProtectedAccountDirectoryShadow({
    source: "fixture-sqlite", target: "fixture-d1", observe: (outcome) => outcomes.push(outcome),
    workerOrigin: "https://control-plane.local", readToken: authHeaders().Authorization?.slice(7) ?? authHeaders().authorization.slice(7),
    publicKey, now: () => now, timeoutMs: 2000,
    loadReceipt: async (key) => receipts.get(key),
    fetchImpl: async (url, init) => {
      assert.equal(url.origin, "https://control-plane.local");
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      return mf.dispatchFetch(url.toString(), init);
    },
  });
  let cursor = undefined;
  let count = 0;
  do {
    const query = { status: "active", limit: "2", ...(cursor && { cursor }) };
    const primary = service.readAccounts(query);
    assert(primary.items.every((row) => row.registrationSource === "other" && !Object.hasOwn(row, "updatedAt")));
    const url = "https://control-plane.local/v1/accounts?" + new URLSearchParams(query);
    const target = await mf.dispatchFetch(url, { headers: authHeaders() });
    assert.equal(target.status, 200);
    const proof = accountShadowPageProof(query, primary);
    assert.deepEqual(accountShadowPageProof(query, await target.json()), proof);
    const receipt = { source: "fixture-sqlite", target: "fixture-d1", checkpoint,
      sourceAsOfMs: now, expiresAtMs: now + 10_000, ...proof };
    receipt.signature = sign(null, accountShadowReceiptBytes(receipt), privateKey).toString("base64url");
    receipts.set(receipt.queryHash, receipt);
    await submit(query, primary);
    count += primary.items.length;
    cursor = primary.nextCursor;
    assert(count <= sorted.length);
  } while (cursor);
  assert.equal(count, sorted.filter((row) => row.status === "active").length);
  assert.deepEqual(outcomes, Array(Math.ceil(count / 2)).fill("match"));
});
