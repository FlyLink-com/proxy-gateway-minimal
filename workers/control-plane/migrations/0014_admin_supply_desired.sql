-- Admin BWH supply desired state (singleton id = 1).
-- The Worker records the operator's desired enabled/paused state here;
-- the BWH child node applies it to the host protocols/collector and
-- writes the observed_* columns back. The Worker never starts or stops
-- host processes itself, and reports transitioning/unavailable until a
-- fresh observation lands.
CREATE TABLE IF NOT EXISTS platform_admin_supply_desired (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL,
  actor_ref TEXT NOT NULL,
  observed_state TEXT CHECK (
    observed_state IS NULL
    OR observed_state IN ('enabled', 'paused', 'failed')
  ),
  protocols_running INTEGER CHECK (
    protocols_running IS NULL
    OR (protocols_running >= 0 AND protocols_running <= 3)
  ),
  collector_state TEXT CHECK (
    collector_state IS NULL
    OR collector_state IN ('running', 'paused', 'unknown')
  ),
  native_distribution_enabled INTEGER CHECK (
    native_distribution_enabled IS NULL
    OR native_distribution_enabled IN (0, 1)
  ),
  observed_at TEXT
);
