-- Subscription distribution + metering slice — local synthetic only.
-- This is a DRAFT for the isolated Worker slice. It is NOT target D1
-- DDL and must not be applied remotely. Production subscription
-- runtime and usage metering remain on BWH; nothing here switches
-- write authority or accepts production traffic.
--
-- Column shapes mirror the BWH subscription-control tables
-- (issuance requests, issued links, quota counters, usage
-- samples/rollups/cursors, edge nodes/apply receipts/desired-state
-- notifications/agent leases). Entitlement and issuance references
-- that have no D1 table yet stay opaque text refs (no foreign key
-- to a table that does not exist in D1); the isolated module
-- validates the binding in its guarded batch instead.
-- No subscription URL, credential material or secret is stored:
-- links carry an opaque artifact_ref and desired-state materials
-- (migration 0003) carry digests only.
--
-- usage_samples retention / full-vs-incremental load policy is NOT
-- decided by this draft; the table shape only lets synthetic
-- samples prove the write/rollup/cursor mechanism.

CREATE TABLE platform_issuance_requests (
  id text primary key,
  account_id text not null references platform_accounts(id) on delete cascade,
  entitlement_id text not null,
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

CREATE INDEX platform_issuance_requests_account_idx
  on platform_issuance_requests(account_id);
CREATE INDEX platform_issuance_requests_entitlement_idx
  on platform_issuance_requests(entitlement_id);

CREATE TABLE platform_issued_subscription_links (
  id text primary key,
  request_id text not null references platform_issuance_requests(id) on delete cascade,
  tenant_ref text not null,
  artifact_ref text not null,
  status text not null check (status in ('active', 'revoked', 'rotated', 'disabled')),
  created_at text not null,
  updated_at text not null
);

CREATE INDEX platform_issued_subscription_links_request_idx
  on platform_issued_subscription_links(request_id);

CREATE TABLE platform_quota_counters (
  account_id text not null references platform_accounts(id) on delete cascade,
  entitlement_id text not null,
  metric text not null,
  period text not null,
  amount integer not null default 0,
  updated_at text not null,
  primary key (account_id, entitlement_id, metric, period)
);

CREATE TABLE platform_usage_samples (
  id text primary key,
  source_ref text not null,
  channel_ref text not null,
  edge_credential_ref text not null,
  account_id text not null references platform_accounts(id) on delete cascade,
  entitlement_id text not null,
  request_id text not null,
  observed_at text not null,
  interval_started_at text not null,
  interval_ended_at text not null,
  upload_bytes integer not null default 0 check (upload_bytes >= 0),
  download_bytes integer not null default 0 check (download_bytes >= 0),
  total_bytes integer not null default 0 check (total_bytes >= 0),
  sample_digest text not null unique,
  created_at text not null
);

CREATE INDEX platform_usage_samples_credential_idx
  on platform_usage_samples(edge_credential_ref, observed_at);
CREATE INDEX platform_usage_samples_account_entitlement_idx
  on platform_usage_samples(account_id, entitlement_id, observed_at);

CREATE TABLE platform_usage_rollups (
  edge_credential_ref text primary key,
  account_id text not null references platform_accounts(id) on delete cascade,
  entitlement_id text not null,
  request_id text not null,
  channel_ref text not null,
  upload_bytes integer not null default 0 check (upload_bytes >= 0),
  download_bytes integer not null default 0 check (download_bytes >= 0),
  total_bytes integer not null default 0 check (total_bytes >= 0),
  last_observed_at text not null,
  updated_at text not null
);

CREATE INDEX platform_usage_rollups_account_entitlement_idx
  on platform_usage_rollups(account_id, entitlement_id);

CREATE TABLE platform_usage_counter_cursors (
  source_ref text not null,
  channel_ref text not null,
  edge_credential_ref text not null,
  upload_bytes integer not null default 0 check (upload_bytes >= 0),
  download_bytes integer not null default 0 check (download_bytes >= 0),
  observed_at text not null,
  epoch integer not null default 0 check (epoch >= 0),
  updated_at text not null,
  primary key (source_ref, channel_ref, edge_credential_ref)
);

CREATE TABLE platform_edge_registered_nodes (
  node_ref text primary key,
  provider_ref text not null,
  region_ref text not null,
  role_ref text not null,
  channel_refs_json text not null default '[]',
  image_manifest_ref text not null,
  release_ref text not null,
  lifecycle text not null,
  status text not null check (status in ('active', 'inactive', 'disabled', 'maintenance', 'retired')),
  first_boot_packet_ref text not null,
  registered_at text not null,
  updated_at text not null,
  metadata_json text not null default '{}'
);

CREATE TABLE platform_edge_apply_receipts (
  id text primary key,
  channel_ref text not null,
  desired_state_ref text not null,
  status text not null check (status in ('pending', 'applied', 'failed', 'rolled_back', 'drift_detected')),
  add_count integer not null default 0,
  revoke_count integer not null default 0,
  rotate_count integer not null default 0,
  unchanged_count integer not null default 0,
  config_test_ok integer not null default 0 check (config_test_ok in (0, 1)),
  service_active integer not null default 0 check (service_active in (0, 1)),
  listener_udp443 integer not null default 0 check (listener_udp443 in (0, 1)),
  backup_ref text,
  rollback_ref text,
  applied_at text,
  created_at text not null
);

CREATE INDEX platform_edge_apply_receipts_state_idx
  on platform_edge_apply_receipts(desired_state_ref);

CREATE TABLE platform_edge_desired_state_notifications (
  id text primary key,
  node_ref text not null,
  channel_ref text not null,
  desired_state_ref text not null,
  generation text not null,
  reason text not null,
  status text not null check (status in ('pending', 'acknowledged', 'applied', 'failed')),
  created_at text not null,
  updated_at text not null
);

CREATE INDEX platform_edge_desired_state_notifications_node_idx
  on platform_edge_desired_state_notifications(node_ref, created_at);
CREATE UNIQUE INDEX platform_edge_desired_state_notifications_scope_idx
  on platform_edge_desired_state_notifications(node_ref, channel_ref, desired_state_ref);

CREATE TABLE platform_edge_agent_leases (
  lease_ref text primary key,
  agent_ref text not null,
  node_ref text not null,
  channel_ref text not null,
  desired_state_ref text,
  status text not null check (status in ('active', 'released', 'expired')),
  acquired_at text not null,
  renewed_at text not null,
  expires_at text not null
);

CREATE INDEX platform_edge_agent_leases_node_idx
  on platform_edge_agent_leases(node_ref, renewed_at);
-- One active distribution lease per node+channel. This is the
-- isolated-slice guard against duplicate claim; it does not by
-- itself fix the Agent manifest claim loop (S8).
CREATE UNIQUE INDEX platform_edge_agent_leases_one_active_idx
  on platform_edge_agent_leases(node_ref, channel_ref)
  where status = 'active';
