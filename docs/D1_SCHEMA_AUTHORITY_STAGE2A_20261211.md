# Stage 2A — D1 Schema Authority Registry (Worker / Server write-table union)

```yaml
document_metadata:
  doc_type: evidence
  lifecycle: active
  authority_scope: source_only_d1_schema_authority_registry
  superseded_by: null
  last_verified_at: 2026-12-11
  production_authority: false
```

Evidence date: 2026-12-11. Baseline: master `1b1022c6ac427bb6cc1a777ef56cd3ebb1ba10da`
(#1091). This document is the authoritative D1 schema registry for
FL-WORKER-SERVER-DECOUPLING-001 stage 2 batch A (schema authority). It is
**not** an approved production migration, **not** a production presence
check, and **not** authorization to apply anything to a remote D1.
Production migration is a separate approval.

## 0. What changed vs stage 0, and why

Stage 0 (`worker-server-decoupling-stage0-2026-12-11.md` §5) established:
Worker-write 65 tables / Server-write 84 tables, intersection 44, and
"29 tables missing DDL". Re-running the same scope with the gaps in the
stage-0 patterns closed gives different numbers. The stage-0 figures are
**not** wrong under their stated pattern; the pattern itself missed four
statement shapes, so the registry below records the corrected counts and
keeps the stage-0 numbers as the pattern-limited baseline.

| Dimension | Stage 0 (§5) | Corrected (this registry) | Cause of delta |
|---|---:|---:|---|
| Worker-write tables | 65 | **67** | +2 template-variable tables (`checkout_plan50_permits`, `checkout_plan50_receipt_supplements`) written via `${var}` in `checkout-plan50-fulfillment.mjs`; a literal-name grep cannot see them |
| Worker-write statements | 212 | **230** | +10 variable writes, +8 `INSERT OR IGNORE` into `agent_credential_events` |
| Server-write tables | 84 | **88** | +4: `platform_commerce_authority_quote_bindings` (schema-qualified `insert into main.…`), `platform_settlement_candidate_audit_entries`, `platform_data_pack_resources`, `platform_usage_samples` (all `INSERT OR IGNORE`, which the literal `INSERT INTO` pattern misses) |
| Server-write statements | 272 | **273** | 268 literal + 3 `INSERT OR IGNORE` + 2 `main.`-qualified; stage 0 counted 272 by including the 3 OR-IGNORE rows and 1 of the 2 `main.` rows |
| Intersection (dual-write) | 44 | **45** | +`platform_usage_samples` (Worker 3, Server 1) |
| Union | 105 | **110** | 67 + 88 − 45 |
| Worker-write tables missing DDL | 29 | **31** | +2 variable tables above; both have DDL in rc0001/rc0002 |

Production-runtime dual-write stays 42 tables by the stage-0 §4 note:
`agent_desired_states` / `agent_nodes` Server writes exist only in the
local-rehearsal file `server/services/platform/c1/c1-agent-generation-local.mjs`
(`mode==='local-rehearsal'`, `:memory:` only). The corrected intersection
45 counts code presence, not production runtime.

Counting method (reproducible): case-insensitive
`INSERT [OR IGNORE|REPLACE] INTO | REPLACE INTO | UPDATE | DELETE FROM`
followed by an optional `main.` schema qualifier and a table name, over
`workers/control-plane/src` (Worker) and `server/services` +
`server/routes` + `server/state.mjs` (Server), `.mjs` only; table names
must match `^(platform|agent|subscription|checkout|c1|plan50)_`. Known
non-table matches excluded with cause: `DO UPDATE SET` (upsert tail),
`BEFORE UPDATE OF <column>` (trigger definitions), `UPDATE main.…`
schema-qualified reads of `sqlite_master`. Counts were reproduced twice
with independent patterns (grep + Python).

## 1. Full write-table union (110 tables)

`W` = Worker write statements, `S` = Server write statements in the
scope above. `Chain` = DDL state in `workers/control-plane/migrations/`
after this batch (0001–0019): `old` = already in 0001–0014, `0015`–`0018`
= added by this batch, `—` = still no DDL in the chain (see §7).

### 1.1 Intersection — dual-write, 45 tables

| Table | W | S | Chain |
|---|---:|---:|---|
| agent_desired_states | 2 | 1 | old (0003) |
| agent_nodes | 1 | 1 | old (0003) |
| platform_accounts | 1 | 5 | old (0001) |
| platform_coin_commerce_fulfillment_commands | 6 | 7 | 0016 |
| platform_coin_commerce_fulfillment_receipts | 1 | 2 | 0016 |
| platform_coin_commerce_operation_receipts | 8 | 2 | 0016 |
| platform_coin_commerce_order_events | 10 | 1 | 0016 |
| platform_coin_commerce_orders | 9 | 11 | 0016 |
| platform_coin_commerce_quotes | 3 | 2 | 0016 |
| platform_coin_credit_origins | 1 | 1 | 0015 |
| platform_coin_hold_allocations | 1 | 1 | 0015 |
| platform_coin_holds | 6 | 2 | 0015 |
| platform_coin_ledger_entries | 11 | 6 | 0015 |
| platform_coin_lots | 11 | 6 | 0015 |
| platform_coin_operation_receipts | 24 | 13 | 0015 |
| platform_coin_wallets | 11 | 7 | 0015 |
| platform_edge_agent_leases | 3 | 1 | old (0009) |
| platform_edge_apply_receipts | 1 | 1 | old (0009) |
| platform_edge_desired_state_notifications | 2 | 2 | old (0009) |
| platform_entitlements | 2 | 6 | 0016 |
| platform_identity_bindings | 3 | 4 | old (0004) |
| platform_issuance_requests | 2 | 4 | old (0009) |
| platform_issued_subscription_links | 1 | 4 | old (0009) |
| platform_payment_orders | 5 | 5 | 0018 |
| platform_payment_receipts | 2 | 2 | 0018 |
| platform_portal_access_requests | 4 | 5 | 0016 |
| platform_portal_edge_credentials | 2 | 3 | 0018 |
| platform_portal_second_factor_challenges | 1 | 4 | old (0001) |
| platform_quota_counters | 1 | 1 | old (0009) |
| platform_referral_accruals | 5 | 5 | 0018 |
| platform_referral_bindings | 1 | 1 | 0018 |
| platform_referral_events | 4 | 2 | 0018 |
| platform_referral_origins | 2 | 1 | 0018 |
| platform_referral_policies | 1 | 1 | 0018 |
| platform_referral_profiles | 1 | 1 | 0018 |
| platform_referral_touches | 1 | 1 | 0018 |
| platform_third_party_nodes | 5 | 5 | old (0010) |
| platform_third_party_source_tiers | 3 | 2 | old (0010) |
| platform_third_party_sources | 6 | 5 | old (0010) |
| platform_usage_counter_cursors | 2 | 1 | old (0009) |
| platform_usage_rollups | 2 | 1 | old (0009) |
| platform_usage_samples | 3 | 1 | old (0009) |
| subscription_artifacts | 4 | 6 | old (0010) |
| subscription_temp_links | 2 | 2 | old (0010) |
| subscription_tenants | 4 | 6 | old (0010) |

### 1.2 Worker-only, 22 tables

| Table | W | Chain |
|---|---:|---|
| agent_api_credentials | 8 | old (0003) |
| agent_apply_receipts | 1 | old (0003) |
| agent_credential_events | 1 (+8 OR IGNORE) | old (0003) |
| agent_desired_state_materials | 1 | old (0003) |
| agent_manifest_claims | 3 | old (0003) |
| agent_node_channels | 1 | old (0003) |
| agent_request_nonces | 2 | old (0003) |
| checkout_fixture_quote_grants | 1 | 0018 |
| checkout_plan50_drain_receipts | 1 | 0017 |
| checkout_plan50_handoffs | 1 | 0017 |
| checkout_plan50_order_resources | 1 | 0017 |
| checkout_plan50_permits | 2 (variable) | 0017 |
| checkout_plan50_receipt_supplements | 1 (variable) | 0017 |
| platform_admin_supply_desired | 1 | old (0014) |
| platform_coin_commerce_refunds | 1 | old (0011_refund) |
| platform_subscription_distribution_owned | 1 | old (0010) |
| platform_subscription_distribution_policy | 1 | old (0010) |
| platform_subscription_distribution_routes | 1 | old (0010) |
| platform_write_idempotency_keys | 1 | old (0002) |
| platform_writer_authority | 1 | old (0005) |
| platform_writer_gate | 1 | old (0005) |
| subscription_credential_materials | 2 | old (0012) |

### 1.3 Server-only, 43 tables

| Table | S | Chain | In-repo DDL source (if any) |
|---|---:|---|---|
| c1_rehearsal_progress | 2 | — | rehearsal-only; no chain DDL |
| c1_scoped_signed_basis | 1 | — | rehearsal-only; no chain DDL |
| c1_target_event | 2 | — | rehearsal-only; no chain DDL |
| c1_target_return | 2 | — | rehearsal-only; no chain DDL |
| plan50_receiver | 3 | — | `server/services/platform/rehearsal/plan50-bwh-receiver-fence.mjs` (fixture) |
| plan50_receiver_attempts | 2 | — | same as above |
| platform_account_resource_authorities | 2 | 0016 | rc0000 (read-dep, see §2) |
| platform_ads_click_bindings | 9 | — | `server/services/platform/ads-click-retention.mjs` |
| platform_ads_click_claims | 3 | — | Server ads store |
| platform_ads_click_consent_claims | 2 | — | `server/services/platform/ads-consent-store.mjs` |
| platform_ads_consent_decisions | 1 | — | `server/services/platform/ads-consent-store.mjs` |
| platform_ads_conversion_outbox | 3 | — | `server/services/platform/ads-conversion-store.mjs` |
| platform_attribution_account_bindings | 1 | — | `server/services/platform/partner-attribution-store.mjs` |
| platform_attribution_events | 1 | — | `server/services/platform/partner-attribution-event-ledger.mjs` |
| platform_attribution_order_bindings | 1 | — | partner attribution store |
| platform_attribution_touches | 2 | — | partner attribution store |
| platform_audit_events | 3 | old (0010) | 0010 |
| platform_coin_commerce_initial_confirmations | 1 | — | `scripts/platform-coin-commerce-initial-confirmation-guard-schema.mjs` |
| platform_coin_commerce_offer_versions | 2 | 0016 | rc0000 (read-dep, see §2) |
| platform_commerce_authority_quote_bindings | 1 | 0016 | rc0000 (read-dep, see §2) |
| platform_data_pack_artifact_rotations | 7 | — | Server data-pack store |
| platform_data_pack_credential_resets | 8 | — | Server data-pack store |
| platform_data_pack_edge_credentials | 2 | — | Server data-pack store |
| platform_data_pack_resources | 1 | — | `server/services/platform/subscription-control-db.mjs` |
| platform_device_bindings | 1 | — | Server identity store |
| platform_edge_registered_nodes | 2 | old (0009) | 0009 |
| platform_identity_deletion_jobs | 2 | — | `server/services/platform/portal-identity-deletion.mjs` |
| platform_identity_deletion_proofs | 1 | — | same as above |
| platform_identity_deletion_tombstones | 1 | — | same as above |
| platform_leads | 2 | — | Server lead store |
| platform_partner_campaigns | 1 | — | partner settlement engine |
| platform_partners | 1 | — | partner settlement engine |
| platform_portal_entries | 3 | — | `server/services/platform/subscription-control-db.mjs` |
| platform_portal_passkey_credentials | 3 | — | Server portal identity store |
| platform_portal_password_credentials | 4 | — | Server portal identity store |
| platform_portal_registration_welcome_coin_grants | 5 | — | `server/services/platform/portal-registration-welcome-bonus-migrations.mjs` |
| platform_portal_sessions | 3 | — | Server portal identity store (0001 header notes its FK is not DDL-self-contained) |
| platform_portal_totp_credentials | 4 | — | Server portal identity store |
| platform_revocation_events | 1 | — | Server revocation store |
| platform_schema_migrations | 20 | — | Server-side migration tracking table; D1 has its own `d1_migrations` (wrangler-managed). Deliberately not in the chain. |
| platform_settlement_candidate_audit_entries | 1 | — | `server/services/platform/partner-settlement-candidate-engine.mjs` |
| platform_settlement_candidates | 3 | — | partner settlement engine |
| platform_settlement_policies | 1 | — | partner settlement engine |

Non-business / infra tables inside the union (not business tables, listed
for completeness): `platform_schema_migrations` (Server migration
tracking), `c1_*` / `plan50_receiver*` (rehearsal), `platform_writer_authority` /
`platform_writer_gate` / `platform_write_idempotency_keys` (write authority),
`checkout_candidate_marker` / `checkout_fixture_*` (synthetic fixtures),
`platform_coin_commerce_refunds` (Worker-only, refund path closed by default).

## 2. The 31 Worker-write tables that lacked DDL, and their sources

Stage 0 counted 29; the corrected count is 31 (§0). Every table below
now has DDL in the chain. "Verbatim" means: byte-identical column
definitions after whitespace normalization, except (a) `IF NOT EXISTS`
added and (b) the two ruled digest renames in §3.3.

| # | Table | New home | DDL source |
|---|---|---|---|
| 1 | platform_coin_wallets | 0015 | rc0000, verbatim |
| 2 | platform_coin_lots | 0015 | rc0000, verbatim |
| 3 | platform_coin_holds | 0015 | rc0000, verbatim |
| 4 | platform_coin_hold_allocations | 0015 | rc0000, verbatim |
| 5 | platform_coin_operation_receipts | 0015 | rc0000, verbatim |
| 6 | platform_coin_credit_origins | 0015 | rc0000, verbatim |
| 7 | platform_coin_ledger_entries | 0015 | rc0000, verbatim |
| 8 | platform_coin_commerce_quotes | 0016 | rc0000, verbatim |
| 9 | platform_coin_commerce_orders | 0016 | rc0000, verbatim |
| 10 | platform_coin_commerce_operation_receipts | 0016 | rc0000, verbatim |
| 11 | platform_coin_commerce_order_events | 0016 | rc0000, verbatim |
| 12 | platform_coin_commerce_fulfillment_commands | 0016 | rc0000, verbatim |
| 13 | platform_coin_commerce_fulfillment_receipts | 0016 | rc0000, verbatim |
| 14 | platform_entitlements | 0016 | rc0000, verbatim |
| 15 | platform_portal_access_requests | 0016 | rc0000, verbatim |
| 16 | checkout_plan50_receipt_supplements | 0017 | rc0001, verbatim (variable-write table) |
| 17 | checkout_plan50_permits | 0017 | rc0002, verbatim (variable-write table) |
| 18 | checkout_plan50_handoffs | 0017 | rc0003, verbatim |
| 19 | checkout_plan50_drain_receipts | 0017 | rc0003, verbatim |
| 20 | checkout_plan50_order_resources | 0017 | rc0004, verbatim |
| 21 | platform_payment_orders | 0018 | Server `payment-store-migrations.mjs`, + digest rename (§3.3) |
| 22 | platform_payment_receipts | 0018 | Server `payment-store-migrations.mjs`, + digest rename (§3.3) |
| 23 | platform_referral_policies | 0018 | Server `portal-referral-migrations.mjs`, verbatim |
| 24 | platform_referral_profiles | 0018 | Server `portal-referral-migrations.mjs`, verbatim |
| 25 | platform_referral_touches | 0018 | Server `portal-referral-migrations.mjs`, verbatim |
| 26 | platform_referral_bindings | 0018 | Server `portal-referral-migrations.mjs`, verbatim |
| 27 | platform_referral_origins | 0018 | Server `portal-referral-migrations.mjs`, verbatim |
| 28 | platform_referral_accruals | 0018 | Server `portal-referral-migrations.mjs`, verbatim |
| 29 | platform_referral_events | 0018 | Server `portal-referral-migrations.mjs`, verbatim |
| 30 | platform_portal_edge_credentials | 0018 | Server `subscription-control-db.mjs`, verbatim (WITH-FK variant) |
| 31 | checkout_fixture_quote_grants | 0018 | Test fixture only (§3.4) |

Read-dependency tables added alongside the 31 (same reuse sources, not
Worker-write tables, but Worker production code reads them and the
31-table DDL references some of them):

| Table | New home | Why included |
|---|---|---|
| platform_coin_commerce_offer_versions | 0016 | Worker-read (16 SELECTs: `business-read-routes`, `checkout-confirm-isolated`, `admin-backend-routes`); referenced by quotes/orders FKs |
| platform_account_resource_authorities | 0016 | Referenced by `platform_commerce_authority_quote_bindings` FK; read by Worker (`admin-backend-routes`, `business-read-routes`) |
| platform_commerce_authority_quote_bindings | 0016 | Worker-read (3 SELECTs); its own FKs point at quotes/authorities |
| platform_coin_commerce_plan_switch_quotes | 0016 | Worker-read (`checkout-confirm-isolated.mjs:88`); PK references quotes |
| checkout_candidate_marker | 0017 | Read by plan50 fulfillment scope checks (12 SELECTs); rc0001–rc0004 triggers (excluded) also join it. No migration seeds a row: on a fresh D1 the table is empty, so the scope checks evaluate false (fail-closed) instead of erroring "no such table". |
| checkout_fixture_legacy_mode | 0017 | Read by plan50 fulfillment `resourceMatch` (5 SELECTs) |
| checkout_plan50_handoff_unsettled | 0017 | VIEW from rc0003, read by `commerce/checkout-plan50-handoff.mjs:50,57` |

Not included, with reason: `platform_schema_migrations` (Server-side
tracking; D1 uses wrangler `d1_migrations`); `platform_accounts` /
`platform_issuance_requests` / `platform_issued_subscription_links`
already in 0001/0009 (rc0000 copies are column-identical to the chain
versions, verified by column-set diff — no conflict).

### 2.1 rc0000 vs Server DDL cross-check (money/commerce tables)

Column-name sets compared between rc0000 and the Server migration
modules (`coin-wallet-migrations.mjs`, `coin-commerce-migrations.mjs`):
11 of 14 tables are identical in columns and order. The 3 differences
are exactly the ruled D1 digest renames, and rc0000 already uses the
D1-side names:

| Table | rc0000 (D1 side) | Server (SQLite side) |
|---|---|---|
| platform_coin_operation_receipts | `idempotency_key_digest` | `idempotency_key` |
| platform_coin_commerce_operation_receipts | `idempotency_key_digest` | `idempotency_key` |
| platform_coin_commerce_fulfillment_commands | `lease_token_hash` | `lease_token` |

`platform_entitlements` and `platform_portal_access_requests`: rc0000
and Server column sets are identical.

### 2.2 Worker column-compatibility check

Every Worker-side `INSERT … (columns…)` and `UPDATE … SET col = …`
in `workers/control-plane/src` was checked against the DDL column set
of its table (literal names plus the 6 `${var}` constants in
`checkout-plan50-fulfillment.mjs`). Result: **no missing column**,
except two apparent misses that are the ruled renames of §3.3
(`create_idempotency_key_digest`, `event_dedupe_key_digest`) and the
four `cycle_*` columns of `platform_usage_rollups`, which are added by
the existing 0013 ALTERs (the checker read 0009 only). One positional
(non-column-list) Worker write exists:
`INSERT INTO checkout_fixture_quote_grants VALUES(?,?,?,?,?,?,?,?,?)`
in `checkout-generic-isolated.mjs:265` (non-production-gated); its 9
values match the fixture DDL column order exactly.

## 3. New migrations 0015–0019

Chain before: 15 files (0001–0014, 0011 duplicated), 41 CREATE TABLE
statements covering 40 tables (0008 creates
`platform_identity_bindings_cognito` only to rebuild and rename it to
`platform_identity_bindings`, so one statement leaves no surviving
table; 0011_admin has 0 tables; 0006/0013 have 0 tables), 43 indexes, 6 triggers, 0 enforced foreign keys.
Chain after: 20 files, 78 tables, 148 objects (see §5).

Dependency order: 0015 (wallet core; references only `platform_accounts`
from 0001) → 0016 (commerce; references 0015 + 0001/0009) → 0017 (plan50;
references 0015/0016) → 0018 (payment/referral; references 0015/0016:
referral origins/accruals → lots, edge credentials → access requests)
→ 0019 (0011 verification; last).

### 3.1 File inventory

| File | Tables | Indexes | View | Source |
|---|---|---:|---:|---|
| `0015_coin_wallet_core_slice.sql` | 7 | 5 | 0 | rc0000 |
| `0016_commerce_orders_slice.sql` | 12 | 9 | 0 | rc0000 |
| `0017_plan50_slice.sql` | 7 | 0 | 1 | rc0001–rc0004 + rc0000 (marker, fixture mode) |
| `0018_payment_referral_slice.sql` | 11 | 6 | 0 | Server migrations + test fixture |
| `0019_verify_0011_contents.sql` | 1 | 0 | 0 | new (this batch) |
| **Total new** | **38** | **20** | **1** | |

New indexes (20): 0015: `platform_coin_wallets_account_id_idx`,
`platform_coin_lots_eligible_allocation_idx`,
`platform_coin_holds_active_expiry_idx`,
`platform_coin_operation_receipts_replay_idx`,
`platform_coin_ledger_entries_wallet_page_idx`. 0016:
`offer_versions_one_published_idx` (UNIQUE, partial),
`offer_versions_published_list_idx`, `quotes_account_status_expiry_idx`,
`orders_due_capture_idx`, `orders_capture_pending_idx`,
`operation_receipts_replay_idx`, `order_events_order_page_idx`,
`fulfillment_commands_claim_idx`, `fulfillment_receipts_command_idx`.
0018: `platform_payment_orders_account_created_idx`,
`platform_payment_receipts_order_accepted_idx`,
`platform_referral_bindings_referrer`,
`platform_referral_origins_referrer`,
`platform_portal_edge_credentials_ref_idx` (UNIQUE),
`platform_portal_edge_credentials_request_idx`.

### 3.2 Idempotency

Every `CREATE TABLE` / `CREATE INDEX` / `CREATE VIEW` in 0015–0018
uses `IF NOT EXISTS`. 0019 creates its record table with
`IF NOT EXISTS` and guards its `INSERT` with
`WHERE NOT EXISTS (SELECT 1 FROM platform_schema_0011_verification …)`,
so a second run inserts zero rows. Verified by raw double-apply in
Python sqlite3 (chain 0001–0014 once, then 0015–0019 twice, no errors)
and by `wrangler d1 migrations apply --local` run twice (second run a
no-op via `d1_migrations` tracking). History 0001–0014 is untouched.

### 3.3 Ruled D1 digest renames (payment tables only)

Server SQLite holds plaintext keys; D1 holds digests only. The renames
are ruled (Yi, 2026-12-09, runbook Appendix E) and implemented in
`workers/control-plane/src/money-digest-construction.mjs`
(`MONEY_DIGEST_MAPPINGS`), mirrored by
`server/services/platform/d1-card7-70-table-mapping.mjs` (TRANSFORM,
"digest-only") and `money-digest-load-transform.mjs`:

- `platform_payment_orders.create_idempotency_key` →
  `create_idempotency_key_digest` (incl. the
  `UNIQUE (account_id, create_idempotency_key_digest)` constraint)
- `platform_payment_receipts.event_dedupe_key` →
  `event_dedupe_key_digest` (incl. the
  `UNIQUE (merchant_scope_digest, event_dedupe_key_digest)` constraint
  and the verification CHECK that mentions it)

Worker code (`recharge-referral-refund-isolated.mjs`) reads/writes only
the digest names; the same mapping covers the rc0000 tables of §2.1.
No other column was renamed. Plaintext keys never enter a digest column.

### 3.4 checkout_fixture_quote_grants: the one table with no Server DDL

Stage 0 already established that no Server SQLite `CREATE TABLE` exists
for this table ("仅测试文件含同名建表语句"). The task premise that it
could be derived from Server DDL does not hold for this table. The
batch reuses the only in-repo DDL verbatim:
`workers/control-plane/test/fixtures/checkout-fixture.mjs:23`
(`quote_ref TEXT PRIMARY KEY, account_id TEXT, offer_version_ref TEXT,
authority_ref TEXT, authority_version INTEGER, resource_request_id TEXT,
entitlement_id TEXT, issued_link_id TEXT, expires_at TEXT`).
Its sole Worker write is non-production-gated
(`checkout-generic-isolated.mjs:265`, `production ? [] : […]`).

### 3.5 Triggers deliberately NOT copied

rc0000 has 28 triggers, rc0001–rc0004 have 11, the payment module has
4, the referral module has 14. **None** were copied into 0015–0018.
Reasons:

1. Task scope for this batch is "DDL 与必要的索引/唯一约束".
2. The rc0001–rc0004 triggers join `checkout_candidate_marker` with
   `mode='synthetic_only'` and require writer-authority `D1_ACTIVE`
   with a matching epoch. On a production D1 without that marker row,
   every insert into supplements/permits/handoffs would be denied —
   fail-closed in the wrong direction for production writes.
3. The rc0000/payment/referral triggers encode rehearsal immutability
   and status-transition invariants that have not been approved as
   production D1 enforcement. Production enforcement stays at the
   application gates (`business-write-gate`, epoch fence, and the
   0005/0006 writer-authority triggers already in the chain).
4. Consequence recorded honestly: after this batch the 38 new tables
   carry **no triggers**; immutability is enforced only by application
   code. Promoting selected triggers is a separate decision (see §7).

The `checkout_plan50_handoff_unsettled` VIEW was copied (0017) because
it is a plain SELECT view read by Worker code, not a trigger.

### 3.6 platform_portal_edge_credentials: which Server copy

Two in-repo copies exist with identical columns. The
`d1-stage2-source-manifest.mjs` copy deliberately omits the FK to
`platform_portal_access_requests` ("the parent table is not
materialized in the rehearsal subset"). The
`subscription-control-db.mjs` copy keeps the FK. This batch uses the
`subscription-control-db.mjs` copy, because the parent table IS
materialized here (0016).

## 4. The 0011 duplicate-number decision

Facts: `0011_admin_cognito_binding_per_surface.sql` (647 bytes, 0
CREATE TABLE: `DROP INDEX` + re-`CREATE UNIQUE INDEX
platform_identity_bindings_active_account_idx … (account_id, issuer_ref)
WHERE status='active'`) and `0011_refund_slice.sql` (1,279 bytes, 1
table + 2 indexes) share the number 0011. Both apply cleanly in
filename order under wrangler (verified: full local chain apply, 20
files, all ✅).

Decision (as instructed, and the only safe option):

1. **Neither file is renamed.** Wrangler tracks applied migrations by
   filename in `d1_migrations`; renaming an applied file makes wrangler
   treat the new name as a fresh migration and apply its content a
   second time. For `0011_refund_slice.sql` that would be benign
   (`IF NOT EXISTS`), but for `0011_admin…` it would re-run a bare
   `DROP INDEX` + `CREATE UNIQUE INDEX` — and, worse, on a database
   where the admin file was already applied, the rename would silently
   create a second, divergent record of the same logical migration.
2. The duplicate is **registered here** (§4, this section) as the
   authoritative record.
3. **`0019_verify_0011_contents.sql`** asserts, fail-closed, that both
   files' contents are present: a `platform_schema_0011_verification`
   singleton row with one CHECK column per file —
   `refund_slice_applied` (refunds table + its 2 indexes exist) and
   `admin_binding_applied` (the unique index exists AND its SQL mentions
   `issuer_ref`, which distinguishes the 0011_admin definition from the
   0004 original covering `account_id` only). A missing object makes
   the INSERT violate its CHECK and the migration fails instead of
   silently passing. Verified in both directions (refunds table dropped
   → `CHECK constraint failed: refund_slice_applied = 1`; index
   reverted to the 0004 shape → `CHECK constraint failed:
   admin_binding_applied = 1`) and for idempotent re-run (second run
   inserts zero rows).
4. **Production-migration caveat:** production D1 was loaded from a BWH
   snapshot, not through this wrangler chain, so 0019 must be evaluated
   as part of the production migration plan, not assumed to pass.

## 5. Index / unique / foreign-key / trigger status

### 5.1 Counts (fresh local D1, full chain 0001–0019)

| Object kind | Before (0001–0014) | After (0001–0019) | Delta |
|---|---:|---:|---:|
| Tables | 40 | 78 | +38 |
| Indexes (incl. UNIQUE) | 43 | 63 | +20 |
| UNIQUE indexes (named, excl. `sqlite_autoindex_*`) | 9 | 11 | +2 (`offer_versions_one_published_idx`, `platform_portal_edge_credentials_ref_idx`). Stage 0's "12" counted occurrences across files (e.g. `platform_identity_bindings_active_account_idx` in 0004/0008/0011_admin), not distinct names. |
| Inline `UNIQUE (...)` table constraints | — | — | counted per table in §2 sources; not separately inventoried here |
| Triggers | 6 | 6 | 0 (none added, §3.5) |
| Views | 0 | 1 | +1 (`checkout_plan50_handoff_unsettled`) |
| **Total objects** | **89** | **148** | **+59** |

The 6 pre-existing triggers are all writer-authority / delta-guard
triggers: `platform_writer_authority_delete_guard`,
`platform_writer_authority_insert_guard`,
`platform_writer_authority_transition_guard`,
`platform_writer_gate_insert_guard`,
`platform_writer_gate_update_guard`, `c1_delta_guard_fail`.

### 5.2 Foreign keys — correcting "zero enforced foreign keys"

Stage 0 (§5) correctly reported that 0001–0014 contain **zero enforced
foreign-key constraints** (the only two `FOREIGN KEY` mentions are
comments). That statement is now incomplete for the extended chain:
0015–0018 introduce **inline `REFERENCES` clauses** (copied verbatim
from rc0000 / Server DDL): 68 inline `REFERENCES <table>(<col>)` plus
3 `FOREIGN KEY (...)` clauses (0015: 14+2, 0016: 26+1, 0017: 13+0,
0018: 15+0), including two `DEFERRABLE INITIALLY DEFERRED` circular pairs
(`platform_coin_lots.credit_origin_ref ↔
platform_coin_credit_origins.lot_ref`) and one composite FK
(`platform_commerce_authority_quote_bindings (account_id,
authority_version) → platform_account_resource_authorities
(account_id, version)`), plus `ON DELETE CASCADE` (challenges,
entitlements, issuance_requests, edge credentials) and `ON DELETE
RESTRICT` (authorities, bindings, plan-switch quotes).

Enforcement reality, stated precisely:

- **Cloudflare D1 (production) does not enforce foreign keys.** The
  REFERENCES clauses are parsed and recorded in `sqlite_master`, but
  D1 does not reject violating writes. So "zero enforced FKs" remains
  true for production D1.
- **Local Miniflare D1 (tests) DOES enforce them.** Evidence: the
  pre-existing `migration.test.mjs` test "Foreign key from challenges
  to accounts" expects rejection, and passes. Consequence: test seeds
  must insert parent rows before child rows; the batch's own local
  validation (wrangler apply + full control-plane suite) passed under
  this enforcement.
- The `sqlite_master.sql` of the new tables therefore documents the
  intended referential shape even where the production engine does not
  enforce it. Any future claim about FK enforcement must name the
  engine (D1 vs local Miniflare), not just the DDL.

## 6. RC migrations, staging SQL, seed, and temp-table归属

- `workers/control-plane/rehearsal-plan50/rc0000_plan50_commerce_baseline.sql`
  (25 CREATE TABLE, 38,346 bytes): standalone synthetic rehearsal
  baseline, header "not production migration". Its 21 tables needed by
  this batch are now promoted into 0015–0017; the remaining 4
  (`platform_schema_migrations`, plus the already-chained `platform_accounts`,
  `platform_issuance_requests`, `platform_issued_subscription_links`)
  are not promoted (§2). The file itself is untouched.
- `workers/control-plane/release-candidate-migrations/rc0001–rc0004`
  (5 CREATE TABLE + 1 view + 11 triggers): isolated candidates,
  headers "Deliberately not in the production migration directory" /
  "Synthetic commerce rehearsal only" / "Rehearsal only". Tables + view
  promoted into 0017; triggers not promoted (§3.5). Files untouched.
- `workers/control-plane/wrangler.control-plane.jsonc`: `migrations_dir`
  is `migrations` (local dev only, no remote `database_id`). The rc
  directories are referenced by **no** wrangler config.
- `workers/control-plane/wrangler.staging.jsonc`: `migrations_dir` is
  `migrations-staging-explicit-only`, a directory that **does not exist**
  in the repo (stage 0 §14 item 16, unchanged by this batch).
- `workers/control-plane/staging-sql/` (`README.md`,
  `authority-guard-v1.sql`) and `workers/control-plane/seed/synthetic-seed.sql`
  are untouched by this batch; they are not part of the migration chain.
- Test harness note: `workers/control-plane/test/helpers.mjs`
  `migrationPaths` previously listed only 11 of the 15 old files
  (missing 0010, 0011_refund, 0012, 0014). This batch extends it to the
  full 20-file chain in filename order, so the harness applies what
  wrangler applies. Four other test files keep their own subset lists
  plus fixture DDL (`admin-backend-routes.test.mjs`,
  `business-subscription-metering.test.mjs`,
  `portal-subscription-link.test.mjs`, `subscription-takeover.test.mjs`)
  and were deliberately NOT touched: their fixture DDL uses
  minimal-column tables that collide with the real DDL, and reconciling
  them is a separate test-refactor task (see §7).

## 7. Differences vs production D1, and UNKNOWN list

Production D1 (L1-final, `df4416ab-a22e-4d8c-a9e0-875155c3f0d3`) has
**no read-only auditable channel**; its actual table/column list is
UNKNOWN (stage 0 §14 item 7, unchanged). Everything in this registry
is仓内 evidence only. Consequences:

1. Whether production D1 already contains any of the 38 new tables
   (loaded from the BWH snapshot, whose own schema is the Server
   migration set) is UNKNOWN. The chain now *declares* them; it does
   not prove their production presence.
2. E4 (2026-11-20 read-only inventory, `docs/D1_STAGE2A_E4_SCHEMA_DIFF_20261120.md`):
   85 tables, 951 columns, 68-name intersection with the then-source
   candidate. E4 is a superseded library, not L1-final; its 17 E4-only
   tables (G4 agent tables now in 0003, identity deletion tables,
   `platform_edge_desired_state_channels`, `platform_edge_desired_states`,
   `platform_portal_subscription_link_resets`) are **not** all in this
   chain — the identity-deletion and edge-state tables remain without
   chain DDL (Server-only §1.3).
3. Worker-read tables still without chain DDL after this batch
   (follow-up, not this batch): `checkout_fixture_purchase_catalog`,
   `checkout_fixture_account_access`, `checkout_fixture_recharge_offers`
   (DDL only in the test fixture; read by checkout-confirm /
   checkout-generic / recharge-referral-refund — whether those reads
   are production-reachable or fixture-gated is itself a follow-up
   question), `platform_scheduled_plan_switches`,
   `platform_deferred_resource_transitions` (DDL in Server
   `deferred-resource-transition-migrations.mjs`), `platform_ads_*` /
   attribution / data-pack / settlement tables (§1.3, Server-only).
4. Server-write tables still without chain DDL: all 43 Server-only
   rows of §1.3 marked `—` (34 tables after excluding the 3 promoted
   read-dep tables, the 5 already-old ones, and `platform_schema_migrations`).
   Their DDL authority is the Server migration set; promoting them is a
   separate decision, not part of Worker schema authority.
5. Trigger promotion (§3.5), test-list reconciliation (§6), and the
   staging `migrations-staging-explicit-only` missing directory (§6)
   are open follow-ups.
6. The 0019 check (§4) must be evaluated in the production migration
   plan; it is not assumed to pass on snapshot-loaded D1.

## 8. Validation evidence (this batch)

<!-- FILLED IN BEFORE COMMIT; see stage receipt for the run log. -->
