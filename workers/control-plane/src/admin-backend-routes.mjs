// Admin backend read routes on the Worker (/api/admin/*), mirroring the
// BWH Express handlers and the Admin frontend client parsers:
//   GET /api/admin-auth/session | POST /api/admin-auth/logout
//   GET /api/admin/overview
//   GET /api/admin/operations/dashboard-summary
//   GET /api/admin/platform/accounts | entitlements
//   GET /api/admin/platform/subscription-usage-monitor
//   GET /api/admin/platform/traffic-collector-status
//   GET /api/admin/platform/node-traffic (node-traffic data layer)
//   GET /api/admin/platform/metering/cost-multiplier
//     (dynamic cost multiplier, internal cost only;
//     admin-cost-multiplier-routes.mjs, ops.read/node.read gate)
//   GET /api/admin/platform/user-monitor/growth | accounts | registrations
//   GET /api/admin/platform/user-monitor/stats
//     accounts accepts q (server-side email/id substring, including
//     the stored masked email label), view (registered|issued|other|
//     all; the registered view is the user-management default),
//     source (self_service|authority_portal|admin_generated|
//     system_issuance|other), status, subscription
//     (usable|no_usable|expiring_7d), accountId (exact lookup, crosses
//     views), cursor, limit. View/source/status/subscription filter
//     in SQL before pagination; items carry the masked email label,
//     derived source/view, pending-source-verification flag and a
//     server-side batch summary, never the raw email.
//   GET /api/admin/platform/user-monitor/accounts/:id/coins | traffic
//   GET /api/admin/platform/user-monitor/accounts/:id/detail
//     read-only drawer data (overview/subscriptions/wallet summary/
//     support linkage state); wallet+orders detail stays on the
//     coins and user-commerce endpoints
//   GET /api/admin/platform/user-monitor/usage-ledger-summary
//   POST /api/admin/platform/user-monitor/accounts/:id/disable|enable
//   POST /api/admin/platform/user-monitor/accounts/batch-disable|batch-enable
//     soft disable only (admin-user-account-routes.mjs); protected
//     accounts are refused/skipped, never hard-deleted
//   GET /api/admin/user-commerce/orders | ledger | share-users | settlement
//   GET /api/admin/recharge-ledger/orders | orders/export.csv
//     (site-wide recharge流水; admin-recharge-ledger-routes.mjs)
//   GET /api/admin/third-party-subscriptions/distribution | sources
//   GET /api/admin/third-party-subscriptions/sources/:id/nodes
// Distribution/third-party writes live in admin-distribution-routes.mjs.
//
// Data comes from D1 (CONTROL_DB) only. Fields with no D1 source are
// reported honestly unavailable/empty (traffic collector status, the
// dashboard not-connected metrics, overview node summaries), never
// fabricated. Missing tables fail closed 503, never empty success.

import {
  AdminRouteError, all, bareError, canonicalIsoOrFail, decodeCursor,
  encodeCursor, fail, first, jsonResponse, nowIso, parseIsoQuery,
  parseLimit, queryObject, requireAdmin, safeAdd, safeCount,
} from "./admin-backend-shared.mjs";
import { handleAdminDistribution } from "./admin-distribution-routes.mjs";
import { handleAdminSubscriptionLinks } from "./admin-subscription-link-routes.mjs";
import { handleAdminRechargeLedger } from "./admin-recharge-ledger-routes.mjs";
import { nodeTrafficSummary } from "./admin-node-traffic-routes.mjs";
import { handleAdminNodes } from "./admin-node-routes.mjs";
import { handleAdminOpsAlerts } from "./admin-ops-alert-routes.mjs";
import { handleAdminCostMultiplier }
  from "./admin-cost-multiplier-routes.mjs";
import { handleAdminCostMultiplierOverrides }
  from "./admin-cost-multiplier-override-routes.mjs";
import { handleAdminSlopeBilling }
  from "./admin-slope-billing-routes.mjs";
import { handleAdminUserAccounts } from "./admin-user-account-routes.mjs";
import { handleAdminUserGrants } from "./admin-user-grant-routes.mjs";
import {
  EMAIL_DISPLAY_FALLBACK, maskEmail,
} from "../../../shared/domain/security/email-masking.mjs";

const DAY_MS = 86400000;
const REF = /^[A-Za-z0-9._:-]{1,128}$/;
const ACCOUNT_STATUSES = new Set(["active", "suspended", "disabled"]);
const WALLET_STATUSES = new Set(["active", "frozen", "closed"]);
const COIN_TYPES = new Set(["paid_coins", "bonus_coins", "reward_coins"]);
const LEDGER_CATEGORIES = new Set([
  "credit", "pending_to_reversed", "available_to_reversed",
  "pending_to_available", "available_to_held", "held_to_available",
  "held_to_consumed", "held_to_expired", "available_to_expired",
  "giftcard_purchase_debit",
]);
// Registered population (user management phase 1): every registration
// source account creation writes -- portal password, Cognito
// self-registration and authority portal. This is the same set the
// account directory classifies as self_service + authority_portal,
// so growth/stats numbers and the registered view list always agree.
// (Previously growth counted only self_service_portal, which made
// the production registered count permanently zero.)
const REGISTERED_REGISTRATION_SOURCES = [
  "self_service_portal", "self_service_cognito", "authority_portal",
];
function registeredSourceSql(column = "metadata_json") {
  return `(json_valid(${column})
        AND json_extract(${column}, '$.registrationSource')
            IN ('self_service_portal', 'self_service_cognito',
                'authority_portal'))`;
}
const REGISTRATION_SOURCE_SQL = `
  CASE WHEN json_valid(metadata_json)
        AND json_extract(metadata_json, '$.registrationSource')
             IN ('self_service_portal', 'self_service_cognito',
                 'authority_portal')
       THEN json_extract(metadata_json, '$.registrationSource')
       ELSE 'other' END`;

// Account origin, derived only from fields account creation actually
// writes (metadata.registrationSource / metadata.source):
//   self_service    portal password registration or Cognito
//                   self-registration (registration-routes.mjs)
//   authority_portal authority (Cognito) registration
//   admin_generated the admin-generated-links system account
//   system_issuance operator CLI subscription issuance
//   other           everything else (initial/lead/legacy accounts;
//                   gift-card claims bind to an existing account and
//                   never create one, so there is no gift-card origin)
const ACCOUNT_SOURCES = new Set([
  "self_service", "authority_portal", "admin_generated",
  "system_issuance", "other",
]);
const ACCOUNT_SOURCE_SQL = `
  CASE
    WHEN json_valid(metadata_json)
     AND json_extract(metadata_json, '$.registrationSource')
         IN ('self_service_portal', 'self_service_cognito')
      THEN 'self_service'
    WHEN json_valid(metadata_json)
     AND json_extract(metadata_json, '$.registrationSource')
         = 'authority_portal'
      THEN 'authority_portal'
    WHEN json_valid(metadata_json)
     AND json_extract(metadata_json, '$.source') = 'admin_generated_link'
      THEN 'admin_generated'
    WHEN json_valid(metadata_json)
     AND json_extract(metadata_json, '$.source')
         IN ('platform-plan-subscription', 'platform-issue-subscription')
      THEN 'system_issuance'
    ELSE 'other'
  END`;

// User-management directory views (phase 1): registered is the
// default view; issued accounts are the system accounts created for
// admin/system subscription issuance; other keeps historical or
// unclassified records searchable. Switching views never deletes,
// migrates or merges accounts.
const ACCOUNT_VIEWS = {
  registered: ["self_service", "authority_portal"],
  issued: ["admin_generated", "system_issuance"],
  other: ["other"],
  all: ["self_service", "authority_portal", "admin_generated",
    "system_issuance", "other"],
};
function accountViewOf(source) {
  if (source === "self_service" || source === "authority_portal") {
    return "registered";
  }
  if (source === "admin_generated" || source === "system_issuance") {
    return "issued";
  }
  return "other";
}
// Yi 2026-12-29: accounts with a stored masked email but no source
// marker stay in the other view carrying a pending-verification
// flag; they are not counted as registered until verified.
function pendingSourceVerification(source, metadata) {
  return source === "other"
    && typeof metadata.displayEmailMasked === "string"
    && metadata.displayEmailMasked.includes("***@");
}
const PENDING_VERIFICATION_SQL = `(${ACCOUNT_SOURCE_SQL} = 'other'
    AND json_valid(metadata_json)
    AND json_extract(metadata_json, '$.displayEmailMasked')
        LIKE '%***@%')`;

