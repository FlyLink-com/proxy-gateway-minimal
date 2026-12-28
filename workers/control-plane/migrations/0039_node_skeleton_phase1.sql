-- Child-node generic skeleton, phase 1 (2026-12-28, Yi approved).
--
-- Turns the manual JP onboarding steps (hand-written registry SQL,
-- INTERNAL_NODE_TOKENS_JSON secret, one-shot backfill script, whole-
-- package SUBSCRIPTION_PROXY_CONFIG_JSON secret flip, human receipt
-- ordering) into Worker + Admin machinery:
--   * node registration / enable / disable / retire with audit,
--   * one-time install tokens (hash only, expiry, single use),
--   * per-node API tokens (hash only, scopes, rotation overlap,
--     revocation) replacing the shared-secret token map over time,
--   * per-node protector keys (wrapped by the Worker master key) so a
--     node host only ever holds its own decryption key,
--   * stock-carrier material backfill jobs with x/y progress,
--   * D1-held owned-node server configs so subscription rendering
--     reads the node list from D1 instead of a whole-package secret,
--   * readiness receipts gating rendering (listener / sync /
--     metering heartbeat), degraded auto-removal after 15 minutes,
--   * version display data (phase 1: display only; upgrade dispatch,
--     canary and auto-rollback are phase 2 and have no tables here).
--
-- Migration number: 0035 is held by the in-flight notification PR
-- #1187, which renumbers to 0038 (notification line takes 0038
-- first); 0036 node-traffic metering and 0037 first-pull activation
-- are taken, so this slice takes 0039. If 0039 is taken by the time
-- this merges, this file renumbers to the next free number and the
-- PR description records the coordination. Applying this migration
-- alone enables nothing: Admin node writes additionally require the
-- ADMIN_WRITE_PRODUCTION_ENABLED gate plus fresh MFA and the
-- node.write capability, node-facing writes require
-- NODE_SKELETON_WRITE_PRODUCTION_ENABLED=true (default off), and
-- D1-driven rendering requires NODE_RENDER_FROM_D1_ENABLED=true
-- (default off; the secret package keeps rendering byte-identically
-- until Yi flips it after the equivalence check).
--
-- Existing registry rows (JP node-vultr-jp-01, BWH rows incl. the
-- vless alias row kept until 2027-03-17 for old gift cards) are NOT
-- touched or seeded here: a node enters the skeleton only through
-- the explicit Admin adopt action, which never changes its registry
-- status, channels or autoIssuance flag. No secret value is stored:
-- tokens are SHA-256 hashes, server configs and protector keys are
-- protector-encrypted blobs (same v2 aes-256-gcm protector as
-- third-party nodes / credential materials).

-- Skeleton lifecycle per node. state:
--   pending   registered, install token not yet redeemed
--   syncing   enrolled; backfill and/or receipts incomplete
--   ready     receipts complete; eligible for rendering
--   degraded  was ready, heartbeat stale > 15 min; auto-removed
--             from rendering, alert hook fired (ops outbox)
--   disabled  Admin stopped distribution (rendering + new issuance
--             off; existing connections untouched)
--   retired   terminal; tokens revoked, never renders again
-- registry_status mirrors the platform_edge_registered_nodes.status
-- the skeleton maintains (active while pending/syncing/ready/
-- degraded so issuance mints material early, disabled/retired
-- matching the skeleton state). alias_until protects rows that must
-- survive distribution stops (BWH vless alias until 2027-03-17,
-- old gift cards claimable until then): BOTH retire and disable
-- are refused while alias_until is in the future, because disable
-- removes the channel from rendering unconditionally.
CREATE TABLE IF NOT EXISTS platform_node_skeleton (
  node_ref TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN
    ('pending', 'syncing', 'ready', 'degraded', 'disabled', 'retired')),
  display_name TEXT NOT NULL,
  provider_ref TEXT NOT NULL,
  region_ref TEXT NOT NULL,
  country_code TEXT NOT NULL DEFAULT '',
  monthly_quota_bytes INTEGER NOT NULL DEFAULT 0
    CHECK (monthly_quota_bytes >= 0),
  render_priority INTEGER NOT NULL DEFAULT 100,
  auto_issuance INTEGER NOT NULL DEFAULT 0 CHECK (auto_issuance IN (0, 1)),
  alias_until TEXT,
  adopted INTEGER NOT NULL DEFAULT 0 CHECK (adopted IN (0, 1)),
  -- 0 until the node first reaches ready: before that, a legacy
  -- secret-package entry for its channels (adopted JP/BWH) keeps
  -- rendering so adoption can never interrupt a live node; from the
  -- first ready on, D1 state is authoritative and degraded/disabled
  -- removes the channels even if a stale secret entry remains.
  render_authoritative INTEGER NOT NULL DEFAULT 0
    CHECK (render_authoritative IN (0, 1)),
  enrolled_at TEXT,
  heartbeat_at TEXT,
  listener_receipt_at TEXT,
  sync_receipt_at TEXT,
  metering_receipt_at TEXT,
  degraded_since TEXT,
  agent_version TEXT,
  protocol_version TEXT,
  sync_version TEXT,
  metering_version TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Owned-node channels with their subscription server config. One row
