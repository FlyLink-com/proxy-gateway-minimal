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
import { createEpochFencedD1Global } from "./epoch-fenced-d1.mjs";
import { classifyAuthorityBatchFailure } from "./writer-authority.mjs";
import { createPortalTotpSecretProtector } from
  "../../../shared/domain/security/portal-totp-verifier.mjs";
import { edgeCredentialRefForOrderChannel } from
  "../../../server/services/edge/order-credential-issuer.mjs";
import { EMAIL_DISPLAY_FALLBACK, maskEmail } from
  "../../../server/services/platform/email-masking.mjs";
import { cycleUsageFromRollup, usageCycleForBinding } from
  "../../../shared/domain/billing/usage-billing-cycle.mjs";
import {
  GIFTCARD_WRITE, hasGiftcardCapability, resolveGiftcardCapabilities,
} from "./giftcard-capabilities.mjs";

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

function publicBaseUrl(env) {
  try {
    const configured = new URL(String(env?.SUBSCRIPTION_PUBLIC_BASE_URL || "").trim());
    if (configured.protocol === "https:" && !configured.username
        && configured.pathname === "/" && !configured.search && !configured.hash) {
      return configured.origin;
    }
  } catch { /* fall through to the production public origin */ }
  return "https://sub.flinkvpn.com";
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
    await fenced.batch(statements);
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
// current-cycle usage as trafficUsedBytes (same cycleUsageFromRollup
// the runtime uses) and keep the lifetime cumulative separately.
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
      cycleBytes: 0, lifetimeBytes: 0, collected: false,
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
      entry.cycleBytes += cycleUsageFromRollup(
        rollup, bindings.get(rollup.entitlement_id), at).totalBytes;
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
    || row.entitlement_status !== "active"
    || (row.tenant_status !== null && row.tenant_status !== "active")
    || (row.artifact_status !== null && row.artifact_status !== "active");
  const status = disabled ? "disabled"
    : expiresMs <= nowMs ? "expired"
    : validFromMs > nowMs ? "pending" : "active";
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
    trafficLimitBytes: Number(row.traffic_limit_bytes) || 0,
    trafficUsedBytes: usage?.cycleBytes ?? 0,
    trafficLifetimeUsedBytes: usage?.lifetimeBytes ?? 0,
    trafficLifetimeLimitBytes: usage?.lifetimeLimitBytes ?? 0,
    usageCadence: usage?.cadence ?? null,
    usageCycleStartedAt: usage?.cycleStartedAt ?? null,
    usageCycleEndedAt: usage?.cycleEndedAt ?? null,
    usageCollected: usage?.collected ?? false,
    usageLastCollectedAt: usage?.lastCollectedAt ?? null,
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
           ORDER BY a.created_at DESC, a.id DESC LIMIT 1) AS refresh_count
    FROM platform_issued_subscription_links l
    JOIN platform_issuance_requests q ON q.id = l.request_id
    JOIN platform_entitlements e ON e.id = q.entitlement_id
    LEFT JOIN subscription_tenants t ON t.id = l.tenant_ref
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

async function listLinks(request, env, options, accountId = null) {
  const db = env.CONTROL_DB;
  const nodes = await activeNodes(db);
  // Optional per-account filter for the user-management detail
  // drawer; nodes/summary stay platform-wide either way.
  const rows = await all(db,
    `${LINK_SELECT}
      WHERE (? IS NULL OR q.account_id = ?)
      ORDER BY l.created_at DESC, l.id DESC LIMIT 1000`,
    accountId, accountId);
  const nowMs = Date.parse(nowIso(options));
  const usage = await usageByEntitlement(db, rows, nowMs);
  const summary = await systemUsageSummary(db, nowMs);
  return jsonResponse(200, {
    nodes: nodes.map((row) => ({ id: row.node_ref, region: row.region_ref })),
    items: rows.map((row) => projectLink(row, nowMs, usage.get(row.entitlement_id))),
    summary,
  });
}

