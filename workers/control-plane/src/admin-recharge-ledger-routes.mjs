// Admin site-wide recharge ledger (全站充值流水), read-only.
//
//   GET /api/admin/recharge-ledger/orders
//   GET /api/admin/recharge-ledger/orders/export.csv
//
// Auth: the shared Admin session (requireAdmin in
// admin-backend-routes.mjs) — any authenticated Admin actor,
// including support_agent, may read the list. Export is stricter:
// only admin / super_admin may export; support_agent (and any
// missing/unknown role, fail-closed) is refused with 403
// recharge_export_forbidden. The production actor always carries a
// normalized supportRole (admin | super_admin | support_agent, see
// admin-auth.mjs / support-capabilities.mjs), so there is no
// scope-based fallback branch here.
//
// Friction, not a data boundary (explicit口径, 2026-12-27 review):
// the export ban and email masking below are friction against
// casual bulk extraction, NOT a confidentiality boundary against
// authenticated Admin actors. A support_agent can page through the
// list (limit <= 100 + cursor) and reconstruct the full masked
// ledger the export would have produced; the ban only prevents the
// one-click bulk file. Likewise q matches the raw login email
// server-side where the account row carries one, and the stored
// masked display (displayEmailMasked — the only email value
// migrated production accounts carry in D1) everywhere, so an
// authenticated actor can probe by substring/prefix queries (the
// same q-oracle pattern the existing user-monitor accounts search
// already exposes); masking only keeps the raw email out of
// responses/files. Tightening either would change the existing
// 客服 workflow and needs its own
// ruling — deliberately not done here.
//
// Email display follows the existing Admin surface: every actor,
// Admin included, sees only the masked label (first two local chars
// + ***@domain); the raw email never appears in a response or CSV
// (but see the q-oracle note above). Giving Admin the full email in
// responses would widen the existing口径 and needs its own ruling.
//
// Time口径: createdAt = order created_at (下单); paidAt = earliest
// platform_payment_receipts.accepted_at with
// canonical_state='payment_succeeded' (支付成功回执), null when no
// such receipt — never updated_at; creditedAt / creditedCoins come
// from the platform_coin_ledger_entries credit row on the order's
// wallet_lot_ref, null when that ledger row is absent.
//
// Summary口径: revenue counts status='credited' CNY orders only, by
// amount_minor — counts and amounts use the same CNY filter, so a
// (hypothetical) non-CNY credited order appears in rows/totalCount
// but in neither creditedCount nor creditedAmount. Aggregate-QR
// sibling orders carry no stored parent link (the sibling key is an
// HMAC idempotency digest, see aggregate-pay.mjs), so
// siblingGroupId/isSiblingRetry are null (unknown, not false). That
// does not double-count revenue: unpaid originals/siblings are not
// credited and contribute 0; each credited order is one captured
// payment credited exactly once, and if a user somehow pays two
// siblings both credit (money in = Coins out) and both legitimately
// count.
//
// Balance口径: currentBalanceCoins is the account's current
// spendable balance at query time — SUM(available_units) over all
// coin lots (paid+bonus+reward), expired bonus excluded, held and
// pending excluded — the same口径 as user-monitor coins
// spendableUnits. It is a present-time snapshot, not the balance
// after that order.
//
// Snapshot consistency: rows, summary, balances and credited
// aggregates are separate queries, not one read snapshot. A credit
// landing mid-request can make summary vs items vs balance
// momentarily inconsistent; consumers must not treat one response
// as an atomic ledger snapshot.
//
// Export/list audit: there is no generic Admin audit table (giftcard
// export audits into its own domain event table). This read-only
// module writes nothing, so neither list paging nor exports are
// audited yet; that gap is explicit in the PR/report and awaits a
// separate ruling, not silently implied covered.
//
// allTime=1 (2026-12-29, cumulative summary card): explicit opt-in
// that lifts the 366-day range cap for the whole history
// [1970-01-01, tomorrow UTC). Mutually exclusive with from/to; any
// other value is 400. Same口径 everywhere else (credited-only CNY
// revenue, masked email, export role gate + 5000-row cap unchanged)
// — it only widens the date window, so the scan below walks the
// full orders table once per query (order volume is small; the
// created_at index follow-up covers this too).
//
// Performance: orders have only (account_id, created_at) index, so
// the site-wide created_at scan + summary aggregate each walk the
// filtered range once (bounded to 366 days unless allTime=1; order
// volume is small — accepted for now, index follow-up below).
// Receipt lookup is a
// per-row indexed probe ((payment_order_ref, accepted_at)). The
// ledger credit aggregate has NO lot_ref index, so it must never
// be a per-row correlated subquery (that was ~2 full ledger scans
// per row: ~202 for a 101-row page, ~10002 for a 5001-row export);
// instead creditedFor() runs one GROUP BY lot_ref aggregate per
// 90-lot chunk (list <= 2 chunks, export <= 56), each chunk still
// scanning the ledger table once until the index lands. Follow-up
// indexes (created_at desc, payment_order_ref desc) on orders and
// (lot_ref, operation) on ledger entries are proposed in the PR
// with scheduling advice; no schema change ships in this read-only
// change.

