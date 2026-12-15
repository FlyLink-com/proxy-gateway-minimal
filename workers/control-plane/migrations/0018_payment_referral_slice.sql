-- Payment / referral / edge-credential slice (stage 2A schema authority, 2026-12-11).
-- DDL derived from the Server SQLite sources, with the ruled D1 digest renames
-- (money-digest-construction.mjs, Yi 2026-12-09 Appendix E; mirrored by
-- server/services/platform/d1-card7-70-table-mapping.mjs TRANSFORM dispositions):
--   platform_payment_orders.create_idempotency_key -> create_idempotency_key_digest
--   platform_payment_receipts.event_dedupe_key -> event_dedupe_key_digest
-- (including the UNIQUE constraints and CHECKs that mention them). Everything
-- else is verbatim from the named source; only `IF NOT EXISTS` was added.
-- Sources: payment tables + 2 indexes from
-- server/services/platform/payment-store-migrations.mjs (REQUIRED_PAYMENT_STORE_MIGRATION_ID
-- 20260801_001_payment_integration_closure); referral tables + 2 indexes from
-- server/services/platform/portal-referral-migrations.mjs (REFERRAL_MIGRATION_ID
-- 20260908_001_portal_referral); platform_portal_edge_credentials + 2 indexes from
-- server/services/platform/subscription-control-db.mjs (the WITH-FK variant; the
-- d1-stage2-source-manifest.mjs copy deliberately omits the FK because the parent
-- table was not materialized in that rehearsal subset -- here it is, via 0016);
-- checkout_fixture_quote_grants verbatim from
-- workers/control-plane/test/fixtures/checkout-fixture.mjs (the only in-repo DDL
-- for this table; its sole Worker write is non-production-gated).
-- Triggers from the Server sources are deliberately NOT copied, for the same
-- reason as 0015-0017.
-- Idempotent: every statement uses IF NOT EXISTS; re-running is a no-op.

CREATE TABLE IF NOT EXISTS platform_payment_orders (
      payment_order_ref text primary key,
      account_id text not null references platform_accounts(id),
      offer_ref text not null,
      create_idempotency_key_digest text not null,
      create_request_digest text not null check (length(create_request_digest) = 64),
      quote_version integer not null check (typeof(quote_version) = 'integer' and quote_version > 0),
      expected_paid_coin_units integer not null
        check (typeof(expected_paid_coin_units) = 'integer' and expected_paid_coin_units > 0),
      amount_minor integer not null
        check (typeof(amount_minor) = 'integer' and amount_minor > 0),
      currency text not null
        check (length(currency) = 3 and currency = upper(currency)),
      currency_exponent integer not null
        check (typeof(currency_exponent) = 'integer' and currency_exponent between 0 and 9),
      quote_digest text not null check (length(quote_digest) = 64),
      adapter_key text not null,
      payment_method text not null,
      merchant_binding_ref text not null,
      status text not null check (
        status in (
          'created',
          'entry_ready',
          'pending',
          'payment_verified',
          'credited',
          'failed_no_charge',
          'reconciliation_required',
          'expired'
        )
      ),
      latest_receipt_ref text,
      wallet_operation_ref text,
      wallet_lot_ref text,
      provider_order_ref text,
      expires_at text not null,
      created_at text not null,
      updated_at text not null,
      unique (account_id, create_idempotency_key_digest),
      check (
        status <> 'credited'
        or (
          latest_receipt_ref is not null
          and wallet_operation_ref is not null
          and wallet_lot_ref is not null
          and provider_order_ref is not null
        )
      )
    );

CREATE TABLE IF NOT EXISTS platform_payment_receipts (
      receipt_ref text primary key,
      payment_order_ref text not null
        references platform_payment_orders(payment_order_ref),
      attempt_ref text not null,
      provider_request_ref text not null,
      receipt_type text not null
        check (receipt_type in ('create', 'query', 'capture', 'callback')),
      canonical_state text not null check (
        canonical_state in (
          'entry_ready',
          'pending',
          'payment_succeeded',
          'failed_no_charge',
          'reconciliation_required'
        )
      ),
      charge_certainty text not null check (
        charge_certainty in (
          'unknown', 'possibly_charged',
          'confirmed_no_charge', 'confirmed_charged'
        )
      ),
      provider_order_ref text,
      provider_capture_ref text,
      provider_event_ref text,
      event_dedupe_key_digest text,
      merchant_scope_digest text,
      payload_digest text,
      next_action_type text check (
        next_action_type is null or next_action_type in ('redirect', 'qr_code')
      ),
      next_action_url text,
      next_action_expires_at text,
      verification_result text not null
        check (verification_result in ('not_applicable', 'verified')),
      amount_minor integer not null
        check (typeof(amount_minor) = 'integer' and amount_minor > 0),
      currency text not null
        check (length(currency) = 3 and currency = upper(currency)),
      currency_exponent integer not null
        check (typeof(currency_exponent) = 'integer' and currency_exponent between 0 and 9),
      expected_paid_coin_units integer not null
        check (typeof(expected_paid_coin_units) = 'integer' and expected_paid_coin_units > 0),
      accepted_at text not null,
      unique (provider_request_ref, receipt_type),
      unique (merchant_scope_digest, event_dedupe_key_digest),
      check (
        (
          next_action_type is null
          and next_action_url is null
          and next_action_expires_at is null
        )
        or
        (
          next_action_type is not null
          and next_action_url is not null
          and next_action_expires_at is not null
        )
      ),
      check (
        (
          verification_result = 'not_applicable'
          and event_dedupe_key_digest is null
          and merchant_scope_digest is null
          and payload_digest is null
        )
        or
        (
          verification_result = 'verified'
          and canonical_state = 'payment_succeeded'
          and provider_order_ref is not null
          and provider_capture_ref is not null
          and event_dedupe_key_digest is not null
          and length(merchant_scope_digest) = 64
          and length(payload_digest) = 64
        )
      )
    );

