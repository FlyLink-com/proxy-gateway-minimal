// DAL repository contracts (FL-WORKER-SERVER-DECOUPLING-001, stage 2 S2-B).
//
// One business contract per repository, two implementations: a Worker-side
// asynchronous D1 implementation
// (workers/control-plane/src/repositories/<name>-repository.mjs) and a
// Server-side synchronous better-sqlite3 adapter
// (server/services/platform/repositories/<name>-repository.mjs). The two
// implementations expose the same method names, take the same arguments
// (plain objects), and return the same camelCase row shapes; the only
// difference is sync vs async (D1 methods return Promises, SQLite methods
// return plain values — `await` works on both, so one contract suite can
// run against either backend).
//
// This module contains NO SQL. It is the registry the contract tests read:
// which methods each repository must expose on each backend, which tables
// each repository owns, and where each implementation lives. The full
// per-repository登记 (methods, tables, wired call sites, gaps) is in
// docs/DAL_CONTRACT_REGISTRY.md.
//
// Two method shapes exist, and the distinction is deliberate:
//
// 1. Executing methods — the repository runs the statements itself, as one
//    atomic unit (D1: a single db.batch; SQLite: a single db.transaction).
//    Used whenever the operation is self-contained.
//
// 2. Statement-builder methods (build*Statements) — the repository returns
//    plain descriptors `{ sql, args }[]` plus the generated refs, and the
//    CALLER executes them. Used only when the operation must compose with
//    caller-specific statements into ONE atomic batch (the wallet credit
//    flow: a credit is always batched together with the caller's own
//    receipt/accrual/refund statements, so executing it standalone would
//    break the all-or-nothing property the flows rely on). Builders are
//    pure: they touch no database and take no handle. The caller binds
//    them with its own (possibly epoch-fenced) handle.
//
// Fencing: D1 repositories take the handle as constructed. Callers pass an
// epoch-fenced handle (createEpochFencedD1) when the write must be gated;
// a raw handle is used for reads and for tests. D1 repositories never
// construct their own authority (the AgentRepository precedent). SQLite
// adapters fence every write with assertWritable (the BWH single-writer
// fence; the server IdentityBindingRepository precedent) as their first
// statement.
//
// Schema note (runbook Appendix E): D1 holds digest columns where the
// Server holds the plain key column. The five renames are the ONLY column
// differences between the two backends; every other column is identical
// (verified 2026-12-11 by column-list diff over the production DDL).
// Each implementation uses its own backend's column name; the contract
// tests assert identical business outcomes, not identical SQL text.

export const DAL_CONTRACT_VERSION = "2026-12-11.s2b";

// Worker (D1) column -> Server (SQLite) column. Both sides store the same
// value; only the name differs.
export const DAL_COLUMN_MAPPING = Object.freeze({
  platform_coin_operation_receipts: Object.freeze({
    idempotency_key_digest: "idempotency_key",
  }),
  platform_coin_commerce_operation_receipts: Object.freeze({
    idempotency_key_digest: "idempotency_key",
  }),
  platform_coin_commerce_fulfillment_commands: Object.freeze({
    lease_token_hash: "lease_token",
  }),
  platform_payment_orders: Object.freeze({
    create_idempotency_key_digest: "create_idempotency_key",
  }),
  platform_payment_receipts: Object.freeze({
    event_dedupe_key_digest: "event_dedupe_key",
  }),
});

