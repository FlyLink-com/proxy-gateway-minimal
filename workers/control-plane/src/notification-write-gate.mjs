// User notifications write gate (2026-12-28 notifications
// engineering).
//
// NOTIFICATION_WRITE_PRODUCTION_ENABLED is the single per-domain
// switch for every notification write, default off, fail-closed:
//
// - Event writers (support reply/resolved, payment credited,
//   giftcard credited, referral reward settled) consult
//   notificationWritesEnabled(env) BEFORE assembling anything:
//   with the switch off they add no statement to their epoch-fenced
//   batch at all, so a missing notifications table (migration 0035
//   not yet landed) can never abort a payment/support/giftcard
//   batch. Zero writes, zero extra SQL.
// - The read-marking, Admin send and internal version-update
//   routes resolve resolveNotificationWriteGate(env): switch off
//   (or any underlying money-gate mismatch) fails closed 503 with
//   zero writes.
// - Read routes are NOT gated here: they read whatever rows exist
//   (and fail closed 503, never 500, when the table is absent).
//
// Unlike the money per-domain switches, this switch is consulted
// in synthetic_only mode too: synthetic rehearsal of notification
// writes is an explicit opt-in (set the flag plus synthetic mode),
// so existing synthetic fixtures that never heard of notifications
// keep byte-identical batches. In production the flag is ANDed
// with the full money gate (BUSINESS_WRITE_PRODUCTION_ENABLED,
// MONEY_PAYMENT_PROVIDER, global D1 authority epoch, no synthetic
// marker) via resolveMoneyWriteGate's productionFlag mechanism;
// the returned epoch fences every notification write batch.
//
// Opening order (docs/NOTIFICATIONS.md): migration 0035 first,
// then the Worker, then the history backfill, then this switch.
// Opening the switch before the migration lands would put the
// event INSERT into live payment batches against a missing table.

import { resolveMoneyWriteGate } from "./business-write-gate.mjs";

export const NOTIFICATION_WRITE_PRODUCTION_FLAG =
  "NOTIFICATION_WRITE_PRODUCTION_ENABLED";

export class NotificationWriteGateError extends Error {
  constructor(code) {
    super(code);
    this.name = "NotificationWriteGateError";
    this.code = code;
  }
}

// The one question event writers ask. Anything other than the
// exact string "true" is closed.
export function notificationWritesEnabled(env) {
  return env?.[NOTIFICATION_WRITE_PRODUCTION_FLAG] === "true";
}

// Resolve { mode, epoch } for a notification write route, or throw
// (caller maps to 503 and writes nothing).
export async function resolveNotificationWriteGate(env) {
  if (!notificationWritesEnabled(env)) {
    throw new NotificationWriteGateError("notification_write_not_enabled");
  }
  return resolveMoneyWriteGate(env, {
    allowProduction: true,
    productionFlag: NOTIFICATION_WRITE_PRODUCTION_FLAG,
  });
}