async function createLink(request, env, options, actor) {
  await requireIssuanceWriteAuth(env, options, actor);
  const gated = await writeGate(env);
  if (gated.response) return gated.response;
  const body = await readJsonBody(request);
  if (!body || !exactKeys(body, ["label", "durationDays", "trafficGb", "nodeId"])
      || typeof body.label !== "string" || !LABEL.test(body.label.trim())
      || !Number.isSafeInteger(body.durationDays)
      || body.durationDays < 1 || body.durationDays > 3650
      || !Number.isSafeInteger(body.trafficGb)
      || body.trafficGb < 1 || body.trafficGb > 100_000
      || typeof body.nodeId !== "string" || !NODE_ID.test(body.nodeId)) {
    fail(400, "invalid_input");
  }
  const db = env.CONTROL_DB;
  const nodes = await activeNodes(db);
  const selected = nodes.find((row) => row.node_ref === body.nodeId);
  if (!selected) fail(400, "node_unavailable");
  const selectedChannels = parseChannelRefs(selected.channel_refs_json);
  const channels = [...new Set([
    ...selectedChannels,
    ...nodes.filter((row) => row.node_ref !== body.nodeId)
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
  const validUntil = new Date(
    Date.parse(at) + body.durationDays * DAY_MS).toISOString();
  const trafficLimitBytes = body.trafficGb * GIB;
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
    body.durationDays > 31 ? "yearly" : "monthly", body.durationDays,
    at, at, at, actorRef, validUntil, validUntil, entitlementId, linkId,
    tenantId, primary?.channel ?? null, primary?.ref ?? null,
    primary?.digest ?? null,
    JSON.stringify({ type: "admin_generated_link", linkId })));
  statements.push(s.prepare(
    `INSERT INTO subscription_audit_events(id, action, tenant_id, actor, created_at, metadata_json)
     VALUES (?, 'admin_link_created', ?, ?, ?, ?)`,
  ).bind(`audit_${suffix}`, tenantId, actorRef, at,
    JSON.stringify({ linkId, nodeId: body.nodeId, channelRef: renderNodeId,
      durationDays: body.durationDays, trafficGb: body.trafficGb })));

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
      plan: ADMIN_LINK_PLAN, nodeId: renderNodeId, status: "active",
      manageable: true, trafficLimitBytes, trafficUsedBytes: 0,
      trafficLifetimeUsedBytes: 0, trafficLifetimeLimitBytes: trafficLimitBytes,
      usageCadence: "lifetime",
      usageCycleStartedAt: at, usageCycleEndedAt: validUntil,
      usageCollected: false, usageLastCollectedAt: null,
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
  if (Date.parse(row.expires_at ?? row.valid_until) <= Date.parse(at)) {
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

// Returns a Response for /api/admin/subscription-links paths, or null.
// The caller has already authenticated the admin session.
export async function handleAdminSubscriptionLinks(request, env, options, actor) {
  const url = new URL(request.url);
  const { pathname } = url;
  if (pathname !== ROOT && !pathname.startsWith(`${ROOT}/`)) return null;
  try {
    const params = [...url.searchParams.keys()];
    const accountId = url.searchParams.get("accountId");
    if (params.length !== 0
        && !(pathname === ROOT && request.method === "GET"
          && params.length === 1 && params[0] === "accountId"
          && /^[A-Za-z0-9._:-]{1,128}$/.test(accountId ?? ""))) {
      fail(400, "invalid_input");
    }
    if (pathname === ROOT && request.method === "GET") {
      return await listLinks(request, env, options, accountId);
    }
    if (pathname === ROOT && request.method === "POST") {
      return await createLink(request, env, options, actor);
    }
    const actionMatch = new RegExp(`^${ROOT}/([^/]+)/(disable|enable)$`).exec(pathname);
    if (actionMatch) {
      if (!LINK_ID.test(actionMatch[1])) return bareError(404, "not_found");
      if (request.method !== "POST") return bareError(405, "method_not_allowed");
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
