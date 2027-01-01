// Admin-generated subscription links (/api/admin/subscription-links).
//
// An admin mints a standalone subscription link with a chosen validity
// (durationDays) and traffic quota (trafficGb, total over the validity
// window). Rendering is exactly the existing subscription runtime:
// the link is a subscription_artifacts secret over a
// subscription_tenants row, backed by the same vehicle the giftcard
// fulfillment creates (system account + entitlement + issuance request
// + issued link + portal access request + per-channel edge credential
// material), so node rendering, credential sync and usage metering all
// follow the production paths unchanged. The entitlement plan is
// admin_generated_link, whose usage cycle is the whole validity window
// (see usage-billing-cycle), so the quota is a lifetime total, not a
// monthly refresh. The artifact secret is returned once at creation;
// only its SHA-256 hash is stored, so list never re-shows the URL.

import { createHash } from "node:crypto";
import {
  ADMIN_WRITE_PRODUCTION_FLAG, AdminRouteError, all, bareError, exactKeys,
  fail, first, jsonResponse, nowIso, readJsonBody,
} from "./admin-backend-shared.mjs";
import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import { publicBaseUrl } from "./subscription-public-base.mjs";
import { createEpochFencedD1Global } from "./epoch-fenced-d1.mjs";
import { classifyAuthorityBatchFailure } from "./writer-authority.mjs";
import { createPortalTotpSecretProtector } from
  "../../../shared/domain/security/portal-totp-verifier.mjs";
import { edgeCredentialRefForOrderChannel } from
  "../../../shared/domain/credential/order-credential-issuer.mjs";
import { EMAIL_DISPLAY_FALLBACK, maskEmail } from
  "../../../shared/domain/security/email-masking.mjs";
import { displayCycleUsageFromRollup, usageCycleForBinding } from
  "../../../shared/domain/billing/usage-billing-cycle.mjs";
import {
  GIFTCARD_WRITE, hasGiftcardCapability, resolveGiftcardCapabilities,
} from "./giftcard-capabilities.mjs";
import { resolveMeteringBinding } from
  "./commerce/subscription-metering-isolated.mjs";
import {
  activationDeadlineFor, LONG_TERM_VALID_UNTIL, validUntilForDuration,
} from "./subscription-activation.mjs";
import { parseSupplySelection, supplyFromRow } from
  "./subscription-supply.mjs";
import { decodeCursor, encodeCursor } from "./cursor.mjs";

const ROOT = "/api/admin/subscription-links";
const DAY_MS = 86_400_000;
const GIB = 1024 ** 3;
const MAX_EDGE_CHANNELS = 16;
export const ADMIN_LINK_PLAN = "admin_generated_link";
// Each link gets its OWN account: a shared system account let the
// account-level queued-plan promotion rebind a disabled/expired
// link onto another link's entitlement (cross-link continuation).
const linkAccountId = (suffix) => `admin_link_${suffix}`;
const LABEL = /^[^\u0000-\u001f\u007f]{1,80}$/;
const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const LINK_ID = /^admlink_[a-f0-9]{32}$/;

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function randomHex(bytes) {
  const raw = new Uint8Array(bytes);
  crypto.getRandomValues(raw);
  return [...raw].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomSecret() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}


async function writeGate(env) {
  let gate;
  try {
    gate = await resolveMoneyWriteGate(env, {
      allowProduction: true,
      productionFlag: ADMIN_WRITE_PRODUCTION_FLAG,
    });
  } catch (error) {
    return { response: bareError(503, error?.code ?? "business_write_not_enabled") };
  }
  return { gate, fenced: createEpochFencedD1Global(env.CONTROL_DB, gate.epoch) };
}

// Free traffic issuance is a domain write, not a plain Admin login:
// same boundary as giftcard writes (giftcard.write capability,
// super_admin or explicit grant; support_agent/plain admin hold
// none) plus fresh MFA (auth_time within 15 minutes). Applies to
// create/disable/enable; the list read stays plain Admin.
const MFA_MAX_AGE_MS = 15 * 60 * 1000;
async function requireIssuanceWriteAuth(env, options, actor) {
  const nowMs = Date.parse(nowIso(options));
  const authMs = Number.isSafeInteger(actor?.authTime)
    ? actor.authTime * 1000 : null;
  if (authMs === null || authMs > nowMs + 60_000
      || nowMs - authMs > MFA_MAX_AGE_MS) {
    fail(403, "admin_fresh_mfa_required");
  }
  let capabilities;
  try {
    capabilities = await resolveGiftcardCapabilities(
      env.CONTROL_DB, actor?.accountRef ?? "");
  } catch { fail(503, "subscription_link_unavailable"); }
  if (!hasGiftcardCapability(capabilities, GIFTCARD_WRITE)) {
    fail(403, "subscription_link_forbidden");
  }
}

async function runBatch(fenced, statements) {
  try {
    return await fenced.batch(statements);
  } catch (error) {
    const denied = classifyAuthorityBatchFailure(error);
    if (denied) fail(409, denied.code);
    fail(503, "subscription_link_unavailable");
  }
}

function parseChannelRefs(value) {
  try {
    const parsed = JSON.parse(value || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((ref) => typeof ref === "string" && ref.length > 0);
  } catch { return []; }
}

async function activeNodes(db) {
  const rows = await all(db,
    `SELECT node_ref, region_ref, channel_refs_json
       FROM platform_edge_registered_nodes
      WHERE status = 'active' ORDER BY node_ref ASC LIMIT ?`,
    MAX_EDGE_CHANNELS + 1);
  return rows.filter((row) => row.node_ref
    && parseChannelRefs(row.channel_refs_json).length > 0);
}

// Creator display email, masked with the same口径 as every other
// Admin list (first two local chars + ***@domain). The creator ref is
// a platform account id for user/admin-minted links; system issuers
// (portal_auto_issuer etc.) have no account row, so fall back to the
// owning account's email, then null (client shows the raw creator).
// When the creator account exists but carries no email, do NOT fall
// back: the owner's email would mislabel the redeemer as creator.
// Candidate fields mirror assigneeDisplayName (support-capabilities):
// operator-seeded accounts may carry the email in displayName or
// owner_ref instead of loginRef/displayRef.
function accountEmail(metadataJson, ownerRef) {
  let metadata;
  try { metadata = JSON.parse(metadataJson || "{}"); } catch { metadata = {}; }
  if (!metadata || typeof metadata !== "object") metadata = {};
  const storedMasked = typeof metadata.displayEmailMasked === "string"
    && metadata.displayEmailMasked.includes("***@")
    ? metadata.displayEmailMasked : null;
  if (storedMasked) return storedMasked;
  for (const value of [metadata.displayName, metadata.loginRef,
    metadata.displayRef, ownerRef]) {
    if (typeof value !== "string" || !value.trim()) continue;
    const masked = maskEmail(value);
    if (masked !== EMAIL_DISPLAY_FALLBACK) return masked;
  }
  return null;
}

// Usage口径 must match the subscription runtime / portal display:
// rollups are cumulative for the credential lifetime, but the quota
// (traffic_limit_bytes) is per usage cycle (monthly for yearly plans,
// whole validity for admin_generated_link / lifetime packs). Summing
// the cumulative rollup against a monthly quota showed e.g. a yearly
// 200GB/month link at 1233GB/200GB after five months. Report
// current-cycle usage as trafficUsedBytes (displayCycleUsageFromRollup:
// legacy rows without a cycle baseline contribute unknown, not their
// historical cumulative) and keep the lifetime cumulative separately,
// with usageLegacyHistoryBytes / usageCycleUnknown flagging the part
// of the cumulative that is pre-baseline history (display isolation,
// data untouched).
// The Admin list shows two bars (Yi 2026-12-17): cumulative on top,
// current cycle below. The cumulative bar's denominator is the quota
// for the whole validity (per-cycle limit x cycle count, e.g. a
// yearly 200GB/month plan is 2400GB cumulative), never one cycle.
function cycleCountForBinding(binding) {
  const startMs = Date.parse(binding?.validFrom);
  const endMs = Date.parse(binding?.validUntil);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return 1;
  }
  let count = 0;
  let atMs = startMs;
  while (atMs < endMs && count < 600) {
    const cycle = usageCycleForBinding(binding, new Date(atMs).toISOString());
    if (!cycle) break;
    if (cycle.cadence === "lifetime") return 1;
    count += 1;
    const nextMs = Date.parse(cycle.endedAt);
    if (!Number.isFinite(nextMs) || nextMs <= atMs) break;
    atMs = nextMs;
  }
  return Math.max(1, count);
}

