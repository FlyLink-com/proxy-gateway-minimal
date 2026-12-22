-- Desktop web-login callback (2026-12-22 contract): the portal
-- (already signed in with Cognito) confirms a desktop sign-in and
-- the Worker mints its OWN revocable desktop session. No Cognito
-- refresh token is shared or stored, and no provider token lands
-- in D1 (PortalAuthState principle). Only SHA-256 hashes of the
-- one-time code, the state, the access token and the refresh
-- token are stored; plaintext exists once in the response that
-- mints it and is never logged.
--
-- HARD GATE: every handler fails closed unless
-- DESKTOP_WEB_LOGIN_ENABLED=true on the Worker (and the same-named
-- flag on the BWH write proxy). Applying this migration alone
-- enables nothing: flag off = 503 on all four endpoints and
-- fldt_ bearers are rejected by authenticatePortalAccount.
-- Applying it to production D1, deploying the Worker and turning
-- the flag on are three separate gated steps.

-- One row per confirmed desktop sign-in attempt. code_hash is the
-- PRIMARY KEY: lookup and the single-use consume CAS key on it.
-- The code is bound to the PKCE challenge, the state hash, the
-- loopback redirect port, the account, the identity binding and
-- the Cognito subject that confirmed it, so a leaked code alone
-- cannot be redeemed (verifier + state required) and a code
-- minted for one account/binding can never mint a session for
-- another. attempts caps online guessing at 5 failed redeems.
CREATE TABLE IF NOT EXISTS platform_desktop_login_codes (
  code_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  subject_ref TEXT NOT NULL,
  email TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  state_hash TEXT NOT NULL,
  redirect_port INTEGER NOT NULL
    CHECK (redirect_port >= 1024 AND redirect_port <= 65535),
  idempotency_key_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  expires_at_ms INTEGER NOT NULL,
  consumed_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  UNIQUE (account_id, idempotency_key_hash)
);
CREATE INDEX IF NOT EXISTS platform_desktop_login_codes_account_idx
  ON platform_desktop_login_codes (account_id, created_at_ms);

-- One row per desktop web-login session. access_hash /
-- refresh_hash are the current pair (15 min / absolute 30 d from
-- creation; rotation never extends refresh_expires_at_ms).
-- prev_refresh_hash keeps the immediately rotated-out refresh
-- hash so presenting it again is detected as reuse and revokes
-- the whole session. Revocation is revoked_at_ms; rows are kept
-- so reuse/revoke stay distinguishable from never-issued.
CREATE TABLE IF NOT EXISTS platform_desktop_sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  subject_ref TEXT NOT NULL,
  email TEXT NOT NULL,
  access_hash TEXT NOT NULL UNIQUE,
  access_expires_at_ms INTEGER NOT NULL,
  refresh_hash TEXT NOT NULL UNIQUE,
  prev_refresh_hash TEXT,
  refresh_expires_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS platform_desktop_sessions_account_idx
  ON platform_desktop_sessions (account_id, created_at_ms);
CREATE INDEX IF NOT EXISTS platform_desktop_sessions_prev_refresh_idx
  ON platform_desktop_sessions (prev_refresh_hash);
