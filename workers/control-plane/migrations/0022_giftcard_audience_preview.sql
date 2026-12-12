-- Admin giftcard audience completion + preview rate-limit scope
-- (2026-12-12). 0021 is already merged and is NOT edited: this
-- migration supersedes exactly two of its constraints.
--   1. platform_giftcards: drop CHECK (kind = 'coins' OR
--      audience = 'registered') so subscription batches carry the
--      same audience domain as coins batches
--      ('registered' = account created_at < claim_start_at,
--      'unregistered' = created_at >= claim_start_at,
--      'all' = either; enforced in the repository claim CAS for
--      both kinds). Every other 0021 column, CHECK, index and
--      trigger is recreated verbatim.
--   2. platform_giftcard_rate_limits: add the
--      'giftcard_preview:ip' scope for the unauthenticated
--      face-value preview endpoint.
-- SQLite cannot alter a CHECK in place, so the tables are rebuilt
-- and rows copied verbatim (0008 precedent). The three child
-- tables (codes/redemptions/events) are rebuilt alongside the
-- parent with FKs pointing at the _v2 tables, then the old tables
-- drop child-first and the _v2 tables rename into place (modern
-- RENAME rewrites the child FK references to the final names).
-- Simpler parent-only rebuilds were verified NOT to work in D1
-- with live child rows: DROP TABLE on a referenced parent fails
-- at commit even with PRAGMA defer_foreign_keys, and
-- PRAGMA legacy_alter_table is not honoured (child FKs follow
-- the renamed parent and dangle). FK enforcement therefore stays
-- on throughout and no table is ever dropped while referenced.
-- migrations/ only, deliberately NOT in
-- migrations-staging-explicit-only/, same as 0021. Applying this
-- file anywhere remote still needs its own gate; the giftcard
-- write gate stays closed and no real card is created by it.
-- Re-running the whole file rebuilds again and preserves rows.
-- Trigger bodies keep their semicolons off line ends so the test
-- harness statement splitter (helpers.mjs) stays exact.