-- per channel_ref across ALL nodes (primary key): a channel can
-- never be claimed by two nodes. protected_server_config is the
-- exact server object the secret package used to carry (name =
-- channel_ref, host/port/sni/reality opts/display name/priority/
-- bundle), protector-encrypted; per-user material is still applied
-- at render time from subscription_credential_materials, so no
-- per-user secret lives here.
CREATE TABLE IF NOT EXISTS platform_node_channels (
  channel_ref TEXT PRIMARY KEY,
  node_ref TEXT NOT NULL,
  protocol TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  protected_server_config TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_node_channels_node_idx
  ON platform_node_channels (node_ref, priority, channel_ref);

-- One-time install tokens: shown once at registration (or re-issue),
-- only the SHA-256 hash is stored, short expiry, single redemption
-- (consumed_at set atomically on enroll; a second redeem fails).
CREATE TABLE IF NOT EXISTS platform_node_install_tokens (
  id TEXT PRIMARY KEY,
  node_ref TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_node_install_tokens_node_idx
  ON platform_node_install_tokens (node_ref, created_at);

-- Per-node API tokens. scopes_json is a subset of
-- ["metering.write","materials.read","receipts.write",
--  "backfill.run","config.read"].
-- Rotation issues a new active token and stamps the previous one
-- with expires_at = now + grace (dual-key overlap); revocation is
-- immediate (revoked_at). A token authenticates only its own node:
-- metering/materials/receipts for any other node or channel fail
-- closed in the route layer.
CREATE TABLE IF NOT EXISTS platform_node_api_tokens (
  id TEXT PRIMARY KEY,
  node_ref TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS platform_node_api_tokens_node_idx
  ON platform_node_api_tokens (node_ref, created_at);

-- Per-node protector keys, wrapped (protector-encrypted) with the
-- Worker master key. The plaintext key is returned exactly once, at
-- enroll / rotation, to the node itself; the Worker unwraps it only
-- to re-encrypt that node's material in transit during sync, so the
-- node host never needs the global protector key. Rotating moves
-- the previous key to status='overlap' with expires_at = rotation
-- + 24h: sync declaring the old key id keeps working through the
-- window (agent env swap needs no perfect timing), after which the
-- old id fails closed. Retired rows are kept for audit.
CREATE TABLE IF NOT EXISTS platform_node_protector_keys (
  id TEXT PRIMARY KEY,
  node_ref TEXT NOT NULL,
  wrapped_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'overlap', 'retired')),
  created_at TEXT NOT NULL,
  expires_at TEXT,
  retired_at TEXT
);
CREATE INDEX IF NOT EXISTS platform_node_protector_keys_node_idx
  ON platform_node_protector_keys (node_ref, status, created_at);

-- Stock-carrier backfill jobs: after registration every valid
-- carrier (delivered/issued request, active entitlement not yet
-- expired, active tenant -- the same carrier definition as
-- ops/jp-node/backfill-jp-materials.mjs) gets material for the new
-- node's channels. Chunked + cursor-based + idempotent (deterministic
-- credential refs, insert-or-ignore, orphan-digest convergence), so
-- progress done/total is queryable and re-runs never double-mint.
CREATE TABLE IF NOT EXISTS platform_node_backfill_jobs (
  id TEXT PRIMARY KEY,
  node_ref TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'running', 'done', 'failed')),
  total INTEGER NOT NULL DEFAULT 0 CHECK (total >= 0),
  done INTEGER NOT NULL DEFAULT 0 CHECK (done >= 0),
  failed INTEGER NOT NULL DEFAULT 0 CHECK (failed >= 0),
  cursor_request_id TEXT,
  -- Chunk claim: one runner at a time (agent timer vs Admin). The
  -- claim is a CAS on (cursor, claim) with a lease; a crashed
  -- runner's claim expires and the chunk re-runs idempotently.
  run_claim_id TEXT,
  claim_expires_at TEXT,
  error_code TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS platform_node_backfill_jobs_node_idx
  ON platform_node_backfill_jobs (node_ref, created_at);