// Free-text account search: matched server-side against the account id
// and the stored login/display email refs; the raw email never leaves
// the server (list items carry only the masked label). LIKE wildcards
// in the query are escaped so %/_ match literally.
function parseAccountSearch(value) {
  if (value === undefined) return null;
  if (typeof value !== "string") fail(400, "invalid_query");
  const text = value.trim().toLowerCase();
  if (!text) return null;
  if (text.length > 128 || /[\u0000-\u001f\u007f]/.test(text)) {
    fail(400, "invalid_query");
  }
  return `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

const ACCOUNT_SEARCH_SQL = `(
       lower(id) LIKE ? ESCAPE '\\'
    OR lower(owner_ref) LIKE ? ESCAPE '\\'
    OR (json_valid(metadata_json) AND (
          lower(coalesce(json_extract(metadata_json, '$.loginRef'), ''))
            LIKE ? ESCAPE '\\'
       OR lower(coalesce(json_extract(metadata_json, '$.displayRef'), ''))
            LIKE ? ESCAPE '\\'
       OR lower(coalesce(
            json_extract(metadata_json, '$.displayEmailMasked'), ''))
            LIKE ? ESCAPE '\\'
    ))
  )`;

function envelope(options, fields) {
  return {
    schemaVersion: "admin-user-monitor/v1",
    generatedAt: nowIso(options),
    ...fields,
  };
}

function requireRef(value) {
  if (typeof value !== "string" || !REF.test(value)) fail(400, "invalid_query");
  return value;
}

function sourceRef(value) {
  if (typeof value !== "string" || !REF.test(value)) fail(503, "source_unavailable");
  return value;
}

function parseRange(query) {
  if (!Object.hasOwn(query, "from") || !Object.hasOwn(query, "to")) {
    fail(400, "invalid_query");
  }
  const from = parseIsoQuery(query.from);
  const to = parseIsoQuery(query.to);
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  if (!(fromMs < toMs) || toMs - fromMs > 31 * DAY_MS) fail(400, "invalid_query");
  return { from, to };
}

// Asia/Shanghai day boundaries (fixed UTC+8, no DST): growth and
// today-new statistics split days at Shanghai midnight, matching
// the registered view list conditions.
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
function shanghaiDayStartMs(ms) {
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS);
  return Date.UTC(
    shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(),
  ) - SHANGHAI_OFFSET_MS;
}
function shanghaiDayLabel(dayStartMs) {
  return new Date(dayStartMs + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}
// Shanghai days intersecting [from, to): each entry is the day's
// start instant (ISO) plus its Shanghai calendar label.
function shanghaiDayList(fromIso, toIso) {
  const end = Date.parse(toIso);
  const days = [];
  for (let time = shanghaiDayStartMs(Date.parse(fromIso));
       time < end; time += DAY_MS) {
    days.push({ at: new Date(time).toISOString(), day: shanghaiDayLabel(time) });
    if (days.length > 32) fail(503, "source_unavailable");
  }
  return days;
}

async function growthBody(db, from, to) {
  const rows = await all(db, `
    SELECT substr(datetime(created_at, '+8 hours'), 1, 10) AS day_label,
           SUM(CASE WHEN ${registeredSourceSql()} THEN 1 ELSE 0 END)
             AS registered_count,
           SUM(CASE WHEN ${registeredSourceSql()} THEN 0 ELSE 1 END)
             AS other_created_count
      FROM platform_accounts
     WHERE created_at >= ? AND created_at < ?
     GROUP BY day_label ORDER BY day_label`, from, to);
  const days = shanghaiDayList(from, to);
  const allowed = new Set(days.map((entry) => entry.day));
  const byDay = new Map();
  for (const row of rows) {
    if (!allowed.has(row.day_label) || byDay.has(row.day_label)) {
      fail(503, "source_unavailable");
    }
    byDay.set(row.day_label, {
      registeredCount: safeCount(row.registered_count),
      otherCreatedCount: safeCount(row.other_created_count),
    });
  }
  const points = days.map(({ at, day }) => ({
    at,
    day,
    registeredCount: byDay.get(day)?.registeredCount ?? 0,
    otherCreatedCount: byDay.get(day)?.otherCreatedCount ?? 0,
  }));
  let registeredCount = 0;
  let otherCreatedCount = 0;
  for (const point of points) {
    registeredCount = safeAdd(registeredCount, point.registeredCount);
    otherCreatedCount = safeAdd(otherCreatedCount, point.otherCreatedCount);
  }
  return {
    from, to, timezone: "Asia/Shanghai",
    registeredSources: [...REGISTERED_REGISTRATION_SOURCES],
    registeredCount, otherCreatedCount, points,
  };
}

async function tenantCounts(db, options) {
  const now = nowIso(options);
  const expiringUntil = new Date(Date.parse(now) + 7 * DAY_MS).toISOString();
  // First-pull activation (Yi 2026-12-28): a pending-activation
  // tenant inside its 90-day window is 未激活, never 有效/即将过期 --
  // its expires_at is only a placeholder window and the countdown
  // has not started. Past the deadline (or voided) it reads expired.
  // The LEFT JOIN tolerates pre-0037 databases via the catch below.
  let row;
  try {
    row = await first(db, `
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN t.status = 'active' AND t.expires_at > ?
                     AND COALESCE(act.state, 'activated') = 'activated'
                    THEN 1 ELSE 0 END) AS active,
           SUM(CASE WHEN t.status = 'active' AND t.expires_at > ?
                     AND t.expires_at <= ?
                     AND COALESCE(act.state, 'activated') = 'activated'
                    THEN 1 ELSE 0 END) AS expiring,
           SUM(CASE WHEN t.status = 'disabled'
                      OR (t.status = 'active' AND t.expires_at <= ?
                          AND COALESCE(act.state, 'activated') = 'activated')
                      OR (t.status = 'active' AND (act.state = 'voided'
                          OR (act.state = 'pending'
                              AND act.activation_deadline_at <= ?)))
                    THEN 1 ELSE 0 END) AS disabled_or_expired,
           SUM(CASE WHEN t.status = 'disabled' THEN 1 ELSE 0 END) AS disabled,
           SUM(CASE WHEN (t.status = 'active' AND t.expires_at <= ?
                          AND COALESCE(act.state, 'activated') = 'activated')
                      OR (t.status = 'active' AND (act.state = 'voided'
                          OR (act.state = 'pending'
                              AND act.activation_deadline_at <= ?)))
                    THEN 1 ELSE 0 END) AS expired,
           SUM(CASE WHEN t.status = 'active' AND act.state = 'pending'
                     AND act.activation_deadline_at > ?
                    THEN 1 ELSE 0 END) AS unactivated
      FROM subscription_tenants t
      LEFT JOIN platform_subscription_activations act
        ON act.tenant_id = t.id`,
    expiringUntil, now, expiringUntil, now, now, now, now, now);
  } catch (error) {
    if (!/no such table/i.test(String(error?.message ?? error))) throw error;
    row = await first(db, `
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN status = 'active' AND expires_at > ? THEN 1 ELSE 0 END) AS active,
           SUM(CASE WHEN status = 'active' AND expires_at > ? AND expires_at <= ? THEN 1 ELSE 0 END) AS expiring,
           SUM(CASE WHEN status = 'disabled' OR (status = 'active' AND expires_at <= ?) THEN 1 ELSE 0 END) AS disabled_or_expired,
           SUM(CASE WHEN status = 'disabled' THEN 1 ELSE 0 END) AS disabled,
           SUM(CASE WHEN status = 'active' AND expires_at <= ? THEN 1 ELSE 0 END) AS expired,
           0 AS unactivated
      FROM subscription_tenants`, expiringUntil, now, expiringUntil, now, now);
  }
  // BWH computeSubscriptionStatus: disabled stays disabled; active past
  // expiry is expired; active within 7 days is expiring (counted in
  // neither active nor disabledOrExpired); otherwise active.
  return {
    total: safeCount(row?.total ?? 0),
    active: safeCount(row?.active ?? 0),
    expiring: safeCount(row?.expiring ?? 0),
    disabled: safeCount(row?.disabled ?? 0),
    expired: safeCount(row?.expired ?? 0),
    disabledOrExpired: safeCount(row?.disabled_or_expired ?? 0),
    unactivated: safeCount(row?.unactivated ?? 0),
  };
}

async function overview(db, options) {
  const counts = await tenantCounts(db, options);
  return jsonResponse(200, {
    ok: true,
    total: counts.total,
    active: counts.active,
    expiring: counts.expiring,
    disabled: counts.disabled,
    expired: counts.expired,
    unactivated: counts.unactivated,
    counts: {
      total: counts.total,
      active: counts.active,
      expiring: counts.expiring,
      disabledOrExpired: counts.disabledOrExpired,
      unactivated: counts.unactivated,
    },
    // Node inventory lives in the BWH host proxy config, not D1. Honest
    // empty/unavailable instead of fabricated node summaries.
    nodes: [],
    distribution: {
      mode: "subscription-v2",
      ready: false,
      eligibleNodes: 0,
      blockedNodes: 0,
      blockers: ["node_inventory_unavailable"],
    },
  });
}

async function dashboardSummary(db, url, options) {
  const query = queryObject(url, new Set(["from", "to"]));
  const hasFrom = Object.hasOwn(query, "from");
  const hasTo = Object.hasOwn(query, "to");
  if (hasFrom !== hasTo) fail(400, "invalid_query");
  let from;
  let to;
  if (hasFrom) {
    ({ from, to } = parseRange(query));
  } else {
    const todayStart = shanghaiDayStartMs(Date.parse(nowIso(options)));
    from = new Date(todayStart - 29 * DAY_MS).toISOString();
    to = new Date(todayStart + DAY_MS).toISOString();
  }
  const counts = await tenantCounts(db, options);
  let registrationGrowth;
  try {
    const body = await growthBody(db, from, to);
    registrationGrowth = {
      availability: "ready",
      timezone: body.timezone,
      definition: "account_created_at",
      from: body.from,
      to: body.to,
      registeredCount: body.registeredCount,
      otherCreatedCount: body.otherCreatedCount,
      points: body.points.map((point) => ({ ...point, coverage: "queried" })),
    };
  } catch (error) {
    if (error instanceof AdminRouteError && error.status === 400) throw error;
    registrationGrowth = { availability: "unavailable" };
  }
  const warnings = [{ code: "source_partial" }];
  if (registrationGrowth.availability === "unavailable") {
    warnings.push({ code: "source_unavailable" });
  }
  const notConnected = { availability: "not_connected" };
  return jsonResponse(200, {
    schemaVersion: "operations-dashboard-summary/v1",
    generatedAt: nowIso(options),
    freshness: "partial",
    sourceState: "implemented_source",
    data: {
      subscriptions: {
        availability: "ready",
        definition: "subscription_tenants",
        total: counts.total,
        active: counts.active,
        expiring: counts.expiring,
        disabledOrExpired: counts.disabledOrExpired,
        unactivated: counts.unactivated,
      },
      registrationGrowth,
      // Collector observation lives on the BWH host; D1 has no source.
      trafficCollector: { availability: "not_connected", observedAt: null },
      platformHealth: notConnected,
      channelCoverage: notConnected,
      freshnessP95: notConnected,
      riskCandidates: notConnected,
    },
    warnings,
    access: { allowed: true, capability: "operations.read", reasonCode: "allowed" },
  });
}

function maskEmailOrKeep(value) {
  if (typeof value !== "string" || !value) return null;
  const at = value.indexOf("@");
  if (at <= 0) return value;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (!domain) return value;
  return `${local.slice(0, 1)}***@${domain}`;
}

// JS mirror of ACCOUNT_SOURCE_SQL for rows already loaded with their
// metadata parsed (platform accounts list).
function accountSourceOf(metadata) {
  if (metadata.registrationSource === "self_service_portal"
      || metadata.registrationSource === "self_service_cognito") {
    return "self_service";
  }
  if (metadata.registrationSource === "authority_portal") {
    return "authority_portal";
  }
  if (metadata.source === "admin_generated_link") return "admin_generated";
  if (metadata.source === "platform-plan-subscription"
      || metadata.source === "platform-issue-subscription") {
    return "system_issuance";
  }
  return "other";
}

function metadataOf(row) {
  try {
    const parsed = JSON.parse(row.metadata_json ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function textOrNull(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function entitlementUsable(row, nowMs) {
  if (row.status !== "active") return false;
  // First-pull pending/voided: placeholder window is not usable
  // (countdown not started / voided), Yi 2026-12-28.
  if (row.activation_state && row.activation_state !== "activated") {
    return false;
  }
  const validUntil = Date.parse(row.valid_until ?? "");
  if (Number.isNaN(validUntil) || validUntil <= nowMs) return false;
  const validFrom = Date.parse(row.valid_from ?? "");
  return Number.isNaN(validFrom) || validFrom <= nowMs;
}

async function platformAccounts(db, url, options) {
  const query = queryObject(url, new Set(["search", "q", "status", "source"]));
  const search = textOrNull(query.search ?? query.q)?.toLowerCase() ?? null;
  const status = textOrNull(query.status);
  const source = query.source === undefined ? null : query.source;
  if (source !== null && !ACCOUNT_SOURCES.has(source)) fail(400, "invalid_query");
  const rows = await all(db, `
    SELECT a.id, a.owner_ref, a.status, a.created_at, a.updated_at, a.metadata_json,
           COUNT(e.id) AS entitlement_count
      FROM platform_accounts a
      LEFT JOIN platform_entitlements e ON e.account_id = a.id
     WHERE (? IS NULL OR a.status = ?)
     GROUP BY a.id
     ORDER BY a.created_at ASC, a.id ASC
     LIMIT 1000`, status, status);
  const entitlements = await all(db, `
    SELECT e.account_id, e.status, e.valid_from, e.valid_until,
           act.state AS activation_state
      FROM platform_entitlements e
      LEFT JOIN platform_subscription_activations act
        ON act.entitlement_id = e.id
     LIMIT 5000`).catch(async (error) => {
    if (!/no such table/i.test(String(error?.message ?? error))) throw error;
    return all(db, `
      SELECT account_id, status, valid_from, valid_until,
             NULL AS activation_state
        FROM platform_entitlements LIMIT 5000`);
  });
  const nowMs = Date.parse(nowIso(options));
  const usableByAccount = new Map();
  for (const row of entitlements) {
    if (entitlementUsable(row, nowMs)) {
      usableByAccount.set(row.account_id, (usableByAccount.get(row.account_id) ?? 0) + 1);
    }
  }
  const items = [];
  for (const row of rows) {
    const metadata = metadataOf(row);
    const storedMasked = textOrNull(metadata.displayEmailMasked);
    const maskedDisplay = storedMasked && storedMasked.includes("***@") ? storedMasked : null;
    const loginRef = textOrNull(metadata.loginRef);
    const displayName = maskedDisplay ?? maskEmailOrKeep(
      textOrNull(metadata.displayRef) ?? textOrNull(metadata.displayName)
        ?? loginRef ?? textOrNull(row.owner_ref) ?? row.id,
    ) ?? row.id;
    const item = {
      id: row.id,
      type: "platform_account_summary",
      leadId: textOrNull(metadata.leadId),
      status: row.status,
      organization: textOrNull(metadata.organization),
      email: maskedDisplay ?? (loginRef ? maskEmailOrKeep(loginRef) : null),
      source: accountSourceOf(metadata),
      displayName,
      entitlementCount: safeCount(row.entitlement_count ?? 0),
      usableEntitlementCount: usableByAccount.get(row.id) ?? 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    // Search matches the raw login/display email and account id
    // server-side; the returned item stays masked-only.
    if (source && item.source !== source) continue;
    if (search && !JSON.stringify(item).toLowerCase().includes(search)
        && ![row.id, row.owner_ref, loginRef, textOrNull(metadata.displayRef)]
          .some((value) => value?.toLowerCase().includes(search))) continue;
    items.push(item);
  }
  return jsonResponse(200, { items });
}

async function platformEntitlements(db, url, options) {
  const query = queryObject(url, new Set(["accountId"]));
  const accountId = textOrNull(query.accountId);
  const rows = await all(db, `
    SELECT e.id, e.account_id, e.plan, e.status, e.valid_from, e.valid_until,
           e.max_devices, e.traffic_limit_bytes, e.created_at, e.updated_at,
           act.state AS activation_state
      FROM platform_entitlements e
      LEFT JOIN platform_subscription_activations act
        ON act.entitlement_id = e.id
     WHERE (? IS NULL OR e.account_id = ?)
     ORDER BY e.created_at ASC, e.id ASC
     LIMIT 1000`, accountId, accountId).catch(async (error) => {
    if (!/no such table/i.test(String(error?.message ?? error))) throw error;
    return all(db, `
      SELECT id, account_id, plan, status, valid_from, valid_until,
             max_devices, traffic_limit_bytes, created_at, updated_at,
             NULL AS activation_state
        FROM platform_entitlements
       WHERE (? IS NULL OR account_id = ?)
       ORDER BY created_at ASC, id ASC
       LIMIT 1000`, accountId, accountId);
  });
  const nowMs = Date.parse(nowIso(options));
  const items = rows.map((row) => {
    const quota = {};
    if (Number.isFinite(Number(row.max_devices))) quota.devices = Number(row.max_devices);
    if (Number.isFinite(Number(row.traffic_limit_bytes))) {
      quota.trafficLimitBytes = Number(row.traffic_limit_bytes);
      if (Number(row.traffic_limit_bytes) > 0) {
        quota.trafficGb = Number(row.traffic_limit_bytes) / (1024 ** 3);
      }
    }
    return {
      id: row.id,
      type: "platform_entitlement_summary",
      accountId: row.account_id,
      status: row.status,
      plan: row.plan,
      usable: entitlementUsable(row, nowMs),
      validUntil: row.valid_until,
      quota,
      trafficLimitBytes: row.traffic_limit_bytes,
      maxDevices: row.max_devices,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });
  return jsonResponse(200, { items });
}

async function usageMonitor(db, url, options) {
  const query = queryObject(url, new Set(["from", "to", "nodeId", "bucket"]));
  let from = null;
  let to = null;
  if (Object.hasOwn(query, "from") || Object.hasOwn(query, "to")) {
    ({ from, to } = parseRange(query));
  }
  const bucket = query.bucket === undefined ? "hour" : query.bucket;
  if (bucket !== "hour" && bucket !== "day") fail(400, "invalid_query");
  const nodeId = query.nodeId === undefined ? null : requireRef(query.nodeId);
  const generatedAt = nowIso(options);
  const rows = await all(db, `
    SELECT e.id AS entitlement_id, e.account_id, e.plan, e.status,
           COALESCE(SUM(r.total_bytes), 0) AS used_bytes,
           COALESCE(SUM(CASE WHEN r.cycle_started_at IS NULL
             THEN r.total_bytes ELSE 0 END), 0) AS legacy_history_bytes,
           MAX(r.last_observed_at) AS last_observed_at,
           COUNT(r.entitlement_id) AS rollup_count
      FROM platform_entitlements e
      LEFT JOIN platform_usage_rollups r ON r.entitlement_id = e.id
     GROUP BY e.id
     ORDER BY e.id ASC
     LIMIT 1000`);
  const items = rows.map((row) => {
    const usedBytes = safeCount(row.used_bytes ?? 0);
    const usageStatus = safeCount(row.rollup_count ?? 0) === 0
      ? "not_collected"
      : usedBytes > 0 ? "measured" : "measured_zero";
    return {
      accountId: row.account_id,
      entitlementId: row.entitlement_id,
      plan: row.plan,
      status: row.status,
      usedBytes,
      // Part of usedBytes that is pre-baseline historical cumulative
      // (display isolation annotation; data untouched).
      legacyHistoryBytes: safeCount(row.legacy_history_bytes ?? 0),
      cycleUnknown: safeCount(row.legacy_history_bytes ?? 0) > 0,
      usageStatus,
      collectionStatus: usageStatus,
      lastUsageObservedAt: row.last_observed_at ?? null,
    };
  });
  const bucketSql = bucket === "hour"
    ? "substr(observed_at, 1, 13) || ':00:00.000Z'"
    : "substr(observed_at, 1, 10) || 'T00:00:00.000Z'";
  const points = await all(db, `
    SELECT ${bucketSql} AS bucket_start,
           SUM(upload_bytes) AS upload_bytes,
           SUM(download_bytes) AS download_bytes,
           SUM(total_bytes) AS used_bytes
      FROM platform_usage_samples
     WHERE (? IS NULL OR observed_at >= ?)
       AND (? IS NULL OR observed_at <= ?)
       AND (? IS NULL OR channel_ref LIKE '%' || ? || '%')
     GROUP BY bucket_start
     ORDER BY bucket_start ASC
     LIMIT 1000`, from, from, to, to, nodeId, nodeId);
  return jsonResponse(200, {
    monitor: {
      type: "subscription_usage_monitor",
      generatedAt,
      filters: {
        accountId: "", plan: "", nodeId: nodeId ?? "", status: "",
        warning: "", from: from ?? "", to: to ?? "", bucket,
      },
      items,
      series: {
        type: "subscription_usage_timeseries",
        range: { from, to, bucket },
        points: points.map((row) => ({
          bucketStart: canonicalIsoOrFail(row.bucket_start),
          uploadBytes: safeCount(row.upload_bytes ?? 0),
          downloadBytes: safeCount(row.download_bytes ?? 0),
          usedBytes: safeCount(row.used_bytes ?? 0),
        })),
      },
      safety: {
        summaryOnly: true,
        rawSubscriptionUrlReturned: false,
        rawSecretReturned: false,
        mutationAllowed: false,
      },
    },
  });
}

function collectorStatus() {
  // Collector observation is produced on the BWH host and has no D1
  // source; report the honest not_configured projection BWH returns
  // when its status store is absent.
  return jsonResponse(200, {
    collectorStatus: {
      type: "traffic_collector_admin_projection",
      schemaVersion: "1",
      availability: "not_configured",
      observedAt: null,
      run: null,
      accounting: null,
      collectors: [],
      producers: [],
      omittedCollectorCount: 0,
      omittedProducerCount: 0,
    },
  });
}

async function userMonitorGrowth(db, url, options) {
  const query = queryObject(url, new Set(["from", "to"]));
  const { from, to } = parseRange(query);
  const body = await growthBody(db, from, to);
  return jsonResponse(200, envelope(options, body));
}

// Registration detail drill-down (Group R): share = registrations
// with a referral attribution binding
// (platform_referral_bindings.referrer_id NOT NULL), organic = the
// rest of the same population growth counts as registeredCount
// (all registered sources, Asia/Shanghai days), so
// share + organic = registeredCount for any window. Emails leave
// only masked (shared email-masking口径: first two local chars +
// ***@domain); a missing/invalid account email is null (the client
// counts those as 未记录), a missing referrer email is the literal
// 未记录邮箱 link label. When the bindings table is absent the
// split cannot be known: fail closed with attribution
// "unavailable" and an empty set, never a fabricated split.
const REGISTRATION_KINDS = new Set(["share", "organic"]);
const MISSING_LINK_LABEL = "未记录邮箱";
const MAX_REGISTRATION_ACCOUNTS = 80;
const MAX_REGISTRATION_LINKS = 40;

function maskedEmailOrNull(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const masked = maskEmail(value);
  return masked === EMAIL_DISPLAY_FALLBACK ? null : masked;
}

function registrationEmail(metadata) {
  return maskedEmailOrNull(metadata.loginRef)
    ?? maskedEmailOrNull(metadata.displayRef);
}

async function userMonitorRegistrations(db, url, options) {
  const query = queryObject(url, new Set(["from", "to", "kind", "day"]));
  const { from, to } = parseRange(query);
  const kind = query.kind;
  if (!REGISTRATION_KINDS.has(kind)) fail(400, "invalid_query");
  let effFrom = from;
  let effTo = to;
  if (query.day !== undefined) {
    const day = parseIsoQuery(query.day);
    // day is a Shanghai day-start instant (16:00:00.000Z of the
    // previous UTC day), as returned in growth points[].at.
    if (!shanghaiDayList(from, to).some((entry) => entry.at === day)) {
      fail(400, "invalid_query");
    }
    const dayEnd = new Date(Date.parse(day) + DAY_MS).toISOString();
    effFrom = from > day ? from : day;
    effTo = to < dayEnd ? to : dayEnd;
  }
  const attributionSql = kind === "share"
    ? "b.referrer_id IS NOT NULL"
    : "b.referrer_id IS NULL";
  // The referrer join is LEFT and on the accounts primary key, so it
  // never multiplies population rows; total/accounts/links share it.
  const populationSql = `
      FROM platform_accounts a
      LEFT JOIN platform_referral_bindings b ON b.account_id = a.id
      LEFT JOIN platform_accounts r ON r.id = b.referrer_id
     WHERE a.created_at >= ? AND a.created_at < ?
       AND ${registeredSourceSql("a.metadata_json")}
       AND ${attributionSql}`;
  let totalRow;
  let accountRows;
  let linkRows = [];
  try {
    totalRow = await first(db, `SELECT COUNT(*) AS total ${populationSql}`,
      effFrom, effTo);
    accountRows = await all(db, `
      SELECT a.id, a.created_at, a.metadata_json,
             r.metadata_json AS referrer_metadata_json
        ${populationSql}
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT ${MAX_REGISTRATION_ACCOUNTS + 1}`, effFrom, effTo);
    if (kind === "share") {
      linkRows = await all(db, `
        SELECT b.referrer_id, r.metadata_json AS referrer_metadata_json,
               COUNT(*) AS count
          ${populationSql}
         GROUP BY b.referrer_id`, effFrom, effTo);
    }
  } catch (error) {
    if (error instanceof AdminRouteError) throw error;
    if (/no such table: platform_referral_bindings/.test(String(error?.message ?? error))) {
      return jsonResponse(200, envelope(options, {
        kind, from: effFrom, to: effTo, attribution: "unavailable",
        total: 0, truncated: false, links: [], accounts: [],
      }));
    }
    throw error;
  }
  const total = safeCount(totalRow?.total ?? 0);
  const accountsTruncated = accountRows.length > MAX_REGISTRATION_ACCOUNTS;
  const accounts = accountRows.slice(0, MAX_REGISTRATION_ACCOUNTS).map((row) => {
    const createdAt = canonicalIsoOrFail(row.created_at);
    if (createdAt < effFrom || createdAt >= effTo) fail(503, "source_unavailable");
    let linkLabel = null;
    if (kind === "share") {
      const referrer = metadataOf({ metadata_json: row.referrer_metadata_json });
      linkLabel = registrationEmail(referrer) ?? MISSING_LINK_LABEL;
    }
    return {
      email: registrationEmail(metadataOf(row)),
      createdAt,
      linkLabel,
    };
  });
  // Aggregate per-referrer counts by masked label: distinct referrers
  // can mask to the same label, and the client requires the link
  // counts to sum to total when not truncated.
  const byLabel = new Map();
  for (const row of linkRows) {
    const referrer = metadataOf({ metadata_json: row.referrer_metadata_json });
    const label = registrationEmail(referrer) ?? MISSING_LINK_LABEL;
    byLabel.set(label, safeAdd(byLabel.get(label) ?? 0, safeCount(row.count)));
  }
  const allLinks = [...byLabel.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((x, y) => y.count - x.count || (x.label < y.label ? -1 : 1));
  const links = allLinks.slice(0, MAX_REGISTRATION_LINKS);
  return jsonResponse(200, envelope(options, {
    kind,
    from: effFrom,
    to: effTo,
    attribution: "ready",
    total,
    truncated: accountsTruncated || allLinks.length > links.length,
    links,
    accounts,
  }));
}

// Usable-entitlement condition shared by the subscription filter,
// stats and batch summary so a metric and its click-through list
// always use identical conditions. Two binds: now, now. A pending
// first-pull activation is not usable (countdown not started) and
// a voided one never is; pre-0037 databases without the activations
// table retry with includeActivation=false.
function usableEntitlementCondition(ent, act, includeActivation) {
  const activation = includeActivation
    ? `AND COALESCE(${act}.state, 'activated') = 'activated'`
    : "";
  return `${ent}.status = 'active' AND ${ent}.valid_until > ?
       AND (${ent}.valid_from IS NULL OR ${ent}.valid_from <= ?)
       ${activation}`;
}
function activationJoin(ent, act, includeActivation) {
  return includeActivation
    ? `LEFT JOIN platform_subscription_activations ${act}
         ON ${act}.entitlement_id = ${ent}.id`
    : "";
}
const SUBSCRIPTION_FILTERS = new Set(["usable", "no_usable", "expiring_7d"]);
// Account-level subscription condition. expiring_7d follows the
// phase-1 rule: still has a usable entitlement, the last usable
// service ends within 7 days, and no confirmed successor (future
// entitlement or pending activation inside its window) exists.
// Long-term and not-yet-activated records are excluded by the
// usable condition itself.
function subscriptionCondition(kind, accountRef, now, expiringUntil, includeActivation) {
  const usableExists = `EXISTS (SELECT 1 FROM platform_entitlements e
      ${activationJoin("e", "act", includeActivation)}
     WHERE e.account_id = ${accountRef}
       AND ${usableEntitlementCondition("e", "act", includeActivation)})`;
  if (kind === "usable") return { sql: usableExists, binds: [now, now] };
  if (kind === "no_usable") {
    return { sql: `NOT ${usableExists}`, binds: [now, now] };
  }
  const pendingSuccessor = includeActivation
    ? `OR (act3.state = 'pending' AND act3.activation_deadline_at > ?)`
    : "";
  const sql = `${usableExists}
    AND COALESCE((SELECT MAX(e2.valid_until) FROM platform_entitlements e2
      ${activationJoin("e2", "act2", includeActivation)}
     WHERE e2.account_id = ${accountRef}
       AND ${usableEntitlementCondition("e2", "act2", includeActivation)}), '')
        <= ?
    AND NOT EXISTS (SELECT 1 FROM platform_entitlements e3
      ${activationJoin("e3", "act3", includeActivation)}
     WHERE e3.account_id = ${accountRef} AND e3.status = 'active'
       AND ((e3.valid_from IS NOT NULL AND e3.valid_from > ?
             AND e3.valid_until > ?)
            ${pendingSuccessor}))`;
  const binds = [now, now, now, now, expiringUntil, now, now];
  if (includeActivation) binds.push(now);
  return { sql, binds };
}
function isMissingActivationsTable(error) {
  return /no such table: platform_subscription_activations/
    .test(String(error?.message ?? error));
}
// Run a query builder that may reference the activations table,
// retrying once without it on pre-0037 databases.
async function withActivationFallback(run) {
  try {
    return await run(true);
  } catch (error) {
    if (!isMissingActivationsTable(error)) throw error;
    return run(false);
  }
}

// Issued-subscription display names for directory/detail rows
// that carry no email: the name is the tenant label the admin
// typed at issuance time, reached through the same issuance
// request -> link -> tenant join the subscription-link list uses.
// Latest request/link wins per account. Ids are chunked at 90:
// D1 caps bound parameters at 100 per statement and a full
// directory page can carry 100 ids (R1).
async function issuedSubscriptionNames(db, accountIds) {
  const names = new Map();
  for (let i = 0; i < accountIds.length; i += 90) {
    const chunk = accountIds.slice(i, i + 90);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = await all(db, `
    SELECT q.account_id AS account_id, t.display_name AS display_name
      FROM platform_issuance_requests q
      JOIN platform_issued_subscription_links l ON l.request_id = q.id
      JOIN subscription_tenants t ON t.id = l.tenant_ref
     WHERE q.account_id IN (${placeholders})
       AND t.display_name IS NOT NULL AND t.display_name <> ''
     ORDER BY q.created_at DESC, l.created_at DESC, l.id DESC`, ...chunk);
    for (const row of rows) {
      if (!names.has(row.account_id)) {
        const name = textOrNull(row.display_name);
        if (name) names.set(row.account_id, name);
      }
    }
  }
  return names;
}

// Server-side batch summary for one directory page: two grouped
// queries for the whole page, never one request per row. Usage
// state distinguishes not collected / measured zero / measured;
// it is never an online/login signal.
async function accountBatchSummary(db, ids, now) {
  const summary = new Map(ids.map((id) => [id, {
    entitlementCount: 0,
    usableEntitlementCount: 0,
    subscriptionState: "none",
    nearestExpiryAt: null,
    lastUsableExpiryAt: null,
    usageState: "not_collected",
    usedBytesTotal: null,
    lastUsageObservedAt: null,
  }]));
  if (ids.length === 0) return summary;
  // D1 caps bound parameters at 100 per statement; the entitlement
  // summary binds 6 timestamps plus the page ids, so chunk ids at
  // 90 to stay inside the budget on a full 100-account page (R1).
  const entitlementRows = [];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const placeholders = chunk.map(() => "?").join(", ");
    entitlementRows.push(...await withActivationFallback((includeActivation) =>
      all(db, `
    SELECT e.account_id, COUNT(*) AS entitlement_count,
           SUM(CASE WHEN ${usableEntitlementCondition("e", "act", includeActivation)}
                    THEN 1 ELSE 0 END) AS usable_count,
           MIN(CASE WHEN ${usableEntitlementCondition("e", "act", includeActivation)}
                    THEN e.valid_until END) AS nearest_expiry,
           MAX(CASE WHEN ${usableEntitlementCondition("e", "act", includeActivation)}
                    THEN e.valid_until END) AS last_expiry
      FROM platform_entitlements e
      ${activationJoin("e", "act", includeActivation)}
     WHERE e.account_id IN (${placeholders})
     GROUP BY e.account_id`,
      now, now, now, now, now, now, ...chunk)));
  }
  for (const row of entitlementRows) {
    const entry = summary.get(row.account_id);
    if (!entry) continue;
    entry.entitlementCount = safeCount(row.entitlement_count ?? 0);
    entry.usableEntitlementCount = safeCount(row.usable_count ?? 0);
    entry.subscriptionState = entry.usableEntitlementCount > 0
      ? "usable" : entry.entitlementCount > 0 ? "not_usable" : "none";
    entry.nearestExpiryAt = row.nearest_expiry ?? null;
    entry.lastUsableExpiryAt = row.last_expiry ?? null;
  }
  let usageRows = [];
  try {
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const placeholders = chunk.map(() => "?").join(", ");
      usageRows.push(...await all(db, `
    SELECT account_id, COUNT(*) AS rollup_count,
           COALESCE(SUM(total_bytes), 0) AS used_bytes,
           MAX(last_observed_at) AS last_observed_at
      FROM platform_usage_rollups
     WHERE account_id IN (${placeholders})
     GROUP BY account_id`, ...chunk));
    }
  } catch (error) {
    if (!/no such table/i.test(String(error?.message ?? error))) throw error;
  }
  for (const row of usageRows) {
    const entry = summary.get(row.account_id);
    if (!entry || safeCount(row.rollup_count ?? 0) === 0) continue;
    const used = safeCount(row.used_bytes ?? 0);
    entry.usedBytesTotal = used;
    entry.usageState = used > 0 ? "measured" : "measured_zero";
    entry.lastUsageObservedAt = row.last_observed_at ?? null;
  }
  return summary;
}

async function userMonitorAccounts(db, url, options) {
  const query = queryObject(url, new Set([
    "accountId", "status", "source", "view", "subscription",
    "q", "cursor", "limit", "excludeDisabled",
  ]));
  const accountId = query.accountId === undefined ? null : requireRef(query.accountId);
  const status = query.status === undefined ? null : query.status;
  if (status !== null && !ACCOUNT_STATUSES.has(status)) fail(400, "invalid_query");
  // Directory default-hide (2026-12-31): excludeDisabled=1 filters
  // soft-disabled accounts in SQL, before totalCount and cursor
  // pagination, so page sizes stay full. Only 1/true enable it;
  // 0/false are explicit no-ops, anything else is invalid_query.
  if (query.excludeDisabled !== undefined
      && !["1", "true", "0", "false"].includes(query.excludeDisabled)) {
    fail(400, "invalid_query");
  }
  const excludeDisabled = ["1", "true"].includes(query.excludeDisabled);
  const source = query.source === undefined ? null : query.source;
  if (source !== null && !ACCOUNT_SOURCES.has(source)) fail(400, "invalid_query");
  const view = query.view === undefined ? null : query.view;
  if (view !== null && !Object.hasOwn(ACCOUNT_VIEWS, view)) {
    fail(400, "invalid_query");
  }
  const subscription = query.subscription === undefined ? null : query.subscription;
  if (subscription !== null && !SUBSCRIPTION_FILTERS.has(subscription)) {
    fail(400, "invalid_query");
  }
  const search = parseAccountSearch(query.q);
  const limit = parseLimit(query.limit);
  let afterCreatedAt = null;
  let afterId = null;
  if (query.cursor !== undefined) {
    const cursor = decodeCursor(query.cursor, ["createdAt", "id"]);
    afterCreatedAt = canonicalIsoOrFail(cursor.createdAt, "invalid_query");
    if (typeof cursor.createdAt !== "string"
        || new Date(cursor.createdAt).toISOString() !== cursor.createdAt) {
      fail(400, "invalid_query");
    }
    afterId = requireRef(cursor.id);
  }
  const now = nowIso(options);
  const expiringUntil = new Date(Date.parse(now) + 7 * DAY_MS).toISOString();
  // Exact-ID lookup crosses views: a precise accountId is returned
  // regardless of the current view/source/subscription filter, so
  // support can open an account found outside the default view.
  // Free-text q stays inside the selected view (no silent widening).
  const exact = accountId !== null;
  const buildWhere = (includeActivation) => {
    const conditions = [];
    const binds = [];
    if (exact) {
      conditions.push("id = ?");
      binds.push(accountId);
    } else {
      if (view !== null && view !== "all") {
        const sources = ACCOUNT_VIEWS[view]
          .map((value) => `'${value}'`).join(", ");
        conditions.push(`${ACCOUNT_SOURCE_SQL} IN (${sources})`);
      }
      if (source !== null) {
        conditions.push(`${ACCOUNT_SOURCE_SQL} = ?`);
        binds.push(source);
      }
      if (subscription !== null) {
        const condition = subscriptionCondition(
          subscription, "platform_accounts.id", now, expiringUntil,
          includeActivation,
        );
        conditions.push(condition.sql);
        binds.push(...condition.binds);
      }
    }
    if (status !== null) {
      conditions.push("status = ?");
      binds.push(status);
    }
    if (excludeDisabled) {
      conditions.push("status <> 'disabled'");
    }
    if (search !== null) {
      conditions.push(ACCOUNT_SEARCH_SQL);
      binds.push(search, search, search, search, search);
    }
    return {
      sql: conditions.length ? `WHERE ${conditions.join(" AND ")}` : "",
      binds,
    };
  };
  const { totalCount, rows } = await withActivationFallback(
    async (includeActivation) => {
      const where = buildWhere(includeActivation);
      const totalRow = await first(db, `
        SELECT COUNT(*) AS total FROM platform_accounts ${where.sql}`,
      ...where.binds);
      const cursorSql = afterCreatedAt === null ? ""
        : `${where.sql ? "AND" : "WHERE"}
           (created_at < ? OR (created_at = ? AND id < ?))`;
      const pageRows = await all(db, `
        SELECT id, owner_ref, status, created_at, metadata_json,
               ${REGISTRATION_SOURCE_SQL} AS registration_source,
               ${ACCOUNT_SOURCE_SQL} AS account_source
          FROM platform_accounts
          ${where.sql} ${cursorSql}
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      ...where.binds,
      ...(afterCreatedAt === null
        ? [] : [afterCreatedAt, afterCreatedAt, afterId]),
      limit + 1);
      return { totalCount: safeCount(totalRow?.total ?? 0), rows: pageRows };
    },
  );
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const summaries = await accountBatchSummary(
    db, page.map((row) => row.id), now,
  );
  const items = page.map((row) => {
    if (!ACCOUNT_STATUSES.has(row.status)) fail(503, "source_unavailable");
    if (row.registration_source !== "other"
        && !REGISTERED_REGISTRATION_SOURCES.includes(row.registration_source)) {
      fail(503, "source_unavailable");
    }
    if (!ACCOUNT_SOURCES.has(row.account_source)) fail(503, "source_unavailable");
    const metadata = metadataOf(row);
    const storedMasked = typeof metadata.displayEmailMasked === "string"
      && metadata.displayEmailMasked.includes("***@")
      ? metadata.displayEmailMasked : null;
    const id = sourceRef(row.id);
    return {
      id,
      shortId: id.slice(0, 8),
      status: row.status,
      createdAt: canonicalIsoOrFail(row.created_at),
      registrationSource: row.registration_source,
      source: row.account_source,
      view: accountViewOf(row.account_source),
      pendingSourceVerification:
        pendingSourceVerification(row.account_source, metadata),
      email: storedMasked ?? registrationEmail(metadata)
        ?? maskedEmailOrNull(row.owner_ref),
      summary: summaries.get(row.id),
    };
  });
  // Issued accounts (admin-generated / system-issuance) without
  // an email expose the admin-typed subscription name so the
  // directory can label the row; the field stays absent when no
  // name is found, keeping the frontend no-email fallback.
  const nameLookupIds = page
    .filter((row, index) => items[index].email === null
      && (row.account_source === "admin_generated"
        || row.account_source === "system_issuance"))
    .map((row) => row.id);
  if (nameLookupIds.length) {
    const issuedNames = await issuedSubscriptionNames(db, nameLookupIds);
    items.forEach((item, index) => {
      const name = issuedNames.get(page[index].id);
      if (name) item.subscriptionName = name;
    });
  }
  const last = items[items.length - 1];
  return jsonResponse(200, envelope(options, {
    view: view ?? "all",
    totalCount,
    items,
    nextCursor: hasMore && last
      ? encodeCursor({ createdAt: last.createdAt, id: last.id })
      : null,
  }));
}