CREATE TABLE platform_giftcards_v2 (
  giftcard_ref TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('subscription', 'coins')),
  audience TEXT NOT NULL CHECK (audience IN ('registered', 'unregistered', 'all')),
  title TEXT NOT NULL CHECK (length(title) > 0),
  note TEXT NOT NULL DEFAULT '',
  node_id TEXT,
  spec_json TEXT NOT NULL CHECK (json_valid(spec_json)),
  total_codes INTEGER NOT NULL
    CHECK (typeof(total_codes) = 'integer' AND total_codes BETWEEN 1 AND 1000),
  max_claims_per_account INTEGER NOT NULL DEFAULT 1
    CHECK (typeof(max_claims_per_account) = 'integer' AND max_claims_per_account = 1),
  claim_start_at TEXT NOT NULL,
  claim_end_at TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('draft', 'active', 'expired', 'exhausted', 'revoked')),
  created_by_ref TEXT NOT NULL CHECK (length(created_by_ref) > 0),
  created_at TEXT NOT NULL,
  published_by_ref TEXT,
  published_at TEXT,
  revoked_by_ref TEXT,
  revoked_at TEXT,
  revoke_reason TEXT,
  updated_at TEXT NOT NULL,
  CHECK (claim_end_at > claim_start_at),
  CHECK (julianday(claim_start_at) IS NOT NULL
    AND julianday(claim_end_at) IS NOT NULL
    AND julianday(claim_end_at) - julianday(claim_start_at) <= 90),
  CHECK (
    (kind = 'subscription' AND node_id IS NOT NULL AND length(node_id) > 0)
    OR (kind = 'coins' AND node_id IS NULL)
  ),
  CHECK (
    (
      kind = 'coins'
      AND json_extract(spec_json, '$.coinType') = 'bonus_coins'
      AND typeof(json_extract(spec_json, '$.amountUnits')) = 'integer'
      AND json_extract(spec_json, '$.amountUnits') > 0
      AND typeof(json_extract(spec_json, '$.expiryDays')) = 'integer'
      AND json_extract(spec_json, '$.expiryDays') = 7
      AND json_extract(spec_json, '$.amountUnits') * total_codes <= 10000
    ) IS 1
    OR (
      kind = 'subscription'
      AND json_extract(spec_json, '$.activation') = 'queued'
      AND (
        (
          json_extract(spec_json, '$.plan') = 'offerv_plan_30d_50gb_monthly_v1'
          AND typeof(json_extract(spec_json, '$.monthlyTrafficGb')) = 'integer'
          AND json_extract(spec_json, '$.monthlyTrafficGb') = 50
          AND typeof(json_extract(spec_json, '$.durationDays')) = 'integer'
          AND json_extract(spec_json, '$.durationDays') = 30
        )
        OR (
          json_extract(spec_json, '$.plan') = 'offerv_plan_30d_100gb_monthly_v1'
          AND typeof(json_extract(spec_json, '$.monthlyTrafficGb')) = 'integer'
          AND json_extract(spec_json, '$.monthlyTrafficGb') = 100
          AND typeof(json_extract(spec_json, '$.durationDays')) = 'integer'
          AND json_extract(spec_json, '$.durationDays') = 30
        )
        OR (
          json_extract(spec_json, '$.plan') = 'offerv_plan_365d_200gb_monthly_v1'
          AND typeof(json_extract(spec_json, '$.monthlyTrafficGb')) = 'integer'
          AND json_extract(spec_json, '$.monthlyTrafficGb') = 200
          AND typeof(json_extract(spec_json, '$.durationDays')) = 'integer'
          AND json_extract(spec_json, '$.durationDays') = 365
        )
      )
      AND json_extract(spec_json, '$.monthlyTrafficGb') * total_codes <= 5000
    ) IS 1
  ),
  CHECK (
    (
      status = 'draft'
      AND published_by_ref IS NULL AND published_at IS NULL
      AND revoked_by_ref IS NULL AND revoked_at IS NULL AND revoke_reason IS NULL
    )
    OR (
      status IN ('active', 'expired', 'exhausted')
      AND published_by_ref IS NOT NULL AND published_at IS NOT NULL
      AND revoked_by_ref IS NULL AND revoked_at IS NULL AND revoke_reason IS NULL
    )
    OR (
      status = 'revoked'
      AND revoked_by_ref IS NOT NULL AND revoked_at IS NOT NULL
      AND revoke_reason IS NOT NULL AND length(revoke_reason) > 0
      AND (
        (published_by_ref IS NULL AND published_at IS NULL)
        OR (published_by_ref IS NOT NULL AND published_at IS NOT NULL)
      )
    )
  )
);

INSERT INTO platform_giftcards_v2(giftcard_ref, kind, audience, title, note, node_id, spec_json, total_codes, max_claims_per_account, claim_start_at, claim_end_at, status, created_by_ref, created_at, published_by_ref, published_at, revoked_by_ref, revoked_at, revoke_reason, updated_at)
SELECT giftcard_ref, kind, audience, title, note, node_id, spec_json, total_codes, max_claims_per_account, claim_start_at, claim_end_at, status, created_by_ref, created_at, published_by_ref, published_at, revoked_by_ref, revoked_at, revoke_reason, updated_at
FROM platform_giftcards;

CREATE TABLE platform_giftcard_codes_v2 (
  code_ref TEXT PRIMARY KEY,
  giftcard_ref TEXT NOT NULL REFERENCES platform_giftcards_v2(giftcard_ref),
  code_digest TEXT NOT NULL UNIQUE
    CHECK (length(code_digest) = 64 AND code_digest NOT GLOB '*[^0-9a-f]*'),
  code_prefix TEXT NOT NULL CHECK (length(code_prefix) BETWEEN 4 AND 6),
  status TEXT NOT NULL
    CHECK (status IN ('unclaimed', 'claimed', 'revoked', 'expired')),
  claimed_by_account_id TEXT REFERENCES platform_accounts(id),
  claimed_at TEXT,
  claim_channel TEXT,
  redemption_ref TEXT,
  created_at TEXT NOT NULL,
  CHECK (
    (
      status = 'claimed'
      AND claimed_by_account_id IS NOT NULL AND claimed_at IS NOT NULL
      AND claim_channel IS NOT NULL AND length(claim_channel) > 0
      AND redemption_ref IS NOT NULL
    )
    OR (
      status IN ('unclaimed', 'revoked', 'expired')
      AND claimed_by_account_id IS NULL AND claimed_at IS NULL
      AND claim_channel IS NULL AND redemption_ref IS NULL
    )
  )
);