CREATE INDEX IF NOT EXISTS platform_payment_orders_account_created_idx
      on platform_payment_orders (account_id, created_at desc, payment_order_ref desc);

CREATE INDEX IF NOT EXISTS platform_payment_receipts_order_accepted_idx
      on platform_payment_receipts (payment_order_ref, accepted_at, receipt_ref);

CREATE TABLE IF NOT EXISTS platform_referral_policies (
 policy_ref text not null, version integer not null check(version > 0),
 effective_at text not null unique, policy_json text not null, digest text not null,
 primary key(policy_ref, version));

CREATE TABLE IF NOT EXISTS platform_referral_profiles (
 account_id text not null primary key references platform_accounts(id), code text not null unique,
 status text not null check(status in ('active','disabled')), created_at text not null);

CREATE TABLE IF NOT EXISTS platform_referral_touches (
 token_digest text not null primary key, referrer_id text not null references platform_referral_profiles(account_id),
 observed_at text not null, expires_at text not null check(expires_at > observed_at));

CREATE TABLE IF NOT EXISTS platform_referral_bindings (
 account_id text not null primary key references platform_accounts(id),
 referrer_id text references platform_referral_profiles(account_id),
 touch_digest text references platform_referral_touches(token_digest), registered_at text not null,
 check(referrer_id is null or referrer_id <> account_id),
 check((referrer_id is null) = (touch_digest is null)));

CREATE TABLE IF NOT EXISTS platform_referral_origins (
 account_id text not null primary key references platform_accounts(id),
 lot_ref text not null unique references platform_coin_lots(lot_ref),
 payment_order_ref text not null unique references platform_payment_orders(payment_order_ref),
 referrer_id text references platform_referral_profiles(account_id),
 paid_units integer not null check(typeof(paid_units)='integer' and paid_units > 0),
 credited_at text not null, policy_json text, created_at text not null);

CREATE TABLE IF NOT EXISTS platform_referral_accruals (
 account_id text not null primary key references platform_referral_origins(account_id),
 reward_units integer not null check(typeof(reward_units)='integer' and reward_units >= 0),
 reward_lot_ref text unique references platform_coin_lots(lot_ref),
 confirmation_at text not null, risk_approved integer not null default 0 check(risk_approved in (0,1)),
 refunded_paid_units integer not null default 0 check(typeof(refunded_paid_units)='integer' and refunded_paid_units >= 0),
 reversed_units integer not null default 0 check(typeof(reversed_units)='integer' and reversed_units >= 0),
 status text not null check(status in ('pending','available','reversed','reconciliation_required','policy_missing','excluded')),
 updated_at text not null, check(reversed_units <= reward_units));

CREATE TABLE IF NOT EXISTS platform_referral_events (
 event_ref text not null primary key, account_id text not null references platform_accounts(id),
 kind text not null, digest text not null, occurred_at text not null);

CREATE INDEX IF NOT EXISTS platform_referral_bindings_referrer on platform_referral_bindings(referrer_id, registered_at);

CREATE INDEX IF NOT EXISTS platform_referral_origins_referrer on platform_referral_origins(referrer_id);

create table if not exists platform_portal_edge_credentials (
      request_id text not null references platform_portal_access_requests(id) on delete cascade,
      edge_channel_ref text not null,
      edge_credential_ref text not null,
      edge_material_digest text not null,
      ordinal integer not null default 0 check (ordinal >= 0),
      primary key (request_id, edge_channel_ref)
    );

    create unique index if not exists platform_portal_edge_credentials_ref_idx
      on platform_portal_edge_credentials(edge_credential_ref);
    create index if not exists platform_portal_edge_credentials_request_idx
      on platform_portal_edge_credentials(request_id, ordinal);

CREATE TABLE IF NOT EXISTS checkout_fixture_quote_grants(quote_ref TEXT PRIMARY KEY,account_id TEXT,offer_version_ref TEXT,authority_ref TEXT,authority_version INTEGER,resource_request_id TEXT,entitlement_id TEXT,issued_link_id TEXT,expires_at TEXT);