// User-management stats bar (phase 1): real counts only, per
// account, with the same source/subscription conditions as the
// directory views so clicking a metric lands on the same list.
async function userMonitorStats(db, url, options) {
  if ([...url.searchParams.keys()].length !== 0) fail(400, "invalid_query");
  const now = nowIso(options);
  const nowMs = Date.parse(now);
  const todayStart = shanghaiDayStartMs(nowMs);
  const todayFrom = new Date(todayStart).toISOString();
  const todayTo = new Date(todayStart + DAY_MS).toISOString();
  const expiringUntil = new Date(nowMs + 7 * DAY_MS).toISOString();
  const counts = await first(db, `
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN ${ACCOUNT_SOURCE_SQL} IN ('self_service', 'authority_portal')
                    THEN 1 ELSE 0 END) AS registered,
           SUM(CASE WHEN ${ACCOUNT_SOURCE_SQL} IN ('admin_generated', 'system_issuance')
                    THEN 1 ELSE 0 END) AS issued,
           SUM(CASE WHEN ${ACCOUNT_SOURCE_SQL} = 'other' THEN 1 ELSE 0 END)
             AS other_count,
           SUM(CASE WHEN ${PENDING_VERIFICATION_SQL} THEN 1 ELSE 0 END)
             AS pending_verification,
           SUM(CASE WHEN ${registeredSourceSql()}
                     AND created_at >= ? AND created_at < ?
                    THEN 1 ELSE 0 END) AS today_new_registered
      FROM platform_accounts`, todayFrom, todayTo);
  const subscriptionCounts = await withActivationFallback(
    async (includeActivation) => {
      const usable = subscriptionCondition(
        "usable", "platform_accounts.id", now, expiringUntil, includeActivation,
      );
      const expiring = subscriptionCondition(
        "expiring_7d", "platform_accounts.id", now, expiringUntil,
        includeActivation,
      );
      return first(db, `
        SELECT SUM(CASE WHEN ${usable.sql} THEN 1 ELSE 0 END) AS usable_count,
               SUM(CASE WHEN ${expiring.sql} THEN 1 ELSE 0 END)
                 AS expiring_count
          FROM platform_accounts
         WHERE ${ACCOUNT_SOURCE_SQL} IN ('self_service', 'authority_portal')`,
      ...usable.binds, ...expiring.binds);
    },
  );
  return jsonResponse(200, envelope(options, {
    timezone: "Asia/Shanghai",
    totalCount: safeCount(counts?.total ?? 0),
    registeredCount: safeCount(counts?.registered ?? 0),
    issuedCount: safeCount(counts?.issued ?? 0),
    otherCount: safeCount(counts?.other_count ?? 0),
    pendingVerificationCount: safeCount(counts?.pending_verification ?? 0),
    todayNewRegisteredCount: safeCount(counts?.today_new_registered ?? 0),
    usableSubscriptionRegisteredCount:
      safeCount(subscriptionCounts?.usable_count ?? 0),
    expiringWithin7DaysRegisteredCount:
      safeCount(subscriptionCounts?.expiring_count ?? 0),
    definitions: {
      registeredSources: [...REGISTERED_REGISTRATION_SOURCES],
      todayNew: "registered accounts created since Asia/Shanghai midnight",
      expiringWithin7Days: "registered accounts whose last usable "
        + "entitlement ends within 7 days with no confirmed successor; "
        + "long-term and unactivated records excluded",
      pendingVerification: "other-source accounts with a stored masked "
        + "email and no source marker; not counted as registered",
    },
  }));
}