INSERT INTO platform_giftcard_codes_v2(code_ref, giftcard_ref, code_digest, code_prefix, status, claimed_by_account_id, claimed_at, claim_channel, redemption_ref, created_at)
SELECT code_ref, giftcard_ref, code_digest, code_prefix, status, claimed_by_account_id, claimed_at, claim_channel, redemption_ref, created_at
FROM platform_giftcard_codes;

CREATE TABLE platform_giftcard_redemptions_v2 (
  redemption_ref TEXT PRIMARY KEY,
  giftcard_ref TEXT NOT NULL REFERENCES platform_giftcards_v2(giftcard_ref),
  code_ref TEXT NOT NULL UNIQUE REFERENCES platform_giftcard_codes_v2(code_ref),
  account_id TEXT NOT NULL REFERENCES platform_accounts(id),
  status TEXT NOT NULL CHECK (status IN (
    'pending', 'processing', 'credited', 'failed',
    'reconciliation_required', 'expired'
  )),
  actor_scope TEXT NOT NULL CHECK (actor_scope = 'giftcard_redemption'),
  idempotency_key TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK (source_type IN (
    'giftcard_coins_grant', 'giftcard_subscription_grant'
  )),
  source_ref TEXT NOT NULL UNIQUE,
  entitlement_ref TEXT,
  lot_ref TEXT,
  lease_generation INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(lease_generation) = 'integer' AND lease_generation >= 0),
  lease_token TEXT,
  lease_until TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(attempt_count) = 'integer' AND attempt_count >= 0),
  next_attempt_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  credited_at TEXT,
  UNIQUE (actor_scope, idempotency_key),
  CHECK (idempotency_key = 'giftcard_' || code_ref),
  CHECK (source_ref = 'giftcard_redemption_' || redemption_ref),
  CHECK (
    (
      status = 'pending'
      AND lease_token IS NULL AND lease_until IS NULL
      AND entitlement_ref IS NULL AND lot_ref IS NULL
      AND credited_at IS NULL
    )
    OR (
      status = 'processing'
      AND lease_token IS NOT NULL AND lease_until IS NOT NULL
      AND entitlement_ref IS NULL AND lot_ref IS NULL
      AND credited_at IS NULL
    )
    OR (
      status = 'credited'
      AND lease_token IS NULL AND lease_until IS NULL
      AND credited_at IS NOT NULL
      AND (
        (entitlement_ref IS NOT NULL AND lot_ref IS NULL
          AND source_type = 'giftcard_subscription_grant')
        OR (lot_ref IS NOT NULL AND entitlement_ref IS NULL
          AND source_type = 'giftcard_coins_grant')
      )
    )
    OR (
      status = 'failed'
      AND lease_token IS NULL AND lease_until IS NULL
      AND entitlement_ref IS NULL AND lot_ref IS NULL
      AND credited_at IS NULL AND last_error IS NOT NULL
    )
    OR (
      status = 'reconciliation_required'
      AND lease_token IS NULL AND lease_until IS NULL
      AND credited_at IS NULL AND last_error IS NOT NULL
    )
    OR (
      status = 'expired'
      AND lease_token IS NULL AND lease_until IS NULL
      AND entitlement_ref IS NULL AND lot_ref IS NULL
      AND credited_at IS NULL
    )
  )
);

