// Ruled production money digest construction (Yi, 2026-12-09,
// Appendix E dual-read scheme). Wired as the runtime receipt codec
// factory below and mirrored by the load transform in
// server/services/platform/money-digest-load-transform.mjs. No key
// is created or placed by this module, and business writes stay
// closed until Yi switches.
//
// Problem (runbook Appendix A): the importer synthetic stand-in
// SHA-256("d1-card7-synthetic-digest:"+table+":"+column+":"+raw) and
// the Worker fixture HMAC(kind+"\0"+key) differ, and neither is the
// production algorithm. Historical rows loaded under one construction
// would never be hit by runtime idempotency replay under the other.
//
// Ruled single production construction:
//   legacy load digest = HMAC-SHA-256(key,
//     "flylink-money-digest-v1\0legacy\0" + table + "\0" + column +
//     "\0" + raw)
//   runtime digest     = HMAC-SHA-256(key,
//     "flylink-money-digest-v1\0runtime\0" + kind + "\0" + scope +
//     "\0" + raw)
// Load transform writes the legacy digest into the digest column
// (NULL raw stays NULL). Runtime writes the runtime digest and reads
// [runtime, legacy] so a replay of a pre-switch key hits the loaded
// historical row exactly once. One key, custodied per
// docs/MONEY_BATCH_KEY_CUSTODY_2026-12-08.md; rotation adds the new
// key's digests to the read list (write new, read old+new) and never
// rewrites historical digest columns. Plaintext never enters a
// digest column; the synthetic stand-in is never loaded.

export const MONEY_DIGEST_MAPPINGS = Object.freeze({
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

async function hmacHex(key, preimage) {
  if (typeof key !== "string" || key.length < 32) {
    throw new Error("money_digest_key_invalid");
  }
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(preimage));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function requireText(value, code) {
  if (typeof value !== "string" || !value || value.includes("\0")) throw new Error(code);
  return value;
}

export async function legacyLoadDigest({ key, table, column, raw }) {
  if (raw === null || raw === undefined) return null;
  if (!Object.hasOwn(MONEY_DIGEST_MAPPINGS, table) ||
      !Object.hasOwn(MONEY_DIGEST_MAPPINGS[table], column)) {
    throw new Error("money_digest_mapping_unknown");
  }
  requireText(String(raw), "money_digest_raw_invalid");
  return hmacHex(key,
    `flylink-money-digest-v1\0legacy\0${table}\0${column}\0${String(raw)}`);
}

export async function runtimeDigest({ key, kind, scope, raw }) {
  requireText(kind, "money_digest_kind_invalid");
  requireText(scope, "money_digest_scope_invalid");
  requireText(String(raw ?? ""), "money_digest_raw_invalid");
  return hmacHex(key,
    `flylink-money-digest-v1\0runtime\0${kind}\0${scope}\0${String(raw)}`);
}

// Shape matches the isolated receiptCodec contract: { write, read }
// with read containing write, 1-8 unique entries.
export async function receiptReadList({ key, kind, scope, raw, table, column }) {
  const write = await runtimeDigest({ key, kind, scope, raw });
  const legacy = await legacyLoadDigest({ key, table, column, raw });
  const read = [...new Set([write, legacy].filter(Boolean))];
  return { write, read };
}

// Runtime receipt codec matching the isolated checkout contract:
// commerce/cancel/release/capture return { write, read } with read =
// [runtime, legacy]; wallet returns the runtime write digest string
// (confirm derives a fresh hold operation ref per order, so no
// historical wallet replay lookup is needed there). paymentOrder /
// paymentReceipt expose the same dual-read shape for the recharge
// digest columns; the recharge runtime still queries plaintext
// columns and is not switched by this factory alone.
const CODEC_DOMAINS = Object.freeze({
  commerce: Object.freeze({
    kind: "commerce",
    table: "platform_coin_commerce_operation_receipts",
    column: "idempotency_key",
  }),
  cancel: Object.freeze({
    kind: "cancel_order",
    table: "platform_coin_commerce_operation_receipts",
    column: "idempotency_key",
  }),
  release: Object.freeze({
    kind: "release_coin_hold",
    table: "platform_coin_operation_receipts",
    column: "idempotency_key",
  }),
  capture: Object.freeze({
    kind: "capture_coin_hold",
    table: "platform_coin_operation_receipts",
    column: "idempotency_key",
  }),
  paymentOrder: Object.freeze({
    kind: "create_recharge_order",
    table: "platform_payment_orders",
    column: "create_idempotency_key",
  }),
  paymentReceipt: Object.freeze({
    kind: "payment_event",
    table: "platform_payment_receipts",
    column: "event_dedupe_key",
  }),
  refund: Object.freeze({
    kind: "refund_captured_order",
    table: "platform_coin_commerce_refunds",
    column: "idempotency_key",
  }),
});

export function createMoneyReceiptCodec({ key } = {}) {
  if (typeof key !== "string" || key.length < 32) {
    throw new Error("money_digest_key_invalid");
  }
  const dual = (domain) => async (scope, raw) => receiptReadList({
    key, kind: domain.kind, scope, raw,
    table: domain.table, column: domain.column,
  });
  return Object.freeze({
    commerce: dual(CODEC_DOMAINS.commerce),
    cancel: dual(CODEC_DOMAINS.cancel),
    release: dual(CODEC_DOMAINS.release),
    capture: dual(CODEC_DOMAINS.capture),
    paymentOrder: dual(CODEC_DOMAINS.paymentOrder),
    paymentReceipt: dual(CODEC_DOMAINS.paymentReceipt),
    refund: dual(CODEC_DOMAINS.refund),
    wallet: async (scope, raw) => runtimeDigest({
      key, kind: "create_coin_hold", scope, raw,
    }),
  });
}

// Env wiring: absent key keeps the synthetic fixture fallback in
// the isolated modules (gate stays closed); a present but invalid
// key fails closed instead of silently falling back.
export function moneyReceiptCodecFromEnv(env) {
  const key = env?.MONEY_DIGEST_HMAC_KEY;
  if (key === undefined || key === null || key === "") return null;
  return createMoneyReceiptCodec({ key });
}