// Read-only detail drawer data for one account: identity, split
// usability judgement (account / entitlement / link / quota are
// separate facts; unknown stays unknown), subscriptions with
// usage, wallet summary, the three paid events kept apart
// (recharge received / Coins plan purchase / entitlement granted),
// and support linkage state. Telegram conversations carry no
// verified account binding yet, so support reports not_linked
// instead of guessing by nickname or masked email.
async function userMonitorAccountDetail(db, url, options, accountId) {
  const id = requireRef(accountId);
  if ([...url.searchParams.keys()].length !== 0) fail(400, "invalid_query");
  const now = nowIso(options);
  const nowMs = Date.parse(now);
  const account = await first(db, `
    SELECT id, owner_ref, status, created_at, metadata_json,
           ${REGISTRATION_SOURCE_SQL} AS registration_source,
           ${ACCOUNT_SOURCE_SQL} AS account_source
      FROM platform_accounts WHERE id = ?`, id);
  if (!account) fail(404, "account_not_found");
  if (!ACCOUNT_STATUSES.has(account.status)) fail(503, "source_unavailable");
  const metadata = metadataOf(account);
  const storedMasked = typeof metadata.displayEmailMasked === "string"
    && metadata.displayEmailMasked.includes("***@")
    ? metadata.displayEmailMasked : null;

  const entitlementRows = await withActivationFallback((includeActivation) =>
    all(db, `
    SELECT e.id, e.plan, e.status, e.valid_from, e.valid_until,
           e.traffic_limit_bytes, e.created_at
           ${includeActivation ? ", act.state AS activation_state" : ", NULL AS activation_state"}
      FROM platform_entitlements e
      ${activationJoin("e", "act", includeActivation)}
     WHERE e.account_id = ?
     ORDER BY e.created_at DESC, e.id DESC
     LIMIT 101`, id));
  const entitlementsTruncated = entitlementRows.length > 100;
  const entitlementPage = entitlementRows.slice(0, 100);
  let usageByEntitlement = new Map();
  try {
    const usageRows = await all(db, `
      SELECT entitlement_id, COALESCE(SUM(total_bytes), 0) AS used_bytes,
             MAX(last_observed_at) AS last_observed_at, COUNT(*) AS rollup_count
        FROM platform_usage_rollups
       WHERE account_id = ?
       GROUP BY entitlement_id`, id);
    usageByEntitlement = new Map(usageRows.map((row) => [row.entitlement_id, row]));
  } catch (error) {
    if (!/no such table/i.test(String(error?.message ?? error))) throw error;
  }
  const subscriptions = entitlementPage.map((row) => {
    const usage = usageByEntitlement.get(row.id);
    const usedBytes = usage ? safeCount(usage.used_bytes ?? 0) : null;
    return {
      id: sourceRef(row.id),
      plan: row.plan ?? null,
      status: row.status,
      activationState: row.activation_state ?? null,
      usable: entitlementUsable(row, nowMs),
      validFrom: row.valid_from ?? null,
      validUntil: row.valid_until ?? null,
      trafficLimitBytes: row.traffic_limit_bytes ?? null,
      usedBytes,
      usageState: !usage ? "not_collected"
        : usedBytes > 0 ? "measured" : "measured_zero",
      lastUsageObservedAt: usage?.last_observed_at ?? null,
      createdAt: row.created_at,
    };
  });
  // Whole-account entitlement projection over ALL rows, not the
  // 100-row detail page: a usable entitlement past row 100 must
  // still count, matching the directory list (R1).
  const projection = await withActivationFallback((includeActivation) =>
    first(db, `
    SELECT COUNT(*) AS entitlement_count,
           SUM(CASE WHEN ${usableEntitlementCondition("e", "act", includeActivation)}
                    THEN 1 ELSE 0 END) AS usable_count,
           MIN(CASE WHEN ${usableEntitlementCondition("e", "act", includeActivation)}
                    THEN e.valid_until END) AS nearest_expiry,
           MAX(CASE WHEN ${usableEntitlementCondition("e", "act", includeActivation)}
                    THEN e.valid_until END) AS last_expiry,
           MAX(e.created_at) AS latest_created_at,
           SUM(CASE WHEN e.status = 'active'
                     AND ((e.valid_from > ? AND e.valid_until > ?)
                          ${includeActivation ? "OR act.state = 'pending'" : ""})
                    THEN 1 ELSE 0 END) AS successor_count
      FROM platform_entitlements e
      ${activationJoin("e", "act", includeActivation)}
     WHERE e.account_id = ?`,
    now, now, now, now, now, now, now, now, id));
  const totalEntitlements = safeCount(projection?.entitlement_count ?? 0);
  const usableCount = safeCount(projection?.usable_count ?? 0);
  const nearestExpiryAt = projection?.nearest_expiry ?? null;
  const lastUsableExpiryAt = projection?.last_expiry ?? null;
  const hasSuccessor = safeCount(projection?.successor_count ?? 0) > 0;
  const expiringWithin7Days = usableCount > 0
    && lastUsableExpiryAt !== null
    && Date.parse(lastUsableExpiryAt) <= nowMs + 7 * DAY_MS
    && !hasSuccessor;
  const usageTotals = [...usageByEntitlement.values()];
  const totalUsedBytes = usageTotals.length
    ? usageTotals.reduce((sum, row) => sum + safeCount(row.used_bytes ?? 0), 0)
    : null;
  const lastUsageObservedAt = usageTotals.length
    ? usageTotals.map((row) => row.last_observed_at).filter(Boolean).sort().at(-1) ?? null
    : null;

  const wallet = await first(db, `
    SELECT wallet_ref, status, version
      FROM platform_coin_wallets WHERE account_id = ?`, id).catch((error) => {
    if (/no such table/i.test(String(error?.message ?? error))) return null;
    throw error;
  });
  let walletSummary = {
    status: "not_created", spendableUnits: 0, heldUnits: 0, pendingUnits: 0,
    balances: { paidCoins: 0, bonusCoins: 0, rewardCoins: 0 },
  };
  if (wallet) {
    const aggregates = await all(db, `
      SELECT coin_type,
             COALESCE(SUM(CASE WHEN coin_type = 'bonus_coins'
                                AND expires_at IS NOT NULL AND expires_at <= ?
                               THEN 0 ELSE available_units END), 0) AS available_units,
             COALESCE(SUM(pending_units), 0) AS pending_units,
             COALESCE(SUM(held_units), 0) AS held_units
        FROM platform_coin_lots
       WHERE wallet_ref = ?
       GROUP BY coin_type ORDER BY coin_type`, now, wallet.wallet_ref);
    const balances = { paidCoins: 0, bonusCoins: 0, rewardCoins: 0 };
    let heldUnits = 0;
    let pendingUnits = 0;
    for (const row of aggregates) {
      if (!COIN_TYPES.has(row.coin_type)) fail(503, "source_unavailable");
      const key = row.coin_type === "paid_coins" ? "paidCoins"
        : row.coin_type === "bonus_coins" ? "bonusCoins" : "rewardCoins";
      balances[key] = safeCount(row.available_units ?? 0);
      heldUnits = safeAdd(heldUnits, safeCount(row.held_units ?? 0));
      pendingUnits = safeAdd(pendingUnits, safeCount(row.pending_units ?? 0));
    }
    walletSummary = {
      status: wallet.status,
      spendableUnits: safeAdd(
        safeAdd(balances.paidCoins, balances.bonusCoins), balances.rewardCoins,
      ),
      heldUnits,
      pendingUnits,
      balances,
    };
  }

  // Three paid events, kept apart: a recharge landing is not proof
  // a plan was bought, and a purchase is not proof an entitlement
  // was granted. Missing tables report unavailable, never zero.
  const eventCount = async (sql) => {
    try {
      const row = await first(db, sql, id);
      return {
        availability: "ready",
        count: safeCount(row?.count ?? 0),
        latestAt: row?.latest_at ?? null,
      };
    } catch (error) {
      if (/no such table/i.test(String(error?.message ?? error))) {
        return { availability: "unavailable", count: null, latestAt: null };
      }
      throw error;
    }
  };
  const paidEvents = {
    rechargeReceived: await eventCount(`
      SELECT COUNT(*) AS count, MAX(created_at) AS latest_at
        FROM platform_payment_orders
       WHERE account_id = ? AND status = 'credited'`),
    planPurchasedWithCoins: await eventCount(`
      SELECT COUNT(*) AS count, MAX(o.created_at) AS latest_at
        FROM platform_coin_commerce_orders o
        JOIN platform_coin_commerce_offer_versions v
          ON v.offer_version_ref = o.offer_version_ref
       WHERE o.account_id = ? AND v.delivery_kind = 'subscription_plan'
         AND o.payment_status = 'captured'`),
    entitlementGranted: {
      availability: "ready",
      count: totalEntitlements,
      latestAt: projection?.latest_created_at ?? null,
      truncated: entitlementsTruncated,
    },
  };

  const accountUsable = account.status === "active";
  const entitlementUsableNow = usableCount > 0;
  const accountEmail = storedMasked ?? registrationEmail(metadata)
    ?? maskedEmailOrNull(account.owner_ref);
  // Same directory rule: an issued account without an email
  // exposes its admin-typed subscription name; absent otherwise.
  let subscriptionName = null;
  if (accountEmail === null
      && (account.account_source === "admin_generated"
        || account.account_source === "system_issuance")) {
    subscriptionName = (await issuedSubscriptionNames(db, [id])).get(id)
      ?? null;
  }
  return jsonResponse(200, envelope(options, {
    account: {
      id: sourceRef(account.id),
      shortId: account.id.slice(0, 8),
      status: account.status,
      createdAt: canonicalIsoOrFail(account.created_at),
      registrationSource: account.registration_source,
      source: account.account_source,
      view: accountViewOf(account.account_source),
      pendingSourceVerification:
        pendingSourceVerification(account.account_source, metadata),
      email: accountEmail,
      ...(subscriptionName ? { subscriptionName } : {}),
    },
    usability: {
      accountUsable,
      entitlementUsable: entitlementUsableNow,
      usableEntitlementCount: usableCount,
      entitlementCount: totalEntitlements,
      entitlementsTruncated,
      nearestExpiryAt,
      lastUsableExpiryAt,
      expiringWithin7Days,
      // Link and quota state need subscription-link data this
      // read does not join; unknown, never guessed.
      linkUsable: null,
      quotaState: "unknown",
      overall: !accountUsable || !entitlementUsableNow
        ? "not_usable" : "unknown_link_quota",
    },
    usage: {
      state: totalUsedBytes === null ? "not_collected"
        : totalUsedBytes > 0 ? "measured" : "measured_zero",
      totalUsedBytes,
      lastUsageObservedAt,
      // Usage collection is not an online/login signal.
      onlineState: "unknown",
    },
    subscriptions,
    wallet: walletSummary,
    paidEvents,
    support: {
      telegram: { bound: false, availability: "not_linked" },
    },
  }));
}

