-- Cognito identity binding slice — local synthetic only.
-- This is NOT target D1 DDL and must not be applied remotely.
-- Widens platform_identity_bindings.issuer_ref from ('portal', 'admin')
-- to also accept the AWS Cognito surfaces ('cognito-portal',
-- 'cognito-admin'). Cognito serves the Worker control plane directly;
-- there is no BWH identity integration. The one-active-binding-per-
-- account unique index is preserved, so an account bound to Auth0 must
-- have that binding revoked before a Cognito binding can be created.
-- SQLite cannot alter a CHECK constraint in place, so the table is
-- rebuilt and rows are copied verbatim.

CREATE TABLE platform_identity_bindings_cognito (
  id text primary key,
  account_id text not null references platform_accounts(id) on delete restrict,
  issuer_ref text not null check (issuer_ref in ('portal', 'admin', 'cognito-portal', 'cognito-admin')),
  subject_ref text not null,
  status text not null check (status in ('active', 'revoked')),
  created_at_ms integer not null check (created_at_ms >= 0),
  updated_at_ms integer not null check (updated_at_ms >= created_at_ms),
  revoked_at_ms integer,
  check (
    (status = 'active' and revoked_at_ms is null)
    or
    (status = 'revoked' and revoked_at_ms is not null
      and revoked_at_ms >= created_at_ms and revoked_at_ms <= updated_at_ms)
  )
);

INSERT INTO platform_identity_bindings_cognito
  (id, account_id, issuer_ref, subject_ref, status,
   created_at_ms, updated_at_ms, revoked_at_ms)
SELECT id, account_id, issuer_ref, subject_ref, status,
       created_at_ms, updated_at_ms, revoked_at_ms
  FROM platform_identity_bindings;

DROP TABLE platform_identity_bindings;

ALTER TABLE platform_identity_bindings_cognito RENAME TO platform_identity_bindings;

CREATE UNIQUE INDEX platform_identity_bindings_active_subject_idx
  on platform_identity_bindings(issuer_ref, subject_ref)
  where status = 'active';

CREATE UNIQUE INDEX platform_identity_bindings_active_account_idx
  on platform_identity_bindings(account_id)
  where status = 'active';

CREATE INDEX platform_identity_bindings_subject_idx
  on platform_identity_bindings(issuer_ref, subject_ref, status);