INSERT INTO platform_giftcard_redemptions_v2(redemption_ref, giftcard_ref, code_ref, account_id, status, actor_scope, idempotency_key, source_type, source_ref, entitlement_ref, lot_ref, lease_generation, lease_token, lease_until, attempt_count, next_attempt_at, expires_at, last_error, created_at, updated_at, credited_at)
SELECT redemption_ref, giftcard_ref, code_ref, account_id, status, actor_scope, idempotency_key, source_type, source_ref, entitlement_ref, lot_ref, lease_generation, lease_token, lease_until, attempt_count, next_attempt_at, expires_at, last_error, created_at, updated_at, credited_at
FROM platform_giftcard_redemptions;

CREATE TABLE platform_giftcard_events_v2 (
  event_ref TEXT PRIMARY KEY,
  giftcard_ref TEXT REFERENCES platform_giftcards_v2(giftcard_ref),
  redemption_ref TEXT REFERENCES platform_giftcard_redemptions_v2(redemption_ref),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'created', 'published', 'revoked', 'codes_issued',
    'claim_intent_created', 'claim_rejected',
    'fulfillment_credited', 'fulfillment_failed',
    'reconciliation_required', 'expired', 'exported'
  )),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('admin', 'account', 'system')),
  actor_ref TEXT NOT NULL CHECK (length(actor_ref) > 0),
  detail_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)),
  created_at TEXT NOT NULL
);

INSERT INTO platform_giftcard_events_v2(event_ref, giftcard_ref, redemption_ref, event_type, actor_type, actor_ref, detail_json, created_at)
SELECT event_ref, giftcard_ref, redemption_ref, event_type, actor_type, actor_ref, detail_json, created_at
FROM platform_giftcard_events;

DROP TABLE platform_giftcard_events;
DROP TABLE platform_giftcard_redemptions;
DROP TABLE platform_giftcard_codes;
DROP TABLE platform_giftcards;

ALTER TABLE platform_giftcards_v2 RENAME TO platform_giftcards;
ALTER TABLE platform_giftcard_codes_v2 RENAME TO platform_giftcard_codes;
ALTER TABLE platform_giftcard_redemptions_v2
  RENAME TO platform_giftcard_redemptions;
ALTER TABLE platform_giftcard_events_v2 RENAME TO platform_giftcard_events;

CREATE INDEX platform_giftcards_status_claim_window_idx
  ON platform_giftcards(status, claim_start_at, claim_end_at, giftcard_ref);

CREATE INDEX platform_giftcards_created_idx
  ON platform_giftcards(created_at DESC, giftcard_ref DESC);

CREATE INDEX platform_giftcard_codes_batch_status_idx
  ON platform_giftcard_codes(giftcard_ref, status, code_ref);

CREATE INDEX platform_giftcard_codes_claimed_by_idx
  ON platform_giftcard_codes(claimed_by_account_id, claimed_at)
  WHERE claimed_by_account_id IS NOT NULL;

CREATE UNIQUE INDEX platform_giftcard_codes_redemption_idx
  ON platform_giftcard_codes(redemption_ref)
  WHERE redemption_ref IS NOT NULL;

CREATE INDEX platform_giftcard_redemptions_claim_idx
  ON platform_giftcard_redemptions(
    status, next_attempt_at, lease_until, expires_at, redemption_ref
  );

CREATE INDEX platform_giftcard_redemptions_batch_created_idx
  ON platform_giftcard_redemptions(giftcard_ref, created_at DESC, redemption_ref DESC);

CREATE INDEX platform_giftcard_redemptions_account_idx
  ON platform_giftcard_redemptions(account_id, created_at DESC, redemption_ref DESC);

CREATE UNIQUE INDEX platform_giftcard_redemptions_one_per_account_idx
  ON platform_giftcard_redemptions(giftcard_ref, account_id)
  WHERE status IN (
    'pending', 'processing', 'credited', 'failed', 'reconciliation_required'
  );

CREATE INDEX platform_giftcard_events_batch_created_idx
  ON platform_giftcard_events(giftcard_ref, created_at DESC, event_ref DESC);

