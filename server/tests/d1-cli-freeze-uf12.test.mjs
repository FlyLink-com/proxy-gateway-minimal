// U-F12: CLI-path freeze tests (disposition R4 §6 step 4; R2 §3 row 12).
// Each CLI family is driven through its real CLI script as a subprocess,
// twice: once while the writer authority is FROZEN (the CLI write must be
// refused and nothing may land), once while it is BWH_ACTIVE (the same CLI
// write must go through). All databases are synthetic temp files; no
// production data, no live database, no BWH, no network.
// Fixtures are minimal copies of the owning CLI test files' setups, cited
// inline. Freeze is applied with the same helpers the U-F1..U-F7 fence
// suite uses (d1-storefront-fences-uf1-uf7.test.mjs).
//
// Cleanup batch 10-4 removed the platform-issue-* and
// platform-portal-referral-policy CLI families together with their CLI
// scripts, so only the lead-retention family remains here; the fence
// behavior of the removed families is moot (their entry points are gone)
// and the underlying store fences stay covered by the U-F1..U-F7 suite.
//
// Called-method fence for the remaining family (verified on master
// ea837930):
// - platform-lead-retention: lead-retention-operations runLeadPurge,
//   assertWritable inside the purge transaction, first statement
//   (lead-retention-operations.mjs:472, U-F7). backup/prune have no DB
//   write and need no fence (R3 E §1.2).
//
// One CLI-level reporting limit is pinned here rather than hidden:
// - The exec-style CLI prints the fence message
//   ("BWH writes require phase BWH_ACTIVE, current phase is FROZEN") on
//   stderr and exit 1; the fence code `writer_authority_not_bwh` itself is
//   not printed, so these tests match the message text.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

import {
  ensureWriterAuthority,
  readWriterAuthority,
  transitionWriterAuthority
} from "../services/platform/single-writer-authority.mjs";
import { createSqliteSubscriptionControlStore } from "../services/platform/subscription-control-db.mjs";
import { createSqliteSubscriptionStore } from "../services/subscriptions/repository.mjs";
import {
  COIN_WALLET_MIGRATIONS,
  REQUIRED_COIN_WALLET_MIGRATION_ID,
  applyCoinWalletMigrations
} from "../services/platform/coin-wallet-migrations.mjs";
import { applyPaymentStoreMigrations } from "../services/platform/payment-store-migrations.mjs";
import {
  REFERRAL_DDL_CHECKSUM,
  REFERRAL_MIGRATION_ID,
  applyPortalReferralMigration
} from "../services/platform/portal-referral-migrations.mjs";
import {
  digest,
  policySnapshot
} from "../services/platform/portal-referral-contract.mjs";
import { buildSourceValidationTestEnvironment } from "../../scripts/source-validation-test-runner.mjs";

const rootDir = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const NOW = "2026-09-08T00:00:00.000Z";
const FUTURE = "2099-06-04T00:00:00.000Z";
const FROZEN_MESSAGE = /BWH writes require phase BWH_ACTIVE, current phase is FROZEN/;

function withTempDir(prefix, fn) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function freezeDbFile(dbPath) {
  const db = new Database(dbPath);
  try {
    ensureWriterAuthority(db);
    transitionWriterAuthority(db, { to: "FROZEN", expectedEpoch: 1 });
  } finally {
    db.close();
  }
}

function authorityOf(dbPath) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return readWriterAuthority(db);
  } finally {
    db.close();
  }
}

function countRows(dbPath, table) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(`select count(*) as n from ${table}`).get().n;
  } finally {
    db.close();
  }
}

function runCli(script, args, env = process.env) {
  return execFileSync(process.execPath, [script, ...args], {
    cwd: rootDir,
    encoding: "utf8",
    env
  });
}

function runCliThrows(script, args, env = process.env) {
  try {
    runCli(script, args, env);
    return null;
  } catch (error) {
    return error;
  }
}

// --- platform-lead-retention (fixture: d1-storefront-fences-uf1-uf7.test.mjs U-F7)
function leadPurgeFixture(dbPath) {
  const database = new Database(dbPath);
  database.pragma("foreign_keys = ON");
  database.exec(`
    create table platform_leads (
      id text primary key,
      status text not null,
      organization text not null,
      email text not null,
      direction text not null,
      stage text not null default '',
      message text not null,
      source text not null,
      created_at text not null,
      updated_at text not null,
      expires_at text not null
    );
  `);
  const insert = database.prepare(`
    insert into platform_leads (
      id, status, organization, email, direction, stage, message, source,
      created_at, updated_at, expires_at
    ) values (
      @id, 'new', 'Synthetic Research', @email, 'API Sandbox', 'review',
      @message, 'company-site', @createdAt, @createdAt, @expiresAt
    )
  `);
  insert.run({
    id: "lead_expired_1",
    email: "expired@example.test",
    message: "expired lead",
    createdAt: "2026-07-01T00:00:00.000Z",
    expiresAt: "2026-07-10T00:00:00.000Z"
  });
  insert.run({
    id: "lead_live_1",
    email: "live@example.test",
    message: "live lead",
    createdAt: "2026-07-01T00:00:00.000Z",
    expiresAt: "2099-12-31T00:00:00.000Z"
  });
  database.close();
}

test("U-F12 lead-retention purge CLI is blocked in FROZEN and deletes nothing", () => {
  withTempDir("d1-uf12-lead-retention-frozen-", (directory) => {
    const dbPath = join(directory, "private-control.sqlite");
    leadPurgeFixture(dbPath);
    freezeDbFile(dbPath);
    assert.equal(authorityOf(dbPath).phase, "FROZEN");

    const error = runCliThrows("ops/lead-retention/platform-lead-retention.mjs",
      ["purge", "--apply"],
      { ...process.env, SUBSCRIPTION_CONTROL_DB_PATH: dbPath });

    assert.ok(error, "frozen CLI must exit non-zero");
    assert.equal(error.status, 20);
    const result = JSON.parse(error.stdout);
    assert.equal(result.status, "blocked");
    assert.deepEqual(result.reasonCodes, ["writer_authority_not_bwh"]);
    assert.equal(result.mutationState, "none");
    assert.equal(countRows(dbPath, "platform_leads"), 2);
  });
});

test("U-F12 lead-retention purge CLI succeeds while BWH_ACTIVE", () => {
  withTempDir("d1-uf12-lead-retention-active-", (directory) => {
    const dbPath = join(directory, "private-control.sqlite");
    leadPurgeFixture(dbPath);
    const setup = new Database(dbPath);
    ensureWriterAuthority(setup);
    setup.close();
    assert.equal(authorityOf(dbPath).phase, "BWH_ACTIVE");

    const stdout = runCli("ops/lead-retention/platform-lead-retention.mjs",
      ["purge", "--apply"],
      { ...process.env, SUBSCRIPTION_CONTROL_DB_PATH: dbPath });

    const result = JSON.parse(stdout);
    assert.equal(result.status, "completed");
    assert.equal(result.counts.deletedLeadCount, 1);
    assert.equal(countRows(dbPath, "platform_leads"), 1);
  });
});