async function usageByEntitlement(db, rows, nowMs) {
  const at = new Date(nowMs).toISOString();
  const bindings = new Map();
  for (const row of rows) {
    if (!bindings.has(row.entitlement_id)) {
      bindings.set(row.entitlement_id, {
        plan: row.plan, validFrom: row.valid_from,
        validUntil: row.valid_until,
        trafficLimitBytes: Number(row.traffic_limit_bytes) || 0,
      });
    }
  }
  const usage = new Map();
  for (const [entitlementId, binding] of bindings) {
    const cycle = usageCycleForBinding(binding, at);
    usage.set(entitlementId, {
      cycleBytes: 0, lifetimeBytes: 0, legacyHistoryBytes: 0,
      cycleUnknown: false, collected: false,
      lastCollectedAt: null, lastCollectedMs: null,
      lifetimeLimitBytes: binding.trafficLimitBytes > 0
        ? binding.trafficLimitBytes * cycleCountForBinding(binding) : 0,
      cadence: cycle?.cadence ?? null,
      cycleStartedAt: cycle?.startedAt ?? null,
      cycleEndedAt: cycle?.endedAt ?? null,
    });
  }
  const ids = [...bindings.keys()];
  for (let offset = 0; offset < ids.length; offset += 100) {
    const chunk = ids.slice(offset, offset + 100);
    const rollups = await all(db,
      `SELECT entitlement_id, upload_bytes, download_bytes, total_bytes,
              last_observed_at,
              cycle_started_at, cycle_baseline_upload_bytes,
              cycle_baseline_download_bytes, cycle_baseline_total_bytes
         FROM platform_usage_rollups
        WHERE entitlement_id IN (${chunk.map(() => "?").join(",")})`,
      ...chunk);
    for (const rollup of rollups) {
      const entry = usage.get(rollup.entitlement_id);
      if (!entry) continue;
      entry.collected = true;
      // Collection time = latest metering sample folded into a rollup
      // for this entitlement (not subscription refresh/pull time).
      const observedMs = Date.parse(rollup.last_observed_at);
      if (Number.isFinite(observedMs)
        && (entry.lastCollectedMs === null || observedMs > entry.lastCollectedMs)) {
        entry.lastCollectedMs = observedMs;
        entry.lastCollectedAt = rollup.last_observed_at;
      }
      entry.lifetimeBytes += Number(rollup.total_bytes) || 0;
      const display = displayCycleUsageFromRollup(
        rollup, bindings.get(rollup.entitlement_id), at);
      entry.cycleBytes += display.totalBytes;
      entry.legacyHistoryBytes += display.legacyHistoryBytes;
      entry.cycleUnknown ||= display.cycleUnknown;
    }
  }
  return usage;
}

function projectLink(row, nowMs, usage) {
  const expiresAt = row.expires_at ?? row.valid_until;
  const expiresMs = Date.parse(expiresAt);
  const validFromMs = Date.parse(row.valid_from);
  // Status answers "is this link effective right now": any revoked /
  // disabled layer wins, then the validity window decides between
  // pending (not yet effective), active (effective) and expired.
  const disabled = row.link_status !== "active"
    || row.request_status !== "issued"
    || row.entitlement_status !== "active"
    || (row.tenant_status !== null && row.tenant_status !== "active")
    || (row.artifact_status !== null && row.artifact_status !== "active");
  // First-pull activation (opt-in): a pending row inside its 90-day
  // window is 未激活, distinct from pending (queued plan not yet
  // effective). Past the deadline (or voided) it reads expired even
  // if the placeholder window still looks future. The placeholder
  // expiry never decides while unactivated.
  const activation = row.activation_state ? {
    state: row.activation_state,
    durationDays: row.activation_duration_days ?? null,
    generatedAt: row.activation_generated_at,
    activationDeadlineAt: row.activation_deadline_at,
    activatedAt: row.activation_activated_at ?? null,
  } : null;
  const unactivated = activation?.state === "pending"
    && Date.parse(activation.activationDeadlineAt) > nowMs;
  const activationVoid = activation !== null
    && (activation.state === "voided"
      || (activation.state === "pending" && !unactivated));
  // Quota exhaustion is a supply state, not "active": current-cycle
  // usage at/over the limit means rendering refuses and material
  // sync omits the credential, so Admin must not show 有效.
  const quotaExhausted = Number(row.traffic_limit_bytes) > 0
    && (usage?.cycleBytes ?? 0) >= Number(row.traffic_limit_bytes);
  const status = disabled ? "disabled"
    : unactivated ? "unactivated"
    : activationVoid || expiresMs <= nowMs ? "expired"
    : validFromMs > nowMs ? "pending"
    : quotaExhausted ? "quota_exhausted" : "active";
  const longTerm = expiresAt === LONG_TERM_VALID_UNTIL;
  // Chosen duration for the drawer slider: the activation duration
  // while pending/activated, else the stored window length. Null
  // means long-term (or unknown for non-admin vehicles).
  const durationDays = activation
    ? activation.durationDays
    : longTerm ? null
    : Number.isFinite(validFromMs) && Number.isFinite(expiresMs)
        && expiresMs > validFromMs
      ? Math.round((expiresMs - validFromMs) / DAY_MS) : null;
  // traffic_limit_bytes 0 on an admin-generated link is the explicit
  // 不限量 choice (minting previously required >= 1 GB, so no stock
  // link reads unlimited by accident); other sources keep 0 =
  // 额度未设置.
  const trafficUnlimited = row.purpose === "admin_generated_link"
    && Number(row.traffic_limit_bytes) === 0;
  return {
    id: row.link_id,
    label: row.display_name ?? row.account_id,
    source: row.purpose,
    creator: row.requested_by_ref ?? row.account_id,
    creatorEmail: accountEmail(row.creator_metadata_json, row.creator_owner_ref)
      ?? (row.creator_account_id == null
        ? accountEmail(row.account_metadata_json, row.account_owner_ref)
        : null),
    accountId: row.account_id,
    plan: row.plan,
    nodeId: row.node_id ?? "",
    status,
    manageable: row.purpose === "admin_generated_link",
    activation,
    // Null = no stored selection = all owned + all third-party.
    supply: supplyFromRow(row),
    durationDays,
    longTerm,
    trafficUnlimited,
    trafficLimitBytes: Number(row.traffic_limit_bytes) || 0,
    trafficUsedBytes: usage?.cycleBytes ?? 0,
    trafficLifetimeUsedBytes: usage?.lifetimeBytes ?? 0,
    trafficLifetimeLimitBytes: usage?.lifetimeLimitBytes ?? 0,
    usageCadence: usage?.cadence ?? null,
    // While unactivated the usage cycle has not started; the
    // placeholder window must not read as a running cycle.
    usageCycleStartedAt: unactivated ? null : usage?.cycleStartedAt ?? null,
    usageCycleEndedAt: unactivated ? null : usage?.cycleEndedAt ?? null,
    usageCollected: usage?.collected ?? false,
    usageLastCollectedAt: usage?.lastCollectedAt ?? null,
    usageCycleUnknown: usage?.cycleUnknown ?? false,
    usageLegacyHistoryBytes: usage?.legacyHistoryBytes ?? 0,
    validFrom: row.valid_from,
    expiresAt,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? null,
    refreshCount: Number(row.refresh_count) || 0,
  };
}

// Every issued subscription link on the platform (admin-generated,
// giftcard grants, commerce fulfillment, distribution), not only the
// admin-minted ones. Tenant/artifact are LEFT JOINs because some
// sources key the tenant differently; usage comes from the metering
// rollups via usageByEntitlement (current-cycle, runtime口径).
const LINK_SELECT = `
  SELECT l.id AS link_id, l.status AS link_status, l.created_at,
         q.id AS request_id, q.status AS request_status,
         q.purpose, q.requested_by_ref, q.account_id, q.node_id,
         ca.id AS creator_account_id, ca.owner_ref AS creator_owner_ref,
         ca.metadata_json AS creator_metadata_json,
         aa.owner_ref AS account_owner_ref,
         aa.metadata_json AS account_metadata_json,
         e.id AS entitlement_id, e.plan, e.status AS entitlement_status,
         e.traffic_limit_bytes, e.valid_from, e.valid_until,
         t.display_name, t.status AS tenant_status, t.expires_at,
         t.last_used_at,
         (SELECT a.status FROM subscription_artifacts a
           WHERE a.tenant_id = t.id
           ORDER BY a.created_at DESC, a.id DESC LIMIT 1) AS artifact_status,
         (SELECT a.refresh_count FROM subscription_artifacts a
           WHERE a.tenant_id = t.id
           ORDER BY a.created_at DESC, a.id DESC LIMIT 1) AS refresh_count,
         act.state AS activation_state,
         act.duration_days AS activation_duration_days,
         act.generated_at AS activation_generated_at,
         act.activation_deadline_at AS activation_deadline_at,
         act.activated_at AS activation_activated_at,
         sup.own_mode AS supply_own_mode,
         sup.own_ids_json AS supply_own_ids_json,
         sup.third_party_mode AS supply_third_party_mode,
         sup.third_party_ids_json AS supply_third_party_ids_json
    FROM platform_issued_subscription_links l
    JOIN platform_issuance_requests q ON q.id = l.request_id
    JOIN platform_entitlements e ON e.id = q.entitlement_id
    LEFT JOIN subscription_tenants t ON t.id = l.tenant_ref
    LEFT JOIN platform_subscription_activations act ON act.link_id = l.id
    LEFT JOIN platform_subscription_supply sup ON sup.link_id = l.id
    LEFT JOIN platform_accounts ca ON ca.id = q.requested_by_ref
    LEFT JOIN platform_accounts aa ON aa.id = q.account_id`;

