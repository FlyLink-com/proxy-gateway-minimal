// Recharge reconciliation tick (Yi ruling 2026-12-10): when the
// XSD callback never arrives, query the provider for recent
// entry_ready orders and credit through the same verified-fact
// path as the callback. Idempotent: the query fact reuses the
// callback event dedupe key, so callback-after-reconcile and
// reconcile-after-callback both replay-hit with zero extra credit.
// Pending / reconciliation-required / query failures credit zero
// and leave the order for the next tick.

import { acceptRechargeCallbackIsolated } from "./commerce/recharge-referral-refund-isolated.mjs";

const RECONCILE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const RECONCILE_MIN_AGE_MS = 2 * 60 * 1000;

export async function runRechargeReconcileTick({
  db, epoch, gateMode, queryOrder, receiptCodec = null,
  paymentConfig = null, paymentOrderRef = null, limit = 10,
  now = new Date(), notificationWriteEnabled = false,
}) {
  if (typeof queryOrder !== "function") {
    throw Object.assign(new Error("payment_config_invalid"),
      { code: "payment_config_invalid" });
  }
  const boundedLimit = Number.isSafeInteger(limit)
    ? Math.min(Math.max(limit, 1), 50) : 10;
  const rows = paymentOrderRef
    ? (await db.prepare(
      `SELECT payment_order_ref, provider_order_ref
         FROM platform_payment_orders
        WHERE payment_order_ref=?
          AND status IN ('entry_ready','pending','payment_verified')`)
      .bind(paymentOrderRef).all()).results ?? []
    : (await db.prepare(
      `SELECT payment_order_ref, provider_order_ref
         FROM platform_payment_orders
        WHERE status IN ('entry_ready','pending','payment_verified')
          AND adapter_key='xsd_v1'
          AND created_at>=? AND created_at<=?
        ORDER BY created_at DESC LIMIT ?`)
      .bind(
        new Date(now.getTime() - RECONCILE_WINDOW_MS).toISOString(),
        new Date(now.getTime() - RECONCILE_MIN_AGE_MS).toISOString(),
        boundedLimit).all()).results ?? [];
  const summary = { checked: 0, credited: 0, replayed: 0, pending: 0, failed: 0, walletUnavailable: 0 };
  for (const row of rows) {
    summary.checked += 1;
    try {
      // Query by the provider mch_order_no the entry was obtained
      // under (suffixed recovery ref when present); a diag-* value
      // is diagnostics, not a provider identity, so fall back to
      // the internal ref for legacy rows.
      const providerRef = typeof row.provider_order_ref === "string"
        && row.provider_order_ref
        && !row.provider_order_ref.startsWith("diag-")
        ? row.provider_order_ref : row.payment_order_ref;
      const fact = await queryOrder({ paymentOrderRef: providerRef });
      if (fact.state !== "succeeded") {
        summary.pending += 1;
        continue;
      }
      const result = await acceptRechargeCallbackIsolated({
        db, epoch, gateMode, notificationWriteEnabled,
        paymentOrderRef: fact.paymentOrderRef,
        providerEventRef: fact.providerEventRef,
        amountMinor: fact.amountMinor, currency: fact.currency,
        verifiedBy: "xsd", receiptCodec, verifiedFact: fact, paymentConfig,
      });
      if (result.replayed) summary.replayed += 1;
      else summary.credited += 1;
    } catch (error) {
      summary.failed += 1;
      if (error?.code === "wallet_unavailable") {
        // Counted and logged separately (plan C follow-up): since
        // ensure-on-credit landed, a missing wallet no longer
        // produces this code -- what remains is a non-active
        // account or a frozen/closed wallet, i.e. a paid order
        // stuck for a human reason, and it must never age out of
        // the reconcile window silently like the pre-fix
        // missing-wallet failures did.
        summary.walletUnavailable += 1;
        console.error("recharge_reconcile_wallet_unavailable", row.payment_order_ref);
      }
      console.error("recharge_reconcile_failed",
        typeof error?.code === "string" ? error.code : "unknown");
    }
  }
  console.log("recharge_reconcile_tick", JSON.stringify(summary));
  return summary;
}
