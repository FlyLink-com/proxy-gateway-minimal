-- Tenant edge credential material for Worker subscription rendering.
-- BWH resolved per-order node material from a local file; the Worker
-- needs the same material to render. Rows are protector-encrypted
-- (v2 aes-256-gcm, THIRD_PARTY_SUBSCRIPTION_SECRET_KEY binding),
-- keyed by edge credential ref. No plaintext material in D1.
CREATE TABLE IF NOT EXISTS subscription_credential_materials (
  credential_ref TEXT PRIMARY KEY,
  material_digest TEXT NOT NULL,
  protected_material TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
