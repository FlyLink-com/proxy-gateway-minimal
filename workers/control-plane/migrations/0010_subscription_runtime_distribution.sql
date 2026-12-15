-- Subscription runtime + third-party distribution slice (takeover
-- batch 2026-12-09). Column shapes mirror the BWH runtime store
-- (subscriptions.sqlite: tenants/artifacts/temp_links/audit) and the
-- third-party distribution store (sources/tiers/nodes + distribution
-- policy/routes/owned) exactly, so the frozen backfill is a row copy
-- with no column transform. Token/artifact columns carry SHA-256
-- hashes only; third-party protected_url/protected_config carry the
-- existing encrypted blobs verbatim. IF NOT EXISTS keeps the file
-- re-runnable against a D1 that already carries some of these tables.

CREATE TABLE IF NOT EXISTS subscription_tenants (
  id text primary key,
  display_name text not null,
  status text not null check (status in ('active', 'disabled')),
  expires_at text not null,
  note text not null default '',
  node_id text not null,
  credential_mode text not null check (credential_mode in ('shared-node')),
  token_hash text not null,
  token_prefix text not null,
  last_used_at text,
  created_at text not null,
  updated_at text not null
);

CREATE UNIQUE INDEX IF NOT EXISTS subscription_tenants_token_hash_idx
  on subscription_tenants(token_hash);
CREATE INDEX IF NOT EXISTS subscription_tenants_status_idx
  on subscription_tenants(status);
CREATE INDEX IF NOT EXISTS subscription_tenants_expires_at_idx
  on subscription_tenants(expires_at);

CREATE TABLE IF NOT EXISTS subscription_audit_events (
  id text primary key,
  action text not null,
  tenant_id text,
  actor text not null,
  created_at text not null,
  metadata_json text not null default '{}'
);

CREATE TABLE IF NOT EXISTS subscription_temp_links (
  id text primary key,
  tenant_id text not null references subscription_tenants(id) on delete cascade,
  token_hash text not null,
  token_prefix text not null,
  expires_at text not null,
  used_at text,
  created_at text not null
);

CREATE UNIQUE INDEX IF NOT EXISTS subscription_temp_links_token_hash_idx
  on subscription_temp_links(token_hash);
CREATE INDEX IF NOT EXISTS subscription_temp_links_tenant_id_idx
  on subscription_temp_links(tenant_id);
CREATE INDEX IF NOT EXISTS subscription_temp_links_expires_at_idx
  on subscription_temp_links(expires_at);

CREATE TABLE IF NOT EXISTS subscription_artifacts (
  id text primary key,
  tenant_id text not null references subscription_tenants(id) on delete cascade,
  artifact_hash text not null,
  artifact_prefix text not null,
  status text not null check (status in ('active', 'suspicious', 'revoked', 'rotated')),
  first_seen_at text,
  last_seen_at text,
  rotated_at text,
  revoked_at text,
  bound_ip_prefix_hash text,
  bound_user_agent_hash text,
  recent_ip_hashes_json text not null default '[]',
  recent_user_agent_hashes_json text not null default '[]',
  refresh_count integer not null default 0,
  created_at text not null,
  updated_at text not null
);

CREATE UNIQUE INDEX IF NOT EXISTS subscription_artifacts_hash_idx
  on subscription_artifacts(artifact_hash);
CREATE INDEX IF NOT EXISTS subscription_artifacts_tenant_id_idx
  on subscription_artifacts(tenant_id);
CREATE INDEX IF NOT EXISTS subscription_artifacts_status_idx
  on subscription_artifacts(status);

CREATE TABLE IF NOT EXISTS platform_third_party_sources (
  id text primary key,
  name text not null,
  protected_url text not null,
  region_override text,
  enabled integer not null default 1 check (enabled in (0, 1)),
  status text not null default 'pending' check (status in ('pending', 'ready', 'error')),
  last_refresh_at text,
  last_error_code text,
  created_at text not null,
  updated_at text not null
);

CREATE INDEX IF NOT EXISTS platform_third_party_sources_enabled_idx
  on platform_third_party_sources(enabled, id);

CREATE TABLE IF NOT EXISTS platform_third_party_source_tiers (
  source_id text not null references platform_third_party_sources(id),
  plan_id text not null check (plan_id in ('monthly_basic', 'monthly_plus', 'yearly')),
  primary key (source_id, plan_id)
);

CREATE INDEX IF NOT EXISTS platform_third_party_source_tiers_plan_idx
  on platform_third_party_source_tiers(plan_id, source_id);

CREATE TABLE IF NOT EXISTS platform_third_party_nodes (
  id text primary key,
  source_id text not null references platform_third_party_sources(id),
  fingerprint text not null,
  display_name text not null,
  country_code text not null,
  region text not null,
  protocol text not null check (protocol in ('ss', 'vless', 'hysteria2', 'tuic')),
  protected_config text not null,
  last_seen_at text not null,
  active integer not null default 1 check (active in (0, 1)),
  unique (source_id, fingerprint)
);

CREATE INDEX IF NOT EXISTS platform_third_party_nodes_source_active_idx
  on platform_third_party_nodes(source_id, active, id);
CREATE INDEX IF NOT EXISTS platform_third_party_nodes_country_idx
  on platform_third_party_nodes(country_code, active);

CREATE TABLE IF NOT EXISTS platform_subscription_distribution_policy (
  id integer primary key check (id = 1),
  owned_enabled integer not null check (owned_enabled in (0, 1)),
  updated_at text not null
);

CREATE TABLE IF NOT EXISTS platform_subscription_distribution_routes (
  plan_id text primary key check (plan_id in ('monthly_basic', 'monthly_plus', 'yearly')),
  mode text not null check (mode in ('owned', 'third-party')),
  node_ids_json text not null,
  updated_at text not null
);

CREATE TABLE IF NOT EXISTS platform_subscription_distribution_owned (
  node_id text primary key,
  enabled integer not null check (enabled in (0, 1)),
  custom_name text,
  custom_country_code text,
  updated_at text not null
);
