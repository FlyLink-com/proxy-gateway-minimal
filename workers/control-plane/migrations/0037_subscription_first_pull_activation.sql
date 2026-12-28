-- Admin subscription links: optional first-pull activation
-- (Yi 2026-12-28). A link minted with activateOnFirstPull stores one
-- row here in state 'pending' with its chosen duration; validity
-- starts at the first successful subscription pull, not at mint
-- time. Pending links that are never pulled within 90 days of
-- generation are voided (state 'voided', validity window cut to the
-- deadline, same expired口径 as a naturally expired link).
--
-- Migration number: 0035 is occupied by the in-flight notification
-- PR #1187 and 0036 by node-traffic metering, so this slice takes
-- 0037. Applying this migration alone enables nothing: only links
-- minted with the explicit opt-in get a row, existing links are
-- never backfilled, and the runtime hook is a no-op without a
-- pending row. Rollback of the code leaves the table harmless.
--
-- duration_days NULL means long-term (长期): the entitlement/tenant
-- valid_until carries the existing technical far-future sentinel
-- 9999-12-31T23:59:59.999Z (DATA_PACK_TECHNICAL_VALID_UNTIL), the
-- same representation data packs already use for no commercial
-- expiry. No subscription URL, credential material or secret is
-- stored here; ids are the existing opaque refs.

CREATE TABLE IF NOT EXISTS platform_subscription_activations (
  link_id text primary key,
  tenant_id text not null unique,
  entitlement_id text not null unique,
  request_id text not null unique,
  state text not null check (state in ('pending', 'activated', 'voided')),
  duration_days integer check (
    duration_days is null
    or (typeof(duration_days) = 'integer' and duration_days between 1 and 3650)
  ),
  generated_at text not null,
  activation_deadline_at text not null,
  activated_at text,
  voided_at text,
  created_at text not null,
  updated_at text not null,
  check (
    (state = 'pending' and activated_at is null and voided_at is null)
    or (state = 'activated' and activated_at is not null and voided_at is null)
    or (state = 'voided' and voided_at is not null and activated_at is null)
  )
);

CREATE INDEX IF NOT EXISTS platform_subscription_activations_state_deadline_idx
  on platform_subscription_activations(state, activation_deadline_at);

-- Per-link node supply selection (Yi 2026-12-28): which owned /
-- third-party nodes a link's subscription renders. No row = all
-- owned + all third-party (stock links, never backfilled). Mode
-- 'all' renders the whole category (including nodes added later),
-- 'none' renders none of it, 'list' renders only ids_json entries
-- (owned: channel refs; third-party: platform_third_party_nodes
-- ids). At least one category must admit a node; enforced by the
-- Admin write path. Credential material is still minted for every
-- owned channel so widening the selection later needs no re-mint.

CREATE TABLE IF NOT EXISTS platform_subscription_supply (
  link_id text primary key,
  tenant_id text not null unique,
  own_mode text not null check (own_mode in ('all', 'none', 'list')),
  own_ids_json text not null default '[]',
  third_party_mode text not null
    check (third_party_mode in ('all', 'none', 'list')),
  third_party_ids_json text not null default '[]',
  created_at text not null,
  updated_at text not null,
  check (own_mode <> 'none' or third_party_mode <> 'none')
);
