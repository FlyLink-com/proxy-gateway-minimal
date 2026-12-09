-- Standalone synthetic rehearsal baseline; not production migration.
CREATE TABLE platform_accounts(id TEXT PRIMARY KEY NOT NULL,owner_ref TEXT NOT NULL UNIQUE,status TEXT NOT NULL CHECK(status IN ('active','disabled')),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,metadata_json TEXT NOT NULL DEFAULT '{}');

CREATE TABLE checkout_candidate_marker(singleton INTEGER PRIMARY KEY CHECK(singleton=1),mode TEXT NOT NULL CHECK(mode='synthetic_only'));

CREATE TABLE checkout_fixture_legacy_mode(account_id TEXT PRIMARY KEY NOT NULL REFERENCES platform_accounts(id),mode TEXT NOT NULL CHECK(mode='legacy'),version INTEGER NOT NULL CHECK(version>0),purchase_allowed INTEGER NOT NULL CHECK(purchase_allowed IN (0,1)),entitlement_id TEXT NOT NULL REFERENCES platform_entitlements(id),expires_at TEXT NOT NULL);

create table platform_schema_migrations (
      migration_id text primary key,
      ddl_checksum text not null,
      applied_at text not null
    );

create table platform_coin_wallets (
      wallet_ref text primary key,
      account_id text not null unique references platform_accounts(id),
      status text not null check (status in ('active', 'frozen', 'closed')),
      version integer not null default 0 check (typeof(version) = 'integer' and version >= 0),
      created_at text not null,
      updated_at text not null
    );