function ledgerDeltas(category, amountUnits) {
  switch (category) {
    case "credit": return [null, null, null, amountUnits];
    case "pending_to_reversed": return [0, -amountUnits, 0, -amountUnits];
    case "available_to_reversed": return [-amountUnits, 0, 0, -amountUnits];
    case "pending_to_available": return [amountUnits, -amountUnits, 0, 0];
    case "available_to_held": return [-amountUnits, 0, amountUnits, 0];
    case "held_to_available": return [amountUnits, 0, -amountUnits, 0];
    case "held_to_consumed":
    case "held_to_expired": return [0, 0, -amountUnits, -amountUnits];
    case "available_to_expired":
    case "giftcard_purchase_debit": return [-amountUnits, 0, 0, -amountUnits];
    default: return fail(503, "source_unavailable");
  }
}

async function requireAccount(db, accountId) {
  const account = await first(
    db, "SELECT id FROM platform_accounts WHERE id = ?", accountId,
  );
  if (!account) fail(404, "account_not_found");
}

async function userMonitorCoins(db, url, options, accountId) {
  const id = requireRef(accountId);
  const query = queryObject(url, new Set(["cursor", "limit"]));
  const limit = parseLimit(query.limit);
  let afterOccurredAt = null;
  let afterEntryRef = null;
  if (query.cursor !== undefined) {
    const cursor = decodeCursor(query.cursor, ["occurredAt", "entryRef"]);
    if (typeof cursor.occurredAt !== "string"
        || new Date(cursor.occurredAt).toISOString() !== cursor.occurredAt) {
      fail(400, "invalid_query");
    }
    afterOccurredAt = cursor.occurredAt;
    afterEntryRef = requireRef(cursor.entryRef);
  }
  await requireAccount(db, id);
  const wallet = await first(db, `
    SELECT wallet_ref, status, version
      FROM platform_coin_wallets WHERE account_id = ?`, id);
  if (!wallet) {
    return jsonResponse(200, envelope(options, {
      accountId: id,
      wallet: {
        status: "not_created", version: 0,
        balances: { paidCoins: 0, bonusCoins: 0, rewardCoins: 0 },
        spendableUnits: 0, heldUnits: 0, pendingUnits: 0,
      },
      entries: [],
      nextCursor: null,
    }));
  }
  if (!WALLET_STATUSES.has(wallet.status)) fail(503, "source_unavailable");
  const aggregates = await all(db, `
    SELECT coin_type,
           COALESCE(SUM(CASE WHEN coin_type = 'bonus_coins'
                              AND expires_at IS NOT NULL AND expires_at <= ?
                             THEN 0 ELSE available_units END), 0) AS available_units,
           COALESCE(SUM(pending_units), 0) AS pending_units,
           COALESCE(SUM(held_units), 0) AS held_units
      FROM platform_coin_lots
     WHERE wallet_ref = ?
     GROUP BY coin_type ORDER BY coin_type`,
  nowIso(options), wallet.wallet_ref);
  const balances = { paidCoins: 0, bonusCoins: 0, rewardCoins: 0 };
  let heldUnits = 0;
  let pendingUnits = 0;
  for (const row of aggregates) {
    if (!COIN_TYPES.has(row.coin_type)) fail(503, "source_unavailable");
    const key = row.coin_type === "paid_coins" ? "paidCoins"
      : row.coin_type === "bonus_coins" ? "bonusCoins" : "rewardCoins";
    balances[key] = safeCount(row.available_units ?? 0);
    heldUnits = safeAdd(heldUnits, safeCount(row.held_units ?? 0));
    pendingUnits = safeAdd(pendingUnits, safeCount(row.pending_units ?? 0));
  }
  const spendableUnits = safeAdd(
    safeAdd(balances.paidCoins, balances.bonusCoins), balances.rewardCoins,
  );
  const rows = await all(db, `
    SELECT ledger.entry_ref, ledger.operation, ledger.amount_units,
           ledger.occurred_at, lot.coin_type
      FROM platform_coin_ledger_entries ledger
      JOIN platform_coin_lots lot ON lot.lot_ref = ledger.lot_ref
     WHERE ledger.wallet_ref = ?
       AND (? IS NULL OR ledger.occurred_at < ?
            OR (ledger.occurred_at = ? AND ledger.entry_ref < ?))
     ORDER BY ledger.occurred_at DESC, ledger.entry_ref DESC
     LIMIT ?`,
  wallet.wallet_ref, afterOccurredAt, afterOccurredAt, afterOccurredAt,
  afterEntryRef, limit + 1);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const entries = page.map((row) => {
    if (!LEDGER_CATEGORIES.has(row.operation) || !COIN_TYPES.has(row.coin_type)) {
      fail(503, "source_unavailable");
    }
    const amountUnits = safeCount(row.amount_units);
    if (amountUnits < 1) fail(503, "source_unavailable");
    const [availableDeltaUnits, pendingDeltaUnits, heldDeltaUnits, totalDeltaUnits]
      = ledgerDeltas(row.operation, amountUnits);
    return {
      entryRef: sourceRef(row.entry_ref),
      occurredAt: canonicalIsoOrFail(row.occurred_at),
      category: row.operation,
      coinType: row.coin_type,
      amountUnits,
      availableDeltaUnits,
      pendingDeltaUnits,
      heldDeltaUnits,
      totalDeltaUnits,
    };
  });
  const last = entries[entries.length - 1];
  return jsonResponse(200, envelope(options, {
    accountId: id,
    wallet: {
      status: wallet.status,
      version: safeCount(wallet.version),
      balances,
      spendableUnits,
      heldUnits,
      pendingUnits,
    },
    entries,
    nextCursor: hasMore && last
      ? encodeCursor({ occurredAt: last.occurredAt, entryRef: last.entryRef })
      : null,
  }));
}

