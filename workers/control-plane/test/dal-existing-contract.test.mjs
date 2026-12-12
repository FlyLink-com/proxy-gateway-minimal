// Gap-fill contract tests for the four pre-existing repositories
// (account, agent, challenge, identity-binding): the scenarios their
// earlier suites never covered, plus a dual-backend identity-binding
// suite that runs the same scenarios against the Worker D1 repository
// and the Server better-sqlite3 mirror and requires identical
// outcomes. Synthetic fixture only.
//
// Identity bindings use only the shared issuer subset (portal/admin):
// the D1 repository also accepts cognito-portal/cognito-admin, the
// Server mirror does not, and the D1 table CHECK admits only
// portal/admin — so cognito issuers are not a shared scenario. The
// mirror's rejection of them is covered by a server-only test.

import test from "node:test";
import assert from "node:assert/strict";
import { describe, before, after } from "node:test";
import { webcrypto } from "node:crypto";
import {
  createWorker, FIXTURE_ACCOUNTS, EXPECTED_ORDER,
  AGENT_API_KEY_ID, AGENT_NODE_REF,
} from "./helpers.mjs";
import { createDalSqlite } from "./dal-fixture.mjs";
import { AccountRepository } from "../src/repositories/account-repository.mjs";
import {
  AgentRepository, NonceReplayError, AgentCredentialError,
} from "../src/repositories/agent-repository.mjs";
import { ChallengeRepository } from "../src/repositories/challenge-repository.mjs";
import { IdentityBindingRepository as D1IdentityBindingRepository } from "../src/repositories/identity-binding-repository.mjs";
import { IdentityBindingRepository as SqliteIdentityBindingRepository } from "../../../server/services/platform/d1-identity-binding-repository.mjs";
import { createEpochFencedD1 } from "../src/epoch-fenced-d1.mjs";
import { WriterAuthorityRepository } from "../src/writer-authority.mjs";
import { checkRepositoryShape } from "../../../shared/domain/dal/repository-contracts.mjs";

globalThis.crypto ??= webcrypto;

const T0 = "2026-12-11T00:00:00.000Z";
const T1 = "2026-12-11T00:01:00.000Z";
const T0_PLUS_11M = "2026-12-11T00:11:00.000Z";