// System-wide usage for the dashboard cards: every metering sample on
// the platform (all accounts/sources), today and month-to-date. Same
//口径 as the usage ledger summary: UTC windows over
// platform_usage_samples.observed_at, sample deltas summed as stored.
// collected=false means no sample landed in the window
// (not_collected), which is not the same as a measured zero.
async function systemUsageSummary(db, nowMs) {
  const to = new Date(nowMs).toISOString();
  const todayFrom = `${to.slice(0, 10)}T00:00:00.000Z`;
  const monthFrom = `${to.slice(0, 7)}-01T00:00:00.000Z`;
  const windowColumns = (prefix) => `
      COUNT(CASE WHEN observed_at >= ? THEN 1 END) AS ${prefix}_sample_count,
      COALESCE(SUM(CASE WHEN observed_at >= ? THEN upload_bytes ELSE 0 END), 0)
        AS ${prefix}_upload_bytes,
      COALESCE(SUM(CASE WHEN observed_at >= ? THEN download_bytes ELSE 0 END), 0)
        AS ${prefix}_download_bytes,
      COALESCE(SUM(CASE WHEN observed_at >= ? THEN total_bytes ELSE 0 END), 0)
        AS ${prefix}_total_bytes`;
  const row = await first(db,
    `SELECT ${windowColumns("today")}, ${windowColumns("month")}
       FROM platform_usage_samples
      WHERE observed_at >= ? AND observed_at <= ?`,
    todayFrom, todayFrom, todayFrom, todayFrom,
    monthFrom, monthFrom, monthFrom, monthFrom,
    monthFrom, to);
  const windowOf = (prefix, from) => {
    const sampleCount = Number(row?.[`${prefix}_sample_count`]) || 0;
    const totalBytes = Number(row?.[`${prefix}_total_bytes`]) || 0;
    return {
      from, to,
      uploadBytes: Number(row?.[`${prefix}_upload_bytes`]) || 0,
      downloadBytes: Number(row?.[`${prefix}_download_bytes`]) || 0,
      totalBytes,
      sampleCount,
      collected: sampleCount > 0,
      state: sampleCount === 0 ? "not_collected"
        : totalBytes === 0 ? "measured_zero" : "measured",
    };
  };
  const today = windowOf("today", todayFrom);
  const month = windowOf("month", monthFrom);
  return {
    timezone: "UTC",
    today,
    month,
    // Flat aliases for simple dashboard cards.
    todayBytes: today.totalBytes,
    monthBytes: month.totalBytes,
    todayUploadBytes: today.uploadBytes,
    todayDownloadBytes: today.downloadBytes,
    monthUploadBytes: month.uploadBytes,
    monthDownloadBytes: month.downloadBytes,
  };
}

// Supply catalog for the create/edit drawers: owned channels from
// the registered edge nodes, third-party nodes from the enabled
// distribution sources. Labels stay technical here; the Admin UI
// renders plain-language names with the technical id as a note.
async function supplyCatalog(db, nodes) {
  const ownById = new Map();
  for (const node of nodes) {
    for (const channel of parseChannelRefs(node.channel_refs_json)) {
      if (!ownById.has(channel)) {
        ownById.set(channel, { id: channel, region: node.region_ref });
      }
    }
  }
  let thirdParty = [];
  try {
    const rows = await all(db,
      `SELECT n.id, n.display_name, n.country_code, n.region, n.protocol
         FROM platform_third_party_nodes n
         JOIN platform_third_party_sources s ON s.id = n.source_id
        WHERE s.enabled = 1 AND n.active = 1
        ORDER BY n.country_code ASC, n.display_name ASC, n.id ASC
        LIMIT 500`);
    thirdParty = rows.map((row) => ({
      id: row.id, label: row.display_name,
      countryCode: row.country_code, region: row.region,
      protocol: row.protocol,
    }));
  } catch { thirdParty = []; }
  return { own: [...ownById.values()], thirdParty };
}

// Validate a parsed selection against the live catalog: chosen ids
// must exist, and the selection must admit at least one real node
// (all/none/list resolved against catalog sizes). Returns true
// when admissible.
function supplyAdmitsNode(supply, catalog) {
  const ownIds = new Set(catalog.own.map((node) => node.id));
  const thirdIds = new Set(catalog.thirdParty.map((node) => node.id));
  if (supply.own.ids.some((id) => !ownIds.has(id))
      || supply.thirdParty.ids.some((id) => !thirdIds.has(id))) {
    return false;
  }
  const admitted = (category, size) => category.mode === "all" ? size
    : category.mode === "list" ? category.ids.length : 0;
  return admitted(supply.own, catalog.own.length)
    + admitted(supply.thirdParty, catalog.thirdParty.length) > 0;
}

// On-demand loading (Yi 2026-12-30): the list endpoint pages,
// searches and filters server-side and returns one page plus the
// filtered total; platform aggregates live on /metrics; the detail
// drawer pulls one link by id. No 1000-row cap, no page-header
//口径 annotation. Status/attention/search semantics mirror the
// Admin workspace exactly (projectLink status, needsAttention,
// activationStage, label/id/creatorEmail/nodeId search) so server
// mode and the legacy local mode can never disagree on a row.
// accountId/source/startMode/activationStage prefilter in SQL;
// status/attention/q evaluate on the projection because status
// depends on current-cycle usage (quota_exhausted) and search
// covers the masked creator email, neither of which is a stored
// column. The scan is bounded by the link count (hundreds today);
// response size is one page regardless.
const LINK_STATUSES = ["active", "pending", "unactivated", "expired",
  "disabled", "quota_exhausted"];
const LIST_PARAMS = new Set(["accountId", "cursor", "limit", "q",
  "status", "attention", "startMode", "activationStage", "source"]);

function needsAttention(item, nowMs) {
  if (item.status !== "active") return false;
  const remainMs = Date.parse(item.expiresAt) - nowMs;
  const expiringSoon = !item.longTerm && Number.isFinite(remainMs)
    && remainMs > 0 && remainMs <= 7 * DAY_MS;
  const quotaNear = item.usageCollected && item.trafficLimitBytes > 0
    && item.trafficUsedBytes / item.trafficLimitBytes >= 0.9;
  return expiringSoon || quotaNear;
}


// Page cursor reuses the shared keyset codec (cursor.mjs):
// (createdAt, id) of the last returned row, matching the ORDER BY.
// createdAt is normalized to canonical ISO on encode so decode's
// strict validation always accepts our own cursors.
function encodePageCursor(item) {
  const ms = Date.parse(item.createdAt);
  return encodeCursor({
    createdAt: Number.isFinite(ms)
      ? new Date(ms).toISOString() : item.createdAt,
    id: item.id,
  });
}
function decodePageCursor(value) {
  try { return decodeCursor(value); } catch { return null; }
}

function parseListQuery(url) {
  const keys = [...url.searchParams.keys()];
  if (keys.some((key) => !LIST_PARAMS.has(key))
      || new Set(keys).size !== keys.length) {
    fail(400, "invalid_input");
  }
  const get = (key) => url.searchParams.get(key);
  const accountId = get("accountId");
  if (accountId !== null
      && !/^[A-Za-z0-9._:-]{1,128}$/.test(accountId)) {
    fail(400, "invalid_input");
  }
  let limit = 100;
  if (get("limit") !== null) {
    if (!/^\d{1,3}$/.test(get("limit"))) fail(400, "invalid_input");
    limit = Number(get("limit"));
    if (limit < 1 || limit > 200) fail(400, "invalid_input");
  }
  let cursor = null;
  if (get("cursor") !== null) {
    cursor = decodePageCursor(get("cursor"));
    if (!cursor) fail(400, "invalid_input");
  }
  const q = get("q")?.trim() || null;
  if (q !== null && q.length > 128) fail(400, "invalid_input");
  const status = get("status");
  if (status !== null && !LINK_STATUSES.includes(status)) {
    fail(400, "invalid_input");
  }
  const attentionRaw = get("attention");
  if (attentionRaw !== null && !["1", "true"].includes(attentionRaw)) {
    fail(400, "invalid_input");
  }
  const startMode = get("startMode");
  if (startMode !== null
      && !["first_pull", "mint_time"].includes(startMode)) {
    fail(400, "invalid_input");
  }
  const activationStage = get("activationStage");
  if (activationStage !== null
      && !["unactivated", "activated", "voided"].includes(activationStage)) {
    fail(400, "invalid_input");
  }
  const source = get("source");
  if (source !== null && !/^[A-Za-z0-9._:-]{1,128}$/.test(source)) {
    fail(400, "invalid_input");
  }
  return {
    accountId, limit, cursor, q, status,
    attention: attentionRaw !== null, startMode, activationStage, source,
  };
}

