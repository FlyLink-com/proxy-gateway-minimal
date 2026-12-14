-- Giftcard gift-email rate-limit scopes (2026-12-14).
-- POST /v1/me/giftcard/gift-email rate-limits per account and per
-- code digest in platform_giftcard_rate_limits; the scope CHECK
-- from 0022 must admit the two new scopes. Table rebuild follows
-- the 0022 precedent (rename, recreate, copy, drop, re-index); no
-- other table, trigger or data changes. No recipient address or
-- plaintext code is ever stored: the per-code subject is a digest
-- prefix, the per-account subject is the account id.
-- Applying this file to production D1 is a separate gated step
-- (bookmark first) and must land before the Worker version that
-- mounts the route takes traffic.

ALTER TABLE platform_giftcard_rate_limits
  RENAME TO platform_giftcard_rate_limits_0022;

CREATE TABLE platform_giftcard_rate_limits (
  scope TEXT NOT NULL CHECK (scope IN (
    'giftcard_redeem:account', 'giftcard_redeem:ip', 'giftcard_admin_write',
    'giftcard_preview:ip',
    'giftcard_gift_email:account', 'giftcard_gift_email:code'
  )),
  subject_ref TEXT NOT NULL,
  window_start_ms INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (scope, subject_ref, window_start_ms)
);

INSERT INTO platform_giftcard_rate_limits(
  scope, subject_ref, window_start_ms, count, updated_at_ms)
SELECT scope, subject_ref, window_start_ms, count, updated_at_ms
FROM platform_giftcard_rate_limits_0022;

DROP TABLE platform_giftcard_rate_limits_0022;

CREATE INDEX platform_giftcard_rate_limits_window_idx
  ON platform_giftcard_rate_limits(window_start_ms ASC);