async function userMonitorTraffic(db, url, options, accountId) {
  const id = requireRef(accountId);
  const query = queryObject(url, new Set(["from", "to", "bucket"]));
  const { from, to } = parseRange(query);
  const bucket = query.bucket === undefined ? "day" : query.bucket;
  if (bucket !== "day" && bucket !== "hour") fail(400, "invalid_query");
  await requireAccount(db, id);
  const totals = await first(db, `
    SELECT COUNT(*) AS sample_count, MAX(observed_at) AS last_observed_at,
           SUM(upload_bytes) AS upload_bytes,
           SUM(download_bytes) AS download_bytes,
           SUM(total_bytes) AS total_bytes
      FROM platform_usage_samples
     WHERE account_id = ? AND observed_at >= ? AND observed_at < ?`,
  id, from, to);
  const sampleCount = safeCount(totals?.sample_count ?? 0);
  if (sampleCount === 0) {
    return jsonResponse(200, envelope(options, {
      accountId: id, from, to, bucket, state: "not_collected",
      sampleCount: 0, lastObservedAt: null,
      totalBytes: null, uploadBytes: null, downloadBytes: null, points: [],
    }));
  }
  const bucketSql = bucket === "hour"
    ? "substr(observed_at, 1, 13) || ':00:00.000Z'"
    : "substr(observed_at, 1, 10) || 'T00:00:00.000Z'";
  const pointRows = await all(db, `
    SELECT ${bucketSql} AS bucket_at, COUNT(*) AS sample_count,
           SUM(upload_bytes) AS upload_bytes,
           SUM(download_bytes) AS download_bytes,
           SUM(total_bytes) AS total_bytes
      FROM platform_usage_samples
     WHERE account_id = ? AND observed_at >= ? AND observed_at < ?
     GROUP BY bucket_at ORDER BY bucket_at`, id, from, to);
  const uploadBytes = safeCount(totals.upload_bytes ?? 0);
  const downloadBytes = safeCount(totals.download_bytes ?? 0);
  const totalBytes = safeCount(totals.total_bytes ?? 0);
  const zero = uploadBytes === 0 && downloadBytes === 0 && totalBytes === 0;
  return jsonResponse(200, envelope(options, {
    accountId: id, from, to, bucket,
    state: zero ? "measured_zero" : "measured",
    sampleCount,
    lastObservedAt: canonicalIsoOrFail(totals.last_observed_at),
    totalBytes, uploadBytes, downloadBytes,
    points: pointRows.map((row) => ({
      at: canonicalIsoOrFail(row.bucket_at),
      sampleCount: safeCount(row.sample_count),
      uploadBytes: safeCount(row.upload_bytes ?? 0),
      downloadBytes: safeCount(row.download_bytes ?? 0),
      totalBytes: safeCount(row.total_bytes ?? 0),
    })),
  }));
}

const LEDGER_CATEGORIES_LIST = [
  "local_vless", "local_hy2", "local_tuic", "sgp_vless", "sgp_hy2", "other_sources",
];
const SOURCE_PAIRS = [
  ["local_vless", "full_metering_xray_cumulative_v1", "channel-vultr-a-vless-reality-tcp"],
  ["local_hy2", "full_metering_hy2_cumulative_v1", "channel-vultr-a-hy2"],
  ["local_tuic", "full_metering_tuic_connections_v1", "channel-vultr-a-tuic"],
  ["sgp_vless", "full_metering_xray_cumulative_v1", "channel-sgp-a-vless-reality-tcp"],
  ["sgp_hy2", "full_metering_hy2_cumulative_v1", "channel-sgp-a-hy2"],
];
const LEDGER_COVERAGE = Object.freeze({
  customerClassification: "not_available",
  population: "all_recorded_accounts",
  sourceClassification: "stored_pairs_not_current_activation",
  thirdPartyUsage: "not_metered_here",
  missingIntervals: "unknown",
  collectorHealth: "not_assessed",
  timestamps: "observation_time_not_commit_time",
  emptySamples: "not_proven_zero_consumption",
  reconciliation: "aggregate_totals_only",
});

function byteText(value) {
  // Byte sums are CAST to TEXT in SQL so 64-bit totals survive JSON.
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,18})$/.test(value)) {
    fail(503, "source_unavailable");
  }
  return value;
}

function metricsFrom(row, prefix) {
  const sampleCount = safeCount(row?.[`${prefix}sample_count`] ?? 0);
  const totalBytes = byteText(row?.[`${prefix}total_bytes`] ?? "0");
  const latestObservedAt = row?.[`${prefix}latest_observed_at`] ?? null;
  if (sampleCount === 0 && latestObservedAt !== null) fail(503, "source_unavailable");
  if (sampleCount > 0) canonicalIsoOrFail(latestObservedAt);
  return {
    state: sampleCount === 0 ? "not_collected"
      : totalBytes === "0" ? "measured_zero" : "measured",
    sampleCount,
    positiveAccountCount: safeCount(row?.[`${prefix}positive_accounts`] ?? 0),
    uploadBytes: byteText(row?.[`${prefix}upload_bytes`] ?? "0"),
    downloadBytes: byteText(row?.[`${prefix}download_bytes`] ?? "0"),
    totalBytes,
    latestObservedAt,
  };
}

