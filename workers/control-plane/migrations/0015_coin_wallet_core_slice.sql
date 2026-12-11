-- Coin wallet core slice (stage 2A schema authority, 2026-12-11).
-- DDL copied verbatim from workers/control-plane/rehearsal-plan50/rc0000_plan50_commerce_baseline.sql
-- (tables + indexes only); only `IF NOT EXISTS` was added. Column names are
-- already the ruled D1 digest names (idempotency_key_digest); no renames needed.
-- Triggers from rc0000 (ledger/receipt immutability, expiry guards) are
-- deliberately NOT copied: they encode rehearsal invariants, not approved
-- production D1 enforcement. Production enforcement stays at the
-- application gates (business-write-gate, epoch fence, 0005/0006 writer
-- authority triggers). Tables already in 0001-0014 are not repeated here.
-- Idempotent: every statement uses IF NOT EXISTS; re-running is a no-op.

CREATE TABLE IF NOT EXISTS platform_coin_wallets (
      wallet_ref text primary key,
      account_id text not null unique references platform_accounts(id),
      status text not null check (status in ('active', 'frozen', 'closed')),
      version integer not null default 0 check (typeof(version) = 'integer' and version >= 0),
      created_at text not null,
      updated_at text not null
    );

CREATE TABLE IF NOT EXISTS platform_coin_lots (
      lot_ref text primary key,
      wallet_ref text not null references platform_coin_wallets(wallet_ref),
      coin_type text not null check (coin_type in ('paid_coins', 'bonus_coins', 'reward_coins')),
      credit_origin_ref text not null unique,
      issued_units integer not null check (typeof(issued_units) = 'integer' and issued_units >= 0),
      pending_units integer not null check (typeof(pending_units) = 'integer' and pending_units >= 0),
      available_units integer not null check (typeof(available_units) = 'integer' and available_units >= 0),
      held_units integer not null check (typeof(held_units) = 'integer' and held_units >= 0),
      consumed_units integer not null check (typeof(consumed_units) = 'integer' and consumed_units >= 0),
      reversed_units integer not null check (typeof(reversed_units) = 'integer' and reversed_units >= 0),
      expired_units integer not null check (typeof(expired_units) = 'integer' and expired_units >= 0),
      source_type text not null,
      source_ref text not null,
      policy_ref text,
      policy_version integer,
      expires_at text,
      created_at text not null,
      updated_at text not null,
      check (
        pending_units + available_units + held_units + consumed_units
          + reversed_units + expired_units = issued_units
      ),
      check (coin_type = 'bonus_coins' or expires_at is null),
      check (
        (
          coin_type = 'reward_coins'
          and policy_ref is not null
          and typeof(policy_version) = 'integer'
          and policy_version > 0
        )
        or
        (
          coin_type in ('paid_coins', 'bonus_coins')
          and policy_ref is null
          and policy_version is null
        )
      ),
      foreign key (credit_origin_ref)
        references platform_coin_credit_origins(credit_origin_ref)
        deferrable initially deferred
    );

CREATE TABLE IF NOT EXISTS platform_coin_holds (
      hold_ref text primary key,
      wallet_ref text not null references platform_coin_wallets(wallet_ref),
      purpose text not null check (purpose in ('product_purchase', 'reward_adjustment')),
      purpose_ref text not null,
      amount_units integer not null check (typeof(amount_units) = 'integer' and amount_units > 0),
      status text not null check (status in ('active', 'captured', 'released', 'expired', 'invalidated')),
      expires_at text not null,
      created_at text not null,
      updated_at text not null
    );

CREATE TABLE IF NOT EXISTS platform_coin_hold_allocations (
      allocation_ref text primary key,
      hold_ref text not null references platform_coin_holds(hold_ref),
      lot_ref text not null references platform_coin_lots(lot_ref),
      allocation_sequence integer not null
        check (typeof(allocation_sequence) = 'integer' and allocation_sequence > 0),
      allocated_units integer not null
        check (typeof(allocated_units) = 'integer' and allocated_units > 0),
      created_at text not null,
      unique (hold_ref, lot_ref),
      unique (hold_ref, allocation_sequence)
    );