// SQL prefilter for the stored-column filters; the rest evaluate
// on projected items in listLinks.
function listWhere(query, nowIsoText) {
  const clauses = [];
  const binds = [];
  if (query.accountId) {
    clauses.push("q.account_id = ?");
    binds.push(query.accountId);
  }
  if (query.source) {
    clauses.push("q.purpose = ?");
    binds.push(query.source);
  }
  if (query.startMode === "first_pull") clauses.push("act.link_id IS NOT NULL");
  if (query.startMode === "mint_time") clauses.push("act.link_id IS NULL");
  if (query.activationStage === "activated") {
    clauses.push("act.state = 'activated'");
  } else if (query.activationStage === "unactivated") {
    clauses.push("act.state = 'pending' AND act.activation_deadline_at > ?");
    binds.push(nowIsoText);
  } else if (query.activationStage === "voided") {
    clauses.push(`(act.state = 'voided'
      OR (act.state = 'pending' AND act.activation_deadline_at <= ?))`);
    binds.push(nowIsoText);
  }
  return {
    sql: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
    binds,
  };
}

async function projectRows(db, rows, nowMs) {
  const usage = await usageByEntitlement(db, rows, nowMs);
  return rows.map((row) =>
    projectLink(row, nowMs, usage.get(row.entitlement_id)));
}

async function listLinks(request, env, options) {
  const db = env.CONTROL_DB;
  const query = parseListQuery(new URL(request.url));
  const nowMs = Date.parse(nowIso(options));
  const where = listWhere(query, new Date(nowMs).toISOString());
  const rows = await all(db,
    `${LINK_SELECT} ${where.sql}
      ORDER BY l.created_at DESC, l.id DESC`,
    ...where.binds);
  let items = await projectRows(db, rows, nowMs);
  if (query.status) {
    items = items.filter((item) => item.status === query.status);
  }
  if (query.attention) {
    items = items.filter((item) => needsAttention(item, nowMs));
  }
  if (query.q) {
    const needle = query.q.toLowerCase();
    items = items.filter((item) =>
      [item.label, item.id, item.creatorEmail ?? "", item.nodeId]
        .some((value) => value.toLowerCase().includes(needle)));
  }
  const total = items.length;
  // Cursor page: rows strictly after (createdAt, id) in DESC order.
  let start = 0;
  if (query.cursor) {
    const cursorMs = Date.parse(query.cursor.createdAt);
    start = items.findIndex((item) => {
      const itemMs = Date.parse(item.createdAt);
      return itemMs < cursorMs
        || (itemMs === cursorMs && item.id < query.cursor.id);
    });
    if (start === -1) start = items.length;
  }
  const page = items.slice(start, start + query.limit);
  const hasMore = start + page.length < items.length;
  const firstPage = query.cursor === null;
  const nodes = firstPage ? await activeNodes(db) : [];
  // Platform aggregates ride the first page too: the relay cannot
  // gain new route files on the Hobby function cap, so /metrics
  // alone is unreachable in production; the list route is. The
  // aggregates are always over every link, never the filtered set.
  let metrics = null;
  if (firstPage) {
    const unfiltered = !where.sql && !query.status
      && !query.attention && !query.q;
    const allItems = unfiltered ? items : await projectRows(db,
      await all(db, `${LINK_SELECT} ORDER BY l.created_at DESC, l.id DESC`),
      nowMs);
    metrics = computeMetrics(allItems, nowMs);
  }
  return jsonResponse(200, {
    // Catalog/nodes ride the first page only; the workspace keeps
    // the last non-empty catalog across pages.
    ...(firstPage ? {
      nodes: nodes.map((row) => ({ id: row.node_ref, region: row.region_ref })),
      supplyCatalog: await supplyCatalog(db, nodes),
      summary: await systemUsageSummary(db, nowMs),
      metrics,
    } : { nodes: [], supplyCatalog: { own: [], thirdParty: [] } }),
    items: page,
    total,
    nextCursor: hasMore ? encodePageCursor(page[page.length - 1]) : null,
  });
}

// Platform-wide aggregates for the stat cards / status tabs: true
// totals over every link, never derived from a loaded page.
// cycleUsedBytes mirrors the workspace bucket口径 (collected
// current-cycle usage summed); sources feeds the source filter.
function computeMetrics(items, nowMs) {
  const statusCounts = Object.fromEntries(
    LINK_STATUSES.map((status) => [status, 0]));
  let attention = 0;
  let cycleUsedBytes = 0;
  const sources = new Set();
  for (const item of items) {
    statusCounts[item.status] += 1;
    if (needsAttention(item, nowMs)) attention += 1;
    if (item.usageCollected) cycleUsedBytes += item.trafficUsedBytes;
    sources.add(item.source);
  }
  return {
    total: items.length,
    active: statusCounts.active,
    unactivated: statusCounts.unactivated,
    attention,
    cycleUsedBytes,
    statusCounts,
    sources: [...sources].sort(),
  };
}

async function metricsLinks(env, options) {
  const db = env.CONTROL_DB;
  const nowMs = Date.parse(nowIso(options));
  const rows = await all(db,
    `${LINK_SELECT} ORDER BY l.created_at DESC, l.id DESC`);
  const items = await projectRows(db, rows, nowMs);
  const nodes = await activeNodes(db);
  return jsonResponse(200, {
    metrics: {
      ...computeMetrics(items, nowMs),
      supplyCatalog: await supplyCatalog(db, nodes),
    },
  });
}

// Detail single-pull for the drawer: one link by id, same
// projection as the list. Any listed source, plain Admin session.
async function detailLink(env, options, linkId) {
  const db = env.CONTROL_DB;
  const row = await first(db, `${LINK_SELECT} WHERE l.id = ?`, linkId);
  if (!row) return bareError(404, "not_found");
  const nowMs = Date.parse(nowIso(options));
  const [item] = await projectRows(db, [row], nowMs);
  return jsonResponse(200, { item });
}

