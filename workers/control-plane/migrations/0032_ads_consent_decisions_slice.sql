-- Ads consent decisions slice (2026-12-14 audit P1-2/P2): the
-- account-level Ads measurement consent table enters the migration
-- set so the Worker GET read surface and the new POST write surface
-- (POST /v1/me/ads-consent) share one schema-authoritative table.
-- Shape is byte-identical to the legacy BWH store definition
-- (server/services/platform/ads-consent-store.mjs
-- ensureAdsConsentSchema): one row per account, decision granted or
-- denied, ad_user_data mirrors the decision, ad_personalization is
-- structurally 0, updated_at is epoch milliseconds. No row means
-- unknown, which authorizes nothing (fail-closed unchanged).
-- CREATE TABLE IF NOT EXISTS keeps this safe where the C1 load
-- already carried the table into production D1; applying to
-- production is a separate gated step (bookmark first) and must
-- land before the Worker version mounting the write route takes
-- traffic. Re-running is a no-op.

CREATE TABLE IF NOT EXISTS platform_ads_consent_decisions (
  account_ref TEXT PRIMARY KEY,
  decision TEXT NOT NULL CHECK (decision IN ('granted', 'denied')),
  ad_user_data INTEGER NOT NULL CHECK (ad_user_data IN (0, 1)),
  ad_personalization INTEGER NOT NULL DEFAULT 0 CHECK (ad_personalization = 0),
  updated_at INTEGER NOT NULL
);
