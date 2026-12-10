// P0-2 single-writer guard gaps: the five server stores that had no
// phase assert (subscriptions/repository, third-party store + node
// management, portal-referral contract + wallet) must reject writes
// once BWH is no longer the writer, and the Agent publish CLI must
// build one gate-first atomic batch. Synthetic in-memory DBs only.
import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";

import { createSubscriptionRepository } from "../services/subscriptions/repository.mjs";
import {
  ensureWriterAuthority,
  transitionWriterAuthority,
} from "../services/platform/single-writer-authority.mjs";
import { createPortalTotpSecretProtector } from "../services/platform/portal-totp-verifier.mjs";
import {
  REQUIRED_THIRD_PARTY_SUBSCRIPTION_DDL_CHECKSUM,
  REQUIRED_THIRD_PARTY_SUBSCRIPTION_MIGRATION_ID,
  applyThirdPartySubscriptionMigrations,
} from "../services/platform/third-party-subscription-migrations.mjs";
import { createSqliteThirdPartySubscriptionStore }
  from "../services/platform/third-party-subscription-store.mjs";
import { recordReferralRegistration }
  from "../services/platform/portal-referral-contract.mjs";
import { reverseReferralReward }
  from "../services/platform/portal-referral-wallet.mjs";
import { buildPublishBatch, sqlLiteral }
  from "../../agent/g4/publish-desired-state.mjs";

const NOW = "2026-12-10T00:00:00.000Z";
const SECRET_KEY = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";
const SS_YAML = [
  "proxies:",
  "  - name: HK",
  "    type: ss",
  "    server: 203.0.113.10",
  "    port: 8388",
  "    cipher: aes-256-gcm",
  "    password: synthetic-password",
].join("\n");

function flipToD1(db) {
  ensureWriterAuthority(db);
  transitionWriterAuthority(db, { to: "FROZEN" });
  transitionWriterAuthority(db, { to: "D1_ACTIVE" });
}

const isNotBwh = (error) => error?.code === "writer_authority_not_bwh";

test("subscription repository writes reject after D1_ACTIVE, rows unchanged", () => {
  const db = new Database(":memory:");
  const repo = createSubscriptionRepository({ database: db });
  repo.createTenant({
    id: "tenant_1", displayName: "synthetic", status: "active",
    expiresAt: "2027-01-01T00:00:00.000Z", note: "", nodeId: "node-a",
    credentialMode: "shared-node", tokenHash: "hash_1",
    tokenPrefix: "pgsub_hash1", now: NOW,
  });
  repo.createArtifact({
    id: "art_1", tenantId: "tenant_1", artifactHash: "ahash_1",
    artifactPrefix: "synth-art", status: "active", now: NOW,
  });
  flipToD1(db);
  assert.throws(() => repo.createTenant({
    id: "tenant_2", displayName: "synthetic", status: "active",
    expiresAt: "2027-01-01T00:00:00.000Z", note: "", nodeId: "node-a",
    credentialMode: "shared-node", tokenHash: "hash_2",
    tokenPrefix: "pgsub_hash2", now: NOW,
  }), isNotBwh);
  assert.throws(() => repo.markLastUsed("tenant_1", { now: NOW }), isNotBwh);
  assert.throws(() => repo.markArtifactRefreshed("art_1", { now: NOW }), isNotBwh);
  assert.throws(() => repo.revokeArtifact("art_1", { now: NOW }), isNotBwh);
  assert.throws(() => repo.rotateArtifact("art_1", {
    id: "art_2", artifactHash: "ahash_2", artifactPrefix: "synth-art", now: NOW,
  }), isNotBwh);
  assert.equal(repo.listTenants().length, 1);
  assert.equal(repo.getTenant("tenant_1").lastUsedAt, null);
  const artifact = db.prepare(
    "select status, refresh_count from subscription_artifacts where id = 'art_1'").get();
  assert.deepEqual(artifact, { status: "active", refresh_count: 0 });
  db.close();
});

test("third-party store and node management writes reject after D1_ACTIVE", () => {
  const database = new Database(":memory:");
  applyThirdPartySubscriptionMigrations({
    database,
    expectedMigrationId: REQUIRED_THIRD_PARTY_SUBSCRIPTION_MIGRATION_ID,
    expectedDdlChecksum: REQUIRED_THIRD_PARTY_SUBSCRIPTION_DDL_CHECKSUM,
    nowFn: () => new Date(NOW),
  });
  const store = createSqliteThirdPartySubscriptionStore({
    database,
    secretProtector: createPortalTotpSecretProtector({ key: SECRET_KEY }),
    nowFn: () => new Date(NOW),
  });
  const created = store.createInlineSource({
    name: "synthetic-source", yamlContent: SS_YAML, tiers: ["monthly_basic"],
  });
  const view = store.listSourceNodes(created.id);
  flipToD1(database);
  assert.throws(() => store.createInlineSource({
    name: "synthetic-source-2", yamlContent: SS_YAML, tiers: ["monthly_basic"],
  }), isNotBwh);
  assert.throws(() => store.patchSource(created.id, { name: "renamed" }), isNotBwh);
  assert.throws(() => store.saveSourceNodes(created.id, {
    revision: view.revision,
    nodes: view.items.map((item) => ({ id: item.id, customName: null })),
  }), isNotBwh);
  assert.throws(() => store.enableSourceNodes(created.id,
    { revision: view.revision }), isNotBwh);
  assert.throws(() => store.setSourceNodeEnabled(created.id, view.items[0].id,
    { revision: view.revision, enabled: false }), isNotBwh);
  assert.throws(() => store.deleteSourceNode(created.id, view.items[0].id,
    { revision: view.revision }), isNotBwh);
  const counts = database.prepare(`select
    (select count(*) from platform_third_party_sources) as sources,
    (select count(*) from platform_third_party_nodes where active = 1) as active_nodes,
    (select enabled from platform_third_party_sources where id = ?) as enabled`)
    .get(created.id);
  assert.deepEqual(counts, { sources: 1, active_nodes: 1, enabled: 0 });
  database.close();
});