CREATE TABLE IF NOT EXISTS platform_coin_operation_receipts (
      operation_ref text primary key,
      wallet_ref text references platform_coin_wallets(wallet_ref),
      actor_scope text not null,
      operation_type text not null,
      idempotency_key_digest text not null,
      request_digest text not null,
      status text not null check (status in ('started', 'succeeded', 'failed')),
      previous_wallet_version integer check (
        previous_wallet_version is null
        or (
          typeof(previous_wallet_version) = 'integer'
          and previous_wallet_version >= 0
        )
      ),
      resulting_wallet_version integer check (
        resulting_wallet_version is null
        or (
          typeof(resulting_wallet_version) = 'integer'
          and resulting_wallet_version >= 0
        )
      ),
      resulting_wallet_status text check (
        resulting_wallet_status is null
        or resulting_wallet_status in ('active', 'frozen', 'closed')
      ),
      result_ref text,
      safe_result_code text,
      created_at text not null,
      completed_at text,
      unique (actor_scope, operation_type, idempotency_key_digest),
      check (
        (
          status = 'started'
          and result_ref is null
          and safe_result_code is null
          and completed_at is null
          and previous_wallet_version is null
          and resulting_wallet_version is null
          and resulting_wallet_status is null
        )
        or
        (
          status = 'succeeded'
          and wallet_ref is not null
          and result_ref is not null
          and safe_result_code is not null
          and completed_at is not null
          and previous_wallet_version is not null
          and resulting_wallet_version is not null
          and resulting_wallet_status is not null
          and resulting_wallet_version >= previous_wallet_version
        )
        or
        (
          status = 'failed'
          and wallet_ref is not null
          and safe_result_code is not null
          and completed_at is not null
          and previous_wallet_version is not null
          and resulting_wallet_version is not null
          and resulting_wallet_status is not null
          and resulting_wallet_version = previous_wallet_version
        )
      )
    );

CREATE TABLE IF NOT EXISTS platform_coin_credit_origins (
      credit_origin_ref text primary key,
      wallet_ref text not null references platform_coin_wallets(wallet_ref),
      coin_type text not null check (coin_type in ('paid_coins', 'bonus_coins', 'reward_coins')),
      source_type text not null,
      source_ref text not null,
      source_digest text not null,
      operation_ref text not null references platform_coin_operation_receipts(operation_ref),
      lot_ref text not null unique,
      created_at text not null,
      unique (wallet_ref, coin_type, source_type, source_ref),
      foreign key (lot_ref)
        references platform_coin_lots(lot_ref)
        deferrable initially deferred
    );

CREATE TABLE IF NOT EXISTS platform_coin_ledger_entries (
      entry_ref text primary key,
      operation_ref text not null references platform_coin_operation_receipts(operation_ref),
      wallet_ref text not null references platform_coin_wallets(wallet_ref),
      lot_ref text not null references platform_coin_lots(lot_ref),
      operation text not null,
      amount_units integer not null check (typeof(amount_units) = 'integer' and amount_units > 0),
      hold_ref text references platform_coin_holds(hold_ref),
      order_ref text,
      source_type text not null,
      source_ref text not null,
      actor_type text not null,
      actor_ref text not null,
      previous_wallet_version integer not null
        check (typeof(previous_wallet_version) = 'integer' and previous_wallet_version >= 0),
      resulting_wallet_version integer not null
        check (
          typeof(resulting_wallet_version) = 'integer'
          and resulting_wallet_version > previous_wallet_version
        ),
      resulting_wallet_status text not null
        check (resulting_wallet_status in ('active', 'frozen', 'closed')),
      occurred_at text not null
    );

CREATE INDEX IF NOT EXISTS platform_coin_wallets_account_id_idx
      on platform_coin_wallets(account_id);

CREATE INDEX IF NOT EXISTS platform_coin_lots_eligible_allocation_idx
      on platform_coin_lots(wallet_ref, coin_type, expires_at, created_at, lot_ref)
      where available_units > 0;

CREATE INDEX IF NOT EXISTS platform_coin_holds_active_expiry_idx
      on platform_coin_holds(expires_at, wallet_ref, hold_ref)
      where status = 'active';

CREATE INDEX IF NOT EXISTS platform_coin_operation_receipts_replay_idx
      on platform_coin_operation_receipts(actor_scope, operation_type, idempotency_key_digest);

CREATE INDEX IF NOT EXISTS platform_coin_ledger_entries_wallet_page_idx
      on platform_coin_ledger_entries(wallet_ref, occurred_at desc, entry_ref desc);