describe("DAL contract: pre-existing repositories, gap fill", () => {
  let worker;

  before(async () => {
    worker = await createWorker();
  });

  after(async () => {
    await worker.mf.dispose();
  });

  // ---- account ----

  test("account: cursor walk pages the whole directory without gaps or duplicates", async () => {
    const repo = new AccountRepository(worker.db);
    const seen = [];
    let cursor = null;
    const sizes = [];
    do {
      const page = await repo.listDirectory({ limit: 5, cursor });
      sizes.push(page.items.length);
      seen.push(...page.items.map((row) => row.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    assert.deepEqual(sizes, [5, 5, 2]);
    assert.deepEqual(seen, EXPECTED_ORDER);
  });

  test("account: status-filtered walk returns only matching rows", async () => {
    const repo = new AccountRepository(worker.db);
    const expectedActive = FIXTURE_ACCOUNTS.filter((row) => row.status === "active").length;
    const seen = [];
    let cursor = null;
    do {
      const page = await repo.listDirectory({ status: "active", limit: 4, cursor });
      for (const row of page.items) assert.equal(row.status, "active");
      seen.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== null);
    assert.equal(seen.length, expectedActive);
  });

  test("account: invalid limit and status are rejected", async () => {
    const repo = new AccountRepository(worker.db);
    for (const limit of [0, -1, 1.5, "5", null]) {
      await assert.rejects(repo.listDirectory({ limit }), TypeError);
    }
    await assert.rejects(repo.listDirectory({ limit: 5, status: "bogus" }), TypeError);
    await assert.rejects(repo.listDirectory({ limit: 5, status: "" }), TypeError);
  });

  test("account: constructor validates its handle", async () => {
    assert.throws(() => new AccountRepository(null), TypeError);
    assert.throws(() => new AccountRepository({}), TypeError);
    assert.throws(() => new AccountRepository("db"), TypeError);
  });

  // ---- agent ----

  test("agent: consumeNonce rejects a replay and prunes an expired nonce", async () => {
    const repo = new AgentRepository(worker.db);
    await repo.consumeNonce({ keyId: AGENT_API_KEY_ID, nonce: "nonce-dal-replay-1", nowIso: T0 });
    await assert.rejects(
      repo.consumeNonce({ keyId: AGENT_API_KEY_ID, nonce: "nonce-dal-replay-1", nowIso: T1 }),
      NonceReplayError,
    );
    // Same nonce under a different key is a different nonce (the
    // nonces table references the credential row, so seed it first).
    await worker.db.batch([
      worker.db.prepare(
        `INSERT INTO agent_api_credentials
           (key_id, token_sha256, node_ref, channel_refs_json, status, activated_at,
            overlap_expires_at, rotation_from_key_id, last_authenticated_at,
            auth_confirmed_at, revoked_at, created_at)
         VALUES (?, ?, ?, '[]', 'active', ?, NULL, NULL, NULL, NULL, NULL, ?)`,
      ).bind("agent-key-dal-other-1", "0".repeat(64), AGENT_NODE_REF, T0, T0),
    ]);
    await repo.consumeNonce({ keyId: "agent-key-dal-other-1", nonce: "nonce-dal-replay-1", nowIso: T0 });
    // Expired nonce is pruned, not replayed: the first consume sets
    // expires_at to T0 + 10 minutes; consuming again at T0 + 11
    // minutes deletes the stale row and succeeds.
    await repo.consumeNonce({ keyId: AGENT_API_KEY_ID, nonce: "nonce-dal-prune-1", nowIso: T0 });
    await repo.consumeNonce({ keyId: AGENT_API_KEY_ID, nonce: "nonce-dal-prune-1", nowIso: T0_PLUS_11M });
    const row = await worker.db
      .prepare("SELECT nonce, expires_at FROM agent_request_nonces WHERE key_id = ? AND nonce = ?")
      .bind(AGENT_API_KEY_ID, "nonce-dal-prune-1")
      .first();
    assert.equal(row.nonce, "nonce-dal-prune-1");
    assert.equal(row.expires_at, "2026-12-11T00:21:00.000Z");
  });

  test("agent: recordAuthenticatedRequest confirms an overlap key once and refuses a revoked key", async () => {
    const repo = new AgentRepository(worker.db);
    // Active key: last_authenticated_at advances, no confirm event.
    const active = await repo.findCredential(AGENT_API_KEY_ID);
    assert.equal(active.status, "active");
    await repo.recordAuthenticatedRequest({ credential: active, nowIso: T1 });
    const afterActive = await repo.findCredential(AGENT_API_KEY_ID);
    assert.equal(afterActive.last_authenticated_at, T1);
    assert.equal(afterActive.auth_confirmed_at, null);
    const activeEvents = await worker.db
      .prepare("SELECT COUNT(*) AS n FROM agent_credential_events WHERE key_id = ? AND event_type = 'key_authenticated'")
      .bind(AGENT_API_KEY_ID)
      .first();
    assert.equal(activeEvents.n, 0);

    // Overlap key without a prior confirmation: confirms once.
    await worker.db.batch([
      worker.db.prepare(
        `INSERT INTO agent_api_credentials
           (key_id, token_sha256, node_ref, channel_refs_json, status, activated_at,
            overlap_expires_at, rotation_from_key_id, last_authenticated_at,
            auth_confirmed_at, revoked_at, created_at)
         VALUES (?, ?, ?, '[]', 'overlap', ?, ?, ?, NULL, NULL, NULL, ?)`,
      ).bind(
        "agent-key-dal-overlap-1", "0".repeat(64), AGENT_NODE_REF,
        T0, "2026-12-11T01:00:00.000Z", AGENT_API_KEY_ID, T0,
      ),
    ]);
    const overlap = await repo.findCredential("agent-key-dal-overlap-1");
    await repo.recordAuthenticatedRequest({ credential: overlap, nowIso: T1 });
    const afterOverlap = await repo.findCredential("agent-key-dal-overlap-1");
    assert.equal(afterOverlap.auth_confirmed_at, T1);
    const overlapEvents = await worker.db
      .prepare("SELECT COUNT(*) AS n FROM agent_credential_events WHERE key_id = ? AND event_type = 'key_authenticated'")
      .bind("agent-key-dal-overlap-1")
      .first();
    assert.equal(overlapEvents.n, 1);
    // A second authenticated request with the fresh (confirmed)
    // credential records no second event.
    await repo.recordAuthenticatedRequest({ credential: afterOverlap, nowIso: T1 });
    const overlapEvents2 = await worker.db
      .prepare("SELECT COUNT(*) AS n FROM agent_credential_events WHERE key_id = ? AND event_type = 'key_authenticated'")
      .bind("agent-key-dal-overlap-1")
      .first();
    assert.equal(overlapEvents2.n, 1);

    // Revoked key: the request is refused.
    await worker.db.batch([
      worker.db.prepare(
        `INSERT INTO agent_api_credentials
           (key_id, token_sha256, node_ref, channel_refs_json, status, activated_at,
            overlap_expires_at, rotation_from_key_id, last_authenticated_at,
            auth_confirmed_at, revoked_at, created_at)
         VALUES (?, ?, ?, '[]', 'revoked', ?, NULL, NULL, NULL, NULL, ?, ?)`,
      ).bind("agent-key-dal-revoked-1", "0".repeat(64), AGENT_NODE_REF, T0, T0, T0),
    ]);
    const revoked = await repo.findCredential("agent-key-dal-revoked-1");
    await assert.rejects(
      repo.recordAuthenticatedRequest({ credential: revoked, nowIso: T1 }),
      (error) => error instanceof AgentCredentialError && error.code === "credential_revoked",
    );
  });

  // ---- challenge ----

  test("challenge: findIdempotencyRecord hits on scope+key and misses otherwise", async () => {
    const repo = new ChallengeRepository(worker.db);
    const scope = "test-scope-dal-1";
    await repo.issueChallengeAtomically({
      epoch: 3,
      challenge: {
        id: "chal-dal-1",
        accountId: "acct-pg-102",
        challengeHash: "0".repeat(64),
        allowedFactorsJson: '["totp"]',
        expiresAt: "2026-03-01T10:10:00.000Z",
        createdAt: "2026-03-01T10:00:00.000Z",
      },
      idempotency: {
        scope,
        key: "idem-dal-1",
        fingerprint: "fp-dal-1",
        responseStatus: 201,
        responseBodyJson: "{}",
        createdAt: "2026-03-01T10:00:00.000Z",
      },
    });
    const found = await repo.findIdempotencyRecord(scope, "idem-dal-1");
    assert.equal(found.scope, scope);
    assert.equal(found.idempotency_key, "idem-dal-1");
    assert.equal(found.request_fingerprint, "fp-dal-1");
    assert.equal(found.response_status, 201);
    assert.equal(found.response_body_json, "{}");
    assert.equal(await repo.findIdempotencyRecord(scope, "idem-missing"), null);
    assert.equal(await repo.findIdempotencyRecord("other-scope", "idem-dal-1"), null);
  });

  // ---- identity-binding, dual backend ----

  test("identity-binding: same scenarios, identical outcomes on D1 and SQLite", async () => {
    const fenced = createEpochFencedD1(worker.db, 3);
    const authority = new WriterAuthorityRepository(fenced);
    const d1Repo = new D1IdentityBindingRepository(fenced, { authority });
    assert.equal(checkRepositoryShape(d1Repo, "identity-binding", "d1"), true);

    const sqliteDb = await createDalSqlite();
    try {
      const sqliteRepo = new SqliteIdentityBindingRepository(sqliteDb);
      assert.equal(checkRepositoryShape(sqliteRepo, "identity-binding", "sqlite"), true);

      const runScenario = async (ctx) => {
        const { repo, create, revoke } = ctx;
        const nowMs = Date.now();
        const portal = (over = {}) => ({
          accountRef: "acct-pg-101",
          issuerRef: "portal",
          subjectRef: "auth0|portal-dal-1",
          status: "active",
          createdAtMs: nowMs - 1000,
          updatedAtMs: nowMs - 1000,
          revokedAtMs: null,
          ...over,
        });
        // Empty: nothing resolves.
        assert.deepEqual(
          await repo.resolve({ issuerRef: "portal", subjectRef: "auth0|portal-dal-1" }),
          { outcome: "not_found" },
        );
        // Create the portal binding.
        const created = await create(portal());
        assert.equal(created.outcome, "created");
        assert.match(created.id, /^idb_/);
        assert.equal(created.binding.accountRef, "acct-pg-101");
        // Resolve it, with and without the expected account.
        const resolved = await repo.resolve({ issuerRef: "portal", subjectRef: "auth0|portal-dal-1" });
        assert.equal(resolved.outcome, "resolved");
        assert.equal(resolved.accountRef, "acct-pg-101");
        assert.equal(resolved.bindingId, created.id);
        assert.deepEqual(
          await repo.resolve({
            issuerRef: "portal", subjectRef: "auth0|portal-dal-1", expectedAccountRef: "acct-pg-102",
          }),
          { outcome: "account_mismatch" },
        );
        // Candidates list the one active binding.
        const candidates = await repo.findCandidates({
          issuerRef: "portal", subjectRef: "auth0|portal-dal-1", accountRef: "acct-pg-101",
        });
        assert.equal(candidates.length, 1);
        assert.equal(candidates[0].accountRef, "acct-pg-101");
        assert.equal(candidates[0].status, "active");
        // Planner refuses both collisions: same subject under another
        // account, and the same account under another subject.
        const subjectCollision = await create(portal({ accountRef: "acct-pg-102" }));
        assert.notEqual(subjectCollision.outcome, "created");
        const accountCollision = await create(portal({ subjectRef: "auth0|portal-dal-2" }));
        assert.notEqual(accountCollision.outcome, "created");
        // The admin issuer is a separate, shared tenant.
        const adminCreated = await create({
          accountRef: "acct-pg-102",
          issuerRef: "admin",
          subjectRef: "auth0|admin-dal-1",
          status: "active",
          createdAtMs: nowMs - 1000,
          updatedAtMs: nowMs - 1000,
          revokedAtMs: null,
        });
        assert.equal(adminCreated.outcome, "created");
        const adminResolved = await repo.resolve({ issuerRef: "admin", subjectRef: "auth0|admin-dal-1" });
        assert.equal(adminResolved.outcome, "resolved");
        assert.equal(adminResolved.accountRef, "acct-pg-102");
        // Revoke the portal binding: it stops resolving, and a second
        // revoke reports nothing to revoke.
        assert.equal(await revoke({ id: created.id, revokedAtMs: nowMs }), true);
        assert.deepEqual(
          await repo.resolve({ issuerRef: "portal", subjectRef: "auth0|portal-dal-1" }),
          { outcome: "not_found" },
        );
        assert.deepEqual(
          await repo.findCandidates({
            issuerRef: "portal", subjectRef: "auth0|portal-dal-1", accountRef: "acct-pg-101",
          }),
          [],
        );
        assert.equal(await revoke({ id: created.id, revokedAtMs: nowMs }), false);
        // The admin binding is untouched by the portal revocation.
        const adminStill = await repo.resolve({ issuerRef: "admin", subjectRef: "auth0|admin-dal-1" });
        assert.equal(adminStill.outcome, "resolved");
        return { portalId: created.id, adminId: adminCreated.id };
      };

      const d1Out = await runScenario({
        repo: d1Repo,
        create: (record) => d1Repo.createActive(record, { epoch: 3 }),
        revoke: (args) => d1Repo.revoke(args, { epoch: 3 }),
      });
      const sqliteOut = await runScenario({
        repo: sqliteRepo,
        create: (record) => sqliteRepo.createActive(record),
        revoke: (args) => sqliteRepo.revoke(args),
      });
      // Same scenarios, same outcomes; only the generated ids differ.
      assert.equal(typeof d1Out.portalId, "string");
      assert.equal(typeof sqliteOut.portalId, "string");
      assert.notEqual(d1Out.portalId, sqliteOut.portalId);
    } finally {
      sqliteDb.close();
    }
  });

  test("identity-binding: server mirror rejects issuers outside the shared subset", async () => {
    const sqliteDb = await createDalSqlite();
    try {
      const sqliteRepo = new SqliteIdentityBindingRepository(sqliteDb);
      const nowMs = Date.now();
      assert.throws(
        () => sqliteRepo.createActive({
          accountRef: "acct-pg-101",
          issuerRef: "cognito-portal",
          subjectRef: "cognito|dal-1",
          status: "active",
          createdAtMs: nowMs - 1000,
          updatedAtMs: nowMs - 1000,
          revokedAtMs: null,
        }),
        (error) => error.code === "identity_binding_issuer_invalid",
      );
      assert.throws(
        () => sqliteRepo.resolve({ issuerRef: "cognito-portal", subjectRef: "cognito|dal-1" }),
        (error) => error.code === "identity_binding_issuer_invalid",
      );
    } finally {
      sqliteDb.close();
    }
  });
});
