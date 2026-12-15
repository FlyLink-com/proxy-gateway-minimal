// Admin giftcard batch 1: migration 0021 + GiftcardRepository against
// a real Miniflare D1 with the real migrations applied. Synthetic data
// only; no routes, no write gate, no remote resources.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Miniflare } from "miniflare";
import { createWorker, splitMigrationStatements } from "./helpers.mjs";
import {
  GiftcardRepository,
  deriveGiftcardStatus,
  normalizeGiftcardSpec,
} from "../src/repositories/giftcard-repository.mjs";

const GUARD = { guardSql: "1 = 1", guardArgs: [] };
const T0 = "2026-12-12T00:00:00.000Z";
const CLAIM_START = "2026-12-13T00:00:00.000Z";
const CLAIM_END = "2027-01-12T00:00:00.000Z";
const IN_WINDOW = "2026-12-20T00:00:00.000Z";

const digestOf = (plaintext) =>
  createHash("sha256").update(plaintext).digest("hex");

async function seedAccount(db, id, createdAt, status = "active") {
  await db
    .prepare(
      `INSERT INTO platform_accounts (id, owner_ref, status, created_at, updated_at, metadata_json)
       VALUES (?, ?, ?, ?, ?, '{}')`,
    )
    .bind(id, `owner-${id}`, status, createdAt, createdAt)
    .run();
}

async function makeCoinsBatch(repo, overrides = {}) {
  const { giftcardRef } = await repo.createGiftcard({
    kind: "coins",
    audience: "all",
    title: "synthetic coins batch",
    spec: { coinType: "bonus_coins", amountUnits: 10, expiryDays: 7 },
    totalCodes: 3,
    claimStartAt: CLAIM_START,
    claimEndAt: CLAIM_END,
    createdByRef: "admin-synth-1",
    at: T0,
    ...GUARD,
    ...overrides,
  });
  return giftcardRef;
}

async function issueCodes(repo, giftcardRef, plaintexts) {
  return repo.insertCodes({
    giftcardRef,
    codes: plaintexts.map((plaintext, index) => ({
      codeRef: `gfc_${giftcardRef}_${index}`,
      codeDigest: digestOf(plaintext),
      codePrefix: plaintext.slice(0, 6),
    })),
    actorRef: "admin-synth-1",
    at: T0,
    ...GUARD,
  });
}

