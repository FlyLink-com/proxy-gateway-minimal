// Admin user soft-disable / re-enable (2026-12-30, Yi: Admin 用户
// 停用统一施工). Soft disable only -- hard delete does not exist on
// this surface. The account row, wallet, entitlements and identity
// bindings all stay; only platform_accounts.status flips:
//
//   POST /api/admin/platform/user-monitor/accounts/:id/disable
//   POST /api/admin/platform/user-monitor/accounts/:id/enable
//   POST /api/admin/platform/user-monitor/accounts/batch-disable
//   POST /api/admin/platform/user-monitor/accounts/batch-enable
//
// Session revocation is mostly structural: portal auth, Admin auth
// and desktop login all require account.status = 'active' on every
// request, so the flip cuts API access immediately even though the
// Cognito token itself is not revoked provider-side. Desktop web
// sessions additionally get revoked_at_ms stamped in the same batch
// so a later re-enable cannot resurrect them. Subscription links
// are NOT cut: rendering keys off the tenant/artifact, not the
// account status, and stopping a paid link is a separate decision.
//
// Authorization mirrors the other Admin domain writes: plain Admin
// session (handleAdminBackend already authenticated the actor),
// fresh MFA (auth_time within 15 minutes), the ADMIN write gate
// (default closed) and the epoch-fenced batch. support_agent never
// holds this write. Every actual transition appends a
// platform_account_admin_audit row (migration 0044) in the same
// batch as the status flip.
//
// Protected accounts can never be disabled here, single or batch:
// the actor's own account, any account holding an active
// cognito-admin binding or support_role super_admin, issuance
// system accounts (admin_generated / system_issuance origin, the
// 签发账户 of the issued view), and portal_user_20260604_009.
// Single disable answers 403 account_protected with a reason; batch
// skips them and reports each in `skipped`. Re-enable is never
// protection-blocked (restoring access is the safe direction).
//
// Transitions: disable accepts active|suspended -> disabled;
// enable accepts disabled -> active only. Already in the target
// status is a 200 no-op (changed:false, no audit row). Enabling a
// suspended account is 409 account_suspended -- suspension is not
// this surface's state to lift.

import {
  ADMIN_WRITE_PRODUCTION_FLAG, AdminRouteError, all, bareError,
  exactKeys, fail, jsonResponse, nowIso, readJsonBody,
} from "./admin-backend-shared.mjs";
import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import { createEpochFencedD1Global } from "./epoch-fenced-d1.mjs";
import { classifyAuthorityBatchFailure } from "./writer-authority.mjs";

const REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SINGLE_PATH =
  /^\/api\/admin\/platform\/user-monitor\/accounts\/([^/]+)\/(disable|enable)$/;
const BATCH_PATH =
  /^\/api\/admin\/platform\/user-monitor\/accounts\/(batch-disable|batch-enable)$/;
const MAX_BATCH = 100;
const MFA_MAX_AGE_MS = 15 * 60 * 1000;
// Yi 2026-12-30: this account is batch-protected by name, on top of
// the origin/role protections below.
export const PROTECTED_ACCOUNT_IDS = new Set(["portal_user_20260604_009"]);

