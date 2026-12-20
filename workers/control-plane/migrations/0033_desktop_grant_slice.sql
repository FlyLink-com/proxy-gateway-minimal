-- BE-GRANT-01 desktop connection Grant, isolated slice (M1).
-- Yi approved the 10 decisions 2026-12-19 (all as recommended).
-- These tables back ONLY the isolated desktop Grant surface
-- (src/desktop-grant-routes.mjs), which fails closed unless
-- DESKTOP_GRANT_MODE=isolated is set on the deployment. Applying
-- this migration to production D1 is a separate gated step and
-- does not by itself enable issuance: no signing key, no mode
-- flag, no Grant. Grant text and config projections are never
-- stored; challenge rows keep only the signed claims payload so
-- an idempotent retry can re-sign the identical Grant.

CREATE TABLE IF NOT EXISTS platform_desktop_devices (
  device_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  device_key_id TEXT NOT NULL,
  public_key_x TEXT NOT NULL,
  public_key_y TEXT NOT NULL,
  key_grade TEXT NOT NULL CHECK (key_grade IN ('tpm', 'software')),
  status TEXT NOT NULL CHECK (status IN ('active', 'unregistered')),
  device_epoch INTEGER NOT NULL DEFAULT 1 CHECK (device_epoch >= 1),
  registration_nonce_hash TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  unregistered_at_ms INTEGER,
  UNIQUE (account_id, public_key_x, public_key_y)
);
CREATE INDEX IF NOT EXISTS platform_desktop_devices_account_idx
  ON platform_desktop_devices (account_id, status);

CREATE TABLE IF NOT EXISTS platform_desktop_grant_account_epochs (
  account_id TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL DEFAULT 1 CHECK (epoch >= 1),
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_desktop_grant_global_epoch (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  epoch INTEGER NOT NULL DEFAULT 1 CHECK (epoch >= 1),
  updated_at_ms INTEGER NOT NULL
);
INSERT OR IGNORE INTO platform_desktop_grant_global_epoch
  (singleton, epoch, updated_at_ms) VALUES (1, 1, 0);

-- One row per helper Challenge ever presented. The PRIMARY KEY is
-- the atomic CAS: concurrent applications for the same Challenge
-- race on INSERT, exactly one wins; the loser is classified as
-- idempotent replay (same key + same digest) or replay/conflict.
CREATE TABLE IF NOT EXISTS platform_desktop_grant_challenges (
  challenge_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  challenge_nonce_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('RESERVED', 'CONSUMED')),
  idempotency_key TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  claims_json TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

-- Audit: who / which device / when / result category only.
-- Grant text, config projection and credentials never land here.
CREATE TABLE IF NOT EXISTS platform_desktop_grant_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT,
  device_id TEXT,
  event TEXT NOT NULL,
  result_code TEXT NOT NULL,
  grant_id TEXT,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_desktop_grant_audit_account_idx
  ON platform_desktop_grant_audit (account_id, created_at_ms);