-- Readiness / heartbeat receipts reported by the node agent.
-- kind: listener (protocol ports listening), sync (credential sync
-- applied), metering (collector heartbeat), version (component
-- versions), heartbeat (liveness only). Rendering requires fresh
-- listener + sync + metering receipts; the skeleton row caches the
-- latest ok timestamp per kind, this table is the timeline Admin
-- shows. detail_json carries counts/versions only, never secrets.
CREATE TABLE IF NOT EXISTS platform_node_receipts (
  id TEXT PRIMARY KEY,
  node_ref TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN
    ('listener', 'sync', 'metering', 'version', 'heartbeat')),
  ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
  detail_json TEXT NOT NULL DEFAULT '{}',
  reported_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_node_receipts_node_idx
  ON platform_node_receipts (node_ref, kind, reported_at);

-- Admin / system audit trail for every skeleton mutation
-- (register, adopt, install-token issue, enroll, token rotate/
-- revoke, protector rotate, enable, disable, retire, backfill
-- create/run, degraded auto-removal, recovery). detail_json carries
-- refs and counts only -- never token or key material.
CREATE TABLE IF NOT EXISTS platform_node_audit_log (
  id TEXT PRIMARY KEY,
  node_ref TEXT NOT NULL,
  actor_ref TEXT NOT NULL,
  action TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_node_audit_log_node_idx
  ON platform_node_audit_log (node_ref, created_at);

-- Latest-known component versions for the Admin "behind" marker
-- (phase 1 display only). component: agent | protocol | sync |
-- metering. Set by Admin; absence means "no target known" and no
-- node is marked behind.
CREATE TABLE IF NOT EXISTS platform_node_version_targets (
  component TEXT PRIMARY KEY CHECK (component IN
    ('agent', 'protocol', 'sync', 'metering')),
  latest_version TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Degraded-node alerts join the ops outbox (0036): widen the kind
-- check to admit 'node_degraded'. Table rebuild preserves every row
-- and both indexes; alert_key for the new kind is
-- node_degraded:<node_ref> (one firing row, resolved on recovery).
CREATE TABLE platform_ops_alerts_0039 (
  id TEXT PRIMARY KEY,
  alert_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN
    ('collector_stall', 'node_quota', 'node_degraded')),
  node_ref TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'firing'
    CHECK (state IN ('firing', 'resolved')),
  first_fired_at TEXT NOT NULL,
  last_notified_at TEXT,
  last_attempt_at TEXT,
  notify_count INTEGER NOT NULL DEFAULT 0 CHECK (notify_count >= 0),
  resolved_at TEXT,
  delivery_state TEXT NOT NULL DEFAULT 'disabled'
    CHECK (delivery_state IN
      ('disabled', 'pending', 'sent', 'failed', 'not_configured')),
  payload_json TEXT NOT NULL DEFAULT '{}'
);
INSERT INTO platform_ops_alerts_0039
  SELECT id, alert_key, kind, node_ref, state, first_fired_at,
         last_notified_at, last_attempt_at, notify_count, resolved_at,
         delivery_state, payload_json
    FROM platform_ops_alerts;
DROP TABLE platform_ops_alerts;
ALTER TABLE platform_ops_alerts_0039 RENAME TO platform_ops_alerts;
CREATE UNIQUE INDEX platform_ops_alerts_firing_key_uidx
  ON platform_ops_alerts (alert_key) WHERE state = 'firing';
CREATE INDEX platform_ops_alerts_node_state_idx
  ON platform_ops_alerts (node_ref, state, first_fired_at);
