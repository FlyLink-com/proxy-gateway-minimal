// Production money digest load transform (Yi ruling 2026-12-09,
// runbook Appendix E dual-read scheme).
//
// Mirrors workers/control-plane/src/money-digest-construction.mjs
// legacyLoadDigest exactly, synchronously for the Node load path:
//   legacy digest = HMAC-SHA-256(key,
//     "flylink-money-digest-v1\0legacy\0" + table + "\0" + column +
//     "\0" + raw)
// NULL raw stays NULL. The same key feeds the Worker runtime codec
// (by pipe at load time, never in files or logs); runtime reads
// [runtime, legacy] so pre-switch idempotency keys replay against
// loaded historical rows. This module never reads a database, never
// loads data and never places a key: the caller supplies rows and
// the key, and the freeze/load step itself needs Yi's separate go.
// The synthetic importer (d1-card7-70-table-importer.mjs) is
// untouched and remains synthetic-only.

import { createHmac } from "node:crypto";

export const MONEY_DIGEST_LOAD_MAPPINGS = Object.freeze({
  platform_coin_commerce_operation_receipts: Object.freeze({
    idempotency_key: "idempotency_key_digest",
  }),
  platform_coin_operation_receipts: Object.freeze({
    idempotency_key: "idempotency_key_digest",
  }),
  platform_payment_orders: Object.freeze({
    create_idempotency_key: "create_idempotency_key_digest",
  }),
  platform_payment_receipts: Object.freeze({
    event_dedupe_key: "event_dedupe_key_digest",
  }),
  platform_portal_registration_welcome_coin_grants: Object.freeze({
    idempotency_key: "idempotency_key_digest",
  }),
  platform_coin_commerce_refunds: Object.freeze({
    idempotency_key: "idempotency_key_digest",
  }),
});

function requireKey(key) {
  if (typeof key !== "string" || key.length < 32) {
    throw new Error("money_digest_key_invalid");
  }
  return key;
}

export function legacyLoadDigestSync({ key, table, column, raw } = {}) {
  if (raw === null || raw === undefined) return null;
  if (!Object.hasOwn(MONEY_DIGEST_LOAD_MAPPINGS, table) ||
      !Object.hasOwn(MONEY_DIGEST_LOAD_MAPPINGS[table], column)) {
    throw new Error("money_digest_mapping_unknown");
  }
  const text = String(raw);
  if (!text || text.includes("\0")) throw new Error("money_digest_raw_invalid");
  return createHmac("sha256", requireKey(key))
    .update(`flylink-money-digest-v1\0legacy\0${table}\0${column}\0${text}`, "utf8")
    .digest("hex");
}

// Transform one source row for load: raw key columns are dropped,
// digest columns are written (NULL stays NULL), every other column
// is copied verbatim. Unknown tables fail closed.
export function applyMoneyDigestLoadTransform({ key, table, row } = {}) {
  const mapping = MONEY_DIGEST_LOAD_MAPPINGS[table];
  if (!mapping) throw new Error("money_digest_mapping_unknown");
  requireKey(key);
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    throw new Error("money_digest_row_invalid");
  }
  const out = { ...row };
  for (const [rawColumn, digestColumn] of Object.entries(mapping)) {
    out[digestColumn] = legacyLoadDigestSync({
      key, table, column: rawColumn, raw: row[rawColumn],
    });
    delete out[rawColumn];
  }
  return out;
}
