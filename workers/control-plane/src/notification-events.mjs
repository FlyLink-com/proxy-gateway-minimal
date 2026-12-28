// Event-side notification copy (2026-12-28 notifications
// engineering).
//
// One builder per semantic event, called ONLY when
// notificationWritesEnabled(env) is true — with the write gate
// closed the event sites assemble no INSERT at all, so their
// batches stay byte-identical to the pre-notification shape.
// Titles/bodies are bilingual (titleZh/titleEn, bodyZh/bodyEn);
// the client picks by UI language. Bodies never embed user
// content (no support message text, no amounts that could be
// mis-stated): the actionRef carries the ticket/order/redemption
// reference the client deep-links to, and the authoritative
// detail stays on that surface.
//
// dedup_key conventions (UNIQUE in migration 0035; the history
// backfill reuses the payment/giftcard/referral keys verbatim so
// backfill-then-live and live-then-backfill both converge):
// - support:  notification:{support outbox dedup_key}
// - payment:  payment_credited:{payment_order_ref}
// - giftcard: wallet_credit:giftcard:{redemption_ref}
// - referral: wallet_credit:referral_settle:{referred account_id}

export function supportReplyNotification({ accountId, ticketId, outboxDedupKey, nowMs }) {
  return {
    kind: "support_reply",
    accountId,
    titleZh: "客服已回复",
    titleEn: "Support replied",
    bodyZh: "客服已回复您的工单，点击查看。",
    bodyEn: "Support has replied to your ticket. Tap to view.",
    actionType: "support_ticket",
    actionRef: ticketId,
    dedupKey: `notification:${outboxDedupKey}`,
    payload: { ticketId },
    createdBy: "system:support",
    createdAtMs: nowMs,
  };
}

export function supportResolvedNotification({ accountId, ticketId, outboxDedupKey, nowMs }) {
  return {
    kind: "support_resolved",
    accountId,
    titleZh: "工单已解决",
    titleEn: "Ticket resolved",
    bodyZh: "您的工单已被标记为已解决，点击查看。",
    bodyEn: "Your ticket has been marked as resolved. Tap to view.",
    actionType: "support_ticket",
    actionRef: ticketId,
    dedupKey: `notification:${outboxDedupKey}`,
    payload: { ticketId },
    createdBy: "system:support",
    createdAtMs: nowMs,
  };
}

export function paymentCreditedNotification({ accountId, paymentOrderRef, nowMs }) {
  return {
    kind: "payment_credited",
    accountId,
    titleZh: "充值到账",
    titleEn: "Top-up credited",
    bodyZh: "您的充值已到账，Coins 已入账到钱包。",
    bodyEn: "Your top-up has been credited to your wallet.",
    actionType: "wallet",
    actionRef: paymentOrderRef,
    dedupKey: `payment_credited:${paymentOrderRef}`,
    payload: { paymentOrderRef },
    createdBy: "system:payment",
    createdAtMs: nowMs,
  };
}

export function giftcardCreditedNotification({ accountId, redemptionRef, giftcardKind, nowMs }) {
  const subscription = giftcardKind === "subscription";
  return {
    kind: "wallet_credit",
    accountId,
    titleZh: "礼品卡到账",
    titleEn: "Gift card credited",
    bodyZh: subscription
      ? "礼品卡订阅已到账，点击查看您的套餐。"
      : "礼品卡 Coins 已到账，点击查看钱包。",
    bodyEn: subscription
      ? "Your gift card subscription has been credited. Tap to view your plan."
      : "Your gift card Coins have been credited. Tap to view your wallet.",
    actionType: subscription ? "subscription" : "wallet",
    actionRef: redemptionRef,
    dedupKey: `wallet_credit:giftcard:${redemptionRef}`,
    payload: { redemptionRef, giftcardKind },
    createdBy: "system:giftcard",
    createdAtMs: nowMs,
  };
}

export function referralRewardNotification({ referrerAccountId, referredAccountId, nowMs }) {
  return {
    kind: "wallet_credit",
    accountId: referrerAccountId,
    titleZh: "推荐奖励到账",
    titleEn: "Referral reward credited",
    bodyZh: "您的推荐奖励已到账，点击查看钱包。",
    bodyEn: "Your referral reward has been credited. Tap to view your wallet.",
    actionType: "wallet",
    actionRef: referredAccountId,
    dedupKey: `wallet_credit:referral_settle:${referredAccountId}`,
    payload: { referredAccountId },
    createdBy: "system:referral",
    createdAtMs: nowMs,
  };
}
