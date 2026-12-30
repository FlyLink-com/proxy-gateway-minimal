-- Node rate policy (配速) phase A backend (2026-12-30, Yi approved
-- design node-rate-control-design-20261230.md).
--
-- One row = one node x one granularity x one direction.
-- protocol 'all' is the whole-machine cap; vless/hysteria2/tuic are
-- per-channel caps (the three protocols are independent processes
-- on owned nodes, so each channel can be shaped separately).
-- desired_* is what Admin saved; applied_mbps is what the node
-- read back from tc -- a row only counts as applied when the
-- receipt revision matches and the readback matches desired
-- (command exit code 0 never counts, inherited #798 discipline).
--
-- Applying this migration alone enables nothing: Admin writes need
-- node.write + fresh MFA + the admin write gate, PUT additionally
-- requires the node to be in RATE_POLICY_NODE_ALLOWLIST (default
-- empty = all closed), and agent rate scopes are only issued on
-- token enroll/rotate from this code version on.
--
-- Reserved semantics (design section 9, peer research): plan/user
-- speed_limit_mbps (integer Mbps, 0 or NULL = unlimited) is the
-- future per-user token-bucket layer; effective user rate will be
-- min(channel cap, machine cap, user speed_limit_mbps). No column
-- is added here because plan definitions are code-side today and
-- no reader exists yet; the semantics are registered in
-- src/node-rate-policy.mjs (USER_SPEED_LIMIT_SEMANTICS) so the
-- future plan batch lands the column against a fixed contract.
--
-- Rollback: drop this table (no foreign keys into existing data).

CREATE TABLE IF NOT EXISTS platform_node_rate_policy (
  id TEXT PRIMARY KEY,
  node_ref TEXT NOT NULL,
  protocol TEXT NOT NULL DEFAULT 'all'
    CHECK (protocol IN ('all', 'vless', 'hysteria2', 'tuic')),
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  desired_mbps INTEGER CHECK (desired_mbps IS NULL
    OR (desired_mbps >= 1 AND desired_mbps <= 10000)),
  applied_mbps INTEGER CHECK (applied_mbps IS NULL
    OR (applied_mbps >= 0 AND applied_mbps <= 10000)),
  state TEXT NOT NULL DEFAULT 'saved'
    CHECK (state IN
      ('saved', 'applying', 'applied', 'failed', 'unknown')),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  applied_revision INTEGER CHECK (applied_revision IS NULL
    OR applied_revision >= 0),
  last_receipt_at TEXT,
  last_error TEXT,
  watchdog_expires_at TEXT,
  updated_by TEXT,
  updated_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (node_ref, protocol, direction)
);
CREATE INDEX IF NOT EXISTS platform_node_rate_policy_node_idx
  ON platform_node_rate_policy (node_ref, protocol, direction);
CREATE INDEX IF NOT EXISTS platform_node_rate_policy_state_idx
  ON platform_node_rate_policy (state, updated_at);