// methods.d1 / methods.sqlite list the method names each backend must
// expose. A method listed under only one backend is backend-only by
// design (see the note on that entry).
export const DAL_CONTRACTS = Object.freeze({
  commerce: Object.freeze({
    tables: Object.freeze([
      "platform_coin_commerce_orders",
      "platform_coin_commerce_quotes",
      "platform_coin_commerce_order_events",
      "platform_coin_commerce_operation_receipts",
      "platform_coin_commerce_fulfillment_commands",
      "platform_coin_commerce_fulfillment_receipts",
      "platform_payment_orders",
      "platform_payment_receipts",
    ]),
    d1: "workers/control-plane/src/repositories/commerce-repository.mjs",
    sqlite: "server/services/platform/repositories/commerce-repository.mjs",
    methods: Object.freeze({
      d1: Object.freeze([
        "findOrderByRef",
        "findPaymentOrderByRef",
        "findFulfillmentCommandByRef",
        "markOrderEntryReady",
        "releaseCommandLease",
        "failCommand",
      ]),
      sqlite: Object.freeze([
        "findOrderByRef",
        "findPaymentOrderByRef",
        "findFulfillmentCommandByRef",
        "markOrderEntryReady",
        "releaseCommandLease",
        "failCommand",
      ]),
    }),
  }),
  wallet: Object.freeze({
    tables: Object.freeze([
      "platform_coin_wallets",
      "platform_coin_lots",
      "platform_coin_ledger_entries",
      "platform_coin_holds",
      "platform_coin_hold_allocations",
      "platform_coin_operation_receipts",
      "platform_coin_credit_origins",
    ]),
    d1: "workers/control-plane/src/repositories/wallet-repository.mjs",
    sqlite: "server/services/platform/repositories/wallet-repository.mjs",
    methods: Object.freeze({
      // buildCreditStatements is a statement builder (shape 2 above):
      // it returns descriptors, it does not execute.
      d1: Object.freeze([
        "findWalletByAccount",
        "findLotByRef",
        "findOperationReceiptByRef",
        "buildCreditStatements",
      ]),
      sqlite: Object.freeze([
        "findWalletByAccount",
        "findLotByRef",
        "findOperationReceiptByRef",
        "buildCreditStatements",
      ]),
    }),
  }),
  subscription: Object.freeze({
    tables: Object.freeze([
      "platform_entitlements",
      "platform_issuance_requests",
      "platform_issued_subscription_links",
      "platform_portal_access_requests",
      "platform_portal_edge_credentials",
      "subscription_tenants",
      "subscription_temp_links",
      "subscription_artifacts",
    ]),
    d1: "workers/control-plane/src/repositories/subscription-repository.mjs",
    sqlite: "server/services/platform/repositories/subscription-repository.mjs",
    methods: Object.freeze({
      d1: Object.freeze([
        "findEntitlementById",
        "createEntitlementIfAbsent",
        "findLatestActiveEntitlementEnd",
        "findPromotableBindings",
        "rebindAccessRequestEntitlement",
        "rebindIssuanceEntitlement",
        "extendTenantAndAccessRequestExpiry",
      ]),
      sqlite: Object.freeze([
        "findEntitlementById",
        "createEntitlementIfAbsent",
        "findLatestActiveEntitlementEnd",
        "findPromotableBindings",
        "rebindAccessRequestEntitlement",
        "rebindIssuanceEntitlement",
        "extendTenantAndAccessRequestExpiry",
      ]),
    }),
  }),
  referral: Object.freeze({
    tables: Object.freeze([
      "platform_referral_profiles",
      "platform_referral_bindings",
      "platform_referral_touches",
      "platform_referral_accruals",
      "platform_referral_events",
      "platform_referral_origins",
      "platform_referral_policies",
    ]),
    d1: "workers/control-plane/src/repositories/referral-repository.mjs",
    sqlite: "server/services/platform/repositories/referral-repository.mjs",
    methods: Object.freeze({
      // buildAccrualStatements is a statement builder (shape 2 above).
      d1: Object.freeze([
        "findProfileByAccount",
        "createProfileIfAbsent",
        "recordTouch",
        "findAccrualByAccount",
        "findBindingByAccount",
        "findFirstCreditedOrder",
        "findPolicyEffectiveAt",
        "buildAccrualStatements",
        "recordPolicyMissingAccrual",
      ]),
      sqlite: Object.freeze([
        "findProfileByAccount",
        "createProfileIfAbsent",
        "recordTouch",
        "findAccrualByAccount",
        "findBindingByAccount",
        "findFirstCreditedOrder",
        "findPolicyEffectiveAt",
        "buildAccrualStatements",
        "recordPolicyMissingAccrual",
      ]),
    }),
  }),
  metering: Object.freeze({
    tables: Object.freeze([
      "platform_usage_rollups",
      "platform_usage_counter_cursors",
      "platform_quota_counters",
      "platform_edge_agent_leases",
      "platform_edge_apply_receipts",
      "platform_edge_desired_state_notifications",
      "platform_usage_samples",
    ]),
    d1: "workers/control-plane/src/repositories/metering-repository.mjs",
    sqlite: "server/services/platform/repositories/metering-repository.mjs",
    methods: Object.freeze({
      d1: Object.freeze([
        "moveRollupEntitlement",
        "findRollupByAccount",
        "findQuotaCounter",
      ]),
      sqlite: Object.freeze([
        "moveRollupEntitlement",
        "findRollupByAccount",
        "findQuotaCounter",
      ]),
    }),
  }),
  account: Object.freeze({
    tables: Object.freeze(["platform_accounts"]),
    d1: "workers/control-plane/src/repositories/account-repository.mjs",
    sqlite: null,
    methods: Object.freeze({
      d1: Object.freeze(["findById", "listDirectory"]),
      // No Server-side SQLite adapter yet; contract tests are D1-only.
      sqlite: Object.freeze([]),
    }),
  }),
  agent: Object.freeze({
    tables: Object.freeze([
      "agent_api_credentials",
      "agent_request_nonces",
      "agent_credential_events",
    ]),
    d1: "workers/control-plane/src/repositories/agent-repository.mjs",
    sqlite: null,
    methods: Object.freeze({
      d1: Object.freeze([
        "findCredential",
        "consumeNonce",
        "recordAuthenticatedRequest",
        "expireOverlap",
        "beginRotation",
        "revokeAfterRotation",
        "clearRotationException",
        "revokeForLeak",
      ]),
      // No Server-side SQLite adapter yet; contract tests are D1-only.
      sqlite: Object.freeze([]),
    }),
  }),
  challenge: Object.freeze({
    tables: Object.freeze([
      "platform_portal_second_factor_challenges",
      "platform_write_idempotency_keys",
    ]),
    d1: "workers/control-plane/src/repositories/challenge-repository.mjs",
    sqlite: null,
    methods: Object.freeze({
      d1: Object.freeze(["findIdempotencyRecord", "issueChallengeAtomically"]),
      // No Server-side SQLite adapter yet; contract tests are D1-only.
      sqlite: Object.freeze([]),
    }),
  }),
  "identity-binding": Object.freeze({
    tables: Object.freeze(["platform_identity_bindings"]),
    d1: "workers/control-plane/src/repositories/identity-binding-repository.mjs",
    sqlite: "server/services/platform/d1-identity-binding-repository.mjs",
    methods: Object.freeze({
      d1: Object.freeze(["findCandidates", "resolve", "createActive", "revoke"]),
      sqlite: Object.freeze([
        "findCandidates",
        "resolve",
        "createActive",
        "revoke",
        // Server-only companion (B2-b C2): physical deletion of a bound
        // account's rows after revocation. No D1 counterpart.
        "deleteForAccount",
      ]),
    }),
  }),
});

// Assert that a repository instance exposes every method its contract
// lists for the given backend ("d1" or "sqlite"). Throws a TypeError
// naming the first missing method. Used by the contract tests; it checks
// shape only, never behavior.
export function checkRepositoryShape(repository, contractName, backend) {
  const contract = DAL_CONTRACTS[contractName];
  if (!contract) throw new TypeError(`unknown DAL contract: ${contractName}`);
  if (backend !== "d1" && backend !== "sqlite") {
    throw new TypeError(`unknown DAL backend: ${backend}`);
  }
  if (!repository || typeof repository !== "object") {
    throw new TypeError(`${contractName} repository requires an object instance`);
  }
  for (const method of contract.methods[backend]) {
    if (typeof repository[method] !== "function") {
      throw new TypeError(
        `${contractName} repository (${backend}) is missing method: ${method}`,
      );
    }
  }
  return true;
}