async function createLink(request, env, options, actor) {
  await requireIssuanceWriteAuth(env, options, actor);
  const gated = await writeGate(env);
  if (gated.response) return gated.response;
  const body = await readJsonBody(request);
  // durationDays null = 长期 (technical far-future sentinel);
  // trafficGb null = 不限量 (traffic_limit_bytes 0, the existing
  // unmetered口径). activateOnFirstPull is opt-in, default off:
  // off keeps the historical mint-time start byte-identical.
  // nodeId is optional (Yi 2026-12-28: the create drawer has no
  // node picker; links follow the default issuance口径). Omitted =
  // default node below; an explicit nodeId keeps the old behavior
  // for API callers. Either way material is minted for every
  // active node's channels, as before.
  if (!body || !exactKeys(body,
        ["label", "durationDays", "trafficGb"],
        ["nodeId", "activateOnFirstPull", "supply"])
      || typeof body.label !== "string" || !LABEL.test(body.label.trim())
      || !(body.durationDays === null
        || (Number.isSafeInteger(body.durationDays)
          && body.durationDays >= 1 && body.durationDays <= 3650))
      || !(body.trafficGb === null
        || (Number.isSafeInteger(body.trafficGb)
          && body.trafficGb >= 1 && body.trafficGb <= 100_000))
      || (body.activateOnFirstPull !== undefined
        && typeof body.activateOnFirstPull !== "boolean")
      || (body.nodeId !== undefined
        && (typeof body.nodeId !== "string" || !NODE_ID.test(body.nodeId)))) {
    fail(400, "invalid_input");
  }
  const activateOnFirstPull = body.activateOnFirstPull === true;
  // Supply selection defaults to all owned + all third-party (the
  // drawer default); an explicit selection must parse and admit at
  // least one catalog node (all-unchecked is rejected).
  const supply = body.supply === undefined
    ? { own: { mode: "all", ids: [] }, thirdParty: { mode: "all", ids: [] } }
    : parseSupplySelection(body.supply);
  if (!supply) fail(400, "invalid_input");
  const db = env.CONTROL_DB;
  const nodes = await activeNodes(db);
  // Default issuance口径: the Japan node (region JP, else a jp
  // channel), matching default issuance of the Japan three
  // protocols; fall back to the first active node.
  const defaultNode = nodes.find((row) =>
    String(row.region_ref || "").toUpperCase().includes("JP"))
    ?? nodes.find((row) => parseChannelRefs(row.channel_refs_json)
      .some((channel) => /(^|[-_])jp([-_]|$)/i.test(channel)))
    ?? nodes[0];
  const selected = body.nodeId === undefined
    ? defaultNode
    : nodes.find((row) => row.node_ref === body.nodeId);
  if (!selected) fail(400, "node_unavailable");
  if (!supplyAdmitsNode(supply, await supplyCatalog(db, nodes))) {
    fail(400, "invalid_input");
  }
  const selectedChannels = parseChannelRefs(selected.channel_refs_json);
  const channels = [...new Set([
    ...selectedChannels,
    ...nodes.filter((row) => row.node_ref !== selected.node_ref)
      .flatMap((row) => parseChannelRefs(row.channel_refs_json)),
  ])];
  // The registry node_ref (physical node, e.g. vultr-nrt-a) is not a
  // renderable server id/name; the tenant/issuance node_id must be a
  // channel of the selected node or rendering 403s node-unavailable.
  const renderNodeId = selectedChannels[0];
  if (!channels.length || channels.length > MAX_EDGE_CHANNELS) {
    fail(503, "edge_material_unavailable");
  }
  let protector;
  try {
    protector = createPortalTotpSecretProtector({
      key: env.THIRD_PARTY_SUBSCRIPTION_SECRET_KEY,
    });
  } catch { fail(503, "edge_material_unavailable"); }

  const at = nowIso(options);
  // Placeholder window while unactivated; first pull shifts it.
  const validUntil = validUntilForDuration(at, body.durationDays);
  const trafficLimitBytes = body.trafficGb === null
    ? 0 : body.trafficGb * GIB;
  const suffix = randomHex(16);
  const linkId = `admlink_${suffix}`;
  const entitlementId = `ent_admlink_${suffix}`;
  const requestId = `issreq_admlink_${suffix}`;
  const tenantId = `tenant_admlink_${suffix}`;
  const artifactId = `art_admlink_${suffix}`;
  const secret = randomSecret();
  const tenantSecret = randomSecret();
  const actorRef = actor?.accountRef ?? "admin";
  const accountId = linkAccountId(suffix);
  const label = body.label.trim();

  const s = gated.fenced;
  const statements = [
    s.prepare(
      `INSERT INTO platform_accounts(id, owner_ref, status, created_at, updated_at, metadata_json)
       VALUES (?, 'admin-generated-links', 'active', ?, ?,
               '{"source":"admin_generated_link"}')`,
    ).bind(accountId, at, at),
    s.prepare(
      `INSERT INTO platform_entitlements(id, account_id, plan, status, valid_from,
          valid_until, max_artifacts, max_devices, traffic_limit_bytes, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, 1, 1, ?, ?, ?)`,
    ).bind(entitlementId, accountId, ADMIN_LINK_PLAN, at, validUntil,
      trafficLimitBytes, at, at),
    s.prepare(
      `INSERT INTO platform_issuance_requests(id, account_id, entitlement_id,
          approval_ref, status, quantity, node_id, purpose, requested_by_ref,
          created_at, updated_at, metadata_json)
       VALUES (?, ?, ?, ?, 'issued', 1, ?, 'admin_generated_link', ?, ?, ?, ?)`,
    ).bind(requestId, accountId, entitlementId, linkId, renderNodeId,
      actorRef, at, at, JSON.stringify({ label, linkId, tenantId })),
    s.prepare(
      `INSERT INTO platform_issued_subscription_links(id, request_id, tenant_ref,
          artifact_ref, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?)`,
    ).bind(linkId, requestId, tenantId, artifactId, at, at),
    s.prepare(
      `INSERT INTO subscription_tenants(id, display_name, status, expires_at, note,
          node_id, credential_mode, token_hash, token_prefix, last_used_at,
          created_at, updated_at)
       VALUES (?, ?, 'active', ?, 'admin-generated', ?, 'shared-node', ?, ?, NULL, ?, ?)`,
    ).bind(tenantId, label, validUntil, renderNodeId, sha256(tenantSecret),
      tenantSecret.slice(0, 12), at, at),
    s.prepare(
      `INSERT INTO subscription_artifacts(id, tenant_id, artifact_hash,
          artifact_prefix, status, refresh_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', 0, ?, ?)`,
    ).bind(artifactId, tenantId, sha256(secret), secret.slice(0, 12), at, at),
  ];

  // Portal vehicle + per-channel edge material, same shape giftcard
  // fulfillment provisions, so rendering/metering/sync treat this link
  // exactly like a purchased subscription.
  let primary = null;
  channels.forEach((channel, ordinal) => {
    const ref = edgeCredentialRefForOrderChannel(requestId, channel);
    const material = { uuid: crypto.randomUUID(), password: randomSecret() };
    const digest = `sha256:${createHash("sha256").update(material.uuid)
      .update("\0").update(material.password).digest("hex")}`;
    if (ordinal === 0) primary = { channel, ref, digest };
    statements.push(s.prepare(
      `INSERT INTO subscription_credential_materials
         (credential_ref, material_digest, protected_material, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(credential_ref) DO NOTHING`,
    ).bind(ref, digest, protector.protect(JSON.stringify(material)), at, at));
    statements.push(s.prepare(
      `INSERT INTO platform_portal_edge_credentials
         (request_id, edge_channel_ref, edge_credential_ref, edge_material_digest, ordinal)
       VALUES (?, ?, ?, ?, ?)`,
    ).bind(requestId, channel, ref, digest, ordinal));
  });
  statements.push(s.prepare(
    `INSERT INTO platform_portal_access_requests(id, portal_user_ref, plan,
        client_target, duration_days, quantity, status, next_action,
        note_provided, prior_trial_state, submitted_at, updated_at,
        reviewed_at, reviewed_by_ref, safe_reason_code, expires_at,
        valid_until, entitlement_ref, access_grant_ref, tenant_id,
        artifact_id, subscription_url, edge_channel_ref,
        edge_credential_ref, edge_material_digest,
        edge_lifecycle_mutation, event_json)
     VALUES (?, ?, ?, 'clash', ?, 1, 'issued', 'subscription_active', 0,
        'admin_generated_link', ?, ?, ?, ?, 'admin_generated_link', ?,
        ?, ?, ?, ?, NULL, NULL, ?, ?, ?, 0, ?)`,
  ).bind(requestId, accountId,
    // Portal duration_days is NOT NULL > 0; long-term stores the
    // 3650-day cap as its vehicle value, the sentinel valid_until
    // is the actual no-expiry truth.
    body.durationDays === null || body.durationDays > 31
      ? "yearly" : "monthly", body.durationDays ?? 3650,
    at, at, at, actorRef, validUntil, validUntil, entitlementId, linkId,
    tenantId, primary?.channel ?? null, primary?.ref ?? null,
    primary?.digest ?? null,
    JSON.stringify({ type: "admin_generated_link", linkId })));
  statements.push(s.prepare(
    `INSERT INTO subscription_audit_events(id, action, tenant_id, actor, created_at, metadata_json)
     VALUES (?, 'admin_link_created', ?, ?, ?, ?)`,
  ).bind(`audit_${suffix}`, tenantId, actorRef, at,
    JSON.stringify({ linkId, nodeId: selected.node_ref, channelRef: renderNodeId,
      durationDays: body.durationDays, trafficGb: body.trafficGb,
      activateOnFirstPull, supply })));
  statements.push(s.prepare(
    `INSERT INTO platform_subscription_supply
       (link_id, tenant_id, own_mode, own_ids_json,
        third_party_mode, third_party_ids_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(linkId, tenantId, supply.own.mode, JSON.stringify(supply.own.ids),
    supply.thirdParty.mode, JSON.stringify(supply.thirdParty.ids), at, at));
  const activationDeadlineAt = activateOnFirstPull
    ? activationDeadlineFor(at) : null;
  if (activateOnFirstPull) {
    statements.push(s.prepare(
      `INSERT INTO platform_subscription_activations
         (link_id, tenant_id, entitlement_id, request_id, state,
          duration_days, generated_at, activation_deadline_at,
          activated_at, voided_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, NULL, NULL, ?, ?)`,
    ).bind(linkId, tenantId, entitlementId, requestId, body.durationDays,
      at, activationDeadlineAt, at, at));
  }

  await runBatch(gated.fenced, statements);
  const actorRow = await first(db,
    "SELECT owner_ref, metadata_json FROM platform_accounts WHERE id = ?", actorRef)
    .catch(() => null);
  return jsonResponse(201, {
    item: {
      id: linkId, label, source: "admin_generated_link",
      creator: actorRef,
      creatorEmail: accountEmail(actorRow?.metadata_json, actorRow?.owner_ref),
      accountId,
      plan: ADMIN_LINK_PLAN, nodeId: renderNodeId,
      status: activateOnFirstPull ? "unactivated" : "active",
      manageable: true,
      activation: activateOnFirstPull ? {
        state: "pending", durationDays: body.durationDays,
        generatedAt: at, activationDeadlineAt, activatedAt: null,
      } : null,
      supply,
      durationDays: body.durationDays,
      longTerm: body.durationDays === null,
      trafficUnlimited: body.trafficGb === null,
      trafficLimitBytes, trafficUsedBytes: 0,
      trafficLifetimeUsedBytes: 0, trafficLifetimeLimitBytes: trafficLimitBytes,
      usageCadence: "lifetime",
      usageCycleStartedAt: activateOnFirstPull ? null : at,
      usageCycleEndedAt: activateOnFirstPull ? null : validUntil,
      usageCollected: false, usageLastCollectedAt: null,
      usageCycleUnknown: false, usageLegacyHistoryBytes: 0,
      validFrom: at, expiresAt: validUntil,
      createdAt: at, lastUsedAt: null, refreshCount: 0,
    },
    subscriptionUrl: `${publicBaseUrl(env)}/sub/a/${secret}`,
  });
}

async function disableLink(request, env, options, actor, linkId) {
  await requireIssuanceWriteAuth(env, options, actor);
  const gated = await writeGate(env);
  if (gated.response) return gated.response;
  const db = env.CONTROL_DB;
  const row = await first(db,
    `${LINK_SELECT} WHERE l.id = ?`, linkId);
  if (!row) return bareError(404, "not_found");
  if (row.purpose !== "admin_generated_link") {
    return bareError(400, "not_manageable");
  }
  const at = nowIso(options);
  const s = gated.fenced;
  await runBatch(gated.fenced, [
    s.prepare(
      `UPDATE subscription_tenants SET status = 'disabled', updated_at = ?
        WHERE id = (SELECT tenant_ref FROM platform_issued_subscription_links WHERE id = ?)`,
    ).bind(at, linkId),
    s.prepare(
      `UPDATE subscription_artifacts SET status = 'revoked', revoked_at = ?, updated_at = ?
        WHERE tenant_id = (SELECT tenant_ref FROM platform_issued_subscription_links WHERE id = ?)`,
    ).bind(at, at, linkId),
    s.prepare(
      `UPDATE platform_entitlements SET status = 'revoked', updated_at = ?
        WHERE id = (SELECT entitlement_id FROM platform_issuance_requests
                     WHERE id = (SELECT request_id FROM platform_issued_subscription_links WHERE id = ?))`,
    ).bind(at, linkId),
    s.prepare(
      `UPDATE platform_issued_subscription_links SET status = 'disabled', updated_at = ?
        WHERE id = ?`,
    ).bind(at, linkId),
    s.prepare(
      `INSERT INTO subscription_audit_events(id, action, tenant_id, actor, created_at, metadata_json)
       SELECT ?, 'admin_link_disabled',
              (SELECT tenant_ref FROM platform_issued_subscription_links WHERE id = ?),
              ?, ?, ?`,
    ).bind(`audit_${randomHex(16)}`, linkId, actor?.accountRef ?? "admin", at,
      JSON.stringify({ linkId })),
  ]);
  const fresh = await first(db, `${LINK_SELECT} WHERE l.id = ?`, linkId);
  const nowMs = Date.parse(nowIso(options));
  const usage = await usageByEntitlement(db, [fresh], nowMs);
  return jsonResponse(200, {
    item: projectLink(fresh, nowMs, usage.get(fresh.entitlement_id)),
  });
}

async function enableLink(request, env, options, actor, linkId) {
  await requireIssuanceWriteAuth(env, options, actor);
  const gated = await writeGate(env);
  if (gated.response) return gated.response;
  const db = env.CONTROL_DB;
  const row = await first(db, `${LINK_SELECT} WHERE l.id = ?`, linkId);
  if (!row) return bareError(404, "not_found");
  if (row.purpose !== "admin_generated_link") {
    return bareError(400, "not_manageable");
  }
  const at = nowIso(options);
  // An unactivated link inside its 90-day window can be re-enabled
  // even if the placeholder window already passed; a voided or
  // deadline-passed pending link is expired for good.
  const pendingInWindow = row.activation_state === "pending"
    && Date.parse(row.activation_deadline_at) > Date.parse(at);
  if (!pendingInWindow
      && (row.activation_state === "voided"
        || row.activation_state === "pending"
        || Date.parse(row.expires_at ?? row.valid_until) <= Date.parse(at))) {
    return bareError(409, "link_expired");
  }
  const s = gated.fenced;
  await runBatch(gated.fenced, [
    s.prepare(
      `UPDATE subscription_tenants SET status = 'active', updated_at = ?
        WHERE id = (SELECT tenant_ref FROM platform_issued_subscription_links WHERE id = ?)`,
    ).bind(at, linkId),
    s.prepare(
      `UPDATE subscription_artifacts SET status = 'active', revoked_at = NULL, updated_at = ?
        WHERE tenant_id = (SELECT tenant_ref FROM platform_issued_subscription_links WHERE id = ?)`,
    ).bind(at, linkId),
    s.prepare(
      `UPDATE platform_entitlements SET status = 'active', updated_at = ?
        WHERE id = (SELECT entitlement_id FROM platform_issuance_requests
                     WHERE id = (SELECT request_id FROM platform_issued_subscription_links WHERE id = ?))`,
    ).bind(at, linkId),
    s.prepare(
      `UPDATE platform_issued_subscription_links SET status = 'active', updated_at = ?
        WHERE id = ?`,
    ).bind(at, linkId),
    s.prepare(
      `INSERT INTO subscription_audit_events(id, action, tenant_id, actor, created_at, metadata_json)
       SELECT ?, 'admin_link_enabled',
              (SELECT tenant_ref FROM platform_issued_subscription_links WHERE id = ?),
              ?, ?, ?`,
    ).bind(`audit_${randomHex(16)}`, linkId, actor?.accountRef ?? "admin", at,
      JSON.stringify({ linkId })),
  ]);
  const fresh = await first(db, `${LINK_SELECT} WHERE l.id = ?`, linkId);
  const nowMs = Date.parse(nowIso(options));
  const usage = await usageByEntitlement(db, [fresh], nowMs);
  return jsonResponse(200, {
    item: projectLink(fresh, nowMs, usage.get(fresh.entitlement_id)),
  });
}

// Drawer edit of validity + traffic (Yi 2026-12-28): same write
// boundary as create/disable/enable (giftcard.write capability +
// fresh MFA). Semantics by activation state, mirrored in the UI:
// - unactivated (pending, inside 90-day window): durationDays is
//   the post-activation duration; the placeholder window is
//   re-derived from generated_at, the deadline does not move.
// - activated / never-activation / expired: durationDays is the
//   remaining validity from now (valid_from unchanged, so the
//   usage cycle anchor does not move; editing an expired link
//   revives its window, disabled layers stay disabled until
//   enable). Voided / deadline-passed pending links are final:
//   409 link_expired.
// durationDays null = 长期, trafficGb null = 不限量 (limit 0).
async function editLinkTerms(request, env, options, actor, linkId) {
  await requireIssuanceWriteAuth(env, options, actor);
  const gated = await writeGate(env);
  if (gated.response) return gated.response;
  const body = await readJsonBody(request);
  if (!body || !exactKeys(body, ["durationDays", "trafficGb"], ["supply"])
      || !(body.durationDays === null
        || (Number.isSafeInteger(body.durationDays)
          && body.durationDays >= 1 && body.durationDays <= 3650))
      || !(body.trafficGb === null
        || (Number.isSafeInteger(body.trafficGb)
          && body.trafficGb >= 1 && body.trafficGb <= 100_000))) {
    fail(400, "invalid_input");
  }
  const supply = body.supply === undefined
    ? null : parseSupplySelection(body.supply);
  if (body.supply !== undefined && !supply) fail(400, "invalid_input");
  const db = env.CONTROL_DB;
  const row = await first(db, `${LINK_SELECT} WHERE l.id = ?`, linkId);
  if (!row) return bareError(404, "not_found");
  if (row.purpose !== "admin_generated_link") {
    return bareError(400, "not_manageable");
  }
  if (supply && !supplyAdmitsNode(
      supply, await supplyCatalog(db, await activeNodes(db)))) {
    fail(400, "invalid_input");
  }
  const at = nowIso(options);
  const pendingInWindow = row.activation_state === "pending"
    && Date.parse(row.activation_deadline_at) > Date.parse(at);
  if (row.activation_state === "voided"
      || (row.activation_state === "pending" && !pendingInWindow)) {
    return bareError(409, "link_expired");
  }
  const windowStart = pendingInWindow ? row.activation_generated_at : at;
  const validUntil = validUntilForDuration(windowStart, body.durationDays);
  const trafficLimitBytes = body.trafficGb === null
    ? 0 : body.trafficGb * GIB;
  // Race guard (pending branch): the row was read as pending, but a
  // first pull may activate it — or the deadline void may land —
  // before this batch runs. Every write then no-ops instead of
  // clobbering the just-shifted window (or writing a voided link's
  // window back), and the guard miss returns 409 so the admin
  // retries against the fresh state instead of a silent 200.
  const guard = pendingInWindow
    ? ` AND EXISTS (SELECT 1 FROM platform_subscription_activations
                      WHERE link_id = ? AND state = 'pending')`
    : "";
  const guardBind = pendingInWindow ? [linkId] : [];
  const s = gated.fenced;
  const statements = [
    s.prepare(
      `UPDATE platform_entitlements
          SET valid_until = ?, traffic_limit_bytes = ?, updated_at = ?
        WHERE id = ?${guard}`,
    ).bind(validUntil, trafficLimitBytes, at, row.entitlement_id,
      ...guardBind),
    s.prepare(
      `UPDATE subscription_tenants SET expires_at = ?, updated_at = ?
        WHERE id = (SELECT tenant_ref FROM platform_issued_subscription_links WHERE id = ?)${guard}`,
    ).bind(validUntil, at, linkId, ...guardBind),
    s.prepare(
      `UPDATE platform_portal_access_requests
          SET expires_at = ?, valid_until = ?, duration_days = ?,
              plan = ?, updated_at = ?
        WHERE id = ?${guard}`,
    ).bind(validUntil, validUntil, body.durationDays ?? 3650,
      body.durationDays === null || body.durationDays > 31
        ? "yearly" : "monthly", at, row.request_id, ...guardBind),
  ];
  if (supply) {
    // Upsert: stock links have no row (all+all) until first edit.
    // Pending branch inserts via SELECT so the same guard applies.
    statements.push(s.prepare(
      `INSERT INTO platform_subscription_supply
         (link_id, tenant_id, own_mode, own_ids_json,
          third_party_mode, third_party_ids_json, created_at, updated_at)
       ${pendingInWindow
        ? `SELECT ?, (SELECT tenant_ref FROM platform_issued_subscription_links
                    WHERE id = ?), ?, ?, ?, ?, ?, ?
            WHERE EXISTS (SELECT 1 FROM platform_subscription_activations
                           WHERE link_id = ? AND state = 'pending')`
        : `VALUES (?, (SELECT tenant_ref FROM platform_issued_subscription_links
                    WHERE id = ?), ?, ?, ?, ?, ?, ?)`}
       ON CONFLICT(link_id) DO UPDATE SET
         own_mode = excluded.own_mode,
         own_ids_json = excluded.own_ids_json,
         third_party_mode = excluded.third_party_mode,
         third_party_ids_json = excluded.third_party_ids_json,
         updated_at = excluded.updated_at`,
    ).bind(linkId, linkId, supply.own.mode, JSON.stringify(supply.own.ids),
      supply.thirdParty.mode, JSON.stringify(supply.thirdParty.ids), at, at,
      ...guardBind));
  }
  if (row.activation_state) {
    statements.push(s.prepare(
      `UPDATE platform_subscription_activations
          SET duration_days = ?, updated_at = ? WHERE link_id = ?
          ${pendingInWindow ? "AND state = 'pending'" : ""}`,
    ).bind(body.durationDays, at, linkId));
  }
  statements.push(s.prepare(
    `INSERT INTO subscription_audit_events(id, action, tenant_id, actor, created_at, metadata_json)
     SELECT ?, 'admin_link_terms_edited',
            (SELECT tenant_ref FROM platform_issued_subscription_links WHERE id = ?),
            ?, ?, ?
     ${pendingInWindow
      ? `WHERE EXISTS (SELECT 1 FROM platform_subscription_activations
                        WHERE link_id = ? AND state = 'pending')`
      : ""}`,
  ).bind(`audit_${randomHex(16)}`, linkId, actor?.accountRef ?? "admin", at,
    JSON.stringify({
      linkId, durationDays: body.durationDays, trafficGb: body.trafficGb,
      unactivated: pendingInWindow, supply,
      previousValidUntil: row.valid_until,
      previousTrafficLimitBytes: Number(row.traffic_limit_bytes) || 0,
      validUntil,
    }), ...guardBind));
  const results = await runBatch(gated.fenced, statements);
  if (pendingInWindow && !(results?.[0]?.meta?.changes > 0)) {
    // Activated or voided between the read and the batch: nothing
    // was written; the admin retries against the fresh state.
    return bareError(409, "activation_state_changed");
  }
  const fresh = await first(db, `${LINK_SELECT} WHERE l.id = ?`, linkId);
  const nowMs = Date.parse(nowIso(options));
  const usage = await usageByEntitlement(db, [fresh], nowMs);
  return jsonResponse(200, {
    item: projectLink(fresh, nowMs, usage.get(fresh.entitlement_id)),
  });
}

// Collection self-test (采集自测), read-only diagnosis for one link:
// can owned-node metering samples for this link be collected, and
// have any landed yet? It never writes, never fabricates a sample,
// and never treats a subscription pull (refreshCount) as collection.
// Binding resolvability is judged by resolveMeteringBinding, the
// exact #1153 logic the collector forwarding path uses, applied to
// each credential row minted for this link (portal edge credentials,
// then the access request's primary credential, then rollup rows).
// Credential refs/channels stay server-side; only counts leave.
// A freshly minted link has no sample and its credentials need
// ~0-70s to sync to owned nodes, so "no sample yet" on an otherwise
// resolvable active link is waiting, not a failure. Third-party node
// traffic is never metered, so no sample can also simply mean the
// link was only used on third-party nodes (or not used yet).
// Collector unresolved counters live in BWH-local state with no
// read-only Worker channel, so that check honestly reports unknown
// instead of inventing a number.
const SELF_TEST_SYNC_WAIT_MS = 2 * 60 * 1000;
async function collectionSelfTest(env, options, linkId) {
  const db = env.CONTROL_DB;
  const row = await first(db, `${LINK_SELECT} WHERE l.id = ?`, linkId);
  if (!row) return bareError(404, "not_found");
  const nowMs = Date.parse(nowIso(options));
  const usage = await usageByEntitlement(db, [row], nowMs);
  const entry = usage.get(row.entitlement_id);
  const item = projectLink(row, nowMs, entry);
  const collected = entry?.collected ?? false;
  const lastCollectedAt = entry?.lastCollectedAt ?? null;
  const ageMs = nowMs - Date.parse(row.created_at);
  const fresh = Number.isFinite(ageMs) && ageMs < SELF_TEST_SYNC_WAIT_MS;
  const checks = [];
  const add = (key, status, label, detail) =>
    checks.push({ key, status, label, detail });

  if (item.status === "active") {
    add("link_status", "pass", "链接状态",
      "链接存在且当前有效，在有效期内。");
  } else if (item.status === "unactivated") {
    add("link_status", "warn", "链接状态",
      "链接未激活：首次拉取订阅后才开始计算有效期，激活前不会采集；"
      + "生成后 90 天内未拉取将自动作废。");
  } else if (item.status === "pending") {
    add("link_status", "warn", "链接状态",
      "链接尚未生效（未到生效时间），生效前不会采集。");
  } else if (item.status === "quota_exhausted") {
    add("link_status", "fail", "链接状态",
      "本期流量已用完，停供中，下期恢复后才会再采集新样本。");
  } else if (item.status === "expired") {
    add("link_status", "fail", "链接状态",
      "链接已过期，过期后不会再采集新样本。");
  } else {
    add("link_status", "fail", "链接状态",
      "链接已停用（链接、租户或订阅文件有一层被停用），停用后不会再采集新样本。");
  }

  const validFromMs = Date.parse(row.valid_from);
  const validUntilMs = Date.parse(row.valid_until);
  if (row.entitlement_status !== "active") {
    add("entitlement", "fail", "权益状态",
      "权益不是有效状态，采集绑定要求权益有效，样本会被拒绝。");
  } else if (item.activation && item.activation.state !== "activated") {
    const voided = item.activation.state === "voided"
      || Date.parse(item.activation.activationDeadlineAt) <= nowMs;
    add("entitlement", voided ? "fail" : "warn", "权益状态",
      voided
        ? "权益已作废：首次拉取起算链接生成后 90 天未拉取，不再起算。"
        : "权益待激活：首次拉取时有效期与用量周期一起从拉取时刻起算，"
          + "激活前的计量不计入额度。");
  } else if (validUntilMs <= nowMs) {
    add("entitlement", "fail", "权益状态", "权益已到期，样本会被拒绝。");
  } else if (validFromMs > nowMs) {
    add("entitlement", "warn", "权益状态", "权益尚未生效，生效前不会采集。");
  } else {
    add("entitlement", "pass", "权益状态", "权益有效且在有效期内。");
  }

  // Candidate credentials for this link, deduplicated. Refs are
  // internal only; the response carries counts, never the refs.
  const candidates = new Map();
  const addCandidate = (channel, ref) => {
    if (typeof channel === "string" && channel
        && typeof ref === "string" && ref) {
      candidates.set(`${channel}\0${ref}`, { channel, ref });
    }
  };
  for (const cred of await all(db,
    `SELECT edge_channel_ref AS channel, edge_credential_ref AS ref
       FROM platform_portal_edge_credentials WHERE request_id = ?`,
    row.request_id).catch(() => [])) {
    addCandidate(cred.channel, cred.ref);
  }
  const access = await first(db,
    `SELECT edge_channel_ref AS channel, edge_credential_ref AS ref
       FROM platform_portal_access_requests WHERE id = ?`,
    row.request_id).catch(() => null);
  if (access) addCandidate(access.channel, access.ref);
  for (const rollup of await all(db,
    `SELECT channel_ref AS channel, edge_credential_ref AS ref
       FROM platform_usage_rollups WHERE request_id = ?`,
    row.request_id).catch(() => [])) {
    addCandidate(rollup.channel, rollup.ref);
  }
  // Same gateMode derivation the metering write path resolves from
  // the deployment mode; read-only here, no write gate is entered.
  const gateMode = env?.BUSINESS_WRITE_ISOLATION_MODE === "production"
    ? "production" : "synthetic";
  let resolvable = 0;
  for (const { channel, ref } of candidates.values()) {
    const resolved = await resolveMeteringBinding(db, {
      channelRef: channel, edgeCredentialRef: ref, gateMode,
    }).catch(() => null);
    if (resolved && resolved.requestId === row.request_id
        && resolved.entitlementId === row.entitlement_id
        && resolved.accountId === row.account_id) {
      resolvable += 1;
    }
  }
  if (resolvable > 0) {
    add("credential_binding", "pass", "凭据绑定",
      `共 ${candidates.size} 个节点凭据，其中 ${resolvable} 个可被采集解析到这条链接，`
      + "自有节点流量上报时能落到这条链接上。");
  } else if (collected) {
    // A landed sample proves collection worked even if no portal
    // credential row remains resolvable now (legacy vehicles).
    add("credential_binding", "pass", "凭据绑定",
      "已有采集样本落到这条链接，证明绑定曾经可解析并完成采集。");
  } else if (item.status === "unactivated" && candidates.size > 0) {
    // Placeholder window may already have passed while the 90-day
    // activation window has not; binding resolves again once the
    // first pull shifts the window. Not a failure.
    add("credential_binding", "warn", "凭据绑定",
      `共 ${candidates.size} 个节点凭据，链接未激活期间绑定暂不可解析，`
      + "首次拉取激活后恢复，属正常等待。");
  } else if (candidates.size === 0) {
    add("credential_binding", "fail", "凭据绑定",
      "找不到这条链接的节点凭据绑定，自有节点流量上报时无法解析到这条链接，"
      + "用量会一直采不到。");
  } else {
    add("credential_binding", "fail", "凭据绑定",
      `共 ${candidates.size} 个节点凭据，没有一个能被采集解析到这条链接`
      + "（链接停用、权益失效或绑定缺失都会这样），自有节点流量上报会被拒绝。");
  }

  if (collected) {
    add("credential_sync", "pass", "凭据同步",
      "已有样本，说明凭据已同步到自有节点并产生过可计量流量。");
  } else if (fresh && item.status === "active") {
    add("credential_sync", "warn", "凭据同步",
      "刚生成不久：凭据同步到自有节点约需 0–70 秒，等待同步属正常，"
      + "自测无法直接确认每个节点都已收到凭据。");
  } else {
    add("credential_sync", "unknown", "凭据同步",
      "没有只读通道能直接确认每个自有节点是否已收到凭据，"
      + "以是否出现采集样本为准。");
  }

  if (collected) {
    add("collection_sample", "pass", "采集样本",
      lastCollectedAt
        ? `已有自有节点计量样本，最近一次采集时间 ${lastCollectedAt}。`
        : "已有自有节点计量样本。");
  } else if (item.status !== "active") {
    add("collection_sample", "warn", "采集样本",
      "尚无自有节点样本；链接当前非有效状态，不会再产生新样本。");
  } else if (fresh) {
    add("collection_sample", "warn", "采集样本",
      "尚无样本属正常：刚生成的链接还没有流量，"
      + "用自有节点产生流量后，下一采集周期应出现样本。自测不能凭空产生样本。");
  } else {
    add("collection_sample", "warn", "采集样本",
      "尚无自有节点样本：可能还没用自有节点产生流量，"
      + "或只用了三方节点（三方流量不计量）。绑定可解析时，"
      + "用自有节点产生流量后下一采集周期应出现；未采集不等于链接失效。");
  }

  add("collector_status", "unknown", "采集器状态",
    "无数据：采集器 unresolved 计数在采集端本地状态里，"
    + "Worker 没有只读通道，本次自测看不到，不影响上面逐项结论。");

  const overall = checks.some((check) => check.status === "fail")
    ? "problem"
    : checks.some((check) => check.status === "warn") ? "waiting" : "ok";
  const summary = overall === "ok"
    ? "采集正常：绑定可解析且已有自有节点样本。"
    : overall === "waiting"
      ? "等待中：绑定可解析，尚无样本或刚生成等待同步，属正常等待，"
        + "用自有节点产生流量后再测。"
      : "异常：有检查项不通过，按上面失败项处理；"
        + "自测只诊断，不会伪造样本或改用量。";
  return jsonResponse(200, {
    selfTest: {
      linkId: row.link_id,
      checkedAt: new Date(nowMs).toISOString(),
      linkStatus: item.status,
      overall,
      summary,
      usageCollected: collected,
      usageLastCollectedAt: lastCollectedAt,
      credentialCount: candidates.size,
      resolvableCredentialCount: resolvable,
      checks,
    },
  });
}

// Returns a Response for /api/admin/subscription-links paths, or null.
// The caller has already authenticated the admin session.
export async function handleAdminSubscriptionLinks(request, env, options, actor) {
  const url = new URL(request.url);
  const { pathname } = url;
  if (pathname !== ROOT && !pathname.startsWith(`${ROOT}/`)) return null;
  try {
    const params = [...url.searchParams.keys()];
    // Query params exist only on the list read (validated in
    // parseListQuery); every other route rejects them outright.
    if (params.length !== 0
        && !(pathname === ROOT && request.method === "GET")) {
      fail(400, "invalid_input");
    }
    if (pathname === ROOT && request.method === "GET") {
      return await listLinks(request, env, options);
    }
    // Metrics before /:id so "metrics" never reads as a link id.
    if (pathname === `${ROOT}/metrics`) {
      if (request.method !== "GET") return bareError(405, "method_not_allowed");
      return await metricsLinks(env, options);
    }
    if (pathname === ROOT && request.method === "POST") {
      return await createLink(request, env, options, actor);
    }
    // Read-only collection self-test for any listed link (not only
    // admin-generated): same plain Admin session as the list read,
    // no giftcard.write / fresh-MFA write gate, zero writes.
    const selfTestMatch = new RegExp(
      `^${ROOT}/([^/]+)/collection-self-test$`).exec(pathname);
    if (selfTestMatch) {
      if (request.method !== "GET") return bareError(405, "method_not_allowed");
      let linkId;
      try { linkId = decodeURIComponent(selfTestMatch[1]); }
      catch { return bareError(404, "not_found"); }
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(linkId)) {
        return bareError(404, "not_found");
      }
      return await collectionSelfTest(env, options, linkId);
    }
    // Detail single-pull (drawer): GET /:id, any listed source.
    const detailMatch = new RegExp(`^${ROOT}/([^/]+)$`).exec(pathname);
    if (detailMatch && request.method === "GET") {
      let linkId;
      try { linkId = decodeURIComponent(detailMatch[1]); }
      catch { return bareError(404, "not_found"); }
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(linkId)) {
        return bareError(404, "not_found");
      }
      return await detailLink(env, options, linkId);
    }
    const actionMatch = new RegExp(
      `^${ROOT}/([^/]+)/(disable|enable|terms)$`).exec(pathname);
    if (actionMatch) {
      if (!LINK_ID.test(actionMatch[1])) return bareError(404, "not_found");
      if (request.method !== "POST") return bareError(405, "method_not_allowed");
      if (actionMatch[2] === "terms") {
        return await editLinkTerms(request, env, options, actor, actionMatch[1]);
      }
      return actionMatch[2] === "disable"
        ? await disableLink(request, env, options, actor, actionMatch[1])
        : await enableLink(request, env, options, actor, actionMatch[1]);
    }
    return bareError(404, "not_found");
  } catch (error) {
    if (error instanceof AdminRouteError) return bareError(error.status, error.code);
    return bareError(503, "subscription_link_unavailable");
  }
}