test("0021 applies on an empty database and re-running it is a no-op", async (t) => {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } };",
    compatibilityDate: "2025-06-01",
    d1Databases: { CONTROL_DB: "giftcard-empty-test" },
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("CONTROL_DB");
  const sql = await readFile(
    new URL("../migrations/0021_giftcard_slice.sql", import.meta.url),
    "utf8",
  );
  const statements = splitMigrationStatements(sql);
  await db.batch(statements.map((statement) => db.prepare(statement)));
  // Idempotent re-run (IF NOT EXISTS throughout).
  await db.batch(statements.map((statement) => db.prepare(statement)));
  const { results } = await db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table'
        AND name LIKE 'platform_giftcard%' ORDER BY name`,
    )
    .all();
  assert.deepEqual(results.map((row) => row.name), [
    "platform_giftcard_codes",
    "platform_giftcard_events",
    "platform_giftcard_rate_limits",
    "platform_giftcard_redemptions",
    "platform_giftcards",
  ]);
});

test("0021 applies after the full migration set and re-running is a no-op", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const sql = await readFile(
    new URL("../migrations/0021_giftcard_slice.sql", import.meta.url),
    "utf8",
  );
  const statements = splitMigrationStatements(sql);
  await db.batch(statements.map((statement) => db.prepare(statement)));
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM platform_giftcards")
    .first();
  assert.equal(row.n, 0);
});

test("table CHECKs reject illegal combinations and hard-cap breaches", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const insertBatch = (overrides) => {
    const row = {
      giftcard_ref: "gft_check",
      kind: "coins",
      audience: "all",
      title: "check batch",
      note: "",
      node_id: null,
      spec_json: JSON.stringify({ coinType: "bonus_coins", amountUnits: 10, expiryDays: 7 }),
      total_codes: 10,
      max_claims_per_account: 1,
      claim_start_at: CLAIM_START,
      claim_end_at: CLAIM_END,
      status: "draft",
      created_by_ref: "admin-synth-1",
      created_at: T0,
      updated_at: T0,
      ...overrides,
    };
    const columns = Object.keys(row);
    return db
      .prepare(
        `INSERT INTO platform_giftcards(${columns.join(",")})
         VALUES(${columns.map(() => "?").join(",")})`,
      )
      .bind(...columns.map((column) => row[column]))
      .run();
  };

  // Subscription batch without explicit node_id (C2).
  await assert.rejects(insertBatch({
    kind: "subscription",
    audience: "registered",
    spec_json: JSON.stringify({
      plan: "offerv_plan_30d_50gb_monthly_v1",
      monthlyTrafficGb: 50, durationDays: 30, activation: "queued",
    }),
  }));
  // Subscription audience domain is unified with coins (0022):
  // 'all'/'unregistered' land, an unknown audience still rejects.
  await insertBatch({
    giftcard_ref: "gft_check_sub_all",
    kind: "subscription",
    audience: "all",
    node_id: "node-synth-1",
    spec_json: JSON.stringify({
      plan: "offerv_plan_30d_50gb_monthly_v1",
      monthlyTrafficGb: 50, durationDays: 30, activation: "queued",
    }),
  });
  await insertBatch({
    giftcard_ref: "gft_check_sub_unreg",
    kind: "subscription",
    audience: "unregistered",
    node_id: "node-synth-1",
    spec_json: JSON.stringify({
      plan: "offerv_plan_30d_50gb_monthly_v1",
      monthlyTrafficGb: 50, durationDays: 30, activation: "queued",
    }),
  });
  await assert.rejects(insertBatch({
    giftcard_ref: "gft_check_bad_audience",
    audience: "vip",
  }));
  // Coins batch must not carry a node.
  await assert.rejects(insertBatch({ node_id: "node-synth-1" }));
  // Coins total over the 10000 hard cap (200 * 100).
  await assert.rejects(insertBatch({
    total_codes: 100,
    spec_json: JSON.stringify({ coinType: "bonus_coins", amountUnits: 200, expiryDays: 7 }),
  }));
  // Annual plan over the 5000 GB hard cap (200 * 26).
  await assert.rejects(insertBatch({
    kind: "subscription",
    audience: "registered",
    node_id: "node-synth-1",
    total_codes: 26,
    spec_json: JSON.stringify({
      plan: "offerv_plan_365d_200gb_monthly_v1",
      monthlyTrafficGb: 200, durationDays: 365, activation: "queued",
    }),
  }));
  // max_claims_per_account is pinned to 1.
  await assert.rejects(insertBatch({ max_claims_per_account: 2 }));
  // total_codes over 1000.
  await assert.rejects(insertBatch({ total_codes: 1001 }));
  // Claim window over 90 days.
  await assert.rejects(insertBatch({ claim_end_at: "2027-06-01T00:00:00.000Z" }));
  // Draft carrying published fields; active without them.
  await assert.rejects(insertBatch({
    published_by_ref: "admin-synth-1", published_at: T0,
  }));
  await assert.rejects(insertBatch({ status: "active" }));
  // Revoked without reason.
  await assert.rejects(insertBatch({
    status: "revoked", revoked_by_ref: "admin-synth-1", revoked_at: T0,
  }));
  // Missing spec fields must not slip through a NULL-valued CHECK:
  // annual plan without monthlyTrafficGb at total_codes=1000 would
  // otherwise bypass the 5000 GB cap.
  await assert.rejects(insertBatch({
    kind: "subscription",
    audience: "registered",
    node_id: "node-synth-1",
    total_codes: 1000,
    spec_json: JSON.stringify({
      plan: "offerv_plan_365d_200gb_monthly_v1",
      durationDays: 365, activation: "queued",
    }),
  }));
  await assert.rejects(insertBatch({
    spec_json: JSON.stringify({ coinType: "bonus_coins", expiryDays: 7 }),
  }));
  // Garbage claim-window dates are refused, not NULL-passed.
  await assert.rejects(insertBatch({
    claim_start_at: "not-a-date", claim_end_at: "also-not-a-date",
  }));
  // The legal row lands.
  await insertBatch({});

  // Redemption state-machine linkage: credited without a ref, pending
  // with a lease, processing without a lease are all refused.
  await seedAccount(db, "acct-check-1", "2026-01-01T00:00:00.000Z");
  await db
    .prepare(
      `INSERT INTO platform_giftcard_codes(code_ref,giftcard_ref,code_digest,code_prefix,status,created_at)
       VALUES('gfc_check','gft_check',?,'ABCDEF','unclaimed',?)`,
    )
    .bind(digestOf("synthetic-code-check"), T0)
    .run();
  const insertRedemption = (overrides) => {
    const row = {
      redemption_ref: "gfr_check",
      giftcard_ref: "gft_check",
      code_ref: "gfc_check",
      account_id: "acct-check-1",
      status: "pending",
      actor_scope: "giftcard_redemption",
      idempotency_key: "giftcard_gfc_check",
      source_type: "giftcard_coins_grant",
      source_ref: "giftcard_redemption_gfr_check",
      next_attempt_at: IN_WINDOW,
      expires_at: CLAIM_END,
      created_at: IN_WINDOW,
      updated_at: IN_WINDOW,
      ...overrides,
    };
    const columns = Object.keys(row);
    return db
      .prepare(
        `INSERT INTO platform_giftcard_redemptions(${columns.join(",")})
         VALUES(${columns.map(() => "?").join(",")})`,
      )
      .bind(...columns.map((column) => row[column]))
      .run();
  };
  await assert.rejects(insertRedemption({
    status: "credited", credited_at: IN_WINDOW,
  }));
  await assert.rejects(insertRedemption({
    lease_token: "lease-x", lease_until: IN_WINDOW,
  }));
  await assert.rejects(insertRedemption({ status: "processing" }));
  await assert.rejects(insertRedemption({
    status: "failed",
  }));
  // Idempotency key / source ref shapes are pinned to the refs.
  await assert.rejects(insertRedemption({ idempotency_key: "something-else" }));
  await assert.rejects(insertRedemption({ source_ref: "something-else" }));
  await insertRedemption({});
});

test("digest and idempotency uniques hold; plaintext never lands in the database", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new GiftcardRepository(db);
  const giftcardRef = await makeCoinsBatch(repo);
  const plaintexts = ["SYNTHCODE-alpha-0001", "SYNTHCODE-beta-0002"];
  const { inserted } = await issueCodes(repo, giftcardRef, plaintexts);
  assert.equal(inserted, 2);

  // Same digest again (even under another batch) violates UNIQUE.
  const otherRef = await makeCoinsBatch(repo, { title: "second batch" });
  await assert.rejects(repo.insertCodes({
    giftcardRef: otherRef,
    codes: [{
      codeRef: "gfc_dup",
      codeDigest: digestOf(plaintexts[0]),
      codePrefix: plaintexts[0].slice(0, 6),
    }],
    actorRef: "admin-synth-1",
    at: T0,
    ...GUARD,
  }));

  // Repository refuses plaintext-shaped input outright (C4).
  await assert.rejects(
    repo.insertCodes({
      giftcardRef,
      codes: [{ codeRef: "gfc_plain", code: plaintexts[0], codeDigest: digestOf("x"), codePrefix: "SYNTHC" }],
      actorRef: "admin-synth-1",
      at: T0,
      ...GUARD,
    }),
    /digests only/,
  );

  // No plaintext anywhere in the giftcard tables.
  for (const table of [
    "platform_giftcards", "platform_giftcard_codes",
    "platform_giftcard_redemptions", "platform_giftcard_events",
    "platform_giftcard_rate_limits",
  ]) {
    const { results } = await db.prepare(`SELECT * FROM ${table}`).all();
    const dump = JSON.stringify(results);
    for (const plaintext of plaintexts) {
      assert.ok(!dump.includes(plaintext), `${table} leaked a plaintext code`);
    }
  }
});

test("claim CAS: intent + code flip atomically, one live intent per account per batch", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new GiftcardRepository(db);
  await seedAccount(db, "acct-claim-1", "2026-01-01T00:00:00.000Z");
  await seedAccount(db, "acct-claim-2", "2026-01-01T00:00:00.000Z");
  const giftcardRef = await makeCoinsBatch(repo);
  const plaintexts = ["SYNTHCODE-claim-0001", "SYNTHCODE-claim-0002", "SYNTHCODE-claim-0003"];
  await issueCodes(repo, giftcardRef, plaintexts);

  // Draft batch: not claimable, and nothing is written.
  let result = await repo.createClaimIntent({
    codeDigest: digestOf(plaintexts[0]),
    accountId: "acct-claim-1",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  });
  assert.equal(result.created, false);

  const { published } = await repo.publishGiftcard({
    giftcardRef, actorRef: "admin-synth-1", at: T0, ...GUARD,
  });
  assert.equal(published, true);
  // Publish is a CAS: the second call does not re-publish.
  const again = await repo.publishGiftcard({
    giftcardRef, actorRef: "admin-synth-1", at: T0, ...GUARD,
  });
  assert.equal(again.published, false);
  // Replaying publish with the same timestamp does not duplicate the
  // audit event.
  const publishEvents = (await repo.listEventsByGiftcard(giftcardRef))
    .filter((event) => event.eventType === "published");
  assert.equal(publishEvents.length, 1);

  result = await repo.createClaimIntent({
    codeDigest: digestOf(plaintexts[0]),
    accountId: "acct-claim-1",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  });
  assert.equal(result.created, true);
  const code = await repo.findCodeByDigest(digestOf(plaintexts[0]));
  assert.equal(code.status, "claimed");
  assert.equal(code.claimedByAccountId, "acct-claim-1");
  assert.equal(code.redemptionRef, result.redemptionRef);
  const redemption = await repo.findRedemptionByRef(result.redemptionRef);
  assert.equal(redemption.status, "pending");
  assert.equal(redemption.sourceType, "giftcard_coins_grant");
  assert.equal(redemption.idempotencyKey, `giftcard_${code.codeRef}`);

  // Same code again: ineligible, no second intent.
  result = await repo.createClaimIntent({
    codeDigest: digestOf(plaintexts[0]),
    accountId: "acct-claim-2",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  });
  assert.equal(result.created, false);

  // Same account, second code in the same batch: the one-per-account
  // partial unique index aborts the batch (pending intent exists).
  await assert.rejects(repo.createClaimIntent({
    codeDigest: digestOf(plaintexts[1]),
    accountId: "acct-claim-1",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  }));
  // The aborted claim left the second code unclaimed.
  const second = await repo.findCodeByDigest(digestOf(plaintexts[1]));
  assert.equal(second.status, "unclaimed");

  // Unknown digest: generic ineligible, nothing written.
  result = await repo.createClaimIntent({
    codeDigest: digestOf("SYNTHCODE-does-not-exist"),
    accountId: "acct-claim-2",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  });
  assert.equal(result.created, false);

  // Outside the claim window: ineligible.
  result = await repo.createClaimIntent({
    codeDigest: digestOf(plaintexts[1]),
    accountId: "acct-claim-2",
    claimChannel: "web",
    at: "2027-02-01T00:00:00.000Z",
    expiresAt: CLAIM_END,
    ...GUARD,
  });
  assert.equal(result.created, false);
});

test("C3 coins audience compares account created_at with claim_start_at", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new GiftcardRepository(db);
  await seedAccount(db, "acct-old", "2026-12-01T00:00:00.000Z");
  await seedAccount(db, "acct-new", "2026-12-14T00:00:00.000Z");

  const registeredRef = await makeCoinsBatch(repo, { audience: "registered" });
  await issueCodes(repo, registeredRef, ["SYNTHCODE-reg-0001", "SYNTHCODE-reg-0002"]);
  await repo.publishGiftcard({ giftcardRef: registeredRef, actorRef: "admin-synth-1", at: T0, ...GUARD });

  // New account (created after window opened) cannot claim registered.
  let result = await repo.createClaimIntent({
    codeDigest: digestOf("SYNTHCODE-reg-0001"),
    accountId: "acct-new",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  });
  assert.equal(result.created, false);
  // Old account can.
  result = await repo.createClaimIntent({
    codeDigest: digestOf("SYNTHCODE-reg-0001"),
    accountId: "acct-old",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  });
  assert.equal(result.created, true);

  const unregisteredRef = await makeCoinsBatch(repo, { audience: "unregistered" });
  await issueCodes(repo, unregisteredRef, ["SYNTHCODE-unreg-0001", "SYNTHCODE-unreg-0002"]);
  await repo.publishGiftcard({ giftcardRef: unregisteredRef, actorRef: "admin-synth-1", at: T0, ...GUARD });

  result = await repo.createClaimIntent({
    codeDigest: digestOf("SYNTHCODE-unreg-0001"),
    accountId: "acct-old",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  });
  assert.equal(result.created, false);
  result = await repo.createClaimIntent({
    codeDigest: digestOf("SYNTHCODE-unreg-0001"),
    accountId: "acct-new",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  });
  assert.equal(result.created, true);
});

test("fulfillment lease flow: claim, fail-retry, credit, reconciliation, expire", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new GiftcardRepository(db);
  await seedAccount(db, "acct-flow-1", "2026-01-01T00:00:00.000Z");
  await seedAccount(db, "acct-flow-2", "2026-01-01T00:00:00.000Z");
  const giftcardRef = await makeCoinsBatch(repo);
  await issueCodes(repo, giftcardRef, ["SYNTHCODE-flow-0001", "SYNTHCODE-flow-0002"]);
  await repo.publishGiftcard({ giftcardRef, actorRef: "admin-synth-1", at: T0, ...GUARD });
  const first = await repo.createClaimIntent({
    codeDigest: digestOf("SYNTHCODE-flow-0001"),
    accountId: "acct-flow-1",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  });
  assert.equal(first.created, true);

  const claimed = await repo.claimNextRedemption({
    at: IN_WINDOW,
    leaseToken: "lease-1",
    leaseUntil: "2026-12-20T00:00:30.000Z",
    ...GUARD,
  });
  assert.equal(claimed.redemptionRef, first.redemptionRef);
  assert.equal(claimed.status, "processing");
  assert.equal(claimed.attemptCount, 1);
  assert.equal(claimed.leaseGeneration, 1);

  // Wrong lease token cannot complete it.
  let outcome = await repo.completeRedemption({
    redemptionRef: first.redemptionRef,
    leaseToken: "lease-wrong",
    lotRef: "lot_synth_1",
    at: IN_WINDOW,
    ...GUARD,
  });
  assert.equal(outcome.credited, false);

  // Fail retryable, then re-claim after next_attempt_at and credit.
  outcome = await repo.failRedemption({
    redemptionRef: first.redemptionRef,
    leaseToken: "lease-1",
    outcome: "failed",
    lastError: "synthetic_transient",
    nextAttemptAt: "2026-12-20T01:00:00.000Z",
    at: IN_WINDOW,
    ...GUARD,
  });
  assert.equal(outcome.updated, true);
  const notYet = await repo.claimNextRedemption({
    at: IN_WINDOW,
    leaseToken: "lease-2",
    leaseUntil: "2026-12-20T00:01:00.000Z",
    ...GUARD,
  });
  assert.equal(notYet, null);
  const reclaimed = await repo.claimNextRedemption({
    at: "2026-12-20T01:00:00.000Z",
    leaseToken: "lease-2",
    leaseUntil: "2026-12-20T01:00:30.000Z",
    ...GUARD,
  });
  assert.equal(reclaimed.redemptionRef, first.redemptionRef);
  assert.equal(reclaimed.attemptCount, 2);
  outcome = await repo.completeRedemption({
    redemptionRef: first.redemptionRef,
    leaseToken: "lease-2",
    lotRef: "lot_synth_1",
    at: "2026-12-20T01:00:10.000Z",
    ...GUARD,
  });
  assert.equal(outcome.credited, true);
  const credited = await repo.findRedemptionByRef(first.redemptionRef);
  assert.equal(credited.status, "credited");
  assert.equal(credited.lotRef, "lot_synth_1");
  assert.equal(credited.leaseToken, null);

  // Credited still blocks a second claim by the same account.
  await assert.rejects(repo.createClaimIntent({
    codeDigest: digestOf("SYNTHCODE-flow-0002"),
    accountId: "acct-flow-1",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  }));

  // Second account claims, then the intent expires unfulfilled.
  const second = await repo.createClaimIntent({
    codeDigest: digestOf("SYNTHCODE-flow-0002"),
    accountId: "acct-flow-2",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: "2026-12-21T00:00:00.000Z",
    ...GUARD,
  });
  assert.equal(second.created, true);
  const swept = await repo.expireDueRedemptions({
    at: "2026-12-22T00:00:00.000Z",
    ...GUARD,
  });
  assert.equal(swept.expired, 1);
  assert.equal(swept.reconciliationRequired, 0);
  const expired = await repo.findRedemptionByRef(second.redemptionRef);
  assert.equal(expired.status, "expired");

  // Audit trail carries the lifecycle.
  const events = await repo.listEventsByGiftcard(giftcardRef);
  const types = events.map((event) => event.eventType);
  for (const expected of [
    "created", "codes_issued", "published",
    "claim_intent_created", "fulfillment_failed", "fulfillment_credited",
  ]) {
    assert.ok(types.includes(expected), `missing audit event ${expected}`);
  }
});

test("revoke flips unclaimed codes, keeps claimed ones, and is a CAS", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new GiftcardRepository(db);
  await seedAccount(db, "acct-revoke-1", "2026-01-01T00:00:00.000Z");
  const giftcardRef = await makeCoinsBatch(repo);
  await issueCodes(repo, giftcardRef, ["SYNTHCODE-rev-0001", "SYNTHCODE-rev-0002"]);
  await repo.publishGiftcard({ giftcardRef, actorRef: "admin-synth-1", at: T0, ...GUARD });
  await repo.createClaimIntent({
    codeDigest: digestOf("SYNTHCODE-rev-0001"),
    accountId: "acct-revoke-1",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  });
  const { revoked } = await repo.revokeGiftcard({
    giftcardRef,
    actorRef: "admin-synth-1",
    reason: "synthetic revoke",
    at: IN_WINDOW,
    ...GUARD,
  });
  assert.equal(revoked, true);
  const claimed = await repo.findCodeByDigest(digestOf("SYNTHCODE-rev-0001"));
  const unclaimed = await repo.findCodeByDigest(digestOf("SYNTHCODE-rev-0002"));
  assert.equal(claimed.status, "claimed");
  assert.equal(unclaimed.status, "revoked");
  const again = await repo.revokeGiftcard({
    giftcardRef,
    actorRef: "admin-synth-1",
    reason: "synthetic revoke again",
    at: IN_WINDOW,
    ...GUARD,
  });
  assert.equal(again.revoked, false);
  const batch = await repo.findGiftcardByRef(giftcardRef);
  assert.equal(batch.status, "revoked");
  assert.equal(batch.revokeReason, "synthetic revoke");
});

test("immutable triggers refuse created_at/by and spec rewrites; facts cannot be deleted", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new GiftcardRepository(db);
  const giftcardRef = await makeCoinsBatch(repo);
  await issueCodes(repo, giftcardRef, ["SYNTHCODE-imm-0001"]);

  await assert.rejects(
    db.prepare(
      "UPDATE platform_giftcards SET created_at = '2027-01-01T00:00:00.000Z' WHERE giftcard_ref = ?",
    ).bind(giftcardRef).run(),
    /giftcard_immutable_field_denied/,
  );
  await assert.rejects(
    db.prepare(
      "UPDATE platform_giftcards SET created_by_ref = 'admin-other' WHERE giftcard_ref = ?",
    ).bind(giftcardRef).run(),
    /giftcard_immutable_field_denied/,
  );
  await assert.rejects(
    db.prepare(
      `UPDATE platform_giftcards
          SET spec_json = '{"coinType":"bonus_coins","amountUnits":99,"expiryDays":7}'
        WHERE giftcard_ref = ?`,
    ).bind(giftcardRef).run(),
    /giftcard_immutable_field_denied/,
  );
  // Migration 0030: digest/prefix rotation is allowed only while the code
  // stays unclaimed (mall purchase reissue); identity fields stay immutable.
  await assert.rejects(
    db.prepare(
      "UPDATE platform_giftcard_codes SET code_ref = 'code_other' WHERE giftcard_ref = ?",
    ).bind(giftcardRef).run(),
    /giftcard_code_immutable_field_denied/,
  );
  await db.prepare(
    "UPDATE platform_giftcard_codes SET code_digest = ? WHERE giftcard_ref = ?",
  ).bind(digestOf("SYNTHCODE-imm-9999"), giftcardRef).run();
  await assert.rejects(
    db.prepare("DELETE FROM platform_giftcards WHERE giftcard_ref = ?")
      .bind(giftcardRef).run(),
    /giftcard_delete_denied/,
  );
  await assert.rejects(
    db.prepare("DELETE FROM platform_giftcard_codes WHERE giftcard_ref = ?")
      .bind(giftcardRef).run(),
    /giftcard_code_delete_denied/,
  );
  await assert.rejects(
    db.prepare("UPDATE platform_giftcard_events SET actor_ref = 'x' WHERE giftcard_ref = ?")
      .bind(giftcardRef).run(),
    /giftcard_event_update_denied/,
  );
  await assert.rejects(
    db.prepare("DELETE FROM platform_giftcard_events WHERE giftcard_ref = ?")
      .bind(giftcardRef).run(),
    /giftcard_event_delete_denied/,
  );
});

test("lazy derived status: expired after window, exhausted when no unclaimed codes", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new GiftcardRepository(db);
  await seedAccount(db, "acct-lazy-1", "2026-01-01T00:00:00.000Z");
  const giftcardRef = await makeCoinsBatch(repo, { totalCodes: 1 });
  await issueCodes(repo, giftcardRef, ["SYNTHCODE-lazy-0001"]);
  await repo.publishGiftcard({ giftcardRef, actorRef: "admin-synth-1", at: T0, ...GUARD });

  let listed = await repo.listGiftcards({ now: IN_WINDOW });
  assert.equal(listed[0].derivedStatus, "active");
  await repo.createClaimIntent({
    codeDigest: digestOf("SYNTHCODE-lazy-0001"),
    accountId: "acct-lazy-1",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  });
  listed = await repo.listGiftcards({ now: IN_WINDOW });
  assert.equal(listed[0].derivedStatus, "exhausted");
  assert.equal(listed[0].counts.claimedCodes, 1);
  listed = await repo.listGiftcards({ now: "2027-02-01T00:00:00.000Z" });
  assert.equal(listed[0].derivedStatus, "expired");
  // Stored status is untouched by derivation.
  const stored = await repo.findGiftcardByRef(giftcardRef);
  assert.equal(stored.status, "active");
  assert.equal(
    deriveGiftcardStatus({ status: "draft", claimEndAt: CLAIM_END }, null, IN_WINDOW),
    "draft",
  );
});

test("repository validation pins caps and spec shapes before any write", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new GiftcardRepository(db);

  await assert.rejects(makeCoinsBatch(repo, { totalCodes: 1001 }), /totalCodes/);
  await assert.rejects(
    makeCoinsBatch(repo, {
      totalCodes: 100,
      spec: { coinType: "bonus_coins", amountUnits: 200, expiryDays: 7 },
    }),
    /10000/,
  );
  await assert.rejects(
    makeCoinsBatch(repo, { spec: { coinType: "paid_coins", amountUnits: 10, expiryDays: 7 } }),
    /bonus_coins/,
  );
  await assert.rejects(
    repo.createGiftcard({
      kind: "subscription",
      audience: "registered",
      title: "annual batch",
      nodeId: "node-synth-1",
      spec: {
        plan: "offerv_plan_365d_200gb_monthly_v1",
        monthlyTrafficGb: 200, durationDays: 365, activation: "queued",
      },
      totalCodes: 26,
      claimStartAt: CLAIM_START,
      claimEndAt: CLAIM_END,
      createdByRef: "admin-synth-1",
      at: T0,
      ...GUARD,
    }),
    /5000/,
  );
  await assert.rejects(
    repo.createGiftcard({
      kind: "subscription",
      audience: "registered",
      title: "no node batch",
      spec: {
        plan: "offerv_plan_30d_50gb_monthly_v1",
        monthlyTrafficGb: 50, durationDays: 30, activation: "queued",
      },
      totalCodes: 1,
      claimStartAt: CLAIM_START,
      claimEndAt: CLAIM_END,
      createdByRef: "admin-synth-1",
      at: T0,
      ...GUARD,
    }),
    /nodeId/,
  );
  assert.throws(
    () => normalizeGiftcardSpec("subscription", {
      plan: "offerv_plan_30d_50gb_monthly_v1",
      monthlyTrafficGb: 50, durationDays: 30, activation: "immediate",
    }, 1),
    /queued/,
  );

  // A legal subscription batch stores node_id explicitly (C2).
  const { giftcardRef } = await repo.createGiftcard({
    kind: "subscription",
    audience: "registered",
    title: "monthly batch",
    nodeId: "node-synth-1",
    spec: {
      plan: "offerv_plan_30d_50gb_monthly_v1",
      monthlyTrafficGb: 50, durationDays: 30, activation: "queued",
    },
    totalCodes: 10,
    claimStartAt: CLAIM_START,
    claimEndAt: CLAIM_END,
    createdByRef: "admin-synth-1",
    at: T0,
    ...GUARD,
  });
  const batch = await repo.findGiftcardByRef(giftcardRef);
  assert.equal(batch.nodeId, "node-synth-1");
  assert.equal(batch.spec.activation, "queued");
  assert.equal(batch.maxClaimsPerAccount, 1);
});

test("rate limit counter increments per window and fails closed on guard", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new GiftcardRepository(db);
  const base = {
    scope: "giftcard_redeem:account",
    subjectRef: "acct-rate-1",
    windowStartMs: 1765497600000,
    limit: 2,
    atMs: 1765497601000,
    ...GUARD,
  };
  assert.deepEqual(await repo.checkRateLimit(base), { allowed: true, count: 1 });
  assert.deepEqual(await repo.checkRateLimit(base), { allowed: true, count: 2 });
  assert.deepEqual(await repo.checkRateLimit(base), { allowed: false, count: 3 });
  const denied = await repo.checkRateLimit({
    ...base,
    subjectRef: "acct-rate-2",
    guardSql: "1 = 0",
    guardArgs: [],
  });
  assert.deepEqual(denied, { allowed: false, count: null });
  // Unknown scope is refused by the table CHECK.
  await assert.rejects(repo.checkRateLimit({ ...base, scope: "support_request:create" }));
});

test("guard failure aborts batch creation with zero writes", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new GiftcardRepository(db);
  await assert.rejects(makeCoinsBatch(repo, { guardSql: "1 = 0", guardArgs: [] }));
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM platform_giftcards")
    .first();
  assert.equal(row.n, 0);
  const events = await db
    .prepare("SELECT COUNT(*) AS n FROM platform_giftcard_events")
    .first();
  assert.equal(events.n, 0);
});

test("processing intent past expiry with lapsed lease goes to reconciliation, not expired", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new GiftcardRepository(db);
  await seedAccount(db, "acct-unknown-1", "2026-01-01T00:00:00.000Z");
  const giftcardRef = await makeCoinsBatch(repo);
  await issueCodes(repo, giftcardRef, ["SYNTHCODE-unknown-0001", "SYNTHCODE-unknown-0002"]);
  await repo.publishGiftcard({ giftcardRef, actorRef: "admin-synth-1", at: T0, ...GUARD });
  const intent = await repo.createClaimIntent({
    codeDigest: digestOf("SYNTHCODE-unknown-0001"),
    accountId: "acct-unknown-1",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: "2026-12-21T00:00:00.000Z",
    ...GUARD,
  });
  assert.equal(intent.created, true);
  const claimed = await repo.claimNextRedemption({
    at: IN_WINDOW,
    leaseToken: "lease-unknown",
    leaseUntil: "2026-12-20T00:00:30.000Z",
    ...GUARD,
  });
  assert.equal(claimed.status, "processing");

  // Lease lapsed and intent past expiry: outcome unknown, so the row
  // must block in reconciliation_required and keep the account's
  // one-per-batch slot occupied.
  const swept = await repo.expireDueRedemptions({
    at: "2026-12-22T00:00:00.000Z",
    ...GUARD,
  });
  assert.equal(swept.expired, 0);
  assert.equal(swept.reconciliationRequired, 1);
  const row = await repo.findRedemptionByRef(intent.redemptionRef);
  assert.equal(row.status, "reconciliation_required");
  assert.equal(row.lastError, "fulfillment_outcome_unknown_expired_lease");
  await assert.rejects(repo.createClaimIntent({
    codeDigest: digestOf("SYNTHCODE-unknown-0002"),
    accountId: "acct-unknown-1",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  }));
});

test("failRedemption replay does not duplicate the audit event", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new GiftcardRepository(db);
  await seedAccount(db, "acct-failreplay-1", "2026-01-01T00:00:00.000Z");
  const giftcardRef = await makeCoinsBatch(repo);
  await issueCodes(repo, giftcardRef, ["SYNTHCODE-failreplay-0001"]);
  await repo.publishGiftcard({ giftcardRef, actorRef: "admin-synth-1", at: T0, ...GUARD });
  await repo.createClaimIntent({
    codeDigest: digestOf("SYNTHCODE-failreplay-0001"),
    accountId: "acct-failreplay-1",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  });
  const claimed = await repo.claimNextRedemption({
    at: IN_WINDOW,
    leaseToken: "lease-failreplay",
    leaseUntil: "2026-12-20T00:00:30.000Z",
    ...GUARD,
  });
  const failArgs = {
    redemptionRef: claimed.redemptionRef,
    leaseToken: "lease-failreplay",
    outcome: "failed",
    lastError: "synthetic_transient",
    nextAttemptAt: "2026-12-20T01:00:00.000Z",
    at: IN_WINDOW,
    ...GUARD,
  };
  assert.equal((await repo.failRedemption(failArgs)).updated, true);
  assert.equal((await repo.failRedemption(failArgs)).updated, false);
  const failEvents = (await repo.listEventsByGiftcard(giftcardRef))
    .filter((event) => event.eventType === "fulfillment_failed");
  assert.equal(failEvents.length, 1);
});

test("0022 rebuild preserves rows/children/triggers and adds preview scope", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new GiftcardRepository(db);
  const giftcardRef = await makeCoinsBatch(repo);
  await issueCodes(repo, giftcardRef, ["SYNTHCODE-0022-0001"]);
  await repo.publishGiftcard({
    giftcardRef, actorRef: "admin-synth-1", at: T0, ...GUARD,
  });
  // Live child rows in every FK table before the rebuild.
  await seedAccount(db, "acct-0022-1", "2026-12-01T00:00:00.000Z");
  const intent = await repo.createClaimIntent({
    codeDigest: digestOf("SYNTHCODE-0022-0001"),
    accountId: "acct-0022-1",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  });
  assert.equal(intent.created, true);
  await repo.checkRateLimit({
    scope: "giftcard_redeem:ip", subjectRef: "synth-ip",
    windowStartMs: 1765497600000, limit: 30, atMs: 1765497601000, ...GUARD,
  });
  // Re-running 0022 rebuilds both tables again; rows, the child code
  // row (FK by name) and prior rate-limit rows must survive.
  const sql = await readFile(
    new URL("../migrations/0022_giftcard_audience_preview.sql", import.meta.url),
    "utf8",
  );
  const statements = splitMigrationStatements(sql);
  await db.batch(statements.map((statement) => db.prepare(statement)));
  const batch = await repo.findGiftcardByRef(giftcardRef);
  assert.equal(batch.status, "active");
  const counts = await repo.getGiftcardCounts(giftcardRef);
  assert.equal(counts.issuedCodes, 1);
  assert.equal(counts.claimedCodes, 1);
  const redemption = await repo.findRedemptionByRef(intent.redemptionRef);
  assert.equal(redemption.accountId, "acct-0022-1");
  assert.equal(redemption.status, "pending");
  const events = await repo.listEventsByGiftcard(giftcardRef, { limit: 100 });
  assert.ok(events.some((event) => event.eventType === "claim_intent_created"));
  const limits = await db.prepare(
    "SELECT scope, count FROM platform_giftcard_rate_limits").all();
  assert.deepEqual(limits.results, [{ scope: "giftcard_redeem:ip", count: 1 }]);
  // Preview scope is now legal; unknown scopes still reject.
  const previewLimit = await repo.checkRateLimit({
    scope: "giftcard_preview:ip", subjectRef: "synth-ip",
    windowStartMs: 1765497600000, limit: 10, atMs: 1765497601000, ...GUARD,
  });
  assert.deepEqual(previewLimit, { allowed: true, count: 1 });
  // Immutable + delete guards were recreated on the rebuilt table.
  await assert.rejects(db.prepare(
    "UPDATE platform_giftcards SET audience='registered' WHERE giftcard_ref=?",
  ).bind(giftcardRef).run());
  await assert.rejects(db.prepare(
    "DELETE FROM platform_giftcards WHERE giftcard_ref=?",
  ).bind(giftcardRef).run());
  const fk = await db.prepare("PRAGMA foreign_key_check").all();
  assert.deepEqual(fk.results, []);
});

test("subscription audience C3 claim CAS matches coins, boundary is unregistered", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new GiftcardRepository(db);
  await seedAccount(db, "acct-sub-old", "2026-12-01T00:00:00.000Z");
  await seedAccount(db, "acct-sub-boundary", CLAIM_START);
  await seedAccount(db, "acct-sub-new", "2026-12-14T00:00:00.000Z");
  const makeSub = async (audience, plaintexts) => {
    const { giftcardRef } = await repo.createGiftcard({
      kind: "subscription",
      audience,
      title: `synthetic sub ${audience}`,
      nodeId: "node-synth-1",
      spec: {
        plan: "offerv_plan_30d_50gb_monthly_v1",
        monthlyTrafficGb: 50, durationDays: 30, activation: "queued",
      },
      totalCodes: plaintexts.length,
      claimStartAt: CLAIM_START,
      claimEndAt: CLAIM_END,
      createdByRef: "admin-synth-1",
      at: T0,
      ...GUARD,
    });
    await issueCodes(repo, giftcardRef, plaintexts);
    await repo.publishGiftcard({
      giftcardRef, actorRef: "admin-synth-1", at: T0, ...GUARD,
    });
    return giftcardRef;
  };
  const claim = (plaintext, accountId) => repo.createClaimIntent({
    codeDigest: digestOf(plaintext),
    accountId,
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  });

  await makeSub("unregistered", ["SYNTHCODE-sub-unreg-1", "SYNTHCODE-sub-unreg-2"]);
  assert.equal((await claim("SYNTHCODE-sub-unreg-1", "acct-sub-old")).created, false);
  // created_at == claim_start_at is unregistered (new), not registered.
  assert.equal((await claim("SYNTHCODE-sub-unreg-1", "acct-sub-boundary")).created, true);
  assert.equal((await claim("SYNTHCODE-sub-unreg-2", "acct-sub-new")).created, true);

  await makeSub("registered", ["SYNTHCODE-sub-reg-1", "SYNTHCODE-sub-reg-2"]);
  assert.equal((await claim("SYNTHCODE-sub-reg-1", "acct-sub-boundary")).created, false);
  assert.equal((await claim("SYNTHCODE-sub-reg-1", "acct-sub-old")).created, true);

  await makeSub("all", ["SYNTHCODE-sub-all-1"]);
  assert.equal((await claim("SYNTHCODE-sub-all-1", "acct-sub-new")).created, true);

  // Unknown audience rejects before any write, both kinds.
  await assert.rejects(makeSub("vip", ["SYNTHCODE-sub-vip-1"]), /audience/);
  await assert.rejects(makeCoinsBatch(repo, { audience: "vip" }), /audience/);
});

test("preview lookup returns face only for a currently claimable code", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new GiftcardRepository(db);
  const giftcardRef = await makeCoinsBatch(repo, { audience: "unregistered" });
  await issueCodes(repo, giftcardRef, ["SYNTHCODE-preview-01", "SYNTHCODE-preview-02"]);
  // Draft batch does not preview.
  assert.equal(
    await repo.findPreviewByDigest(digestOf("SYNTHCODE-preview-01"), IN_WINDOW),
    null);
  await repo.publishGiftcard({
    giftcardRef, actorRef: "admin-synth-1", at: T0, ...GUARD,
  });
  // Before the window opens does not preview.
  assert.equal(
    await repo.findPreviewByDigest(digestOf("SYNTHCODE-preview-01"), T0), null);
  const preview = await repo.findPreviewByDigest(
    digestOf("SYNTHCODE-preview-01"), IN_WINDOW);
  assert.deepEqual(preview, {
    kind: "coins",
    audience: "unregistered",
    title: "synthetic coins batch",
    spec: { coinType: "bonus_coins", amountUnits: 10, expiryDays: 7 },
    claimEndAt: CLAIM_END,
    snapshot: {
      themeId: "tech-future", themeVersion: "v1",
      packagingId: "tech-hologram", packagingVersion: "v1",
      animationId: "tech-unbox", animationVersion: "v1",
      effectsId: "tech-spark", effectsVersion: "v1",
      soundId: "tech-chime", soundVersion: "v1",
    },
  });
  // Unknown digest and claimed code are the same null.
  assert.equal(
    await repo.findPreviewByDigest(digestOf("SYNTHCODE-unknown-99"), IN_WINDOW),
    null);
  await seedAccount(db, "acct-preview-1", "2026-12-14T00:00:00.000Z");
  const claimed = await repo.createClaimIntent({
    codeDigest: digestOf("SYNTHCODE-preview-01"),
    accountId: "acct-preview-1",
    claimChannel: "web",
    at: IN_WINDOW,
    expiresAt: CLAIM_END,
    ...GUARD,
  });
  assert.equal(claimed.created, true);
  assert.equal(
    await repo.findPreviewByDigest(digestOf("SYNTHCODE-preview-01"), IN_WINDOW),
    null);
  // Sibling code still previews; revoked batch does not.
  assert.notEqual(
    await repo.findPreviewByDigest(digestOf("SYNTHCODE-preview-02"), IN_WINDOW),
    null);
  await repo.revokeGiftcard({
    giftcardRef, actorRef: "admin-synth-1", reason: "synthetic",
    at: IN_WINDOW, ...GUARD,
  });
  assert.equal(
    await repo.findPreviewByDigest(digestOf("SYNTHCODE-preview-02"), IN_WINDOW),
    null);
});

test("0026 theme: default tech snapshot, catalog pairings, publish lock, immutable", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  const repo = new GiftcardRepository(db);

  // Omitted selection defaults to tech-future / tech-hologram v1 with
  // the backend-generated animation/effects/sound pairs.
  const defaultRef = await makeCoinsBatch(repo);
  const defaulted = await repo.findGiftcardByRef(defaultRef);
  assert.deepEqual(defaulted.snapshot, {
    themeId: "tech-future", themeVersion: "v1",
    packagingId: "tech-hologram", packagingVersion: "v1",
    animationId: "tech-unbox", animationVersion: "v1",
    effectsId: "tech-spark", effectsVersion: "v1",
    soundId: "tech-chime", soundVersion: "v1",
  });
  assert.equal(defaulted.themeId, "tech-future");
  assert.equal(defaulted.themeLockedAt, null);

  // Explicit pairing + packaging-only derivation.
  const cuteRef = await makeCoinsBatch(repo, {
    themeId: "cute-flink", packagingId: "cute-robot",
  });
  assert.equal((await repo.findGiftcardByRef(cuteRef)).snapshot.animationId, "cute-unbox");
  const goldRef = await makeCoinsBatch(repo, { packagingId: "blackgold-box" });
  const gold = await repo.findGiftcardByRef(goldRef);
  assert.equal(gold.snapshot.themeId, "black-gold");
  assert.equal(gold.snapshot.soundId, "blackgold-chime");

  // Unknown / mismatched selections throw before any write.
  const before = await db.prepare("SELECT COUNT(*) AS n FROM platform_giftcards").first();
  await assert.rejects(makeCoinsBatch(repo, { themeId: "neon-2099" }), /unknown_theme/);
  await assert.rejects(
    makeCoinsBatch(repo, { themeId: "cute-flink", packagingId: "blackgold-box" }),
    /packaging_mismatch/,
  );
  await assert.rejects(makeCoinsBatch(repo, { packagingId: "nope-box" }), /unknown_packaging/);
  const after = await db.prepare("SELECT COUNT(*) AS n FROM platform_giftcards").first();
  assert.equal(after.n, before.n);

  // Publish stamps the lock; snapshot and lock are then immutable,
  // and a forged/mismatched snapshot cannot be inserted directly.
  const published = await repo.publishGiftcard({
    giftcardRef: cuteRef, actorRef: "admin-synth-1", at: T0, ...GUARD,
  });
  assert.equal(published.published, true);
  const locked = await repo.findGiftcardByRef(cuteRef);
  assert.equal(locked.themeLockedAt, T0);
  assert.equal(locked.publishedAt, T0);
  await assert.rejects(db.prepare(
    "UPDATE platform_giftcards SET theme_id='black-gold' WHERE giftcard_ref=?",
  ).bind(cuteRef).run());
  await assert.rejects(db.prepare(
    "UPDATE platform_giftcards SET theme_snapshot_json='{}' WHERE giftcard_ref=?",
  ).bind(cuteRef).run());
  await assert.rejects(db.prepare(
    "UPDATE platform_giftcards SET theme_locked_at=NULL WHERE giftcard_ref=?",
  ).bind(cuteRef).run());
  await assert.rejects(db.prepare(
    `INSERT INTO platform_giftcards(giftcard_ref,kind,audience,title,note,node_id,
        spec_json,total_codes,max_claims_per_account,claim_start_at,claim_end_at,
        status,created_by_ref,created_at,updated_at,theme_id,packaging_id)
      VALUES('gft_forged','coins','all','forged','',NULL,?,1,1,?,?,'draft',
        'admin-synth-1',?,?,'cute-flink','blackgold-box')`,
  ).bind(
    JSON.stringify({ coinType: "bonus_coins", amountUnits: 10, expiryDays: 7 }),
    CLAIM_START, CLAIM_END, T0, T0,
  ).run());

  // List + preview carry the stored snapshot.
  const listed = await repo.listGiftcards({ limit: 10, offset: 0, now: IN_WINDOW });
  assert.equal(listed.find((row) => row.giftcardRef === goldRef).snapshot.themeId, "black-gold");
  await issueCodes(repo, cuteRef, ["C".repeat(32)]);
  const preview = await repo.findPreviewByDigest(digestOf("C".repeat(32)), IN_WINDOW);
  assert.equal(preview.snapshot.themeId, "cute-flink");
  assert.equal(preview.snapshot.packagingId, "cute-robot");
});

test("0026 insert guard rejects empty/partial snapshot JSON (NULL-safe)", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());
  for (const [ref, snapshot] of [
    ["gft_snap_empty", "{}"],
    ["gft_snap_null", "null"],
    ["gft_snap_array", "[]"],
    ["gft_snap_partial", JSON.stringify({ themeId: "tech-future" })],
  ]) {
    await assert.rejects(db.prepare(
      `INSERT INTO platform_giftcards(giftcard_ref,kind,audience,title,note,node_id,
          spec_json,total_codes,max_claims_per_account,claim_start_at,claim_end_at,
          status,created_by_ref,created_at,updated_at,theme_snapshot_json)
        VALUES(?,'coins','all','forged','',NULL,?,1,1,?,?,'draft',
          'admin-synth-1',?,?,?)`,
    ).bind(
      ref,
      JSON.stringify({ coinType: "bonus_coins", amountUnits: 10, expiryDays: 7 }),
      CLAIM_START, CLAIM_END, T0, T0, snapshot,
    ).run(), /giftcard_theme_snapshot_denied/);
  }
});

test("pre-0026 schema: default-theme create falls back, themed create fails explicitly", async (t) => {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } };",
    compatibilityDate: "2025-06-01",
    d1Databases: { CONTROL_DB: "giftcard-pre0026-test" },
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("CONTROL_DB");
  await db.prepare(
    `CREATE TABLE platform_accounts (id TEXT PRIMARY KEY, status TEXT,
       created_at TEXT)`,
  ).run();
  for (const file of ["0021_giftcard_slice.sql", "0022_giftcard_audience_preview.sql"]) {
    const sql = await readFile(new URL(`../migrations/${file}`, import.meta.url), "utf8");
    const statements = splitMigrationStatements(sql);
    await db.batch(statements.map((statement) => db.prepare(statement)));
  }
  const repo = new GiftcardRepository(db);
  const ref = await makeCoinsBatch(repo);
  const batch = await repo.findGiftcardByRef(ref);
  assert.equal(batch.snapshot.themeId, "tech-future");
  assert.equal(batch.themeLockedAt, null);
  const published = await repo.publishGiftcard({
    giftcardRef: ref, actorRef: "admin-synth-1", at: T0, ...GUARD,
  });
  assert.equal(published.published, true);
  await assert.rejects(
    makeCoinsBatch(repo, { themeId: "black-gold" }),
    (error) => error.code === "giftcard_theme_schema_not_ready",
  );
});