import {
  all, bareError, decodeCursor, encodeCursor, fail, first, jsonResponse,
  nowIso, parseIsoQuery, parseLimit, queryObject,
} from "./admin-backend-shared.mjs";
import {
  EMAIL_DISPLAY_FALLBACK, maskEmail,
} from "../../../server/services/platform/email-masking.mjs";

const DAY_MS = 86400000;
const MAX_RANGE_DAYS = 366;
const EXPORT_MAX_ROWS = 5000;
const ORDER_STATUSES = new Set([
  "created", "entry_ready", "pending", "payment_verified", "credited",
  "failed_no_charge", "reconciliation_required", "expired",
]);
const PAYMENT_METHODS = new Set(["wechat_pay", "alipay"]);
const FILTER_PARAMS = [
  "from", "to", "allTime", "status", "paymentMethod", "q",
  "amountMinCny", "amountMaxCny",
];

function parseFilters(url, options, { paged }) {
  const allowed = new Set(paged ? [...FILTER_PARAMS, "cursor", "limit"] : FILTER_PARAMS);
  const query = queryObject(url, allowed);
  const hasFrom = Object.hasOwn(query, "from");
  const hasTo = Object.hasOwn(query, "to");
  if (hasFrom !== hasTo) fail(400, "invalid_query");
  // allTime=1: whole-history window for the cumulative card; the
  // only way past the 366-day cap, and never combined with from/to.
  const allTime = query.allTime !== undefined;
  if (allTime && (query.allTime !== "1" || hasFrom)) {
    fail(400, "invalid_query");
  }
  let from;
  let to;
  if (allTime) {
    const now = new Date(nowIso(options));
    const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    from = "1970-01-01T00:00:00.000Z";
    to = new Date(todayStart + DAY_MS).toISOString();
  } else if (hasFrom) {
    from = parseIsoQuery(query.from);
    to = parseIsoQuery(query.to);
    if (!(Date.parse(from) < Date.parse(to))
        || Date.parse(to) - Date.parse(from) > MAX_RANGE_DAYS * DAY_MS) {
      fail(400, "invalid_query");
    }
  } else {
    // Default window: trailing 30 UTC days including today.
    const now = new Date(nowIso(options));
    const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    from = new Date(todayStart - 29 * DAY_MS).toISOString();
    to = new Date(todayStart + DAY_MS).toISOString();
  }
  let statuses = null;
  if (query.status !== undefined) {
    statuses = query.status.split(",");
    if (statuses.length === 0 || statuses.length > ORDER_STATUSES.size
        || new Set(statuses).size !== statuses.length
        || statuses.some((s) => !ORDER_STATUSES.has(s))) {
      fail(400, "invalid_query");
    }
  }
  const paymentMethod = query.paymentMethod ?? null;
  if (paymentMethod !== null && !PAYMENT_METHODS.has(paymentMethod)) {
    fail(400, "invalid_query");
  }
  let search = null;
  if (query.q !== undefined) {
    const text = query.q.trim().toLowerCase();
    if (text.length > 128 || /[\u0000-\u001f\u007f]/.test(text)) {
      fail(400, "invalid_query");
    }
    if (text) search = `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  }
  const amountMinor = (value) => {
    if (value === undefined) return null;
    if (!/^\d{1,9}(\.\d{1,2})?$/.test(value)) fail(400, "invalid_query");
    const [yuan, frac = ""] = value.split(".");
    return Number(yuan) * 100 + Number(frac.padEnd(2, "0"));
  };
  const amountMinMinor = amountMinor(query.amountMinCny);
  const amountMaxMinor = amountMinor(query.amountMaxCny);
  if (amountMinMinor !== null && amountMaxMinor !== null
      && amountMinMinor > amountMaxMinor) fail(400, "invalid_query");
  return {
    from, to, allTime, statuses, paymentMethod, search, amountMinMinor, amountMaxMinor,
    limit: paged ? parseLimit(query.limit, 50, 100) : null,
    cursorRaw: paged ? query.cursor : undefined,
  };
}

// Shared WHERE over platform_payment_orders o LEFT JOIN accounts a.
// Returns { sql, binds } with binds in placeholder order.
function filterSql(f) {
  const clauses = ["o.created_at >= ?", "o.created_at < ?"];
  const binds = [f.from, f.to];
  if (f.statuses) {
    clauses.push(`o.status IN (${f.statuses.map(() => "?").join(", ")})`);
    binds.push(...f.statuses);
  }
  if (f.paymentMethod) {
    clauses.push("o.payment_method = ?");
    binds.push(f.paymentMethod);
  }
  if (f.amountMinMinor !== null) {
    clauses.push("o.currency = 'CNY' AND o.amount_minor >= ?");
    binds.push(f.amountMinMinor);
  }
  if (f.amountMaxMinor !== null) {
    clauses.push("o.currency = 'CNY' AND o.amount_minor <= ?");
    binds.push(f.amountMaxMinor);
  }
  if (f.search) {
    clauses.push(`(
         lower(o.payment_order_ref) LIKE ? ESCAPE '\\'
      OR lower(o.account_id) LIKE ? ESCAPE '\\'
      OR lower(coalesce(o.provider_order_ref, '')) LIKE ? ESCAPE '\\'
      OR lower(coalesce(a.owner_ref, '')) LIKE ? ESCAPE '\\'
      OR (a.metadata_json IS NOT NULL AND json_valid(a.metadata_json) AND (
            lower(coalesce(json_extract(a.metadata_json, '$.loginRef'), ''))
              LIKE ? ESCAPE '\\'
         OR lower(coalesce(json_extract(a.metadata_json, '$.displayRef'), ''))
              LIKE ? ESCAPE '\\'
         OR lower(coalesce(json_extract(a.metadata_json, '$.displayEmailMasked'), ''))
              LIKE ? ESCAPE '\\'
         OR lower(coalesce(json_extract(a.metadata_json, '$.displayName'), ''))
              LIKE ? ESCAPE '\\'
      ))
    )`);
    binds.push(
      f.search, f.search, f.search, f.search,
      f.search, f.search, f.search, f.search,
    );
  }
  return { sql: clauses.join(" AND "), binds };
}

const ROW_SELECT = `
  SELECT o.payment_order_ref, o.account_id, o.status, o.payment_method,
         o.amount_minor, o.currency, o.currency_exponent,
         o.expected_paid_coin_units, o.provider_order_ref,
         o.created_at, o.expires_at, o.wallet_lot_ref,
         a.owner_ref, a.metadata_json,
         (SELECT MIN(r.accepted_at) FROM platform_payment_receipts r
           WHERE r.payment_order_ref = o.payment_order_ref
             AND r.canonical_state = 'payment_succeeded') AS paid_at
    FROM platform_payment_orders o
    LEFT JOIN platform_accounts a ON a.id = o.account_id`;

function isoOrNull(value) {
  if (typeof value !== "string" || !value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// Candidate order mirrors every other Admin surface
// (admin-backend-routes accounts/registrations,
// admin-subscription-link-routes accountEmail,
// support-capabilities assigneeDisplayName): the stored masked
// display first, then displayName (operator-seeded accounts may
// carry the email there), then the raw login/display refs and
// owner_ref. Production D1 metadata for migrated accounts carries
// ONLY displayEmailMasked — loginRef/displayRef are source-only
// and stripped by the D1 projection gate
// (control-json-contracts ACCOUNT_METADATA_SOURCE_ONLY_FIELDS) —
// so omitting displayEmailMasked (the original #1186 shape) made
// every production row's email null while loginRef-seeded tests
// stayed green. Every candidate still goes through maskEmail, so
// a raw address stored under any of these keys leaves masked;
// maskEmail is idempotent on its own output, so the stored masked
// value passes through unchanged.
function maskedEmail(metadata, ownerRef) {
  for (const candidate of [
    metadata.displayEmailMasked, metadata.displayName,
    metadata.loginRef, metadata.displayRef, ownerRef,
  ]) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    const masked = maskEmail(candidate);
    if (masked !== EMAIL_DISPLAY_FALLBACK) return masked;
  }
  return null;
}

function amountCnyText(row) {
  if (row.currency !== "CNY" || row.currency_exponent !== 2) return null;
  const minor = row.amount_minor;
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;
}

function projectRow(row, balanceByAccount, creditedByLot) {
  if (!Number.isSafeInteger(row.amount_minor) || row.amount_minor < 1
      || !Number.isSafeInteger(row.expected_paid_coin_units)
      || row.expected_paid_coin_units < 1) {
    fail(503, "source_unavailable");
  }
  const createdAt = isoOrNull(row.created_at);
  if (!createdAt) fail(503, "source_unavailable");
  let metadata = {};
  try {
    const parsed = JSON.parse(row.metadata_json ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      metadata = parsed;
    }
  } catch { metadata = {}; }
  const credited = row.wallet_lot_ref
    ? creditedByLot.get(row.wallet_lot_ref) : undefined;
  const creditedCoins = credited && Number.isSafeInteger(credited.coins)
    && credited.coins > 0 ? credited.coins : null;
  return {
    orderId: row.payment_order_ref,
    accountId: row.account_id,
    email: maskedEmail(metadata, row.owner_ref),
    amountCny: amountCnyText(row),
    amountMinor: row.amount_minor,
    currency: row.currency,
    expectedCoins: row.expected_paid_coin_units,
    creditedCoins,
    paymentMethod: typeof row.payment_method === "string" && row.payment_method
      ? row.payment_method : null,
    status: row.status,
    createdAt,
    paidAt: isoOrNull(row.paid_at),
    creditedAt: creditedCoins === null ? null : isoOrNull(credited.at),
    currentBalanceCoins: balanceByAccount.get(row.account_id) ?? 0,
    providerOrderRef: typeof row.provider_order_ref === "string"
      && row.provider_order_ref ? row.provider_order_ref : null,
    // No stored sibling linkage exists (HMAC idempotency digest
    // only); null = unknown, never a fabricated group or false.
    siblingGroupId: null,
    isSiblingRetry: null,
    expiresAt: isoOrNull(row.expires_at),
  };
}

// Credited aggregate per wallet lot for one page/export, chunked
// IN (...) GROUP BY lot_ref — one ledger scan per 90-lot chunk
// instead of two correlated full scans per row (see header
// Performance note; no lot_ref index exists yet).
async function creditedFor(db, lotRefs) {
  const credited = new Map();
  const unique = [...new Set(lotRefs.filter(
    (ref) => typeof ref === "string" && ref))];
  for (let i = 0; i < unique.length; i += 90) {
    const chunk = unique.slice(i, i + 90);
    const rows = await all(db, `
      SELECT e.lot_ref, MIN(e.occurred_at) AS credited_at,
             SUM(e.amount_units) AS credited_coins
        FROM platform_coin_ledger_entries e
       WHERE e.operation = 'credit'
         AND e.lot_ref IN (${chunk.map(() => "?").join(", ")})
       GROUP BY e.lot_ref`, ...chunk);
    for (const row of rows) {
      credited.set(row.lot_ref, { at: row.credited_at, coins: row.credited_coins });
    }
  }
  return credited;
}

// Current spendable balance per account (see header口径), chunked to
// stay under D1 bind limits on large exports.
async function balancesFor(db, accountIds, options) {
  const balances = new Map();
  const unique = [...new Set(accountIds)];
  for (let i = 0; i < unique.length; i += 90) {
    const chunk = unique.slice(i, i + 90);
    const rows = await all(db, `
      SELECT w.account_id,
             COALESCE(SUM(CASE WHEN l.coin_type = 'bonus_coins'
                                 AND l.expires_at IS NOT NULL
                                 AND l.expires_at <= ?
                                THEN 0 ELSE l.available_units END), 0) AS units
        FROM platform_coin_wallets w
        LEFT JOIN platform_coin_lots l ON l.wallet_ref = w.wallet_ref
       WHERE w.account_id IN (${chunk.map(() => "?").join(", ")})
       GROUP BY w.account_id`,
    nowIso(options), ...chunk);
    for (const row of rows) {
      if (!Number.isSafeInteger(row.units) || row.units < 0) {
        fail(503, "source_unavailable");
      }
      balances.set(row.account_id, row.units);
    }
  }
  return balances;
}

async function summaryFor(db, f) {
  const { sql, binds } = filterSql(f);
  const row = await first(db, `
    SELECT COUNT(*) AS total_count,
      SUM(CASE WHEN o.status = 'credited' AND o.currency = 'CNY'
               THEN 1 ELSE 0 END) AS credited_count,
      COALESCE(SUM(CASE WHEN o.status = 'credited' AND o.currency = 'CNY'
                        THEN o.amount_minor ELSE 0 END), 0) AS credited_minor,
      SUM(CASE WHEN o.status = 'credited' AND o.currency = 'CNY'
                    AND o.payment_method = 'wechat_pay'
               THEN 1 ELSE 0 END) AS wechat_count,
      COALESCE(SUM(CASE WHEN o.status = 'credited' AND o.currency = 'CNY'
                          AND o.payment_method = 'wechat_pay'
                        THEN o.amount_minor ELSE 0 END), 0) AS wechat_minor,
      SUM(CASE WHEN o.status = 'credited' AND o.currency = 'CNY'
                    AND o.payment_method = 'alipay'
               THEN 1 ELSE 0 END) AS alipay_count,
      COALESCE(SUM(CASE WHEN o.status = 'credited' AND o.currency = 'CNY'
                          AND o.payment_method = 'alipay'
                        THEN o.amount_minor ELSE 0 END), 0) AS alipay_minor,
      SUM(CASE WHEN o.status IN ('created', 'entry_ready', 'pending')
               THEN 1 ELSE 0 END) AS pending_count,
      SUM(CASE WHEN o.status = 'payment_verified' THEN 1 ELSE 0 END)
        AS payment_verified_count,
      SUM(CASE WHEN o.status = 'failed_no_charge' THEN 1 ELSE 0 END)
        AS failed_count,
      SUM(CASE WHEN o.status = 'expired' THEN 1 ELSE 0 END) AS expired_count,
      SUM(CASE WHEN o.status = 'reconciliation_required' THEN 1 ELSE 0 END)
        AS reconciliation_count
      FROM platform_payment_orders o
      LEFT JOIN platform_accounts a ON a.id = o.account_id
     WHERE ${sql}`, ...binds);
  const count = (v) => {
    const n = v ?? 0;
    if (!Number.isSafeInteger(n) || n < 0) fail(503, "source_unavailable");
    return n;
  };
  const cny = (minor) => `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;
  const creditedMinor = count(row?.credited_minor);
  const wechatMinor = count(row?.wechat_minor);
  const alipayMinor = count(row?.alipay_minor);
  return {
    totalCount: count(row?.total_count),
    creditedCount: count(row?.credited_count),
    creditedAmountCny: cny(creditedMinor),
    creditedAmountMinor: creditedMinor,
    byPaymentMethod: {
      wechat_pay: { creditedCount: count(row?.wechat_count), creditedAmountCny: cny(wechatMinor), creditedAmountMinor: wechatMinor },
      alipay: { creditedCount: count(row?.alipay_count), creditedAmountCny: cny(alipayMinor), creditedAmountMinor: alipayMinor },
    },
    pendingPaymentCount: count(row?.pending_count),
    paymentVerifiedCount: count(row?.payment_verified_count),
    failedCount: count(row?.failed_count),
    expiredCount: count(row?.expired_count),
    reconciliationRequiredCount: count(row?.reconciliation_count),
  };
}

const DEFINITIONS = Object.freeze({
  dateBasis: "order_created_at",
  revenueBasis: "status_credited_only_sibling_unpaid_not_counted",
  paidAtBasis: "earliest_payment_succeeded_receipt_accepted_at",
  creditedBasis: "coin_ledger_credit_entry_on_wallet_lot",
  balanceBasis: "current_spendable_available_units_bonus_expired_excluded_held_pending_excluded",
  emailBasis: "masked_for_all_actors_raw_never_in_response_q_oracle_same_as_user_monitor",
  snapshotBasis: "separate_queries_not_single_snapshot",
});

async function listOrders(db, url, options) {
  const f = parseFilters(url, options, { paged: true });
  let afterCreatedAt = null;
  let afterOrderId = null;
  if (f.cursorRaw !== undefined) {
    const cursor = decodeCursor(f.cursorRaw, ["createdAt", "orderId"]);
    // Cursor carries the raw stored created_at (legacy rows may
    // lack millis); string comparison must match ORDER BY exactly.
    if (typeof cursor.createdAt !== "string" || !isoOrNull(cursor.createdAt)
        || typeof cursor.orderId !== "string" || !cursor.orderId
        || cursor.orderId.length > 128) {
      fail(400, "invalid_query");
    }
    afterCreatedAt = cursor.createdAt;
    afterOrderId = cursor.orderId;
  }
  const { sql, binds } = filterSql(f);
  const rows = await all(db, `
    ${ROW_SELECT}
     WHERE ${sql}
       AND (? IS NULL OR o.created_at < ?
            OR (o.created_at = ? AND o.payment_order_ref < ?))
     ORDER BY o.created_at DESC, o.payment_order_ref DESC
     LIMIT ?`,
  ...binds, afterCreatedAt, afterCreatedAt, afterCreatedAt, afterOrderId,
  f.limit + 1);
  const hasMore = rows.length > f.limit;
  const page = hasMore ? rows.slice(0, f.limit) : rows;
  const balances = await balancesFor(db, page.map((r) => r.account_id), options);
  const credited = await creditedFor(db, page.map((r) => r.wallet_lot_ref));
  const items = page.map((row) => projectRow(row, balances, credited));
  const lastRow = page[page.length - 1];
  const last = items[items.length - 1];
  return jsonResponse(200, {
    schemaVersion: "admin-recharge-ledger/v1",
    generatedAt: nowIso(options),
    filters: {
      from: f.from, to: f.to, allTime: f.allTime, status: f.statuses,
      paymentMethod: f.paymentMethod,
      amountMinCny: f.amountMinMinor === null ? null
        : `${Math.floor(f.amountMinMinor / 100)}.${String(f.amountMinMinor % 100).padStart(2, "0")}`,
      amountMaxCny: f.amountMaxMinor === null ? null
        : `${Math.floor(f.amountMaxMinor / 100)}.${String(f.amountMaxMinor % 100).padStart(2, "0")}`,
      q: f.search === null ? null : "applied",
    },
    definitions: { ...DEFINITIONS },
    summary: await summaryFor(db, f),
    items,
    nextCursor: hasMore && last
      ? encodeCursor({ createdAt: lastRow.created_at, orderId: last.orderId })
      : null,
  });
}

function csvCell(value) {
  if (value === null || value === undefined) return "";
  let text = String(value);
  // Spreadsheet formula-injection guard, including leading
  // whitespace/tab before the formula sigil (some spreadsheet apps
  // trim it and still evaluate the cell).
  if (/^[\s]*[=+\-@]/.test(text) || /^[\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

async function exportOrders(db, url, options, actor) {
  // Friction-level gate (see header): admin/super_admin only.
  // Production actors always carry a normalized supportRole, so a
  // missing/unknown role is not a real session shape — fail closed.
  const role = actor?.supportRole;
  if (role !== "admin" && role !== "super_admin") {
    return bareError(403, "recharge_export_forbidden");
  }
  const f = parseFilters(url, options, { paged: false });
  const { sql, binds } = filterSql(f);
  const rows = await all(db, `
    ${ROW_SELECT}
     WHERE ${sql}
     ORDER BY o.created_at DESC, o.payment_order_ref DESC
     LIMIT ?`, ...binds, EXPORT_MAX_ROWS + 1);
  if (rows.length > EXPORT_MAX_ROWS) {
    // Frontend:提示缩小日期/筛选范围后重试。
    return bareError(413, "export_too_large");
  }
  const balances = await balancesFor(db, rows.map((r) => r.account_id), options);
  const credited = await creditedFor(db, rows.map((r) => r.wallet_lot_ref));
  const items = rows.map((row) => projectRow(row, balances, credited));
  const header = [
    "order_id", "account_id", "email_masked", "amount_cny", "amount_minor",
    "currency", "expected_coins", "credited_coins", "payment_method",
    "status", "created_at", "paid_at", "credited_at",
    "current_balance_coins", "provider_order_ref",
  ];
  const lines = [header.join(",")];
  for (const item of items) {
    lines.push([
      item.orderId, item.accountId, item.email, item.amountCny,
      item.amountMinor, item.currency, item.expectedCoins,
      item.creditedCoins, item.paymentMethod, item.status, item.createdAt,
      item.paidAt, item.creditedAt, item.currentBalanceCoins,
      item.providerOrderRef,
    ].map(csvCell).join(","));
  }
  const stamp = nowIso(options).slice(0, 10).replaceAll("-", "");
  return new Response(`\uFEFF${lines.join("\r\n")}\r\n`, {
    status: 200,
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "cache-control": "no-store",
      "content-disposition":
        `attachment; filename="recharge-ledger-${stamp}.csv"`,
    },
  });
}

// Returns a Response for /api/admin/recharge-ledger/*, or null when
// the path is outside this module. Caller has already authenticated
// the Admin actor (requireAdmin).
export async function handleAdminRechargeLedger(request, db, url, options, actor) {
  const { pathname } = url;
  if (pathname !== "/api/admin/recharge-ledger/orders"
      && pathname !== "/api/admin/recharge-ledger/orders/export.csv") {
    if (pathname === "/api/admin/recharge-ledger"
        || pathname.startsWith("/api/admin/recharge-ledger/")) {
      return bareError(404, "not_found");
    }
    return null;
  }
  if (request.method !== "GET") return bareError(405, "method_not_allowed");
  try {
    return pathname.endsWith("/export.csv")
      ? await exportOrders(db, url, options, actor)
      : await listOrders(db, url, options);
  } catch (error) {
    if (error && typeof error.status === "number" && typeof error.code === "string") {
      return bareError(error.status, error.code);
    }
    return bareError(503, "source_unavailable");
  }
}