test("referral registration and reward reversal reject after D1_ACTIVE", () => {
  const db = new Database(":memory:");
  db.exec(`
    create table platform_referral_bindings (
      account_id text primary key, referrer_id text,
      touch_digest text, registered_at text);
    create table platform_coin_wallets (
      wallet_ref text primary key, status text, version integer, updated_at text);
    create table platform_coin_lots (
      lot_ref text primary key, wallet_ref text, coin_type text,
      source_type text, source_ref text, pending_units integer,
      available_units integer, reversed_units integer, updated_at text);
    create table platform_coin_operation_receipts (
      operation_ref text, wallet_ref text, actor_scope text,
      operation_type text, idempotency_key text, request_digest text,
      status text, previous_wallet_version integer,
      resulting_wallet_version integer, resulting_wallet_status text,
      result_ref text, safe_result_code text, created_at text, completed_at text);
    create table platform_coin_ledger_entries (
      entry_ref text, operation_ref text, wallet_ref text, lot_ref text,
      operation text, amount_units integer, hold_ref text, order_ref text,
      source_type text, source_ref text, actor_type text, actor_ref text,
      previous_wallet_version integer, resulting_wallet_version integer,
      resulting_wallet_status text, occurred_at text);
    insert into platform_coin_wallets values ('wallet_1', 'active', 1, '${NOW}');
    insert into platform_coin_lots values
      ('lot_1', 'wallet_1', 'reward_coins', 'portal_first_recharge_reward',
       'source_1', 10, 0, 0, '${NOW}');
  `);
  const register = (accountId) => db.transaction(() =>
    recordReferralRegistration(db, { accountId, token: null, registeredAt: NOW }))
    .immediate();
  const reverse = (cumulative) => db.transaction(() => reverseReferralReward(db, {
    lotRef: "lot_1", sourceRef: "source_1", amount: 4, cumulative, occurredAt: NOW,
  })).immediate();
  register("account_1");
  assert.equal(reverse(4), true);
  flipToD1(db);
  assert.throws(() => register("account_2"), isNotBwh);
  assert.throws(() => reverse(8), isNotBwh);
  assert.equal(db.prepare(
    "select count(*) as n from platform_referral_bindings").get().n, 1);
  assert.deepEqual(db.prepare(
    "select pending_units, reversed_units from platform_coin_lots where lot_ref = 'lot_1'")
    .get(), { pending_units: 6, reversed_units: 4 });
  db.close();
});

test("agent publish batch is gate-first at the exact epoch, one statement string", () => {
  const input = {
    nodeRef: "node-1", channelRefs: ["chan-1"], desiredStateRef: "ds-1",
    generation: "gen-1", expiresAt: "2027-01-01T00:00:00.000Z",
    materials: [{ channelRef: "chan-1", edgeCredentialRef: "edge-1",
      digest: "a".repeat(64) }],
    credential: { keyId: "key-1", tokenSha256: "b".repeat(64),
      channelRefs: ["chan-1"] },
  };
  const batch = buildPublishBatch(input, {
    epoch: 7, now: NOW, credentialExists: false, stateExists: false,
  });
  const statements = batch.split(";\n").filter(Boolean);
  assert.match(statements[0],
    /^INSERT INTO platform_writer_gate \(singleton, accepted_epoch\) VALUES \(1, 7\)/);
  assert.equal(statements.length, 7);
  const replay = buildPublishBatch(input, {
    epoch: 7, now: NOW, credentialExists: true, stateExists: true,
  });
  assert.doesNotMatch(replay, /agent_desired_states SET status = 'superseded'/);
  assert.doesNotMatch(replay, /INSERT INTO agent_api_credentials/);
  assert.throws(() => buildPublishBatch(input, {
    epoch: 0, now: NOW, credentialExists: false, stateExists: false,
  }), /epoch is invalid/);
  assert.equal(sqlLiteral("a'b"), "'a''b'");
  assert.throws(() => sqlLiteral("a\nb"), /not a safe string literal/);
});