create table platform_coin_lots (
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

create table platform_coin_holds (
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

create table platform_coin_hold_allocations (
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

create table platform_coin_operation_receipts (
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

create table platform_coin_credit_origins (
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

create table platform_coin_ledger_entries (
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

create index platform_coin_wallets_account_id_idx
      on platform_coin_wallets(account_id);

create index platform_coin_lots_eligible_allocation_idx
      on platform_coin_lots(wallet_ref, coin_type, expires_at, created_at, lot_ref)
      where available_units > 0;

create index platform_coin_holds_active_expiry_idx
      on platform_coin_holds(expires_at, wallet_ref, hold_ref)
      where status = 'active';

create index platform_coin_operation_receipts_replay_idx
      on platform_coin_operation_receipts(actor_scope, operation_type, idempotency_key_digest);

create index platform_coin_ledger_entries_wallet_page_idx
      on platform_coin_ledger_entries(wallet_ref, occurred_at desc, entry_ref desc);

create trigger platform_coin_ledger_entries_immutable_update
    before update on platform_coin_ledger_entries
    begin
      select raise(abort, 'coin_ledger_immutable');
    end;

create trigger platform_coin_ledger_entries_immutable_delete
    before delete on platform_coin_ledger_entries
    begin
      select raise(abort, 'coin_ledger_immutable');
    end;

create trigger platform_coin_operation_receipts_terminal_immutable_update
    before update on platform_coin_operation_receipts
    when old.status in ('succeeded', 'failed')
    begin
      select raise(abort, 'coin_operation_receipt_terminal_immutable');
    end;

create trigger platform_coin_operation_receipts_immutable_delete
    before delete on platform_coin_operation_receipts
    begin
      select raise(abort, 'coin_operation_receipt_immutable');
    end;

create trigger platform_coin_hold_allocations_immutable_update
    before update on platform_coin_hold_allocations
    begin
      select raise(abort, 'coin_hold_allocation_immutable');
    end;

create trigger platform_coin_hold_allocations_immutable_delete
    before delete on platform_coin_hold_allocations
    begin
      select raise(abort, 'coin_hold_allocation_immutable');
    end;

create trigger platform_coin_holds_expires_at_immutable_update
    before update of expires_at on platform_coin_holds
    when new.expires_at is not old.expires_at
    begin
      select raise(abort, 'coin_hold_expires_at_immutable');
    end;

create trigger platform_coin_lots_expires_at_immutable_update
    before update of expires_at on platform_coin_lots
    when new.expires_at is not old.expires_at
    begin
      select raise(abort, 'coin_lot_expires_at_immutable');
    end;

create table platform_coin_commerce_offer_versions (
      offer_version_ref text primary key,
      offer_ref text not null,
      version integer not null check (
        typeof(version) = 'integer' and version between 1 and 9007199254740991
      ),
      status text not null check (status in ('draft', 'published', 'retired')),
      category text not null check (category in ('plan', 'data_pack')),
      title_zh text not null check (length(title_zh) > 0),
      title_en text not null check (length(title_en) > 0),
      summary_zh text not null check (length(summary_zh) > 0),
      summary_en text not null check (length(summary_en) > 0),
      important_notices_zh_json text not null check (
        json_valid(important_notices_zh_json)
        and json_type(important_notices_zh_json) = 'array'
        and json_array_length(important_notices_zh_json) > 0
      ),
      important_notices_en_json text not null check (
        json_valid(important_notices_en_json)
        and json_type(important_notices_en_json) = 'array'
        and json_array_length(important_notices_en_json) > 0
      ),
      base_coin_units integer not null check (
        typeof(base_coin_units) = 'integer'
        and base_coin_units between 1 and 9007199254740991
      ),
      reference_currency text not null check (reference_currency = 'CNY'),
      reference_amount_minor integer not null check (
        typeof(reference_amount_minor) = 'integer'
        and reference_amount_minor between 1 and 9007199254740991
      ),
      accepted_coin_types_json text not null check (
        json_valid(accepted_coin_types_json)
        and json_type(accepted_coin_types_json) = 'array'
        and json_array_length(accepted_coin_types_json) > 0
      ),
      delivery_kind text not null check (
        delivery_kind in ('subscription_plan', 'data_pack')
      ),
      duration_days integer check (
        duration_days is null
        or (
          typeof(duration_days) = 'integer'
          and duration_days between 1 and 9007199254740991
        )
      ),
      monthly_traffic_gb integer check (
        monthly_traffic_gb is null
        or (
          typeof(monthly_traffic_gb) = 'integer'
          and monthly_traffic_gb between 1 and 9007199254740991
        )
      ),
      traffic_gb integer check (
        traffic_gb is null
        or (
          typeof(traffic_gb) = 'integer'
          and traffic_gb between 1 and 9007199254740991
        )
      ),
      never_expires integer not null check (
        typeof(never_expires) = 'integer' and never_expires in (0, 1)
      ),
      discount_basis_points integer check (
        discount_basis_points is null
        or (
          typeof(discount_basis_points) = 'integer'
          and discount_basis_points between 0 and 10000
        )
      ),
      created_at text not null,
      published_at text,
      retired_at text,
      unique (offer_ref, version),
      check (
        (
          category = 'plan'
          and delivery_kind = 'subscription_plan'
          and duration_days is not null
          and monthly_traffic_gb is not null
          and traffic_gb is null
          and never_expires = 0
          and discount_basis_points is not null
        )
        or
        (
          category = 'data_pack'
          and delivery_kind = 'data_pack'
          and duration_days is null
          and monthly_traffic_gb is null
          and traffic_gb is not null
          and never_expires = 1
          and discount_basis_points is null
        )
      ),
      check (
        (status = 'draft' and published_at is null and retired_at is null)
        or
        (status = 'published' and published_at is not null and retired_at is null)
        or
        (status = 'retired' and published_at is not null and retired_at is not null)
      )
    );

create table platform_coin_commerce_quotes (
      quote_ref text primary key,
      account_id text not null references platform_accounts(id),
      offer_version_ref text not null
        references platform_coin_commerce_offer_versions(offer_version_ref),
      wallet_version integer not null check (
        typeof(wallet_version) = 'integer'
        and wallet_version between 0 and 9007199254740991
      ),
      amount_units integer not null check (
        typeof(amount_units) = 'integer'
        and amount_units between 1 and 9007199254740991
      ),
      applied_discount_basis_points integer not null check (
        typeof(applied_discount_basis_points) = 'integer'
        and applied_discount_basis_points between 0 and 10000
      ),
      purchase_availability text not null check (
        purchase_availability in ('available', 'insufficient_balance')
      ),
      shortfall_units integer not null check (
        typeof(shortfall_units) = 'integer'
        and shortfall_units between 0 and 9007199254740991
      ),
      allocation_json text not null check (
        json_valid(allocation_json) and json_type(allocation_json) = 'array'
      ),
      before_balance_json text not null check (
        json_valid(before_balance_json) and json_type(before_balance_json) = 'object'
      ),
      after_balance_json text not null check (
        json_valid(after_balance_json) and json_type(after_balance_json) = 'object'
      ),
      status text not null check (status in ('active', 'consumed', 'expired')),
      created_at text not null,
      expires_at text not null,
      consumed_at text,
      check (
        (
          purchase_availability = 'available'
          and shortfall_units = 0
        )
        or
        (
          purchase_availability = 'insufficient_balance'
          and shortfall_units > 0
          and json_array_length(allocation_json) = 0
          and json(before_balance_json) = json(after_balance_json)
        )
      ),
      check (
        (status = 'consumed' and consumed_at is not null)
        or
        (status in ('active', 'expired') and consumed_at is null)
      )
    );

create table platform_coin_commerce_orders (
      order_ref text primary key,
      account_id text not null references platform_accounts(id),
      quote_ref text not null unique
        references platform_coin_commerce_quotes(quote_ref),
      offer_version_ref text not null
        references platform_coin_commerce_offer_versions(offer_version_ref),
      hold_ref text not null unique references platform_coin_holds(hold_ref),
      amount_units integer not null check (
        typeof(amount_units) = 'integer'
        and amount_units between 1 and 9007199254740991
      ),
      offer_snapshot_json text not null check (
        json_valid(offer_snapshot_json) and json_type(offer_snapshot_json) = 'object'
      ),
      allocation_snapshot_json text not null check (
        json_valid(allocation_snapshot_json)
        and json_type(allocation_snapshot_json) = 'array'
      ),
      payment_status text not null check (
        payment_status in (
          'held',
          'capture_pending',
          'captured',
          'cancelled',
          'capture_failed',
          'reconciliation_required'
        )
      ),
      cancel_until text not null,
      created_at text not null,
      updated_at text not null
    );

create table platform_coin_commerce_operation_receipts (
      operation_ref text primary key,
      account_id text not null references platform_accounts(id),
      actor_scope text not null,
      operation_type text not null check (
        operation_type in (
          'publish_offer',
          'create_quote',
          'confirm_order',
          'cancel_order',
          'claim_capture',
          'capture_order',
          'fulfillment_result'
        )
      ),
      idempotency_key_digest text not null,
      request_digest text not null,
      status text not null check (status in ('started', 'succeeded', 'failed')),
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
        )
        or
        (
          status = 'succeeded'
          and result_ref is not null
          and safe_result_code is null
          and completed_at is not null
        )
        or
        (
          status = 'failed'
          and result_ref is null
          and safe_result_code is not null
          and completed_at is not null
        )
      )
    );

create table platform_coin_commerce_order_events (
      event_ref text primary key,
      order_ref text not null references platform_coin_commerce_orders(order_ref),
      event_type text not null check (
        event_type in (
          'order_held',
          'order_cancelled',
          'capture_claimed',
          'payment_captured',
          'fulfillment_delivered',
          'fulfillment_failed',
          'reconciliation_required'
        )
      ),
      safe_code text,
      actor_type text not null check (
        actor_type in ('portal_user', 'commerce_system')
      ),
      actor_ref text not null,
      occurred_at text not null,
      check (
        (
          event_type in ('fulfillment_failed', 'reconciliation_required')
          and safe_code is not null
        )
        or
        (
          event_type not in ('fulfillment_failed', 'reconciliation_required')
          and safe_code is null
        )
      )
    );

create table platform_coin_commerce_fulfillment_commands (
      command_ref text primary key,
      order_ref text not null unique references platform_coin_commerce_orders(order_ref),
      account_id text not null references platform_accounts(id),
      payload_json text not null check (
        json_valid(payload_json) and json_type(payload_json) = 'object'
      ),
      status text not null check (
        status in ('pending', 'processing', 'delivered', 'failed')
      ),
      attempt_count integer not null check (
        typeof(attempt_count) = 'integer'
        and attempt_count between 0 and 2147483647
      ),
      lease_generation integer not null check (
        typeof(lease_generation) = 'integer'
        and lease_generation between 0 and 2147483647
      ),
      lease_token_hash text,
      lease_until text,
      safe_failure_code text,
      created_at text not null,
      updated_at text not null,
      check (
        (
          status = 'processing'
          and lease_token_hash is not null
          and length(lease_token_hash) > 0
          and lease_until is not null
        )
        or
        (
          status <> 'processing'
          and lease_token_hash is null
          and lease_until is null
        )
      ),
      check (
        (status = 'failed' and safe_failure_code is not null)
        or
        (status <> 'failed' and safe_failure_code is null)
      )
    );

create table platform_coin_commerce_fulfillment_receipts (
      receipt_ref text primary key,
      command_ref text not null
        references platform_coin_commerce_fulfillment_commands(command_ref),
      effect_ref text not null,
      status text not null check (status = 'delivered'),
      safe_code text check (safe_code is null),
      recorded_at text not null,
      unique (command_ref, effect_ref)
    );

create unique index offer_versions_one_published_idx
      on platform_coin_commerce_offer_versions(offer_ref)
      where status = 'published';

create index offer_versions_published_list_idx
      on platform_coin_commerce_offer_versions(category, published_at desc, offer_ref)
      where status = 'published';

create index quotes_account_status_expiry_idx
      on platform_coin_commerce_quotes(account_id, status, expires_at, quote_ref);

create index orders_due_capture_idx
      on platform_coin_commerce_orders(cancel_until, order_ref)
      where payment_status = 'held';

create index orders_capture_pending_idx
      on platform_coin_commerce_orders(updated_at, order_ref)
      where payment_status = 'capture_pending';

create index operation_receipts_replay_idx
      on platform_coin_commerce_operation_receipts(
        actor_scope,
        operation_type,
        idempotency_key_digest
      );

create index order_events_order_page_idx
      on platform_coin_commerce_order_events(order_ref, occurred_at desc, event_ref desc);

create index fulfillment_commands_claim_idx
      on platform_coin_commerce_fulfillment_commands(status, lease_until, updated_at, command_ref);

create index fulfillment_receipts_command_idx
      on platform_coin_commerce_fulfillment_receipts(command_ref, recorded_at, receipt_ref);

create trigger coin_commerce_order_events_immutable_update
    before update on platform_coin_commerce_order_events
    begin
      select raise(abort, 'coin_commerce_order_event_immutable');
    end;

create trigger coin_commerce_order_events_immutable_delete
    before delete on platform_coin_commerce_order_events
    begin
      select raise(abort, 'coin_commerce_order_event_immutable');
    end;

create trigger coin_commerce_fulfillment_receipts_immutable_update
    before update on platform_coin_commerce_fulfillment_receipts
    begin
      select raise(abort, 'coin_commerce_fulfillment_receipt_immutable');
    end;

create trigger coin_commerce_fulfillment_receipts_immutable_delete
    before delete on platform_coin_commerce_fulfillment_receipts
    begin
      select raise(abort, 'coin_commerce_fulfillment_receipt_immutable');
    end;

create trigger coin_commerce_quotes_snapshot_immutable_update
    before update of
      quote_ref,
      account_id,
      offer_version_ref,
      wallet_version,
      amount_units,
      applied_discount_basis_points,
      purchase_availability,
      shortfall_units,
      allocation_json,
      before_balance_json,
      after_balance_json,
      created_at,
      expires_at
    on platform_coin_commerce_quotes
    begin
      select raise(abort, 'coin_commerce_quote_snapshot_immutable');
    end;

create trigger coin_commerce_orders_snapshot_immutable_update
    before update of
      order_ref,
      account_id,
      quote_ref,
      offer_version_ref,
      hold_ref,
      amount_units,
      offer_snapshot_json,
      allocation_snapshot_json,
      cancel_until,
      created_at
    on platform_coin_commerce_orders
    begin
      select raise(abort, 'coin_commerce_order_snapshot_immutable');
    end;

create trigger coin_commerce_offer_versions_content_immutable_update
    before update of
      offer_version_ref,
      offer_ref,
      version,
      category,
      title_zh,
      title_en,
      summary_zh,
      summary_en,
      important_notices_zh_json,
      important_notices_en_json,
      base_coin_units,
      reference_currency,
      reference_amount_minor,
      accepted_coin_types_json,
      delivery_kind,
      duration_days,
      monthly_traffic_gb,
      traffic_gb,
      never_expires,
      discount_basis_points,
      created_at,
      published_at
    on platform_coin_commerce_offer_versions
    when old.status in ('published', 'retired')
    begin
      select raise(abort, 'coin_commerce_offer_content_immutable');
    end;

create trigger coin_commerce_offer_versions_status_transition
    before update of status on platform_coin_commerce_offer_versions
    when
      new.status <> old.status
      and not (
        (old.status = 'draft' and new.status = 'published')
        or (old.status = 'published' and new.status = 'retired')
      )
    begin
      select raise(abort, 'coin_commerce_offer_status_transition');
    end;

create trigger coin_commerce_quotes_status_transition
    before update of status on platform_coin_commerce_quotes
    when
      new.status <> old.status
      and not (
        old.status = 'active' and new.status in ('consumed', 'expired')
      )
    begin
      select raise(abort, 'coin_commerce_quote_status_transition');
    end;

create trigger coin_commerce_orders_payment_status_transition
    before update of payment_status on platform_coin_commerce_orders
    when
      new.payment_status <> old.payment_status
      and not (
        (
          old.payment_status = 'held'
          and new.payment_status in ('cancelled', 'capture_pending')
        )
        or
        (
          old.payment_status = 'capture_pending'
          and new.payment_status in (
            'captured',
            'capture_failed',
            'reconciliation_required'
          )
        )
        or
        (
          old.payment_status = 'capture_failed'
          and new.payment_status = 'capture_pending'
        )
        or
        (
          old.payment_status in ('captured', 'cancelled')
          and new.payment_status = 'reconciliation_required'
        )
      )
    begin
      select raise(abort, 'coin_commerce_order_payment_status_transition');
    end;

create trigger coin_commerce_operation_receipts_status_transition
    before update of status on platform_coin_commerce_operation_receipts
    when
      new.status <> old.status
      and not (
        old.status = 'started' and new.status in ('succeeded', 'failed')
      )
    begin
      select raise(abort, 'coin_commerce_operation_receipt_status_transition');
    end;

create trigger coin_commerce_fulfillment_commands_status_transition
    before update of status on platform_coin_commerce_fulfillment_commands
    when
      new.status <> old.status
      and not (
        (old.status = 'pending' and new.status in ('processing', 'failed'))
        or
        (
          old.status = 'processing'
          and new.status in ('pending', 'delivered', 'failed')
        )
      )
    begin
      select raise(abort, 'coin_commerce_fulfillment_command_status_transition');
    end;

create trigger coin_commerce_offer_versions_terminal_immutable_update
    before update of status, published_at, retired_at
    on platform_coin_commerce_offer_versions
    when
      old.status = 'retired'
      or (
        old.status = 'published'
        and not (
          new.status = 'retired'
          and new.published_at is old.published_at
          and old.retired_at is null
          and new.retired_at is not null
        )
      )
    begin
      select raise(abort, 'coin_commerce_offer_terminal_immutable');
    end;

create trigger coin_commerce_quotes_terminal_immutable_update
    before update of status, consumed_at
    on platform_coin_commerce_quotes
    when old.status in ('consumed', 'expired')
    begin
      select raise(abort, 'coin_commerce_quote_terminal_immutable');
    end;

create trigger coin_commerce_operation_receipts_identity_immutable_update
    before update of
      operation_ref,
      account_id,
      actor_scope,
      operation_type,
      idempotency_key_digest,
      request_digest,
      created_at
    on platform_coin_commerce_operation_receipts
    begin
      select raise(abort, 'coin_commerce_operation_receipt_identity_immutable');
    end;

create trigger coin_commerce_operation_receipts_terminal_immutable_update
    before update of status, result_ref, safe_result_code, completed_at
    on platform_coin_commerce_operation_receipts
    when old.status in ('succeeded', 'failed')
    begin
      select raise(abort, 'coin_commerce_operation_receipt_terminal_immutable');
    end;

CREATE TABLE platform_entitlements (
      id text primary key,
      account_id text not null references platform_accounts(id) on delete cascade,
      plan text not null,
      status text not null check (status in ('active', 'expired', 'revoked', 'suspended')),
      valid_from text not null,
      valid_until text not null,
      max_artifacts integer not null default 1,
      max_devices integer not null default 1,
      traffic_limit_bytes integer not null default 0,
      created_at text not null,
      updated_at text not null
    );

CREATE TABLE platform_issuance_requests (
      id text primary key,
      account_id text not null references platform_accounts(id) on delete cascade,
      entitlement_id text not null references platform_entitlements(id) on delete cascade,
      approval_ref text not null,
      status text not null check (status in ('planned', 'issued', 'failed', 'revoked', 'cancelled')),
      quantity integer not null check (quantity > 0),
      node_id text not null,
      purpose text not null,
      requested_by_ref text not null,
      created_at text not null,
      updated_at text not null,
      metadata_json text not null default '{}'
    );

CREATE TABLE platform_portal_access_requests (
      id text primary key,
      portal_user_ref text not null,
      plan text not null check (plan in ('trial', 'monthly', 'yearly')),
      client_target text not null check (client_target in ('clash', 'karing')),
      duration_days integer not null check (duration_days > 0),
      quantity integer not null check (quantity > 0),
      status text not null check (status in (
        'pending_admin_review',
        'approved_pending_delivery',
        'delivered',
        'issued',
        'rejected',
        'disabled'
      )),
      next_action text not null,
      note_provided integer not null default 0 check (note_provided in (0, 1)),
      prior_trial_state text not null,
      submitted_at text not null,
      updated_at text not null,
      reviewed_at text,
      reviewed_by_ref text,
      safe_reason_code text,
      expires_at text,
      valid_until text,
      entitlement_ref text,
      access_grant_ref text,
      tenant_id text,
      artifact_id text,
      subscription_url text,
      edge_channel_ref text,
      edge_credential_ref text,
      edge_material_digest text,
      edge_lifecycle_mutation integer not null default 0 check (edge_lifecycle_mutation in (0, 1)),
      event_json text not null default '{}'
    );

CREATE TABLE platform_account_resource_authorities (
      authority_ref text primary key,
      account_id text not null
        references platform_accounts(id) on delete restrict,
      resource_request_id text not null
        references platform_issuance_requests(id) on delete restrict,
      entitlement_id text not null
        references platform_entitlements(id) on delete restrict,
      issued_link_id text not null
        references platform_issued_subscription_links(id) on delete restrict,
      status text not null check (status in ('active', 'revoked')),
      version integer not null check (
        typeof(version) = 'integer' and version >= 1
      ),
      previous_authority_ref text
        references platform_account_resource_authorities(authority_ref)
          on delete restrict,
      created_at text not null check (length(trim(created_at)) > 0),
      updated_at text not null check (length(trim(updated_at)) > 0),
      created_by text not null check (length(trim(created_by)) > 0),
      reason text not null check (length(trim(reason)) > 0),
      revoked_at text,
      revoked_by text,
      revocation_reason text,
      unique (account_id, version),
      check (
        (
          status = 'active'
          and revoked_at is null
          and revoked_by is null
          and revocation_reason is null
        )
        or (
          status = 'revoked'
          and revoked_at is not null
          and length(trim(revoked_at)) > 0
          and revoked_by is not null
          and length(trim(revoked_by)) > 0
          and revocation_reason is not null
          and length(trim(revocation_reason)) > 0
        )
      )
    );

CREATE TABLE platform_commerce_authority_quote_bindings (
      quote_ref text primary key
        references platform_coin_commerce_quotes(quote_ref)
          on delete restrict,
      authority_ref text not null
        references platform_account_resource_authorities(authority_ref)
          on delete restrict,
      account_id text not null
        references platform_accounts(id) on delete restrict,
      authority_version integer not null check (
        typeof(authority_version) = 'integer'
        and authority_version between 1 and 9007199254740991
      ),
      resource_request_id text not null
        references platform_issuance_requests(id) on delete restrict,
      entitlement_id text not null
        references platform_entitlements(id) on delete restrict,
      issued_link_id text not null
        references platform_issued_subscription_links(id) on delete restrict,
      created_at text not null check (length(trim(created_at)) > 0),
      foreign key (account_id, authority_version)
        references platform_account_resource_authorities(account_id, version)
          on delete restrict
    );

CREATE TABLE platform_coin_commerce_plan_switch_quotes (
      quote_ref text primary key
        references platform_coin_commerce_quotes(quote_ref) on delete restrict,
      account_id text not null
        references platform_accounts(id) on delete restrict,
      entitlement_id text not null check (length(trim(entitlement_id)) > 0),
      kind text not null check (kind in (
        'renewal',
        'upgrade_inplace',
        'upgrade_restart',
        'downgrade_scheduled'
      )),
      from_offer_version_ref text not null check (
        length(trim(from_offer_version_ref)) > 0
      ),
      to_offer_version_ref text not null check (
        length(trim(to_offer_version_ref)) > 0
      ),
      snapshot_valid_from text not null check (
        length(trim(snapshot_valid_from)) > 0
      ),
      snapshot_valid_until text not null check (
        length(trim(snapshot_valid_until)) > 0
      ),
      list_price_units integer not null check (
        typeof(list_price_units) = 'integer'
        and list_price_units between 1 and 9007199254740991
      ),
      credit_units integer not null check (
        typeof(credit_units) = 'integer'
        and credit_units between 0 and 9007199254740991
      ),
      pending_credit_units integer not null check (
        typeof(pending_credit_units) = 'integer'
        and pending_credit_units between 0 and 9007199254740991
      ),
      charge_units integer not null check (
        typeof(charge_units) = 'integer'
        and charge_units between 1 and 9007199254740991
      ),
      cancels_switch_ref text,
      effective_at text,
      created_at text not null check (length(trim(created_at)) > 0),
      check (snapshot_valid_from < snapshot_valid_until),
      check (
        (
          kind = 'renewal'
          and from_offer_version_ref = to_offer_version_ref
        )
        or (
          kind <> 'renewal'
          and from_offer_version_ref <> to_offer_version_ref
        )
      ),
      check (
        (
          kind = 'downgrade_scheduled'
          and effective_at is not null
          and length(trim(effective_at)) > 0
        )
        or (
          kind <> 'downgrade_scheduled'
          and effective_at is null
        )
      )
    );

CREATE TABLE platform_issued_subscription_links (
      id text primary key,
      request_id text not null,
      tenant_ref text not null,
      artifact_ref text not null,
      status text not null check (status in ('active', 'revoked', 'rotated', 'disabled')),
      created_at text not null,
      updated_at text not null
    );
