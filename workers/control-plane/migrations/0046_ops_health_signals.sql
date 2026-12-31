-- Ops health signals (2026-12-31, alert-center acceptance fixes).
-- Two signal tables behind the Admin five lights; neither carries
-- user, token or credential data:
--
--   1. platform_subscription_render_heartbeats: single row
--      (signal_key pinned by CHECK), stamped by the subscription
--      render success path at most once a minute (SQL throttle,
--      fail-open). The subscription light reads it: render
--      <= 6h green, 6-24h yellow, older/absent unknown.
--      First-pull activation stays an auxiliary annotation and
--      no longer greens the light by itself.
--   2. platform_certificate_expiry: one row per domain
--      (domain, not_after, checked_at), written by the external
--      certificate probe -- it observes the public TLS endpoint
--      from outside the Worker, so it upserts through D1 with
--      exactly this shape (stale replays never overwrite fresher
--      checked_at):
--        INSERT INTO platform_certificate_expiry
--          (domain, not_after, checked_at) VALUES (?, ?, ?)
--        ON CONFLICT(domain) DO UPDATE SET
--          not_after = excluded.not_after,
--          checked_at = excluded.checked_at
--        WHERE excluded.checked_at
--          >= platform_certificate_expiry.checked_at;
--      The Worker-side interface is recordCertificateExpiry in
--      src/ops-health-signals.mjs. No public write endpoint:
--      an unauthenticated expiry writer could silence or
--      fabricate certificate alerts. The evaluator alerts at
--      14/7 days (P2) and 3 days/expired (P1); with no rows the
--      certificate block stays unknown with reason
--      no_certificate_expiry_source, never green.
--
-- Deploy order: bookmark -> apply 0046 -> deploy Worker. Code
-- degrades pre-0046 (heartbeat write fail-open, subscription
-- and certificate unknown), so a reversed order breaks neither
-- rendering nor the lights. Rollback: bookmark restore, or drop
-- both tables (they hold no ledger semantics).

CREATE TABLE IF NOT EXISTS platform_subscription_render_heartbeats (
  signal_key TEXT PRIMARY KEY
    CHECK (signal_key = 'subscription_render'),
  last_success_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_certificate_expiry (
  domain TEXT PRIMARY KEY,
  not_after TEXT NOT NULL,
  checked_at TEXT NOT NULL
);