async function usageLedgerSummary(db, url, options) {
  if ([...url.searchParams.keys()].length !== 0) fail(400, "invalid_query");
  const cutoff = nowIso(options);
  const cutoffMs = Date.parse(cutoff);
  const windows = [
    { id: "all_time", from: null, to: cutoff },
    { id: "last_24h", from: new Date(cutoffMs - DAY_MS).toISOString(), to: cutoff },
    { id: "last_7d", from: new Date(cutoffMs - 7 * DAY_MS).toISOString(), to: cutoff },
    { id: "month_to_date", from: `${cutoff.slice(0, 7)}-01T00:00:00.000Z`, to: cutoff },
  ];
  const condition = (window) => window.from === null
    ? "observed_at < ?"
    : "observed_at >= ? AND observed_at < ?";
  const bindsFor = (window) => window.from === null ? [cutoff] : [window.from, cutoff];
  const columns = windows.map((window, index) => {
    const cond = condition(window);
    return `
      COUNT(CASE WHEN ${cond} THEN 1 END) AS w${index}_sample_count,
      COUNT(DISTINCT CASE WHEN ${cond} AND total_bytes > 0 THEN account_id END) AS w${index}_positive_accounts,
      CAST(COALESCE(SUM(CASE WHEN ${cond} THEN upload_bytes ELSE 0 END), 0) AS TEXT) AS w${index}_upload_bytes,
      CAST(COALESCE(SUM(CASE WHEN ${cond} THEN download_bytes ELSE 0 END), 0) AS TEXT) AS w${index}_download_bytes,
      CAST(COALESCE(SUM(CASE WHEN ${cond} THEN total_bytes ELSE 0 END), 0) AS TEXT) AS w${index}_total_bytes,
      MAX(CASE WHEN ${cond} THEN observed_at END) AS w${index}_latest_observed_at`;
  }).join(",");
  const binds = windows.flatMap((window) => [
    ...bindsFor(window), ...bindsFor(window), ...bindsFor(window),
    ...bindsFor(window), ...bindsFor(window), ...bindsFor(window),
  ]);
  const totalsRow = await first(
    db, `SELECT ${columns} FROM platform_usage_samples`, ...binds,
  );
  const cases = SOURCE_PAIRS.map(
    ([category]) => `WHEN source_ref = ? AND channel_ref = ? THEN '${category}'`,
  ).join(" ");
  const sourceBinds = SOURCE_PAIRS.flatMap(([, source, channel]) => [source, channel]);
  const sourceRows = await all(db, `
    SELECT CASE ${cases} ELSE 'other_sources' END AS category, ${columns}
      FROM platform_usage_samples GROUP BY category`,
  ...sourceBinds, ...binds);
  const byCategory = new Map(sourceRows.map((row) => [row.category, row]));
  const windowBodies = windows.map((window, index) => ({
    id: window.id,
    from: window.from,
    to: window.to,
    ...metricsFrom(totalsRow, `w${index}_`),
    sources: LEDGER_CATEGORIES_LIST.map((category) => ({
      category,
      ...metricsFrom(byCategory.get(category), `w${index}_`),
    })),
  }));
  const countedTotals = async (table, countKey) => {
    const row = await first(db, `
      SELECT COUNT(*) AS row_count,
             CAST(COALESCE(SUM(upload_bytes), 0) AS TEXT) AS upload_bytes,
             CAST(COALESCE(SUM(download_bytes), 0) AS TEXT) AS download_bytes,
             CAST(COALESCE(SUM(total_bytes), 0) AS TEXT) AS total_bytes
        FROM ${table}`);
    return {
      [countKey]: safeCount(row?.row_count ?? 0),
      uploadBytes: byteText(row?.upload_bytes ?? "0"),
      downloadBytes: byteText(row?.download_bytes ?? "0"),
      totalBytes: byteText(row?.total_bytes ?? "0"),
    };
  };
  const samples = await countedTotals("platform_usage_samples", "sampleCount");
  const rollups = await countedTotals("platform_usage_rollups", "rollupCount");
  const differenceBytes = {
    uploadBytes: (BigInt(samples.uploadBytes) - BigInt(rollups.uploadBytes)).toString(),
    downloadBytes: (BigInt(samples.downloadBytes) - BigInt(rollups.downloadBytes)).toString(),
    totalBytes: (BigInt(samples.totalBytes) - BigInt(rollups.totalBytes)).toString(),
  };
  const outside = await first(db, `
    SELECT COUNT(CASE WHEN observed_at > ? THEN 1 END) AS future_count,
           COUNT(CASE WHEN observed_at = ? THEN 1 END) AS at_cutoff_count
      FROM platform_usage_samples`, cutoff, cutoff);
  const orphanCount = async (table) => {
    const row = await first(db, `
      SELECT COUNT(DISTINCT account_id) AS orphan_count FROM ${table}
       WHERE account_id NOT IN (SELECT id FROM platform_accounts)`);
    return safeCount(row?.orphan_count ?? 0);
  };
  const matched = Object.values(differenceBytes).every((value) => value === "0");
  return jsonResponse(200, {
    schemaVersion: "admin-usage-ledger/v1",
    cutoff,
    timezone: "UTC",
    unit: "bytes",
    windows: windowBodies,
    reconciliation: {
      scope: "entire_database_snapshot",
      aggregateOnly: true,
      state: matched ? "totals_match" : "totals_mismatch",
      samples,
      rollups,
      differenceBytes,
      futureSampleCount: safeCount(outside?.future_count ?? 0),
      atCutoffSampleCount: safeCount(outside?.at_cutoff_count ?? 0),
      orphanSampleAccountCount: await orphanCount("platform_usage_samples"),
      orphanRollupAccountCount: await orphanCount("platform_usage_rollups"),
    },
    coverage: { ...LEDGER_COVERAGE },
  });
}

// --- user-commerce reads (mirrors admin-user-commerce service) ---

const COMMERCE_ACCOUNT = /^[A-Za-z0-9_-]{1,64}$/;
const COMMERCE_REF = /^[A-Za-z0-9_-]{1,64}$/;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const STATUS_LABEL = /^[a-z_]{1,32}$/;
const LABEL = /^[^\u0000-\u001f\u007f]{1,32}$/;
const STORED_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{3}))?Z$/;
const COMMERCE_LEDGER_OPERATIONS = [
  "credit", "pending_to_reversed", "available_to_reversed",
  "held_to_consumed", "available_to_expired", "held_to_expired",
  "giftcard_purchase_debit",
];

function daysInMonth(year, month) {
  const lengths = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month !== 2) return lengths[month];
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return leap ? 29 : 28;
}

function commerceQuery(url, options, extraKeys = []) {
  const query = queryObject(
    url, new Set(["accountId", "from", "to", ...extraKeys]),
  );
  if (!Object.hasOwn(query, "accountId")) fail(400, "invalid_query");
  // from/to are a pair. Callers that pass options (the orders list,
  // used by the account detail drawer) may omit both and get the
  // trailing 366 days; ledger/share-users keep requiring the range.
  if (!Object.hasOwn(query, "from") && !Object.hasOwn(query, "to")
      && options !== undefined) {
    const end = new Date(nowIso(options));
    const start = new Date(end.getTime() - 366 * DAY_MS);
    if (!COMMERCE_ACCOUNT.test(query.accountId)) fail(400, "invalid_query");
    return {
      accountId: query.accountId,
      start: start.toISOString(),
      end: new Date(end.getTime() + DAY_MS).toISOString(),
      cursor: query.cursor,
      limit: query.limit,
    };
  }
  if (!Object.hasOwn(query, "from") || !Object.hasOwn(query, "to")) {
    fail(400, "invalid_query");
  }
  if (!COMMERCE_ACCOUNT.test(query.accountId)) fail(400, "invalid_query");
  const readDay = (value) => {
    const match = DAY.exec(value ?? "");
    if (!match) fail(400, "invalid_query");
    const [year, month, day] = match.slice(1).map(Number);
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
      fail(400, "invalid_query");
    }
    return value;
  };
  const from = readDay(query.from);
  const to = readDay(query.to);
  const dayNumber = (day) => Date.parse(`${day}T00:00:00.000Z`) / DAY_MS;
  if (from > to || dayNumber(to) - dayNumber(from) > 366) fail(400, "invalid_query");
  const [year, month, day] = to.split("-").map(Number);
  return {
    accountId: query.accountId,
    start: `${from}T00:00:00.000Z`,
    end: new Date(Date.UTC(year, month - 1, day + 1)).toISOString(),
    cursor: query.cursor,
    limit: query.limit,
  };
}

// Cursor pagination for per-account commerce reads: more than one
// page of orders/ledger/share rows returns a page plus nextCursor,
// never a whole-request 409. Default page size stays 100 so the
// existing drawer keeps its shape for ordinary accounts.
function commercePage(query) {
  const limit = parseLimit(query.limit, 100, 100);
  let cursor = null;
  if (query.cursor !== undefined) {
    const decoded = decodeCursor(query.cursor, ["createdAt", "ref"]);
    if (typeof decoded.createdAt !== "string"
        || Number.isNaN(Date.parse(decoded.createdAt))
        || typeof decoded.ref !== "string"
        || !COMMERCE_REF.test(decoded.ref)) {
      fail(400, "invalid_query");
    }
    cursor = decoded;
  }
  return { limit, cursor };
}
function commerceCursorSql(column, refColumn, cursor) {
  return cursor === null ? ""
    : `AND (${column} < ? OR (${column} = ? AND ${refColumn} < ?))`;
}
function commerceCursorBinds(cursor) {
  return cursor === null ? [] : [cursor.createdAt, cursor.createdAt, cursor.ref];
}

function publicTime(value) {
  if (typeof value !== "string") fail(503, "source_unavailable");
  const match = STORED_TIME.exec(value);
  if (!match) fail(503, "source_unavailable");
  const canonical = match[2] ? value : `${match[1]}.000Z`;
  if (new Date(canonical).toISOString() !== canonical) fail(503, "source_unavailable");
  return `${match[1]}Z`;
}

function publicRef(value) {
  if (typeof value !== "string" || !COMMERCE_REF.test(value)) fail(503, "source_unavailable");
  return value;
}

function publicAccount(value) {
  if (typeof value !== "string" || !COMMERCE_ACCOUNT.test(value)) fail(503, "source_unavailable");
  return value;
}

function publicStatus(value) {
  if (typeof value !== "string" || !STATUS_LABEL.test(value)) fail(503, "source_unavailable");
  return value;
}

function moneyLabel(minor, currency, exponent) {
  if (!Number.isSafeInteger(minor) || minor < 1) fail(503, "source_unavailable");
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) fail(503, "source_unavailable");
  if (!Number.isSafeInteger(exponent) || exponent < 0 || exponent > 9) fail(503, "source_unavailable");
  const digits = String(minor);
  const text = exponent === 0 ? digits
    : digits.length > exponent
      ? `${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`
      : `0.${"0".repeat(exponent - digits.length)}${digits}`;
  const label = `${currency} ${text}`;
  if (!LABEL.test(label)) fail(503, "source_unavailable");
  return label;
}

function coinLabel(units) {
  if (!Number.isSafeInteger(units) || units < 1) fail(503, "source_unavailable");
  const label = `${units} Coins`;
  if (!LABEL.test(label)) fail(503, "source_unavailable");
  return label;
}

async function commerceOrders(db, url, options) {
  const query = commerceQuery(url, options ?? {}, ["cursor", "limit"]);
  const { limit, cursor } = commercePage(query);
  const rows = [];
  const paymentRows = await all(db, `
    SELECT payment_order_ref AS order_ref, account_id, status,
           amount_minor, currency, currency_exponent, created_at
      FROM platform_payment_orders
     WHERE account_id = ? AND created_at >= ? AND created_at < ?
       ${commerceCursorSql("created_at", "payment_order_ref", cursor)}
     ORDER BY created_at DESC, payment_order_ref DESC LIMIT ?`,
  query.accountId, query.start, query.end,
  ...commerceCursorBinds(cursor), limit + 1);
  for (const row of paymentRows) {
    rows.push({
      orderRef: publicRef(row.order_ref),
      accountId: publicAccount(row.account_id),
      kind: "recharge",
      status: publicStatus(row.status),
      amountLabel: moneyLabel(row.amount_minor, row.currency, row.currency_exponent),
      createdAt: publicTime(row.created_at),
      sortAt: row.created_at,
    });
  }
  const commerceRows = await all(db, `
    SELECT o.order_ref, o.account_id, o.payment_status, o.amount_units, o.created_at
      FROM platform_coin_commerce_orders o
      JOIN platform_coin_commerce_offer_versions v
        ON v.offer_version_ref = o.offer_version_ref
     WHERE o.account_id = ? AND v.delivery_kind = 'subscription_plan'
       AND o.created_at >= ? AND o.created_at < ?
       ${commerceCursorSql("o.created_at", "o.order_ref", cursor)}
     ORDER BY o.created_at DESC, o.order_ref DESC LIMIT ?`,
  query.accountId, query.start, query.end,
  ...commerceCursorBinds(cursor), limit + 1);
  for (const row of commerceRows) {
    rows.push({
      orderRef: publicRef(row.order_ref),
      accountId: publicAccount(row.account_id),
      kind: "subscription",
      status: publicStatus(row.payment_status),
      amountLabel: coinLabel(row.amount_units),
      createdAt: publicTime(row.created_at),
      sortAt: row.created_at,
    });
  }
  rows.sort((left, right) => {
    if (left.sortAt === right.sortAt) return left.orderRef < right.orderRef ? 1 : -1;
    return left.sortAt < right.sortAt ? 1 : -1;
  });
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return jsonResponse(200, {
    orders: page.map(({ sortAt, ...row }) => row),
    nextCursor: hasMore && last
      ? encodeCursor({ createdAt: last.sortAt, ref: last.orderRef })
      : null,
  });
}