CREATE INDEX platform_giftcard_events_type_created_idx
  ON platform_giftcard_events(event_type, created_at DESC, event_ref DESC);

CREATE TRIGGER platform_giftcards_immutable_guard
BEFORE UPDATE ON platform_giftcards
BEGIN SELECT CASE WHEN (
  NEW.giftcard_ref <> OLD.giftcard_ref OR NEW.kind <> OLD.kind
  OR NEW.audience <> OLD.audience OR NEW.node_id IS NOT OLD.node_id
  OR NEW.spec_json <> OLD.spec_json OR NEW.total_codes <> OLD.total_codes
  OR NEW.max_claims_per_account <> OLD.max_claims_per_account
  OR NEW.claim_start_at <> OLD.claim_start_at
  OR NEW.claim_end_at <> OLD.claim_end_at
  OR NEW.created_by_ref <> OLD.created_by_ref
  OR NEW.created_at <> OLD.created_at
) THEN RAISE(ABORT, 'giftcard_immutable_field_denied') END; END;

CREATE TRIGGER platform_giftcards_delete_guard
BEFORE DELETE ON platform_giftcards
BEGIN SELECT RAISE(ABORT, 'giftcard_delete_denied'); END;

CREATE TRIGGER platform_giftcard_codes_immutable_guard
BEFORE UPDATE ON platform_giftcard_codes
BEGIN SELECT CASE WHEN (
  NEW.code_ref <> OLD.code_ref OR NEW.giftcard_ref <> OLD.giftcard_ref
  OR NEW.code_digest <> OLD.code_digest
  OR NEW.code_prefix <> OLD.code_prefix
  OR NEW.created_at <> OLD.created_at
) THEN RAISE(ABORT, 'giftcard_code_immutable_field_denied') END; END;

CREATE TRIGGER platform_giftcard_codes_delete_guard
BEFORE DELETE ON platform_giftcard_codes
BEGIN SELECT RAISE(ABORT, 'giftcard_code_delete_denied'); END;

CREATE TRIGGER platform_giftcard_redemptions_immutable_guard
BEFORE UPDATE ON platform_giftcard_redemptions
BEGIN SELECT CASE WHEN (
  NEW.redemption_ref <> OLD.redemption_ref
  OR NEW.giftcard_ref <> OLD.giftcard_ref
  OR NEW.code_ref <> OLD.code_ref OR NEW.account_id <> OLD.account_id
  OR NEW.actor_scope <> OLD.actor_scope
  OR NEW.idempotency_key <> OLD.idempotency_key
  OR NEW.source_type <> OLD.source_type
  OR NEW.source_ref <> OLD.source_ref
  OR NEW.created_at <> OLD.created_at
) THEN RAISE(ABORT, 'giftcard_redemption_immutable_field_denied') END; END;

CREATE TRIGGER platform_giftcard_redemptions_delete_guard
BEFORE DELETE ON platform_giftcard_redemptions
BEGIN SELECT RAISE(ABORT, 'giftcard_redemption_delete_denied'); END;

CREATE TRIGGER platform_giftcard_events_update_guard
BEFORE UPDATE ON platform_giftcard_events
BEGIN SELECT RAISE(ABORT, 'giftcard_event_update_denied'); END;

CREATE TRIGGER platform_giftcard_events_delete_guard
BEFORE DELETE ON platform_giftcard_events
BEGIN SELECT RAISE(ABORT, 'giftcard_event_delete_denied'); END;

ALTER TABLE platform_giftcard_rate_limits
  RENAME TO platform_giftcard_rate_limits_0021;

CREATE TABLE platform_giftcard_rate_limits (
  scope TEXT NOT NULL CHECK (scope IN (
    'giftcard_redeem:account', 'giftcard_redeem:ip', 'giftcard_admin_write',
    'giftcard_preview:ip'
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
FROM platform_giftcard_rate_limits_0021;

DROP TABLE platform_giftcard_rate_limits_0021;

CREATE INDEX platform_giftcard_rate_limits_window_idx
  ON platform_giftcard_rate_limits(window_start_ms ASC);
