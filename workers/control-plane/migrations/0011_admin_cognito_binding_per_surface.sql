-- Admin Cognito binding: one active identity binding per account per
-- surface. The same person holds a cognito-portal binding (user
-- surface) and a cognito-admin binding (Admin surface,
-- flylink-cognito-admin-prod); the previous index allowed only one
-- active binding per account across all surfaces, which made the
-- Admin binding impossible without revoking the Portal binding.
-- Subject uniqueness per surface is unchanged.

DROP INDEX platform_identity_bindings_active_account_idx;

CREATE UNIQUE INDEX platform_identity_bindings_active_account_idx
  on platform_identity_bindings(account_id, issuer_ref)
  where status = 'active';
