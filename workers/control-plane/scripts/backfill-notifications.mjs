// History backfill for user notifications (2026-12-28
// notifications engineering).
//
// Emits idempotent SQL that seeds platform_user_notifications
// from history: per account, the most recent 20 rows TOTAL
// across all sources (not 20 per source), so a freshly opened
// notification center never shows a badge larger than 20 from
// backfill alone:
// - support tickets in WAITING_USER (support_reply) or RESOLVED
//   (support_resolved), by updated_at_ms;
// - credited payment orders (payment_credited);
// - credited giftcard redemptions (wallet_credit);
// - settled referral rewards, status 'available' (wallet_credit,
//   notified to the referrer).
//
// The insert is INSERT OR IGNORE on the dedup_key UNIQUE, and
// the payment/giftcard/referral dedup keys are byte-identical to
// the live event writers (src/notification-events.mjs), so
// running this twice, or running it after live events already
// landed, converges on one row per event. Support backfill keys
// (backfill:support:{ticket}:{status}) are distinct from live
// per-message keys, which is why the order below matters.
//
// Execution order (docs/NOTIFICATIONS.md): migration 0038 first,
// then the Worker, then THIS backfill, then open
// NOTIFICATION_WRITE_PRODUCTION_ENABLED. Running it after the
// gate opens can duplicate a support notification semantically
// (backfill row + live row for the same reply); the other three
// sources stay dedup-safe either way.
//
// Usage (operator, gated production step — this script itself
// only prints/writes SQL, it never touches a database):
//   node scripts/backfill-notifications.mjs > /tmp/backfill.sql
//   npx wrangler d1 execute <prod-db> --remote --file=/tmp/backfill.sql
// or: node scripts/backfill-notifications.mjs --out /tmp/backfill.sql

const COLUMNS =
  "id, kind, account_id, audience_platform, title_zh, title_en, " +
  "body_zh, body_en, action_type, action_url, action_ref, " +
  "app_version, version_code, version_sort, download_url, sha256, " +
  "dedup_key, payload_json, created_by, created_at_ms, expires_at_ms";

export const BACKFILL_SQL = `-- User notifications history backfill (idempotent; see
-- scripts/backfill-notifications.mjs for order and usage).
-- Per account, most recent 20 rows TOTAL across all sources.

INSERT OR IGNORE INTO platform_user_notifications (${COLUMNS})
SELECT ${COLUMNS} FROM (
  SELECT *, ROW_NUMBER() OVER (
    PARTITION BY account_id ORDER BY created_at_ms DESC, id DESC
  ) AS rn FROM (
    SELECT
      'ntf_bf_' || id || '_' || lower(status) AS id,
      CASE status WHEN 'RESOLVED' THEN 'support_resolved'
        ELSE 'support_reply' END AS kind,
      account_id, NULL AS audience_platform,
      CASE status WHEN 'RESOLVED' THEN '工单已解决'
        ELSE '客服已回复' END AS title_zh,
      CASE status WHEN 'RESOLVED' THEN 'Ticket resolved'
        ELSE 'Support replied' END AS title_en,
      CASE status WHEN 'RESOLVED'
        THEN '您的工单已被标记为已解决，点击查看。'
        ELSE '客服已回复您的工单，点击查看。' END AS body_zh,
      CASE status WHEN 'RESOLVED'
        THEN 'Your ticket has been marked as resolved. Tap to view.'
        ELSE 'Support has replied to your ticket. Tap to view.'
        END AS body_en,
      'support_ticket' AS action_type, NULL AS action_url,
      id AS action_ref,
      NULL AS app_version, NULL AS version_code, NULL AS version_sort,
      NULL AS download_url, NULL AS sha256,
      'backfill:support:' || id || ':' || status AS dedup_key,
      json_object('ticketId', id, 'backfill', 1) AS payload_json,
      'system:backfill' AS created_by,
      updated_at_ms AS created_at_ms, NULL AS expires_at_ms
    FROM platform_support_tickets
    WHERE status IN ('WAITING_USER', 'RESOLVED')

    UNION ALL

    SELECT
      'ntf_bf_' || payment_order_ref,
      'payment_credited',
      account_id, NULL,
      '充值到账', 'Top-up credited',
      '您的充值已到账，Coins 已入账到钱包。',
      'Your top-up has been credited to your wallet.',
      'wallet', NULL, payment_order_ref,
      NULL, NULL, NULL, NULL, NULL,
      'payment_credited:' || payment_order_ref,
      json_object('paymentOrderRef', payment_order_ref, 'backfill', 1),
      'system:backfill',
      CAST(unixepoch(updated_at) * 1000 AS INTEGER), NULL
    FROM platform_payment_orders
    WHERE status = 'credited'

    UNION ALL

    SELECT
      'ntf_bf_' || redemption_ref,
      'wallet_credit',
      account_id, NULL,
      '礼品卡到账', 'Gift card credited',
      CASE source_type WHEN 'giftcard_subscription_grant'
        THEN '礼品卡订阅已到账，点击查看您的套餐。'
        ELSE '礼品卡 Coins 已到账，点击查看钱包。' END,
      CASE source_type WHEN 'giftcard_subscription_grant'
        THEN 'Your gift card subscription has been credited. Tap to view your plan.'
        ELSE 'Your gift card Coins have been credited. Tap to view your wallet.' END,
      CASE source_type WHEN 'giftcard_subscription_grant'
        THEN 'subscription' ELSE 'wallet' END,
      NULL, redemption_ref,
      NULL, NULL, NULL, NULL, NULL,
      'wallet_credit:giftcard:' || redemption_ref,
      json_object('redemptionRef', redemption_ref, 'backfill', 1),
      'system:backfill',
      CAST(unixepoch(COALESCE(credited_at, updated_at)) * 1000 AS INTEGER),
      NULL
    FROM platform_giftcard_redemptions
    WHERE status = 'credited'

    UNION ALL

    SELECT
      'ntf_bf_referral_' || a.account_id,
      'wallet_credit',
      o.referrer_id, NULL,
      '推荐奖励到账', 'Referral reward credited',
      '您的推荐奖励已到账，点击查看钱包。',
      'Your referral reward has been credited. Tap to view your wallet.',
      'wallet', NULL, a.account_id,
      NULL, NULL, NULL, NULL, NULL,
      'wallet_credit:referral_settle:' || a.account_id,
      json_object('referredAccountId', a.account_id, 'backfill', 1),
      'system:backfill',
      CAST(unixepoch(a.updated_at) * 1000 AS INTEGER), NULL
    FROM platform_referral_accruals a
    JOIN platform_referral_origins o ON o.account_id = a.account_id
    WHERE a.status = 'available' AND o.referrer_id IS NOT NULL
  )
) WHERE rn <= 20;
`;

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const outIndex = process.argv.indexOf("--out");
  if (outIndex !== -1) {
    const target = process.argv[outIndex + 1];
    if (!target) {
      console.error("usage: backfill-notifications.mjs [--out <file>]");
      process.exit(2);
    }
    const { writeFileSync } = await import("node:fs");
    writeFileSync(target, BACKFILL_SQL);
    console.error(`wrote ${target} (${BACKFILL_SQL.length} bytes)`);
  } else {
    process.stdout.write(BACKFILL_SQL);
  }
}