function randomHex(bytes) {
  const raw = new Uint8Array(bytes);
  crypto.getRandomValues(raw);
  return [...raw].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Account origin, same derivation as admin-backend-routes
// ACCOUNT_SOURCE_SQL (kept in sync by hand; importing it would
// cycle through the dispatcher).
function accountSource(metadata) {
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

function parseMetadata(raw) {
  try {
    const parsed = JSON.parse(raw ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed : {};
  } catch {
    return {};
  }
}

// Returns the protection reason, or null when the account may be
// disabled. Order matters for the reported reason: self first (the
// super_admin-cannot-disable-self rule), then the named account,
// then admin holders, then issuance system accounts.
function protectionReason(account, actor) {
  if (account.id === actor?.accountRef) return "self";
  if (PROTECTED_ACCOUNT_IDS.has(account.id)) return "protected_account";
  if (account.hasAdminBinding
      || account.metadata.support_role === "super_admin") {
    return "protected_admin";
  }
  const source = accountSource(account.metadata);
  if (source === "admin_generated" || source === "system_issuance") {
    return "protected_issuance";
  }
  return null;
}

// Exported for admin-user-grant-routes.mjs: the coin grant write
// shares this exact authorization and gate, by import not by copy.
export function requireWriteAuth(options, actor) {
  if (actor?.supportRole === "support_agent"
      || !(actor?.supportRole === "admin"
        || actor?.supportRole === "super_admin"
        || (Array.isArray(actor?.scopes)
          && actor.scopes.includes("wallet.write")))) {
    fail(403, "user_admin_forbidden");
  }
  const nowMs = Date.parse(nowIso(options));
  const authMs = Number.isSafeInteger(actor?.authTime)
    ? actor.authTime * 1000 : null;
  if (authMs === null || authMs > nowMs + 60_000
      || nowMs - authMs > MFA_MAX_AGE_MS) {
    fail(403, "admin_fresh_mfa_required");
  }
}

export async function writeGate(env) {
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

async function loadAccounts(db, ids) {
  const placeholders = ids.map(() => "?").join(",");
  const rows = await all(db, `
    SELECT id, status, metadata_json,
      EXISTS(SELECT 1 FROM platform_identity_bindings b
              WHERE b.account_id = platform_accounts.id
                AND b.issuer_ref = 'cognito-admin'
                AND b.status = 'active') AS has_admin_binding
      FROM platform_accounts WHERE id IN (${placeholders})`, ...ids);
  const byId = new Map();
  for (const row of rows) {
    byId.set(row.id, {
      id: row.id,
      status: row.status,
      metadata: parseMetadata(row.metadata_json),
      hasAdminBinding: row.has_admin_binding === 1,
    });
  }
  return byId;
}

// Desktop web sessions are the only server-side session rows; a
// missing table (pre-0034 database) means zero, not an error --
// the account-status gate still cuts access.
async function countLiveDesktopSessions(db, ids) {
  const placeholders = ids.map(() => "?").join(",");
  try {
    const rows = await all(db, `
      SELECT account_id, COUNT(*) AS n FROM platform_desktop_sessions
       WHERE account_id IN (${placeholders}) AND revoked_at_ms IS NULL
       GROUP BY account_id`, ...ids);
    return new Map(rows.map((row) => [row.account_id, row.n]));
  } catch (error) {
    if (String(error?.message ?? "").includes("no such table")) {
      return new Map();
    }
    throw error;
  }
}

function parseReason(body) {
  if (body.reason === undefined) return null;
  if (typeof body.reason !== "string" || body.reason.length > 200
      || /[\u0000-\u001f\u007f]/.test(body.reason)) {
    fail(400, "invalid_body");
  }
  const trimmed = body.reason.trim();
  return trimmed === "" ? null : trimmed;
}

async function readBody(request) {
  const raw = await request.clone().text();
  if (raw.trim() === "") return {};
  const body = await readJsonBody(request);
  if (!body) fail(400, "invalid_body");
  return body;
}

// Plan one transition. Returns { outcome } where outcome is one of
// { kind: "change", ... } | { kind: "noop", status } |
// { kind: "skip", reason } | { kind: "conflict", code }.
function planTransition(account, action, actor) {
  const target = action === "disable" ? "disabled" : "active";
  if (account.status === target) {
    return { kind: "noop", status: target };
  }
  if (action === "enable" && account.status === "suspended") {
    return { kind: "conflict", code: "account_suspended" };
  }
  if (action === "disable") {
    const reason = protectionReason(account, actor);
    if (reason) return { kind: "skip", reason };
  }
  if (!["active", "suspended", "disabled"].includes(account.status)) {
    return { kind: "conflict", code: "account_status_unknown" };
  }
  return {
    kind: "change",
    previousStatus: account.status,
    status: target,
  };
}

async function applyTransitions(env, fenced, options, actor, action, plans, reason) {
  const changes = plans.filter((plan) => plan.outcome.kind === "change");
  if (changes.length === 0) return;
  const at = nowIso(options);
  const nowMs = Date.parse(at);
  const sessionCounts = action === "disable"
    ? await countLiveDesktopSessions(
      env.CONTROL_DB, changes.map((plan) => plan.account.id))
    : new Map();
  const statements = [];
  for (const plan of changes) {
    const { account, outcome } = plan;
    const sessionsRevoked = sessionCounts.get(account.id) ?? 0;
    plan.sessionsRevoked = sessionsRevoked;
    // Status guard in the WHERE: if the row moved since the read,
    // this update matches nothing and the audit row would lie, so
    // the audit insert re-checks the new status in the same batch.
    statements.push(fenced.prepare(`
      UPDATE platform_accounts SET status = ?, updated_at = ?
       WHERE id = ? AND status = ?`)
      .bind(outcome.status, at, account.id, outcome.previousStatus));
    if (action === "disable" && sessionsRevoked > 0) {
      statements.push(fenced.prepare(`
        UPDATE platform_desktop_sessions
           SET revoked_at_ms = ?, updated_at_ms = ?
         WHERE account_id = ? AND revoked_at_ms IS NULL`)
        .bind(nowMs, nowMs, account.id));
    }
    statements.push(fenced.prepare(`
      INSERT INTO platform_account_admin_audit
        (id, account_id, action, actor_account_ref, previous_status,
         new_status, reason, sessions_revoked, created_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS(SELECT 1 FROM platform_accounts
                     WHERE id = ? AND status = ? AND updated_at = ?)`)
      .bind(
        `acctadm_${randomHex(16)}`, account.id, action,
        actor.accountRef, outcome.previousStatus, outcome.status,
        reason, sessionsRevoked, at,
        account.id, outcome.status, at,
      ));
  }
  try {
    await fenced.batch(statements);
  } catch (error) {
    const denied = classifyAuthorityBatchFailure(error);
    if (denied) fail(409, denied.code);
    fail(503, "user_admin_unavailable");
  }
}

async function handleSingle(request, env, options, actor, accountId, action) {
  if (!REF.test(accountId)) fail(400, "invalid_query");
  const body = await readBody(request);
  if (!exactKeys(body, [], ["reason"])) fail(400, "invalid_body");
  const reason = parseReason(body);
  requireWriteAuth(options, actor);
  const gate = await writeGate(env);
  if (gate.response) return gate.response;
  const accounts = await loadAccounts(env.CONTROL_DB, [accountId]);
  const account = accounts.get(accountId);
  if (!account) fail(404, "account_not_found");
  const outcome = planTransition(account, action, actor);
  if (outcome.kind === "skip") {
    return jsonResponse(403, { error: "account_protected", reason: outcome.reason });
  }
  if (outcome.kind === "conflict") fail(409, outcome.code);
  const plan = { account, outcome, sessionsRevoked: 0 };
  await applyTransitions(env, gate.fenced, options, actor, action, [plan], reason);
  return jsonResponse(200, {
    accountId: account.id,
    status: outcome.status,
    previousStatus: account.status,
    changed: outcome.kind === "change",
    sessionsRevoked: plan.sessionsRevoked,
  });
}

async function handleBatch(request, env, options, actor, action) {
  const body = await readBody(request);
  if (!exactKeys(body, ["accountIds"], ["reason"])) fail(400, "invalid_body");
  const reason = parseReason(body);
  if (!Array.isArray(body.accountIds)
      || body.accountIds.length < 1
      || body.accountIds.length > MAX_BATCH
      || body.accountIds.some((id) => typeof id !== "string" || !REF.test(id))) {
    fail(400, "invalid_body");
  }
  const ids = [...new Set(body.accountIds)];
  requireWriteAuth(options, actor);
  const gate = await writeGate(env);
  if (gate.response) return gate.response;
  const accounts = await loadAccounts(env.CONTROL_DB, ids);
  const plans = [];
  const skipped = [];
  for (const id of ids) {
    const account = accounts.get(id);
    if (!account) {
      skipped.push({ accountId: id, reason: "not_found" });
      continue;
    }
    const outcome = planTransition(account, action, actor);
    if (outcome.kind === "skip") {
      skipped.push({ accountId: id, reason: outcome.reason });
      continue;
    }
    if (outcome.kind === "conflict") {
      skipped.push({ accountId: id, reason: outcome.code });
      continue;
    }
    plans.push({ account, outcome, sessionsRevoked: 0 });
  }
  await applyTransitions(env, gate.fenced, options, actor, action, plans, reason);
  const results = plans.map((plan) => ({
    accountId: plan.account.id,
    status: plan.outcome.status,
    previousStatus: plan.account.status,
    changed: plan.outcome.kind === "change",
    sessionsRevoked: plan.sessionsRevoked,
  }));
  return jsonResponse(200, {
    action,
    results,
    skipped,
    summary: {
      requested: ids.length,
      changed: results.filter((r) => r.changed).length,
      unchanged: results.filter((r) => !r.changed).length,
      skipped: skipped.length,
    },
  });
}

// Returns a Response for the four disable/enable paths, or null
// when the path is not one of them. Mounted from
// handleAdminBackend after the actor is authenticated.
export async function handleAdminUserAccounts(request, env, options, actor) {
  const { pathname } = new URL(request.url);
  const batch = BATCH_PATH.exec(pathname);
  const single = batch ? null : SINGLE_PATH.exec(pathname);
  if (!batch && !single) return null;
  try {
    if (request.method !== "POST") return bareError(405, "method_not_allowed");
    if (batch) {
      return await handleBatch(
        request, env, options, actor,
        batch[1] === "batch-disable" ? "disable" : "enable",
      );
    }
    let accountId;
    try {
      accountId = decodeURIComponent(single[1]);
    } catch {
      return bareError(400, "invalid_query");
    }
    return await handleSingle(request, env, options, actor, accountId, single[2]);
  } catch (error) {
    if (error instanceof AdminRouteError) return bareError(error.status, error.code);
    return bareError(503, "user_admin_unavailable");
  }
}