function ledgerTitle(operation, sourceType) {
  if (operation === "credit") {
    if (sourceType === "verified_payment_capture") return "充值入账";
    if (sourceType === "portal_first_recharge_reward") return "分享奖励";
    if (sourceType === "portal_registration_welcome_bonus") return "注册赠送";
    return "入账";
  }
  if (operation === "pending_to_reversed" || operation === "available_to_reversed") return "奖励划扣";
  if (operation === "held_to_consumed") return "消费扣款";
  if (operation === "giftcard_purchase_debit") return "礼品卡购买";
  return "过期扣减";
}

async function commerceLedger(db, url) {
  const query = commerceQuery(url, undefined, ["cursor", "limit"]);
  const { limit, cursor } = commercePage(query);
  const placeholders = COMMERCE_LEDGER_OPERATIONS.map(() => "?").join(", ");
  const rows = await all(db, `
    SELECT e.entry_ref, w.account_id, e.occurred_at, e.operation,
           e.amount_units, e.source_type
      FROM platform_coin_ledger_entries e
      JOIN platform_coin_wallets w ON w.wallet_ref = e.wallet_ref
     WHERE w.account_id = ? AND e.occurred_at >= ? AND e.occurred_at < ?
       AND e.operation IN (${placeholders})
       ${commerceCursorSql("e.occurred_at", "e.entry_ref", cursor)}
     ORDER BY e.occurred_at DESC, e.entry_ref DESC LIMIT ?`,
  query.accountId, query.start, query.end, ...COMMERCE_LEDGER_OPERATIONS,
  ...commerceCursorBinds(cursor), limit + 1);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return jsonResponse(200, {
    entries: page.map((row) => {
      if (!Number.isSafeInteger(row.amount_units) || row.amount_units < 1
          || String(row.amount_units).length > 12) fail(503, "source_unavailable");
      return {
        entryRef: publicRef(row.entry_ref),
        accountId: publicAccount(row.account_id),
        occurredAt: publicTime(row.occurred_at),
        direction: row.operation === "credit" ? "credit" : "debit",
        title: ledgerTitle(row.operation, row.source_type),
        coins: String(row.amount_units),
      };
    }),
    nextCursor: hasMore && last
      ? encodeCursor({ createdAt: last.occurred_at, ref: last.entry_ref })
      : null,
  });
}

async function commerceShareUsers(db, url) {
  const query = commerceQuery(url, undefined, ["cursor", "limit"]);
  const { limit, cursor } = commercePage(query);
  const rows = await all(db, `
    SELECT b.account_id, b.registered_at,
           EXISTS(SELECT 1 FROM platform_referral_origins o
                   WHERE o.account_id = b.account_id) AS first_recharge
      FROM platform_referral_bindings b
     WHERE b.referrer_id = ? AND b.registered_at >= ? AND b.registered_at < ?
       ${commerceCursorSql("b.registered_at", "b.account_id", cursor)}
     ORDER BY b.registered_at DESC, b.account_id DESC LIMIT ?`,
  query.accountId, query.start, query.end,
  ...commerceCursorBinds(cursor), limit + 1);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return jsonResponse(200, {
    users: page.map((row) => ({
      accountId: publicAccount(row.account_id),
      registeredAt: publicTime(row.registered_at),
      linkLabel: "当前链接",
      firstRecharge: row.first_recharge === 1,
    })),
    nextCursor: hasMore && last
      ? encodeCursor({ createdAt: last.registered_at, ref: last.account_id })
      : null,
  });
}

async function commerceSettlement(db, options) {
  const now = nowIso(options);
  const row = await first(db, `
    SELECT policy_json FROM platform_referral_policies
     WHERE effective_at <= ?
     ORDER BY effective_at DESC LIMIT 1`, now);
  if (!row) fail(503, "source_unavailable");
  let policy;
  try {
    policy = JSON.parse(row.policy_json);
  } catch {
    fail(503, "source_unavailable");
  }
  if (!policy || !Number.isSafeInteger(policy.rateBps)
      || policy.rateBps < 0 || policy.rateBps > 10000 || policy.rateBps % 10 !== 0) {
    fail(503, "source_unavailable");
  }
  const units = await first(db, `
    SELECT COALESCE(SUM(available_units), 0) AS units
      FROM platform_coin_lots
     WHERE coin_type = 'reward_coins'
       AND source_type = 'portal_first_recharge_reward'
       AND pending_units = 0 AND available_units > 0`);
  const available = safeCount(units?.units ?? 0);
  if (String(available).length > 12) fail(503, "source_unavailable");
  return jsonResponse(200, {
    ratePercent: policy.rateBps / 100,
    effectiveAt: publicTime(policy.effectiveAt).slice(0, 10),
    availableRewardCoins: String(available),
  });
}

// --- dispatch ---

const READ_ROUTES = new Map([
  ["/api/admin/overview", (db, url, options) => overview(db, options)],
  ["/api/admin/operations/dashboard-summary", dashboardSummary],
  ["/api/admin/platform/accounts", platformAccounts],
  ["/api/admin/platform/entitlements", platformEntitlements],
  ["/api/admin/platform/subscription-usage-monitor", usageMonitor],
  ["/api/admin/platform/traffic-collector-status", () => collectorStatus()],
  ["/api/admin/platform/user-monitor/growth", userMonitorGrowth],
  ["/api/admin/platform/user-monitor/accounts", userMonitorAccounts],
  ["/api/admin/platform/user-monitor/stats", userMonitorStats],
  ["/api/admin/platform/user-monitor/registrations", userMonitorRegistrations],
  ["/api/admin/platform/user-monitor/usage-ledger-summary", usageLedgerSummary],
  ["/api/admin/platform/node-traffic", nodeTrafficSummary],
  ["/api/admin/user-commerce/orders", commerceOrders],
  ["/api/admin/user-commerce/ledger", (db, url) => commerceLedger(db, url)],
  ["/api/admin/user-commerce/share-users", (db, url) => commerceShareUsers(db, url)],
  ["/api/admin/user-commerce/settlement", (db, url, options) => commerceSettlement(db, options)],
]);

function sessionResponse(actor, options) {
  const nowMs = Date.parse(nowIso(options));
  const authTimeMs = Number.isSafeInteger(actor.authTime) ? actor.authTime * 1000 : null;
  return jsonResponse(200, {
    authenticated: true,
    session: {
      sessionRef: `cognito-admin:${actor.subject}`,
      operatorRef: `cognito-admin:${actor.subject}`,
      authMethod: "totp",
      status: "active",
      issuedAt: authTimeMs ? new Date(authTimeMs).toISOString() : nowIso(options),
      expiresAt: Number.isSafeInteger(actor.expiresAt)
        ? new Date(actor.expiresAt * 1000).toISOString()
        : new Date(nowMs).toISOString(),
    },
    actor: { surface: "admin", accountRef: actor.accountRef, scopes: actor.scopes },
    mfaFresh: authTimeMs !== null && nowMs - authTimeMs <= 15 * 60 * 1000
      && authTimeMs <= nowMs + 60000,
  });
}

// Returns a Response for /api/admin/* and /api/admin-auth/* paths, or
// null when the path is not an Admin backend route.
export async function handleAdminBackend(request, env, options) {
  const url = new URL(request.url);
  const { pathname } = url;
  const isAdminPath = pathname === "/api/admin" || pathname.startsWith("/api/admin/")
    || pathname === "/api/admin-auth/session" || pathname === "/api/admin-auth/logout";
  if (!isAdminPath) return null;
  try {
    if (pathname === "/api/admin-auth/logout") {
      if (request.method !== "POST") return bareError(405, "method_not_allowed");
      // Logout is client-side (discard + revoke at Cognito); the Worker
      // holds no session state to revoke.
      return jsonResponse(200, { loggedOut: true, ok: true });
    }
    const session = await requireAdmin(request, env, options);
    if (session.response) return session.response;
    if (!env?.CONTROL_DB) return bareError(503, "source_unavailable");
    const db = env.CONTROL_DB;
    if (pathname === "/api/admin-auth/session") {
      if (request.method !== "GET" && request.method !== "POST") {
        return bareError(405, "method_not_allowed");
      }
      return sessionResponse(session.actor, options);
    }
    const distribution = await handleAdminDistribution(
      request, env, options, session.actor,
    );
    if (distribution) return distribution;
    const subscriptionLinks = await handleAdminSubscriptionLinks(
      request, env, options, session.actor,
    );
    if (subscriptionLinks) return subscriptionLinks;
    const rechargeLedger = await handleAdminRechargeLedger(
      request, db, url, options, session.actor,
    );
    if (rechargeLedger) return rechargeLedger;
    // Child-node skeleton (phase 1): register/adopt/enable/disable/
    // retire, install + API tokens, protector rotation, backfill,
    // health/version data. Capability + fresh-MFA + write gate live
    // inside the handler; mounting enables nothing by itself.
    const nodes = await handleAdminNodes(
      request, env, options, session.actor,
    );
    if (nodes) return nodes;
    // Ops alerts (alarm phase 1): list/banner/health/payment-health
    // reads + ack write. Capability + fresh-MFA + write gate live
    // inside the handler; mounting enables nothing by itself.
    const opsAlerts = await handleAdminOpsAlerts(
      request, env, options, session.actor,
    );
    if (opsAlerts) return opsAlerts;
    // Dynamic cost multiplier read (internal cost only).
    // ops.read/node.read gate lives inside the handler.
    const costMultiplier = await handleAdminCostMultiplier(
      request, env, options, session.actor,
    );
    if (costMultiplier) return costMultiplier;
    // Cost multiplier operator override writes (0053): create /
    // revoke. Capability + fresh-MFA + write gate live inside
    // the handler; mounting enables nothing by itself.
    const costMultiplierOverrides =
      await handleAdminCostMultiplierOverrides(
        request, env, options, session.actor,
      );
    if (costMultiplierOverrides) return costMultiplierOverrides;
    // Slope-billing shadow comparison read. ops.read/node.read
    // gate lives inside the handler; also rides ops health.
    const slopeBilling = await handleAdminSlopeBilling(
      request, env, options, session.actor,
    );
    if (slopeBilling) return slopeBilling;
    // User soft-disable/enable (single + batch). Fresh MFA, write
    // gate, protected-account rules and audit live inside the
    // handler; mounting enables nothing by itself.
    const userAccounts = await handleAdminUserAccounts(
      request, env, options, session.actor,
    );
    if (userAccounts) return userAccounts;
    // User coin grant (single account). Same fresh-MFA + write
    // gate discipline as disable/enable, plus the coin-ledger
    // credit guard inside the handler; mounting enables nothing
    // by itself.
    const userGrants = await handleAdminUserGrants(
      request, env, options, session.actor,
    );
    if (userGrants) return userGrants;
    const accountMatch = /^\/api\/admin\/platform\/user-monitor\/accounts\/([^/]+)\/(coins|traffic|detail)$/
      .exec(pathname);
    if (accountMatch) {
      if (request.method !== "GET") return bareError(405, "method_not_allowed");
      let accountId;
      try {
        accountId = decodeURIComponent(accountMatch[1]);
      } catch {
        return bareError(400, "invalid_query");
      }
      if (accountMatch[2] === "coins") {
        return await userMonitorCoins(db, url, options, accountId);
      }
      if (accountMatch[2] === "traffic") {
        return await userMonitorTraffic(db, url, options, accountId);
      }
      return await userMonitorAccountDetail(db, url, options, accountId);
    }
    const handler = READ_ROUTES.get(pathname);
    if (!handler) return bareError(404, "not_found");
    if (request.method !== "GET") return bareError(405, "method_not_allowed");
    return await handler(db, url, { ...options, env });
  } catch (error) {
    if (error instanceof AdminRouteError) return bareError(error.status, error.code);
    return bareError(503, "source_unavailable");
  }
}
