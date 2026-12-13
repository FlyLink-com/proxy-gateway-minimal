// Support Center专项测试 (06 文档测试矩阵 T-01～T-20 的 Worker 部分)。
//
// 执行方式: handler 级直接调用 + 真实 Miniflare D1 (0015 已应用) +
// RSA 自签 Cognito 测试 token + JWKS fetcher stub (仿
// business-read-routes.test.mjs / cognito-verifier.test.mjs 的模式)。
// 路由挂载 (index.mjs dispatch) 用 mf.dispatchFetch 做冒烟验证。
//
// 覆盖映射:
//   T-01 鉴权/隔离, T-02 创建+校验, T-03 capability 矩阵 (含
//   wallet.write 不授予 Support 权限的负向用例), T-04 状态机,
//   T-05 用户消息自动恢复, T-06 用户重开 (30 天/一次), T-07 指派+
//   乐观锁, T-08/T-13 内部备注隔离, T-09 幂等, T-10 限流,
//   T-11 并发 (同 version 双写 / 同 key 双提交), T-12 附件 404,
//   T-15 D1 持久化行, T-16 重启持久化 (d1Persist), T-18 契约形状,
//   T-20 relay 合同 (Worker 侧)。
// 未在本文件覆盖 (见报告): T-14 派发器 (v1 无派发器, 只断言 outbox
// 入队; B-06), T-17 恢复演练 (未跑), T-19 Android (不适用),
// T-20 的 BFF/Admin 前端部分 (见 server/tests/support-relay.test.mjs)。

import test from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, webcrypto } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { createWorker, applyMigration } from "./helpers.mjs";
import {
  handleCreateSupportRequest,
  handleListMySupportRequests,
  handleGetMySupportRequest,
  handleAppendMyMessage,
  handleListAdminSupportTickets,
  handleGetAdminSupportTicket,
  handleAssignAdminSupportTicket,
  handleAppendAdminMessage,
  handleChangeAdminSupportStatus,
  handleListAdminSupportEvents,
  handleListAdminSupportAssignees,
  isSupportPath,
} from "../src/support-routes.mjs";
import {
  resolveRelayMoneyRoute,
  relayForwardHeaders,
} from "../src/relay-money-entry.mjs";
import { resetCognitoJwksCacheForTests } from "../src/cognito-verifier.mjs";
import { resolveSupportWriteGate } from "../src/support-write-gate.mjs";

globalThis.crypto ??= webcrypto;

const NOW_S = 1796700000;
const NOW_MS = NOW_S * 1000;
const PORTAL_ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_PortalPool";
const ADMIN_ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_AdminPool";

const USER_SUB = "11111111-2222-3333-4444-555555555555";
const USER2_SUB = "22222222-3333-4444-5555-666666666666";
const AGENT_SUB = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const AGENT2_SUB = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
const SUPER_SUB = "cccccccc-dddd-eeee-ffff-000000000000";
const ADMIN_SUB = "dddddddd-eeee-ffff-0000-111111111111";
const SUSP_SUB = "eeeeeeee-ffff-0000-1111-222222222222";
const UNBOUND_SUB = "ffffffff-0000-1111-2222-333333333333";
const RL_SUB = "12345678-0000-1111-2222-333333333333";

const b64 = (x) => Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64url");
// Bearer value built by concatenation (never written as one literal).
const TEST_BEARER = ["Bearer", "test-token-1"].join(" ");
function makeKeys(kid) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    kid,
    privateKey,
    jwk: { ...publicKey.export({ format: "jwk" }), kid, kty: "RSA", use: "sig", alg: "RS256" },
  };
}
const portal = makeKeys("portal-key");
const admin = makeKeys("admin-key");
function token(key, claims) {
  const h = b64({ alg: "RS256", kid: key.kid, typ: "JWT" });
  const p = b64(claims);
  const sign = createSign("RSA-SHA256");
  sign.update(`${h}.${p}`);
  return `${h}.${p}.${sign.sign(key.privateKey).toString("base64url")}`;
}
function portalToken(sub, clockS = NOW_S) {
  return token(portal, {
    sub, iss: PORTAL_ISSUER, client_id: "test-portal-client", token_use: "access",
    scope: "openid profile", auth_time: clockS - 60, iat: clockS - 60, exp: clockS + 3600,
    username: sub,
  });
}
function adminToken(sub, clockS = NOW_S) {
  return token(admin, {
    sub, iss: ADMIN_ISSUER, client_id: "test-admin-client", token_use: "access",
    scope: "openid profile", auth_time: clockS - 60, iat: clockS - 60, exp: clockS + 3600,
    username: sub, amr: ["mfa"],
  });
}
function fixtureFetch() {
  return async (url) => {
    const keys = url.startsWith(PORTAL_ISSUER) ? [portal.jwk] : [admin.jwk];
    return new Response(JSON.stringify({ keys }), {
      headers: { "content-type": "application/json" },
    });
  };
}

let mf;
let db;
let env;
let keySeq = 0;
function nextKey() {
  keySeq += 1;
  return `test-key-${String(keySeq).padStart(12, "0")}`;
}
function opts(nowMs = NOW_MS, clockS = NOW_S) {
  return { fetcher: fixtureFetch(), nowSeconds: clockS, nowMs };
}
function req(path, { method = "GET", jwt = null, body = undefined, key = null, ip = null } = {}) {
  const headers = { "content-type": "application/json" };
  if (jwt) headers.authorization = `Bearer ${jwt}`;
  if (key) headers["idempotency-key"] = key;
  if (ip) headers["cf-connecting-ip"] = ip;
  return new Request(`https://worker.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function call(handler, request, options = opts()) {
  // Handlers for :id routes take the ticket id as a 4th argument; in
  // production handleSupportRequest extracts it from the path. Mirror
  // that here so direct handler calls behave like dispatched ones
  // (without it every :id call sees ticketId === undefined and 404s).
  const pathname = new URL(request.url).pathname;
  const idMatch =
    pathname.match(/^\/v1\/me\/support-requests\/([^/]+)/) ??
    pathname.match(/^\/(?:v1|api)\/admin\/support\/tickets\/([^/]+)/);
  const res = await handler(request, env, options, idMatch?.[1]);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON body */ }
  return { status: res.status, json, text, headers: res.headers };
}

async function seedAccount(id, metadataJson = null) {
  await db
    .prepare(
      "INSERT INTO platform_accounts (id, owner_ref, status, created_at, updated_at, metadata_json) " +
        "VALUES (?, ?, 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?)",
    )
    .bind(id, `owner-${id}`, metadataJson ?? '{"registrationSource":"self_service_portal"}')
    .run();
}
async function seedBinding(accountId, issuerRef, subjectRef) {
  await db
    .prepare(
      "INSERT INTO platform_identity_bindings " +
        "(id, account_id, issuer_ref, subject_ref, status, created_at_ms, updated_at_ms, revoked_at_ms) " +
        "VALUES (?, ?, ?, ?, 'active', ?, ?, NULL)",
    )
    .bind(`bind-${accountId}-${issuerRef}`, accountId, issuerRef, subjectRef, NOW_MS, NOW_MS)
    .run();
}

async function createTicket(jwt, { category = "subscription", message = "订阅链接打不开，显示已过期，请帮忙看看。", key = nextKey(), ...rest } = {}) {
  const res = await call(
    handleCreateSupportRequest,
    req("/v1/me/support-requests", {
      method: "POST", jwt, key,
      body: { category, message, ...rest },
    }),
  );
  return res;
}
async function adminStatus(ticketId, targetStatus, { jwt, version, reason, reasonDetail, key = nextKey() } = {}) {
  const body = { status: targetStatus, version };
  if (reason !== undefined) body.reason = reason;
  if (reasonDetail !== undefined) body.reasonDetail = reasonDetail;
  return call(
    handleChangeAdminSupportStatus,
    req(`/v1/admin/support/tickets/${ticketId}/status`, { method: "POST", jwt, key, body }),
  );
}
async function adminReply(ticketId, { jwt, message, visibility, version, key = nextKey() } = {}) {
  const body = { message };
  if (visibility !== undefined) body.visibility = visibility;
  if (version !== undefined) body.version = version;
  return call(
    handleAppendAdminMessage,
    req(`/v1/admin/support/tickets/${ticketId}/messages`, { method: "POST", jwt, key, body }),
  );
}
async function adminAssign(ticketId, { jwt, assignee, version, key = nextKey() } = {}) {
  return call(
    handleAssignAdminSupportTicket,
    req(`/v1/admin/support/tickets/${ticketId}/assignment`, {
      method: "PATCH", jwt, key, body: { assignee, version },
    }),
  );
}
async function adminDetail(ticketId, jwt) {
  return call(
    handleGetAdminSupportTicket,
    req(`/v1/admin/support/tickets/${ticketId}`, { jwt }),
  );
}
async function userDetail(ticketId, jwt) {
  return call(
    handleGetMySupportRequest,
    req(`/v1/me/support-requests/${ticketId}`, { jwt }),
  );
}

test.before(async () => {
  resetCognitoJwksCacheForTests();
  const worker = await createWorker({ seed: false });
  mf = worker.mf;
  db = worker.db;
  env = {
    CONTROL_DB: db,
    COGNITO_PORTAL_ISSUER: PORTAL_ISSUER,
    COGNITO_PORTAL_CLIENT_IDS: "test-portal-client",
    COGNITO_ADMIN_ISSUER: ADMIN_ISSUER,
    COGNITO_ADMIN_CLIENT_IDS: "test-admin-client",
    COGNITO_ADMIN_REQUIRE_MFA: "true",
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
  };
  await seedAccount("acct-supt-user-1");
  await seedBinding("acct-supt-user-1", "cognito-portal", USER_SUB);
  await seedAccount("acct-supt-user-2");
  await seedBinding("acct-supt-user-2", "cognito-portal", USER2_SUB);
  await seedAccount("acct-supt-agent-1", JSON.stringify({ support_role: "support_agent" }));
  await seedBinding("acct-supt-agent-1", "cognito-admin", AGENT_SUB);
  await seedAccount("acct-supt-agent-2", JSON.stringify({
    support_role: "support_agent",
    support_capabilities: ["support.tickets.assign", "support.internal_notes.read", "support.internal_notes.write"],
  }));
  await seedBinding("acct-supt-agent-2", "cognito-admin", AGENT2_SUB);
  await seedAccount("acct-supt-super-1", JSON.stringify({ support_role: "super_admin" }));
  await seedBinding("acct-supt-super-1", "cognito-admin", SUPER_SUB);
  await seedAccount("acct-supt-admin-1");
  await seedBinding("acct-supt-admin-1", "cognito-admin", ADMIN_SUB);
  await db
    .prepare(
      "INSERT INTO platform_accounts (id, owner_ref, status, created_at, updated_at, metadata_json) " +
        "VALUES ('acct-supt-susp-1', 'owner-susp', 'suspended', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}')",
    )
    .run();
  await seedBinding("acct-supt-susp-1", "cognito-portal", SUSP_SUB);
  // synthetic_only write gate requires the isolation marker row
  // (checkout_candidate_marker, same marker as the money gate).
  await db.prepare("INSERT OR REPLACE INTO checkout_candidate_marker VALUES (1, 'synthetic_only')").run();
  await seedAccount("acct-supt-rl-1");
  await seedBinding("acct-supt-rl-1", "cognito-portal", RL_SUB);
});

test.after(async () => {
  if (mf) await mf.dispose();
});

const USER_JWT = () => portalToken(USER_SUB);
const USER2_JWT = () => portalToken(USER2_SUB);
const AGENT_JWT = () => adminToken(AGENT_SUB);
const AGENT2_JWT = () => adminToken(AGENT2_SUB);
const SUPER_JWT = () => adminToken(SUPER_SUB);
const ADMIN_JWT = () => adminToken(ADMIN_SUB);

test("T-01 auth: missing/invalid/unbound/suspended tokens rejected, pools isolated", async () => {
  const noToken = await createTicket(null);
  assert.equal(noToken.status, 401);
  assert.equal(noToken.json.error.code, "unauthorized");
  const garbage = await createTicket("not-a-jwt");
  assert.equal(garbage.status, 401);
  // Admin-pool token on the user surface: wrong pool -> 401.
  const wrongPool = await createTicket(adminToken(AGENT_SUB));
  assert.equal(wrongPool.status, 401);
  // Portal token on the admin surface: wrong pool -> 401.
  const adminListWrongPool = await call(
    handleListAdminSupportTickets,
    req("/v1/admin/support/tickets", { jwt: portalToken(USER_SUB) }),
  );
  assert.equal(adminListWrongPool.status, 401);
  // Valid token but no binding -> 403 identity_not_bound.
  const unbound = await createTicket(portalToken(UNBOUND_SUB));
  assert.equal(unbound.status, 403);
  assert.equal(unbound.json.error.code, "identity_not_bound");
  // Bound but suspended account -> 403 account_not_active.
  const suspended = await createTicket(portalToken(SUSP_SUB));
  assert.equal(suspended.status, 403);
  assert.equal(suspended.json.error.code, "account_not_active");
});

test("T-02 create: 201 summary + D1 rows; validation rejects owner keys, bad enum, short message, missing key", async () => {
  const created = await createTicket(USER_JWT());
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.match(created.json.request.id, /^supt_[a-z0-9]+_[a-z0-9]{6}$/);
  assert.equal(created.json.request.status, "OPEN");
  assert.equal(created.json.request.messageProvided, true);
  assert.equal(created.json.request.safety.noRawMessageReturned, true);
  assert.equal("message" in created.json.request, false);
  const ticketId = created.json.request.id;
  const ticket = await db.prepare("SELECT * FROM platform_support_tickets WHERE id = ?").bind(ticketId).first();
  assert.equal(ticket.account_id, "acct-supt-user-1");
  assert.equal(ticket.status, "OPEN");
  assert.equal(ticket.version, 1);
  const messages = await db.prepare("SELECT * FROM platform_support_messages WHERE ticket_id = ?").bind(ticketId).all();
  assert.equal(messages.results.length, 1);
  assert.equal(messages.results[0].seq, 1);
  assert.equal(messages.results[0].visibility, "user_visible");
  const events = await db.prepare("SELECT * FROM platform_support_events WHERE ticket_id = ?").bind(ticketId).all();
  assert.equal(events.results.length, 1);
  assert.equal(events.results[0].event_type, "created");
  const outbox = await db.prepare("SELECT * FROM platform_support_outbox WHERE ticket_id = ?").bind(ticketId).all();
  assert.equal(outbox.results.length, 1);
  assert.equal(outbox.results[0].purpose, "ticket_created");
  assert.equal(outbox.results[0].status, "pending");
  const idem = await db.prepare(
    "SELECT * FROM platform_write_idempotency_keys WHERE scope LIKE 'POST:/v1/me/support-requests%'",
  ).all();
  assert.equal(idem.results.length, 1);
  // Idempotency scope is bound to the owning account (P1-A).
  assert.ok(idem.results[0].scope.includes("acct-supt-user-1"));

  // Owner keys in the body are rejected (owner comes from the token only).
  const ownerKey = await call(
    handleCreateSupportRequest,
    req("/v1/me/support-requests", {
      method: "POST", jwt: USER_JWT(), key: nextKey(),
      body: { category: "subscription", message: "这条消息足够长可以提交。", accountId: "acct-supt-user-2" },
    }),
  );
  assert.equal(ownerKey.status, 400);
  assert.equal(ownerKey.json.error.code, "validation_error");
  const badCategory = await createTicket(USER_JWT(), { category: "billing" });
  assert.equal(badCategory.status, 400);
  const shortMessage = await createTicket(USER_JWT(), { message: "太短" });
  assert.equal(shortMessage.status, 400);
  const noKey = await call(
    handleCreateSupportRequest,
    req("/v1/me/support-requests", {
      method: "POST", jwt: USER_JWT(),
      body: { category: "subscription", message: "这条消息足够长可以提交。" },
    }),
  );
  assert.equal(noKey.status, 400);
  assert.equal(noKey.json.error.code, "invalid_idempotency_key");
  const tooBig = await call(
    handleCreateSupportRequest,
    req("/v1/me/support-requests", {
      method: "POST", jwt: USER_JWT(), key: nextKey(),
      body: { category: "subscription", message: "x".repeat(5000) },
    }),
  );
  assert.equal(tooBig.status, 400);
});

test("T-03 capability matrix: plain admin read-only; agent base; explicit grants; super_admin; wallet.write alone grants nothing", async () => {
  const created = await createTicket(USER_JWT());
  assert.equal(created.status, 201);
  const ticketId = created.json.request.id;
  const detail = await adminDetail(ticketId, SUPER_JWT());
  assert.equal(detail.status, 200);
  const version = detail.json.ticket.version;

  // Plain admin: reads pass, every write is 403 (its actor carries
  // scopes ["wallet.write"] from authenticateAdmin — that scope grants
  // no Support capability).
  const plainList = await call(handleListAdminSupportTickets, req("/v1/admin/support/tickets", { jwt: ADMIN_JWT() }));
  assert.equal(plainList.status, 200);
  const plainEvents = await call(
    handleListAdminSupportEvents,
    req(`/v1/admin/support/tickets/${ticketId}/events`, { jwt: ADMIN_JWT() }),
  );
  assert.equal(plainEvents.status, 200);
  const plainReply = await adminReply(ticketId, { jwt: ADMIN_JWT(), message: "管理员纯读角色不应该能回复这条消息。" });
  assert.equal(plainReply.status, 403);
  assert.equal(plainReply.json.error.code, "admin_capability_required");
  const plainStatus = await adminStatus(ticketId, "IN_PROGRESS", { jwt: ADMIN_JWT(), version });
  assert.equal(plainStatus.status, 403);
  const plainAssign = await adminAssign(ticketId, { jwt: ADMIN_JWT(), assignee: "acct-supt-agent-1", version });
  assert.equal(plainAssign.status, 403);

  // support_agent base: reply + status pass; assign + internal notes 403.
  const agentReply = await adminReply(ticketId, { jwt: AGENT_JWT(), message: "您好，已收到您的工单，正在处理中。" });
  assert.equal(agentReply.status, 201);
  const agentAssign = await adminAssign(ticketId, { jwt: AGENT_JWT(), assignee: "acct-supt-agent-1", version: version + 1 });
  assert.equal(agentAssign.status, 403);
  const agentInternal = await adminReply(ticketId, { jwt: AGENT_JWT(), message: "内部备注：这条不应该能发。", visibility: "internal" });
  assert.equal(agentInternal.status, 403);

  // support_agent + explicit grants: assign + internal notes pass.
  const detail2 = await adminDetail(ticketId, AGENT2_JWT());
  const agent2Assign = await adminAssign(ticketId, { jwt: AGENT2_JWT(), assignee: "acct-supt-agent-2", version: detail2.json.ticket.version });
  assert.equal(agent2Assign.status, 200);
  assert.equal(agent2Assign.json.ticket.assignee, "acct-supt-agent-2");
  const agent2Internal = await adminReply(ticketId, { jwt: AGENT2_JWT(), message: "内部备注：已确认是旧链接过期。", visibility: "internal" });
  assert.equal(agent2Internal.status, 201);
  assert.equal(agent2Internal.json.message.visibility, "internal");

  // super_admin: everything passes.
  const detail3 = await adminDetail(ticketId, SUPER_JWT());
  const superStatus = await adminStatus(ticketId, "IN_PROGRESS", { jwt: SUPER_JWT(), version: detail3.json.ticket.version });
  assert.equal(superStatus.status, 200);
});

test("T-04 state machine: legal walk + illegal edges + close reasons + F-08 clears assignee on OPEN", async () => {
  const created = await createTicket(USER_JWT());
  const ticketId = created.json.request.id;
  let version = 1;
  // Illegal: OPEN -> WAITING_USER is not an edge.
  const badEdge = await adminStatus(ticketId, "WAITING_USER", { jwt: AGENT_JWT(), version });
  assert.equal(badEdge.status, 409);
  assert.equal(badEdge.json.error.code, "state_conflict");
  // Unknown status value is 400, not 409.
  const badStatus = await adminStatus(ticketId, "DONE", { jwt: AGENT_JWT(), version });
  assert.equal(badStatus.status, 400);
  // Assign, then walk IN_PROGRESS -> WAITING_USER -> RESOLVED.
  const assigned = await adminAssign(ticketId, { jwt: AGENT2_JWT(), assignee: "acct-supt-agent-1", version });
  assert.equal(assigned.status, 200);
  version = assigned.json.ticket.version;
  const toProgress = await adminStatus(ticketId, "IN_PROGRESS", { jwt: AGENT_JWT(), version });
  assert.equal(toProgress.status, 200);
  version = toProgress.json.ticket.version;
  // F-08: IN_PROGRESS -> OPEN clears the assignee.
  const backToOpen = await adminStatus(ticketId, "OPEN", { jwt: AGENT_JWT(), version });
  assert.equal(backToOpen.status, 200);
  version = backToOpen.json.ticket.version;
  const afterOpen = await adminDetail(ticketId, SUPER_JWT());
  assert.equal(afterOpen.json.ticket.assignee, null);
  const toProgress2 = await adminStatus(ticketId, "IN_PROGRESS", { jwt: AGENT_JWT(), version });
  version = toProgress2.json.ticket.version;
  const toWaiting = await adminStatus(ticketId, "WAITING_USER", { jwt: AGENT_JWT(), version });
  assert.equal(toWaiting.status, 200);
  version = toWaiting.json.ticket.version;
  const toResolved = await adminStatus(ticketId, "RESOLVED", { jwt: AGENT_JWT(), version });
  assert.equal(toResolved.status, 200);
  version = toResolved.json.ticket.version;
  // Same-state change is 409.
  const sameState = await adminStatus(ticketId, "RESOLVED", { jwt: AGENT_JWT(), version });
  assert.equal(sameState.status, 409);
  // Close without reason is 400; other without detail is 400; detail
  // with a non-other reason is 400.
  const noReason = await adminStatus(ticketId, "CLOSED", { jwt: AGENT_JWT(), version });
  assert.equal(noReason.status, 400);
  const otherNoDetail = await adminStatus(ticketId, "CLOSED", { jwt: AGENT_JWT(), version, reason: "other" });
  assert.equal(otherNoDetail.status, 400);
  const detailWithNonOther = await adminStatus(ticketId, "CLOSED", { jwt: AGENT_JWT(), version, reason: "resolved", reasonDetail: "多余说明" });
  assert.equal(detailWithNonOther.status, 400);
  const closed = await adminStatus(ticketId, "CLOSED", { jwt: AGENT_JWT(), version, reason: "duplicate", });
  assert.equal(closed.status, 200);
  version = closed.json.ticket.version;
  const row = await db.prepare("SELECT close_reason, close_reason_detail, closed_at_ms FROM platform_support_tickets WHERE id = ?").bind(ticketId).first();
  assert.equal(row.close_reason, "duplicate");
  assert.equal(row.close_reason_detail, null);
  assert.ok(row.closed_at_ms > 0);
  // Illegal: CLOSED -> RESOLVED.
  const closedToResolved = await adminStatus(ticketId, "RESOLVED", { jwt: AGENT_JWT(), version });
  assert.equal(closedToResolved.status, 409);
  // Admin reopen clears the close columns.
  const reopened = await adminStatus(ticketId, "IN_PROGRESS", { jwt: AGENT_JWT(), version });
  assert.equal(reopened.status, 200);
  const row2 = await db.prepare("SELECT close_reason, close_reason_detail, closed_at_ms FROM platform_support_tickets WHERE id = ?").bind(ticketId).first();
  assert.equal(row2.close_reason, null);
  assert.equal(row2.close_reason_detail, null);
  assert.equal(row2.closed_at_ms, null);
});

test("T-05 user message auto-recovery: WAITING_USER/RESOLVED -> IN_PROGRESS; OPEN unchanged", async () => {
  const created = await createTicket(USER_JWT());
  const ticketId = created.json.request.id;
  // OPEN: user message keeps OPEN.
  const onOpen = await call(
    handleAppendMyMessage,
    req(`/v1/me/support-requests/${ticketId}/messages`, {
      method: "POST", jwt: USER_JWT(), key: nextKey(), body: { message: "补充一下，问题还在，麻烦再看一下。" },
    }),
  );
  assert.equal(onOpen.status, 201);
  assert.equal(onOpen.json.request.status, "OPEN");
  // WAITING_USER -> user message -> IN_PROGRESS, with replied +
  // status_changed audit events.
  const toWaiting = await adminStatus(ticketId, "IN_PROGRESS", { jwt: AGENT_JWT(), version: 2 });
  assert.equal(toWaiting.status, 200);
  const toWaiting2 = await adminStatus(ticketId, "WAITING_USER", { jwt: AGENT_JWT(), version: 3 });
  assert.equal(toWaiting2.status, 200);
  const onWaiting = await call(
    handleAppendMyMessage,
    req(`/v1/me/support-requests/${ticketId}/messages`, {
      method: "POST", jwt: USER_JWT(), key: nextKey(), body: { message: "我试过了，新链接可以打开，谢谢你们。" },
    }),
  );
  assert.equal(onWaiting.status, 201);
  assert.equal(onWaiting.json.request.status, "IN_PROGRESS");
  const events = await db.prepare(
    "SELECT event_type FROM platform_support_events WHERE ticket_id = ? ORDER BY created_at_ms ASC, id ASC",
  ).bind(ticketId).all();
  const types = events.results.map((row) => row.event_type);
  assert.ok(types.includes("replied"));
  assert.ok(types.includes("status_changed"));
  // RESOLVED -> user message -> IN_PROGRESS.
  const detail = await adminDetail(ticketId, SUPER_JWT());
  const toResolved = await adminStatus(ticketId, "RESOLVED", { jwt: AGENT_JWT(), version: detail.json.ticket.version });
  assert.equal(toResolved.status, 200);
  const onResolved = await call(
    handleAppendMyMessage,
    req(`/v1/me/support-requests/${ticketId}/messages`, {
      method: "POST", jwt: USER_JWT(), key: nextKey(), body: { message: "还是不行，问题又出现了，请再处理。" },
    }),
  );
  assert.equal(onResolved.status, 201);
  assert.equal(onResolved.json.request.status, "IN_PROGRESS");
});

test("T-06 user reopen: once within 30 days, then 409; after 30 days 409", async () => {
  const created = await createTicket(USER_JWT());
  const ticketId = created.json.request.id;
  const detail = await adminDetail(ticketId, SUPER_JWT());
  const closed = await adminStatus(ticketId, "CLOSED", { jwt: AGENT_JWT(), version: detail.json.ticket.version, reason: "resolved" });
  assert.equal(closed.status, 200);
  // First user reopen within the window succeeds.
  const reopen = await call(
    handleAppendMyMessage,
    req(`/v1/me/support-requests/${ticketId}/messages`, {
      method: "POST", jwt: USER_JWT(), key: nextKey(), body: { message: "问题又出现了，请重新打开这个工单。" },
    }),
  );
  assert.equal(reopen.status, 201);
  assert.equal(reopen.json.reopened, true);
  assert.equal(reopen.json.request.status, "IN_PROGRESS");
  // Close again; the second user reopen is refused (one reopen only).
  const detail2 = await adminDetail(ticketId, SUPER_JWT());
  const closed2 = await adminStatus(ticketId, "CLOSED", { jwt: AGENT_JWT(), version: detail2.json.ticket.version, reason: "resolved" });
  assert.equal(closed2.status, 200);
  const reopen2 = await call(
    handleAppendMyMessage,
    req(`/v1/me/support-requests/${ticketId}/messages`, {
      method: "POST", jwt: USER_JWT(), key: nextKey(), body: { message: "还想再重开一次，应该被拒绝才对。" },
    }),
  );
  assert.equal(reopen2.status, 409);
  assert.equal(reopen2.json.error.code, "state_conflict");
  // A fresh ticket closed 31 days ago cannot be reopened by the user.
  const created2 = await createTicket(USER_JWT());
  const ticketId2 = created2.json.request.id;
  const detail3 = await adminDetail(ticketId2, SUPER_JWT());
  const closed3 = await adminStatus(ticketId2, "CLOSED", { jwt: AGENT_JWT(), version: detail3.json.ticket.version, reason: "resolved" });
  assert.equal(closed3.status, 200);
  const laterS = NOW_S + 31 * 86400;
  const lateReopen = await call(
    handleAppendMyMessage,
    req(`/v1/me/support-requests/${ticketId2}/messages`, {
      method: "POST", jwt: portalToken(USER_SUB, laterS), key: nextKey(), body: { message: "31 天后再来重开，应该已经超期了。" },
    }),
    opts(laterS * 1000, laterS),
  );
  assert.equal(lateReopen.status, 409);
  assert.equal(lateReopen.json.error.code, "state_conflict");
});

test("T-07 assignment + optimistic lock: assign/unassign/events, stale version 409", async () => {
  const created = await createTicket(USER_JWT());
  const ticketId = created.json.request.id;
  const assigned = await adminAssign(ticketId, { jwt: AGENT2_JWT(), assignee: "acct-supt-agent-2", version: 1 });
  assert.equal(assigned.status, 200);
  assert.equal(assigned.json.ticket.version, 2);
  const unassigned = await adminAssign(ticketId, { jwt: AGENT2_JWT(), assignee: null, version: 2 });
  assert.equal(unassigned.status, 200);
  assert.equal(unassigned.json.ticket.assignee, null);
  // Stale version is 409 version_conflict.
  const stale = await adminAssign(ticketId, { jwt: AGENT2_JWT(), assignee: "acct-supt-agent-1", version: 2 });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.code, "version_conflict");
  const events = await db.prepare(
    "SELECT event_type, metadata_json FROM platform_support_events WHERE ticket_id = ? AND event_type IN ('assigned','unassigned') ORDER BY created_at_ms ASC, rowid ASC",
  ).bind(ticketId).all();
  assert.deepEqual(events.results.map((row) => row.event_type), ["assigned", "unassigned"]);
});

test("T-08/T-13 internal notes: user surface never sees them; counts exclude them; CLOSED refuses them", async () => {
  const created = await createTicket(USER_JWT());
  const ticketId = created.json.request.id;
  const before = await userDetail(ticketId, USER_JWT());
  assert.equal(before.status, 200);
  assert.equal(before.json.messages.length, 1);
  const beforeLength = before.json.request.messageLength;
  assert.ok(beforeLength > 0);
  const note = await adminReply(ticketId, { jwt: AGENT2_JWT(), message: "内部备注：该用户上月同类问题一次。", visibility: "internal" });
  assert.equal(note.status, 201);
  // User list/detail still show only the one visible message, and the
  // summary length is unchanged (internal notes do not count).
  const afterList = await call(handleListMySupportRequests, req("/v1/me/support-requests", { jwt: USER_JWT() }));
  const mine = afterList.json.items.find((item) => item.id === ticketId);
  assert.equal(mine.messageLength, beforeLength);
  assert.equal(mine.assigned, false);
  const afterDetail = await userDetail(ticketId, USER_JWT());
  assert.equal(afterDetail.json.messages.length, 1);
  assert.equal(afterDetail.json.messages[0].visibility, undefined);
  assert.equal(afterDetail.json.request.messageLength, beforeLength);
  // Plain admin (no internal_notes.read) also does not see the note.
  const plainDetail = await adminDetail(ticketId, ADMIN_JWT());
  assert.equal(plainDetail.json.messages.length, 1);
  // Agent with the explicit grant sees both.
  const agent2Detail = await adminDetail(ticketId, AGENT2_JWT());
  assert.equal(agent2Detail.json.messages.length, 2);
  // Do not assert by index: the message list orders by
  // (created_at_ms, id) and ids carry a random suffix, so two
  // messages sharing the fixed test clock come back in either
  // order. The internal note is found by its visibility flag.
  const internalNote = agent2Detail.json.messages.find((m) => m.visibility === "internal");
  assert.ok(internalNote);
  // Internal note on a CLOSED ticket is 409.
  const detail = await adminDetail(ticketId, SUPER_JWT());
  const closed = await adminStatus(ticketId, "CLOSED", { jwt: AGENT_JWT(), version: detail.json.ticket.version, reason: "resolved" });
  assert.equal(closed.status, 200);
  const noteOnClosed = await adminReply(ticketId, { jwt: AGENT2_JWT(), message: "关闭后还想写内部备注，应该被拒绝。", visibility: "internal" });
  assert.equal(noteOnClosed.status, 409);
});

test("T-09 idempotency: replay 200 + flag with identical body; reused key with different body 409", async () => {
  const key = nextKey();
  const first = await createTicket(USER_JWT(), { key });
  assert.equal(first.status, 201);
  const replay = await createTicket(USER_JWT(), { key });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.equal(replay.json["idempotency-replayed"], true);
  assert.equal(replay.json.request.id, first.json.request.id);
  const { "idempotency-replayed": _flag, ...replayBody } = replay.json;
  assert.deepEqual(replayBody, first.json);
  // Same key, different fingerprint -> 409 idempotency_key_reused.
  const reused = await createTicket(USER_JWT(), { key, message: "换了一个完全不同的消息内容来复用同一个幂等键。" });
  assert.equal(reused.status, 409);
  assert.equal(reused.json.error.code, "idempotency_key_reused");
  // Status replay: first 200, replay 200 + flag.
  const ticketId = first.json.request.id;
  const detail = await adminDetail(ticketId, SUPER_JWT());
  const statusKey = nextKey();
  const s1 = await adminStatus(ticketId, "IN_PROGRESS", { jwt: AGENT_JWT(), version: detail.json.ticket.version, key: statusKey });
  assert.equal(s1.status, 200);
  const s2 = await adminStatus(ticketId, "IN_PROGRESS", { jwt: AGENT_JWT(), version: detail.json.ticket.version, key: statusKey });
  assert.equal(s2.status, 200);
  assert.equal(s2.json["idempotency-replayed"], true);
});

test("T-10 rate limits: 30/60s per account and 10/60s per IP return 429 + Retry-After", async () => {
  const rlJwt = portalToken(RL_SUB);
  for (let i = 0; i < 30; i += 1) {
    const res = await createTicket(rlJwt);
    assert.equal(res.status, 201, `create ${i + 1} should pass`);
  }
  const over = await createTicket(rlJwt);
  assert.equal(over.status, 429);
  assert.equal(over.json.error.code, "rate_limited");
  assert.ok(Number(over.headers.get("retry-after")) > 0);
  // IP档: 10 creates from the same IP (fresh accounts each time so the
  // account档 never trips), the 11th is 429.
  for (let i = 0; i < 10; i += 1) {
    const jwt = i % 2 === 0 ? USER_JWT() : USER2_JWT();
    const res = await call(
      handleCreateSupportRequest,
      req("/v1/me/support-requests", {
        method: "POST", jwt, key: nextKey(), ip: "203.0.113.7",
        body: { category: "other", message: "这是一条用来测试 IP 限流的消息内容。" },
      }),
    );
    assert.equal(res.status, 201, `IP create ${i + 1} should pass`);
  }
  const ipOver = await call(
    handleCreateSupportRequest,
    req("/v1/me/support-requests", {
      method: "POST", jwt: USER_JWT(), key: nextKey(), ip: "203.0.113.7",
      body: { category: "other", message: "第 11 次同 IP 创建应该被限流拒绝。" },
    }),
  );
  assert.equal(ipOver.status, 429);
  assert.equal(ipOver.json.error.code, "rate_limited");
});

test("T-11 concurrency: same-version double write -> one 200 one 409; same-key double submit -> 201 + 200 replay", async () => {
  const created = await createTicket(USER_JWT());
  const ticketId = created.json.request.id;
  const detail = await adminDetail(ticketId, SUPER_JWT());
  const version = detail.json.ticket.version;
  const [first, second] = await Promise.all([
    adminStatus(ticketId, "IN_PROGRESS", { jwt: AGENT_JWT(), version }),
    // Second target must be legal from OPEN too (OPEN -> RESOLVED is
    // an edge; OPEN -> WAITING_USER is not): otherwise the loser fails
    // the state check against its own stale snapshot with
    // state_conflict, and the outcome depends on interleaving instead
    // of deterministically being version_conflict.
    adminStatus(ticketId, "RESOLVED", { jwt: AGENT_JWT(), version }),
  ]);
  const statuses = [first.status, second.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  const loser = first.status === 409 ? first : second;
  assert.equal(loser.json.error.code, "version_conflict");
  // Same idempotency key submitted twice at once: exactly one 201.
  const key = nextKey();
  const [a, b] = await Promise.all([
    createTicket(USER_JWT(), { key }),
    createTicket(USER_JWT(), { key }),
  ]);
  const createStatuses = [a.status, b.status].sort();
  assert.deepEqual(createStatuses, [200, 201]);
  assert.equal(a.json.request.id, b.json.request.id);
});

test("T-12 attachments: v1 returns 404 not_found (never 405/501); unknown support id 404", async () => {
  const created = await createTicket(USER_JWT());
  const ticketId = created.json.request.id;
  const res = await mf.dispatchFetch(
    `https://worker.test/v1/me/support-requests/${ticketId}/attachments`,
    { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
  );
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.error.code, "not_found");
  const unknown = await userDetail("supt_nope_000000", USER_JWT());
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error.code, "not_found");
  assert.equal(isSupportPath("/v1/me/support-requests"), true);
  assert.equal(isSupportPath("/v1/me/support-requests/x/messages"), true);
  assert.equal(isSupportPath("/v1/admin/support/tickets/x/status"), true);
  assert.equal(isSupportPath("/api/admin/support/tickets/x/events"), true);
  assert.equal(isSupportPath("/v1/me/support-requests/x/attachments"), false);
});

test("T-15/T-18 persistence + contract shape: D1 rows, masked accountRef, unified error format, safety block", async () => {
  const created = await createTicket(USER2_JWT(), { message: "另外一个用户的工单，用来验证隔离与脱敏。" });
  const ticketId = created.json.request.id;
  // Cross-account isolation: user-1 cannot see user-2's ticket.
  const foreign = await userDetail(ticketId, USER_JWT());
  assert.equal(foreign.status, 404);
  const foreignList = await call(handleListMySupportRequests, req("/v1/me/support-requests", { jwt: USER_JWT() }));
  assert.equal(foreignList.json.items.some((item) => item.id === ticketId), false);
  // Admin list masks the account ref and never returns raw text.
  // Page through: all tickets share the fixed test clock, ids carry a
  // random suffix, and the list orders by (created_at_ms, id) DESC, so
  // with the full suite's ~50 tickets the target is not reliably on
  // the first page (default limit 20).
  let row;
  let cursor = null;
  for (let page = 0; page < 10 && !row; page += 1) {
    const adminList = await call(
      handleListAdminSupportTickets,
      req(`/v1/admin/support/tickets${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, { jwt: SUPER_JWT() }),
    );
    row = adminList.json.items.find((item) => item.id === ticketId);
    cursor = adminList.json.nextCursor;
    if (!adminList.json.hasNext) break;
  }
  assert.ok(row);
  assert.notEqual(row.accountRef, "acct-supt-user-2");
  assert.match(row.accountRef, /\*\*\*\*/);
  assert.equal(row.safety.noRawMessageReturned, true);
  assert.equal("body" in row, false);
  assert.equal(row.messageCount, 1);
  // Unified error format: {error:{code,message}} on a 400.
  const bad = await createTicket(USER_JWT(), { category: "nope" });
  assert.equal(bad.status, 400);
  assert.equal(typeof bad.json.error.code, "string");
  assert.equal(typeof bad.json.error.message, "string");
  // Direct D1 read: the ticket row is durable in CONTROL_DB.
  const stored = await db.prepare("SELECT id, account_id, status FROM platform_support_tickets WHERE id = ?").bind(ticketId).first();
  assert.equal(stored.account_id, "acct-supt-user-2");
  assert.equal(stored.status, "OPEN");
});

test("gate: synthetic_only writes; missing mode 503; production mode needs both switches", async () => {
  const noModeEnv = { ...env };
  delete noModeEnv.BUSINESS_WRITE_ISOLATION_MODE;
  const noMode = await call(
    handleCreateSupportRequest,
    req("/v1/me/support-requests", {
      method: "POST", jwt: USER_JWT(), key: nextKey(),
      body: { category: "subscription", message: "没有隔离模式时写入必须被拒绝。" },
    }),
    { ...opts(), },
  );
  // The handler reads env from the module-level `env` in call(); use a
  // direct call with the modified env instead.
  const directNoMode = await handleCreateSupportRequest(
    req("/v1/me/support-requests", {
      method: "POST", jwt: USER_JWT(), key: nextKey(),
      body: { category: "subscription", message: "没有隔离模式时写入必须被拒绝。" },
    }),
    noModeEnv,
    opts(),
  );
  assert.equal(directNoMode.status, 503);
  assert.equal((await directNoMode.json()).error.code, "support_write_not_enabled");
  void noMode;
  const prodNoSwitch = {
    ...env,
    BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true",
  };
  const prodBlocked = await handleCreateSupportRequest(
    req("/v1/me/support-requests", {
      method: "POST", jwt: USER_JWT(), key: nextKey(),
      body: { category: "subscription", message: "生产模式下没有打开 Support 开关时必须被拒绝。" },
    }),
    prodNoSwitch,
    opts(),
  );
  assert.equal(prodBlocked.status, 503);
  const prodOpen = {
    ...env,
    BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true",
    SUPPORT_WRITE_PRODUCTION_ENABLED: "true",
  };
  // Production mode with a synthetic marker row present is
  // contamination: fail closed even with both switches on.
  const prodMarker = await handleCreateSupportRequest(
    req("/v1/me/support-requests", {
      method: "POST", jwt: USER_JWT(), key: nextKey(),
      body: { category: "subscription", message: "生产模式下存在合成标记行时必须被拒绝。" },
    }),
    prodOpen,
    opts(),
  );
  assert.equal(prodMarker.status, 503);
  assert.equal((await prodMarker.json()).error.code, "support_write_gate_mismatch");
  // Clean production D1 (no marker row): both switches on -> writes.
  await db.prepare("DELETE FROM checkout_candidate_marker").run();
  const prodOk = await handleCreateSupportRequest(
    req("/v1/me/support-requests", {
      method: "POST", jwt: USER_JWT(), key: nextKey(),
      body: { category: "subscription", message: "生产模式下两个开关都开时写入放行。" },
    }),
    prodOpen,
    opts(),
  );
  assert.equal(prodOk.status, 201);
  // Restore the synthetic marker for the remaining synthetic tests.
  await db.prepare("INSERT OR REPLACE INTO checkout_candidate_marker VALUES (1, 'synthetic_only')").run();
});

test("T-16 restart persistence: a ticket written before a Miniflare restart is still readable after it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "support-d1-persist-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const workerEntrypoint = new URL("../src/index.mjs", import.meta.url).pathname;
  const repoModulesRoot = new URL("../../../", import.meta.url).pathname;
  const { Miniflare: MF } = await import("miniflare");
  const mf1 = new MF({
    modules: true,
    scriptPath: workerEntrypoint,
    modulesRoot: repoModulesRoot,
    compatibilityDate: "2025-06-01",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { CONTROL_DB: "flylink-control-dev-test" },
    d1Persist: dir,
    bindings: {},
  });
  const db1 = await mf1.getD1Database("CONTROL_DB");
  await applyMigration(db1);
  // The write gate requires D1/D1_ACTIVE authority (currentWritableEpoch);
  // migrations alone leave the BWH_ACTIVE default, so apply the same
  // synthetic fixture createWorker() uses: BWH_ACTIVE -> FROZEN ->
  // D1_ACTIVE in two steps (the authority trigger denies a direct jump).
  await db1
    .prepare(
      "UPDATE platform_writer_authority SET authority = 'BWH', phase = 'FROZEN', epoch = 2, " +
        "changed_at = '2026-11-20T00:00:00.000Z' WHERE singleton = 1",
    )
    .run();
  await db1
    .prepare(
      "UPDATE platform_writer_authority SET authority = 'D1', phase = 'D1_ACTIVE', epoch = 3, " +
        "changed_at = '2026-11-20T00:00:01.000Z' WHERE singleton = 1",
    )
    .run();
  await db1.prepare("INSERT OR REPLACE INTO checkout_candidate_marker VALUES (1, 'synthetic_only')").run();
  await seedAccountTo(db1, "acct-supt-user-1");
  await seedBindingTo(db1, "acct-supt-user-1", "cognito-portal", USER_SUB);
  const env1 = {
    CONTROL_DB: db1,
    COGNITO_PORTAL_ISSUER: PORTAL_ISSUER,
    COGNITO_PORTAL_CLIENT_IDS: "test-portal-client",
    COGNITO_ADMIN_ISSUER: ADMIN_ISSUER,
    COGNITO_ADMIN_CLIENT_IDS: "test-admin-client",
    COGNITO_ADMIN_REQUIRE_MFA: "true",
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
  };
  const createdRes = await handleCreateSupportRequest(
    req("/v1/me/support-requests", {
      method: "POST", jwt: USER_JWT(), key: nextKey(),
      body: { category: "subscription", message: "重启前创建的工单，重启后必须还在。" },
    }),
    env1,
    opts(),
  );
  assert.equal(createdRes.status, 201);
  const createdJson = await createdRes.json();
  const ticketId = createdJson.request.id;
  await mf1.dispose();
  const mf2 = new MF({
    modules: true,
    scriptPath: workerEntrypoint,
    modulesRoot: repoModulesRoot,
    compatibilityDate: "2025-06-01",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { CONTROL_DB: "flylink-control-dev-test" },
    d1Persist: dir,
    bindings: {},
  });
  t.after(() => mf2.dispose());
  const db2 = await mf2.getD1Database("CONTROL_DB");
  const row = await db2.prepare("SELECT id, status FROM platform_support_tickets WHERE id = ?").bind(ticketId).first();
  assert.ok(row);
  assert.equal(row.status, "OPEN");
});

async function seedAccountTo(targetDb, id) {
  await targetDb
    .prepare(
      "INSERT INTO platform_accounts (id, owner_ref, status, created_at, updated_at, metadata_json) " +
        "VALUES (?, ?, 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}')",
    )
    .bind(id, `owner-${id}`)
    .run();
}
async function seedBindingTo(targetDb, accountId, issuerRef, subjectRef) {
  await targetDb
    .prepare(
      "INSERT INTO platform_identity_bindings " +
        "(id, account_id, issuer_ref, subject_ref, status, created_at_ms, updated_at_ms, revoked_at_ms) " +
        "VALUES (?, ?, ?, ?, 'active', ?, ?, NULL)",
    )
    .bind(`bind-${accountId}-${issuerRef}`, accountId, issuerRef, subjectRef, NOW_MS, NOW_MS)
    .run();
}

test("T-20 relay contract (Worker side): support_write/support_read resolution + header forwarding", () => {
  assert.deepEqual(
    resolveRelayMoneyRoute("/api/write/v1/admin/support/tickets/supt_abc123/messages"),
    {
      workerPath: "/v1/admin/support/tickets/supt_abc123/messages",
      kind: "support_write",
      method: "POST",
    },
  );
  assert.deepEqual(
    resolveRelayMoneyRoute("/api/write/v1/admin/support/tickets/supt_abc123/assignment"),
    {
      workerPath: "/v1/admin/support/tickets/supt_abc123/assignment",
      kind: "support_write",
      method: "PATCH",
    },
  );
  assert.deepEqual(
    resolveRelayMoneyRoute("/api/read/v1/admin/support/tickets?status=OPEN&limit=20"),
    {
      workerPath: "/v1/admin/support/tickets?status=OPEN&limit=20",
      kind: "support_read",
      method: "GET",
    },
  );
  assert.deepEqual(
    resolveRelayMoneyRoute("/api/read/v1/admin/support/tickets/supt_abc123/events?limit=5"),
    {
      workerPath: "/v1/admin/support/tickets/supt_abc123/events?limit=5",
      kind: "support_read",
      method: "GET",
    },
  );
  assert.deepEqual(
    resolveRelayMoneyRoute("/api/read/v1/admin/support/assignees"),
    {
      workerPath: "/v1/admin/support/assignees",
      kind: "support_read",
      method: "GET",
    },
  );
  assert.equal(resolveRelayMoneyRoute("/api/read/v1/admin/support/assignees?x=1"), null);
  // Query outside the allowlist is rejected at the relay.
  assert.equal(resolveRelayMoneyRoute("/api/read/v1/admin/support/tickets?foo=bar"), null);
  assert.equal(resolveRelayMoneyRoute("/api/read/v1/admin/support/tickets?status=BOGUS"), null);
  assert.equal(resolveRelayMoneyRoute("/api/read/v1/admin/support/tickets?limit=101"), null);
  assert.equal(resolveRelayMoneyRoute("/api/write/v1/admin/support/tickets/supt_abc123/messages?x=1"), null);
  assert.equal(resolveRelayMoneyRoute("/api/write/v1/admin/support/tickets/supt_abc123/delete"), null);
  // Header forwarding: Bearer + Idempotency-Key only; no cookie, no
  // referral token, no Origin on Support kinds.
  assert.deepEqual(
    relayForwardHeaders("support_write", {
      authorization: TEST_BEARER,
      "idempotency-key": "k-0000000000000001",
      cookie: "session=abc",
      origin: "https://admin.example.invalid",
      "x-referral-token": "A".repeat(32),
    }),
    {
      "content-type": "application/json",
      authorization: TEST_BEARER,
      "idempotency-key": "k-0000000000000001",
    },
  );
  assert.deepEqual(
    relayForwardHeaders("support_read", { authorization: TEST_BEARER }),
    { "content-type": "application/json", authorization: TEST_BEARER },
  );
});

// --- P1 sweep 2026-12-12 (#1097): idempotency boundary + synthetic marker ---

test("P1-A idempotency: same key across accounts/tickets/actors does not replay; same semantics still replays", async () => {
  // Cross-account create: same key + identical body, different owner.
  const createKey = nextKey();
  const body = { category: "other", message: "跨账户幂等隔离测试的创建消息内容。" };
  const c1 = await createTicket(USER_JWT(), { key: createKey, ...body });
  assert.equal(c1.status, 201);
  const c2 = await createTicket(USER2_JWT(), { key: createKey, ...body });
  assert.equal(c2.status, 201, "second account must create its own ticket, not replay");
  assert.notEqual(c2.json.request.id, c1.json.request.id);
  const owner2 = await db.prepare("SELECT account_id FROM platform_support_tickets WHERE id = ?")
    .bind(c2.json.request.id).first();
  assert.equal(owner2.account_id, "acct-supt-user-2");
  // Same account + same key + same body still replays the original.
  const c1Replay = await createTicket(USER_JWT(), { key: createKey, ...body });
  assert.equal(c1Replay.status, 200);
  assert.equal(c1Replay.json["idempotency-replayed"], true);
  assert.equal(c1Replay.json.request.id, c1.json.request.id);

  // Cross-ticket user message: same key + identical message on two
  // tickets of the same account must append to each ticket.
  const tA = (await createTicket(USER_JWT())).json.request.id;
  const tB = (await createTicket(USER_JWT())).json.request.id;
  const msgKey = nextKey();
  const msgBody = { message: "同一幂等键跨工单追加的补充消息。" };
  const mA = await call(handleAppendMyMessage,
    req(`/v1/me/support-requests/${tA}/messages`, { method: "POST", jwt: USER_JWT(), key: msgKey, body: msgBody }));
  assert.equal(mA.status, 201);
  const mB = await call(handleAppendMyMessage,
    req(`/v1/me/support-requests/${tB}/messages`, { method: "POST", jwt: USER_JWT(), key: msgKey, body: msgBody }));
  assert.equal(mB.status, 201, "second ticket must get its own append, not a replay of the first");
  assert.equal(mB.json.request.id, tB);
  assert.notEqual(mB.json.message.id, mA.json.message.id);
  const countB = await db.prepare("SELECT COUNT(*) AS n FROM platform_support_messages WHERE ticket_id = ?")
    .bind(tB).first();
  assert.equal(countB.n, 2);
  // Same ticket + same key + same message still replays.
  const mAReplay = await call(handleAppendMyMessage,
    req(`/v1/me/support-requests/${tA}/messages`, { method: "POST", jwt: USER_JWT(), key: msgKey, body: msgBody }));
  assert.equal(mAReplay.status, 200);
  assert.equal(mAReplay.json["idempotency-replayed"], true);
  assert.equal(mAReplay.json.message.id, mA.json.message.id);

  // Cross-ticket admin status: same key + identical body on two
  // tickets must apply to each ticket.
  const sA = (await createTicket(USER_JWT())).json.request.id;
  const sB = (await createTicket(USER_JWT())).json.request.id;
  const statusKey = nextKey();
  const stA = await adminStatus(sA, "IN_PROGRESS", { jwt: AGENT_JWT(), version: 1, key: statusKey });
  assert.equal(stA.status, 200);
  const stB = await adminStatus(sB, "IN_PROGRESS", { jwt: AGENT_JWT(), version: 1, key: statusKey });
  assert.equal(stB.status, 200);
  assert.notEqual(stB.json["idempotency-replayed"], true, "second ticket status must not replay");
  const rowB = await db.prepare("SELECT status FROM platform_support_tickets WHERE id = ?").bind(sB).first();
  assert.equal(rowB.status, "IN_PROGRESS");

  // Cross-actor admin reply: same key + identical body from a
  // different agent account must append its own reply.
  const rT = (await createTicket(USER_JWT())).json.request.id;
  const replyKey = nextKey();
  const r1 = await adminReply(rT, { jwt: AGENT_JWT(), message: "客服回复幂等隔离测试消息。", key: replyKey });
  assert.equal(r1.status, 201);
  const r2 = await adminReply(rT, { jwt: SUPER_JWT(), message: "客服回复幂等隔离测试消息。", key: replyKey });
  assert.equal(r2.status, 201, "different actor must not replay the first actor's reply");
  assert.notEqual(r2.json.message.id, r1.json.message.id);
  // Same actor replay still holds.
  const r1Replay = await adminReply(rT, { jwt: AGENT_JWT(), message: "客服回复幂等隔离测试消息。", key: replyKey });
  assert.equal(r1Replay.status, 200);
  assert.equal(r1Replay.json["idempotency-replayed"], true);
  assert.equal(r1Replay.json.message.id, r1.json.message.id);
});

test("P1-B gate: synthetic_only requires the isolation marker row (fail closed without it)", async () => {
  // Handler level: marker row deleted (misbound production D1 shape)
  // -> synthetic_only write is refused even though epoch is writable.
  await db.prepare("DELETE FROM checkout_candidate_marker").run();
  try {
    const blocked = await createTicket(USER_JWT(), { message: "无隔离标记时合成模式写入必须被拒绝。" });
    assert.equal(blocked.status, 503);
    assert.equal(blocked.json.error.code, "support_write_gate_mismatch");
  } finally {
    await db.prepare("INSERT OR REPLACE INTO checkout_candidate_marker VALUES (1, 'synthetic_only')").run();
  }
  const allowed = await createTicket(USER_JWT(), { message: "有正确隔离标记时合成模式写入放行。" });
  assert.equal(allowed.status, 201);

  // Gate level, parameterized marker states against a stub D1 whose
  // authority row is D1/D1_ACTIVE epoch 3.
  const stubEnv = (marker) => ({
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    CONTROL_DB: {
      batch: async () => [],
      prepare: (sql) => ({
        bind() { return this; },
        first: async () => {
          if (sql.includes("checkout_candidate_marker")) {
            if (marker === "missing-table") throw new Error("no such table: checkout_candidate_marker");
            return marker;
          }
          return { authority: "D1", phase: "D1_ACTIVE", epoch: 3 };
        },
      }),
    },
  });
  for (const marker of [null, { mode: "production" }, { mode: "off" }, "missing-table"]) {
    await assert.rejects(
      resolveSupportWriteGate(stubEnv(marker)),
      (error) => error.code === "support_write_gate_mismatch",
      `marker=${JSON.stringify(marker)} must fail closed`,
    );
  }
  const ok = await resolveSupportWriteGate(stubEnv({ mode: "synthetic_only" }));
  assert.deepEqual(ok, { mode: "synthetic", epoch: 3 });
});

// --- Support Center upgrade (0023): title/platform/urgency/contactEmail ---

// Upgrade tests create in a later rate-limit window (+600s) so they do
// not consume the shared per-account create budget of earlier tests.
async function createUpgradeTicket(jwt, { category = "subscription", message = "升级字段测试的创建消息内容。", key = nextKey(), ...rest } = {}) {
  return call(
    handleCreateSupportRequest,
    req("/v1/me/support-requests", { method: "POST", jwt, key, body: { category, message, ...rest } }),
    opts(NOW_MS + 600000, NOW_S + 600),
  );
}

test("upgrade fields: create stores + returns them on user/admin list and detail", async () => {
  const created = await createUpgradeTicket(USER_JWT(), {
    category: "client_import",
    title: "  Windows 客户端导入订阅失败  ",
    platform: "windows",
    urgency: "urgent",
    contactEmail: "  user.contact@example.com ",
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.request.title, "Windows 客户端导入订阅失败");
  assert.equal(created.json.request.platform, "windows");
  assert.equal(created.json.request.urgency, "urgent");
  assert.equal(created.json.request.contactEmail, "user.contact@example.com");
  const ticketId = created.json.request.id;
  const row = await db
    .prepare("SELECT title, platform, urgency, contact_email FROM platform_support_tickets WHERE id = ?")
    .bind(ticketId)
    .first();
  assert.deepEqual(row, {
    title: "Windows 客户端导入订阅失败",
    platform: "windows",
    urgency: "urgent",
    contact_email: "user.contact@example.com",
  });

  const mine = await call(handleListMySupportRequests, req("/v1/me/support-requests?limit=100", { jwt: USER_JWT() }));
  const mineItem = mine.json.items.find((item) => item.id === ticketId);
  assert.equal(mineItem.title, "Windows 客户端导入订阅失败");
  assert.equal(mineItem.platform, "windows");
  assert.equal(mineItem.urgency, "urgent");
  assert.equal(mineItem.contactEmail, "user.contact@example.com");

  const detail = await userDetail(ticketId, USER_JWT());
  assert.equal(detail.json.request.title, "Windows 客户端导入订阅失败");
  assert.equal(detail.json.request.urgency, "urgent");

  const adminList = await call(
    handleListAdminSupportTickets,
    req("/v1/admin/support/tickets?limit=100", { jwt: AGENT_JWT() }),
  );
  const adminItem = adminList.json.items.find((item) => item.id === ticketId);
  assert.equal(adminItem.title, "Windows 客户端导入订阅失败");
  assert.equal(adminItem.contactEmail, "user.contact@example.com");

  const admin = await adminDetail(ticketId, AGENT_JWT());
  assert.equal(admin.json.ticket.title, "Windows 客户端导入订阅失败");
  assert.equal(admin.json.ticket.platform, "windows");
  assert.equal(admin.json.ticket.urgency, "urgent");
  assert.equal(admin.json.ticket.contactEmail, "user.contact@example.com");
});

test("upgrade fields: omitted/null keep old-client shape; old tickets read defaults", async () => {
  const created = await createUpgradeTicket(USER2_JWT(), { title: null, platform: null, urgency: null, contactEmail: null });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.request.title, null);
  assert.equal(created.json.request.platform, null);
  assert.equal(created.json.request.urgency, "general");
  assert.equal(created.json.request.contactEmail, null);
  const detail = await adminDetail(created.json.request.id, AGENT_JWT());
  assert.equal(detail.json.ticket.title, null);
  assert.equal(detail.json.ticket.urgency, "general");
});

test("upgrade fields: validation rejects short/long title, bad platform/urgency/email", async () => {
  const cases = [
    { title: "太短了" },
    { title: "x".repeat(101) },
    { title: 123456 },
    { platform: "linux" },
    { urgency: "high" },
    { contactEmail: "not-an-email" },
    { contactEmail: "a@b" },
    { contactEmail: "" },
    { contactEmail: `${"a".repeat(250)}@example.com` },
  ];
  for (const extra of cases) {
    const res = await createUpgradeTicket(USER2_JWT(), extra);
    assert.equal(res.status, 400, `${JSON.stringify(extra)} -> ${JSON.stringify(res.json)}`);
    assert.equal(res.json.error.code, "validation_error");
  }
  // Boundary values pass: 6-char and 100-char titles, critical urgency.
  const min = await createUpgradeTicket(USER2_JWT(), { title: "123456", urgency: "critical", platform: "ios" });
  assert.equal(min.status, 201, JSON.stringify(min.json));
  const max = await createUpgradeTicket(USER2_JWT(), { title: "y".repeat(100) });
  assert.equal(max.status, 201, JSON.stringify(max.json));
});

test("upgrade fields: idempotency fingerprint covers new fields", async () => {
  const key = nextKey();
  const body = {
    category: "other",
    message: "幂等指纹覆盖新字段的创建消息。",
    title: "幂等标题测试工单",
    urgency: "urgent",
  };
  const first = await createUpgradeTicket(USER2_JWT(), { key, ...body });
  assert.equal(first.status, 201);
  const replay = await createUpgradeTicket(USER2_JWT(), { key, ...body });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.request.id, first.json.request.id);
  const different = await createUpgradeTicket(USER2_JWT(), { key, ...body, urgency: "critical" });
  assert.equal(different.status, 409);
  assert.equal(different.json.error.code, "idempotency_key_reused");
});

test("admin list: category/status/urgency/platform filters and q id/title search", async () => {
  const a = await createUpgradeTicket(USER2_JWT(), {
    category: "account_security",
    title: "安卓登录一直转圈圈",
    platform: "android",
    urgency: "critical",
  });
  assert.equal(a.status, 201, JSON.stringify(a.json));
  const list = async (query) =>
    call(handleListAdminSupportTickets, req(`/v1/admin/support/tickets?${query}`, { jwt: AGENT_JWT() }));

  const byUrgency = await list("urgency=critical&limit=100");
  assert.equal(byUrgency.status, 200);
  assert.ok(byUrgency.json.items.some((item) => item.id === a.json.request.id));
  assert.ok(byUrgency.json.items.every((item) => item.urgency === "critical"));

  const byPlatform = await list("platform=android&limit=100");
  assert.ok(byPlatform.json.items.some((item) => item.id === a.json.request.id));
  assert.ok(byPlatform.json.items.every((item) => item.platform === "android"));

  const byCategoryStatus = await list("category=account_security&status=OPEN&limit=100");
  assert.ok(byCategoryStatus.json.items.some((item) => item.id === a.json.request.id));

  const byTitle = await list(`q=${encodeURIComponent("转圈圈")}&limit=100`);
  assert.deepEqual(byTitle.json.items.map((item) => item.id), [a.json.request.id]);

  const byId = await list(`q=${encodeURIComponent(a.json.request.id.slice(0, 12))}&limit=100`);
  assert.ok(byId.json.items.some((item) => item.id === a.json.request.id));

  // LIKE wildcards in q are literal, not pattern magic.
  const wildcard = await list(`q=${encodeURIComponent("%")}&limit=100`);
  assert.equal(wildcard.json.items.length, 0);

  for (const bad of ["urgency=high", "platform=linux", "q=", `q=${"x".repeat(101)}`]) {
    const res = await list(bad);
    assert.equal(res.status, 400, bad);
  }

  // Relay allowlist mirrors the new query keys.
  assert.deepEqual(
    resolveRelayMoneyRoute(
      "/api/read/v1/admin/support/tickets?urgency=critical&platform=android&q=abc&category=other&status=OPEN",
    ),
    {
      workerPath:
        "/v1/admin/support/tickets?status=OPEN&category=other&urgency=critical&platform=android&q=abc",
      kind: "support_read",
      method: "GET",
    },
  );
  assert.equal(resolveRelayMoneyRoute("/api/read/v1/admin/support/tickets?urgency=high"), null);
  assert.equal(resolveRelayMoneyRoute("/api/read/v1/admin/support/tickets?platform=linux"), null);
});

test("user list filters: status/category/q hit own tickets only; bad values 400", async () => {
  const mine = await createUpgradeTicket(USER_JWT(), {
    category: "account_security",
    title: "用户列表筛选唯一标题甲",
    message: "用户列表筛选测试的创建消息内容。",
  });
  assert.equal(mine.status, 201, JSON.stringify(mine.json));
  const other = await createUpgradeTicket(USER2_JWT(), {
    category: "account_security",
    title: "用户列表筛选唯一标题甲",
    message: "其他用户的同标题工单不应被搜到。",
  });
  assert.equal(other.status, 201, JSON.stringify(other.json));

  const list = async (query, jwt = USER_JWT()) =>
    call(handleListMySupportRequests, req(`/v1/me/support-requests?${query}`, { jwt }));

  const byAll = await list(
    `status=OPEN&category=account_security&q=${encodeURIComponent("唯一标题甲")}&limit=100`,
  );
  assert.equal(byAll.status, 200, JSON.stringify(byAll.json));
  assert.deepEqual(byAll.json.items.map((item) => item.id), [mine.json.request.id]);

  const byCategory = await list("category=account_security&limit=100");
  assert.ok(byCategory.json.items.some((item) => item.id === mine.json.request.id));
  assert.ok(byCategory.json.items.every((item) => item.category === "account_security"));

  const byId = await list(`q=${encodeURIComponent(mine.json.request.id.slice(0, 12))}&limit=100`);
  assert.ok(byId.json.items.some((item) => item.id === mine.json.request.id));

  const wildcard = await list(`q=${encodeURIComponent("%")}&limit=100`);
  assert.equal(wildcard.json.items.length, 0);

  for (const bad of ["category=bogus", "status=BOGUS", "q=", `q=${"x".repeat(101)}`, "urgency=urgent"]) {
    const res = await list(bad);
    assert.equal(res.status, 400, bad);
  }

  // Relay allowlist mirrors the user list/detail query keys on both
  // entry prefixes; Admin-only keys stay rejected on the user list.
  assert.deepEqual(
    resolveRelayMoneyRoute(
      "/api/read/v1/me/support-requests?q=abc&category=other&status=OPEN&limit=20",
    ),
    {
      workerPath: "/v1/me/support-requests?status=OPEN&category=other&q=abc&limit=20",
      kind: "support_read",
      method: "GET",
    },
  );
  assert.deepEqual(
    resolveRelayMoneyRoute("/api/me/support-requests/supt_abc123?limit=5"),
    {
      workerPath: "/v1/me/support-requests/supt_abc123?limit=5",
      kind: "support_read",
      method: "GET",
    },
  );
  assert.equal(resolveRelayMoneyRoute("/api/read/v1/me/support-requests?urgency=urgent"), null);
  assert.equal(resolveRelayMoneyRoute("/api/me/support-requests?category=bogus"), null);
  assert.equal(resolveRelayMoneyRoute("/api/me/support-requests/supt_abc123?status=OPEN"), null);
});

test("pre-0023 schema: new code reads/writes old shape, non-default fields fail closed 503", async (t) => {
  // Fresh database with 0023 columns dropped again = the production
  // shape before the migration is applied. New Worker code must not
  // error on the missing columns.
  const worker = await createWorker({ seed: false });
  t.after(() => worker.mf.dispose());
  const oldDb = worker.db;
  await oldDb.prepare("DROP INDEX platform_support_tickets_urgency_created_idx").run();
  for (const column of ["title", "platform", "urgency", "contact_email"]) {
    await oldDb.prepare(`ALTER TABLE platform_support_tickets DROP COLUMN ${column}`).run();
  }
  const oldEnv = { ...env, CONTROL_DB: oldDb };
  await oldDb
    .prepare(
      "INSERT INTO platform_accounts (id, owner_ref, status, created_at, updated_at, metadata_json) " +
        "VALUES ('acct-supt-old-1', 'owner-old', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}')",
    )
    .run();
  await oldDb
    .prepare(
      "INSERT INTO platform_identity_bindings " +
        "(id, account_id, issuer_ref, subject_ref, status, created_at_ms, updated_at_ms, revoked_at_ms) " +
        "VALUES ('bind-old-1', 'acct-supt-old-1', 'cognito-portal', ?, 'active', ?, ?, NULL)",
    )
    .bind(USER_SUB, NOW_MS, NOW_MS)
    .run();
  await oldDb
    .prepare(
      "INSERT INTO platform_accounts (id, owner_ref, status, created_at, updated_at, metadata_json) " +
        "VALUES ('acct-supt-old-agent', 'owner-old-agent', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?)",
    )
    .bind(JSON.stringify({ support_role: "support_agent" }))
    .run();
  await oldDb
    .prepare(
      "INSERT INTO platform_identity_bindings " +
        "(id, account_id, issuer_ref, subject_ref, status, created_at_ms, updated_at_ms, revoked_at_ms) " +
        "VALUES ('bind-old-agent', 'acct-supt-old-agent', 'cognito-admin', ?, 'active', ?, ?, NULL)",
    )
    .bind(AGENT_SUB, NOW_MS, NOW_MS)
    .run();
  await oldDb.prepare("INSERT OR REPLACE INTO checkout_candidate_marker VALUES (1, 'synthetic_only')").run();

  const create = async (body) => {
    const res = await handleCreateSupportRequest(
      req("/v1/me/support-requests", { method: "POST", jwt: USER_JWT(), key: nextKey(), body }),
      oldEnv,
      opts(),
    );
    return { status: res.status, json: await res.json() };
  };

  // Old-client create (no new fields) and default-only create succeed.
  const plain = await create({ category: "other", message: "旧表结构下创建工单应该成功。" });
  assert.equal(plain.status, 201, JSON.stringify(plain.json));
  assert.equal(plain.json.request.title, null);
  assert.equal(plain.json.request.urgency, "general");
  const defaults = await create({
    category: "other",
    message: "旧表结构下默认新字段也应该成功。",
    urgency: "general",
  });
  assert.equal(defaults.status, 201, JSON.stringify(defaults.json));

  // Non-default new-field data fails closed, never silently dropped,
  // and leaves no ticket behind.
  const before = await oldDb.prepare("SELECT COUNT(*) AS n FROM platform_support_tickets").first();
  const withTitle = await create({
    category: "other",
    message: "带标题的创建在旧表结构下应明确失败。",
    title: "这个标题不能被静默丢弃",
  });
  assert.equal(withTitle.status, 503);
  assert.equal(withTitle.json.error.code, "support_schema_not_ready");
  const after = await oldDb.prepare("SELECT COUNT(*) AS n FROM platform_support_tickets").first();
  assert.equal(after.n, before.n);

  // Reads project defaults instead of erroring on missing columns.
  const listRes = await handleListAdminSupportTickets(
    req("/v1/admin/support/tickets?limit=100", { jwt: AGENT_JWT() }),
    oldEnv,
    opts(),
  );
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.ok(listJson.items.length >= 2);
  assert.ok(listJson.items.every((item) => item.title === null && item.urgency === "general"));

  const urgentRes = await handleListAdminSupportTickets(
    req("/v1/admin/support/tickets?urgency=urgent", { jwt: AGENT_JWT() }),
    oldEnv,
    opts(),
  );
  assert.equal(urgentRes.status, 200);
  assert.equal((await urgentRes.json()).items.length, 0);

  const detailRes = await handleGetAdminSupportTicket(
    req(`/v1/admin/support/tickets/${plain.json.request.id}`, { jwt: AGENT_JWT() }),
    oldEnv,
    opts(),
    plain.json.request.id,
  );
  assert.equal(detailRes.status, 200);
  const detailJson = await detailRes.json();
  assert.equal(detailJson.ticket.title, null);
  assert.equal(detailJson.ticket.contactEmail, null);
});

// --- Related order link (0024) ---

const REL_NOW = "2026-12-12T00:00:00.000Z";
const REL_FUTURE = "2027-12-12T00:00:00.000Z";
const REL_HEX64 = "a".repeat(64);

async function seedRelatedCommerceOrder(orderRef, accountId) {
  const walletRef = `wallet-${orderRef}`;
  const offerVersionRef = `offerv-${orderRef}`;
  const quoteRef = `quote-${orderRef}`;
  const holdRef = `hold-${orderRef}`;
  await db.batch([
    db.prepare(
      "INSERT INTO platform_coin_wallets (wallet_ref, account_id, status, version, created_at, updated_at) " +
        "VALUES (?, ?, 'active', 0, ?, ?)",
    ).bind(walletRef, accountId, REL_NOW, REL_NOW),
    db.prepare(
      "INSERT INTO platform_coin_commerce_offer_versions " +
        "(offer_version_ref,offer_ref,version,status,category,title_zh,title_en,summary_zh,summary_en," +
        "important_notices_zh_json,important_notices_en_json,base_coin_units,reference_currency," +
        "reference_amount_minor,accepted_coin_types_json,delivery_kind,traffic_gb,never_expires,created_at,published_at) " +
        "VALUES (?, ?, 1, 'published', 'data_pack', 'pack', 'pack', 'pack', 'pack', " +
        "'[\"notice\"]', '[\"notice\"]', 10, 'CNY', 10, '[\"paid_coins\"]', 'data_pack', 1, 1, ?, ?)",
    ).bind(offerVersionRef, `offer-${orderRef}`, REL_NOW, REL_NOW),
    db.prepare(
      "INSERT INTO platform_coin_commerce_quotes " +
        "(quote_ref,account_id,offer_version_ref,wallet_version,amount_units,applied_discount_basis_points," +
        "purchase_availability,shortfall_units,allocation_json,before_balance_json,after_balance_json," +
        "status,created_at,expires_at) " +
        "VALUES (?, ?, ?, 0, 10, 0, 'available', 0, '[]', '{}', '{}', 'active', ?, ?)",
    ).bind(quoteRef, accountId, offerVersionRef, REL_NOW, REL_FUTURE),
    db.prepare(
      "INSERT INTO platform_coin_holds " +
        "(hold_ref, wallet_ref, purpose, purpose_ref, amount_units, status, expires_at, created_at, updated_at) " +
        "VALUES (?, ?, 'product_purchase', ?, 10, 'active', ?, ?, ?)",
    ).bind(holdRef, walletRef, orderRef, REL_FUTURE, REL_NOW, REL_NOW),
    db.prepare(
      "INSERT INTO platform_coin_commerce_orders " +
        "(order_ref, account_id, quote_ref, offer_version_ref, hold_ref, amount_units, " +
        "offer_snapshot_json, allocation_snapshot_json, payment_status, cancel_until, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, 10, '{}', '[]', 'captured', ?, ?, ?)",
    ).bind(orderRef, accountId, quoteRef, offerVersionRef, holdRef, REL_FUTURE, REL_NOW, REL_NOW),
  ]);
}

async function seedRelatedRechargeOrder(orderRef, accountId) {
  await db.prepare(
    "INSERT INTO platform_payment_orders " +
      "(payment_order_ref, account_id, offer_ref, create_idempotency_key_digest, create_request_digest, " +
      "quote_version, expected_paid_coin_units, amount_minor, currency, currency_exponent, " +
      "quote_digest, adapter_key, payment_method, merchant_binding_ref, status, " +
      "latest_receipt_ref, wallet_operation_ref, wallet_lot_ref, provider_order_ref, " +
      "expires_at, created_at, updated_at) " +
      "VALUES (?, ?, 'offer-rel', ?, ?, 1, 100, 1000, 'CNY', 2, ?, 'synth', 'alipay', 'mb-rel', 'credited', " +
      "'receipt-rel', 'walletop-rel', 'lot-rel', 'provider-rel', ?, ?, ?)",
  ).bind(
    orderRef, accountId, `digest-${orderRef}`, REL_HEX64, REL_HEX64,
    REL_FUTURE, REL_NOW, REL_NOW,
  ).run();
}

// The shared fixture clock puts every earlier create in one 60s rate
// window; related-order creates run in later windows.
let relWindow = 0;
async function createTicketRel(jwt, body) {
  relWindow += 1;
  const offsetMs = relWindow * 61_000;
  const res = await call(
    handleCreateSupportRequest,
    req("/v1/me/support-requests", {
      method: "POST", jwt, key: nextKey(), body,
    }),
    opts(NOW_MS + offsetMs, NOW_S + Math.floor(offsetMs / 1000)),
  );
  return res;
}

test("0024 related order: own commerce/recharge orders link, list+detail project compact order", async () => {
  await seedRelatedCommerceOrder("ord-rel-own-1", "acct-supt-user-1");
  await seedRelatedRechargeOrder("pay-rel-own-1", "acct-supt-user-1");

  const commerce = await createTicketRel(USER_JWT(), {
    category: "subscription",
    message: "这个订单付款后没有到账，请帮忙核查。",
    title: "订单付款后未到账",
    relatedOrderId: "ord-rel-own-1",
    relatedOrderKind: "commerce",
  });
  assert.equal(commerce.status, 201, JSON.stringify(commerce.json));
  assert.equal(commerce.json.request.relatedOrderId, "ord-rel-own-1");
  assert.equal(commerce.json.request.relatedOrderKind, "commerce");
  assert.deepEqual(commerce.json.request.relatedOrder, {
    id: "ord-rel-own-1", kind: "commerce", status: "captured",
    amountUnits: 10, createdAt: REL_NOW,
  });
  const row = await db.prepare(
    "SELECT related_order_id, related_order_kind FROM platform_support_tickets WHERE id = ?",
  ).bind(commerce.json.request.id).first();
  assert.equal(row.related_order_id, "ord-rel-own-1");
  assert.equal(row.related_order_kind, "commerce");

  // Kind omitted: resolved against both tables, pinned in storage.
  const recharge = await createTicketRel(USER_JWT(), {
    category: "subscription",
    message: "充值订单已经付款但余额没有增加。",
    title: "充值后余额未增加",
    relatedOrderId: "pay-rel-own-1",
  });
  assert.equal(recharge.status, 201, JSON.stringify(recharge.json));
  assert.equal(recharge.json.request.relatedOrderKind, "recharge");
  assert.equal(recharge.json.request.relatedOrder.status, "credited");
  assert.equal(recharge.json.request.relatedOrder.amountMinor, 1000);
  assert.equal(recharge.json.request.relatedOrder.currency, "CNY");

  // User list + detail carry the compact projection.
  const list = await call(
    handleListMySupportRequests,
    req("/v1/me/support-requests?limit=100", { jwt: USER_JWT() }),
  );
  assert.equal(list.status, 200);
  const listed = list.json.items.find((item) => item.id === commerce.json.request.id);
  assert.equal(listed.relatedOrderId, "ord-rel-own-1");
  assert.equal(listed.relatedOrder.status, "captured");
  const detail = await userDetail(commerce.json.request.id, USER_JWT());
  assert.equal(detail.status, 200);
  assert.equal(detail.json.request.relatedOrder.id, "ord-rel-own-1");
  assert.equal(detail.json.request.relatedOrder.kind, "commerce");

  // Admin detail sees the same compact projection.
  const admin = await adminDetail(commerce.json.request.id, AGENT_JWT());
  assert.equal(admin.status, 200);
  assert.equal(admin.json.ticket.relatedOrderId, "ord-rel-own-1");
  assert.equal(admin.json.ticket.relatedOrder.status, "captured");

  // No link: explicit nulls, never omitted.
  const plain = await createTicketRel(USER_JWT(), {
    category: "other", message: "没有关联订单的普通工单一条。",
  });
  assert.equal(plain.status, 201);
  assert.equal(plain.json.request.relatedOrderId, null);
  assert.equal(plain.json.request.relatedOrderKind, null);
  assert.equal(plain.json.request.relatedOrder, null);
});

test("0024 related order: cross-account and missing refs rejected identically, nothing written", async () => {
  await seedRelatedCommerceOrder("ord-rel-other-1", "acct-supt-user-2");
  const before = await db.prepare("SELECT COUNT(*) AS n FROM platform_support_tickets").first();

  // Another account's real order: same code/shape as a missing ref.
  const cross = await createTicketRel(USER_JWT(), {
    category: "subscription",
    message: "想关联一笔不属于我的订单试试看。",
    relatedOrderId: "ord-rel-other-1",
    relatedOrderKind: "commerce",
  });
  assert.equal(cross.status, 400, JSON.stringify(cross.json));
  assert.equal(cross.json.error.code, "related_order_not_found");

  const missing = await createTicketRel(USER_JWT(), {
    category: "subscription",
    message: "想关联一笔不存在的订单试试看。",
    relatedOrderId: "ord-rel-missing-1",
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error.code, "related_order_not_found");
  assert.equal(missing.json.error.message, cross.json.error.message);

  // Wrong kind for an owned ref is also not found (no table oracle).
  const wrongKind = await createTicketRel(USER_JWT(), {
    category: "subscription",
    message: "用错误类型关联自己的订单试试。",
    relatedOrderId: "ord-rel-own-1",
    relatedOrderKind: "recharge",
  });
  assert.equal(wrongKind.status, 400);
  assert.equal(wrongKind.json.error.code, "related_order_not_found");

  // Malformed refs / kind without id are validation errors.
  const malformed = await createTicketRel(USER_JWT(), {
    category: "other", message: "关联订单标识格式不合法的一条。",
    relatedOrderId: "bad ref with spaces",
  });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.json.error.code, "validation_error");
  const kindOnly = await createTicketRel(USER_JWT(), {
    category: "other", message: "只给类型不给订单标识的一条工单。",
    relatedOrderKind: "commerce",
  });
  assert.equal(kindOnly.status, 400);
  assert.equal(kindOnly.json.error.code, "validation_error");

  const after = await db.prepare("SELECT COUNT(*) AS n FROM platform_support_tickets").first();
  assert.equal(after.n, before.n);
});

test("pre-0024 schema: unlinked creates work, linked create fails closed 503", async (t) => {
  const worker = await createWorker({ seed: false });
  t.after(() => worker.mf.dispose());
  const oldDb = worker.db;
  await oldDb.prepare("DROP INDEX platform_support_tickets_related_order_idx").run();
  await oldDb.prepare("DROP INDEX platform_support_tickets_account_related_order_idx").run();
  for (const column of ["related_order_id", "related_order_kind"]) {
    await oldDb.prepare(`ALTER TABLE platform_support_tickets DROP COLUMN ${column}`).run();
  }
  const oldEnv = { ...env, CONTROL_DB: oldDb };
  await oldDb.prepare(
    "INSERT INTO platform_accounts (id, owner_ref, status, created_at, updated_at, metadata_json) " +
      "VALUES ('acct-supt-old-2', 'owner-old-2', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}')",
  ).run();
  await oldDb.prepare(
    "INSERT INTO platform_identity_bindings " +
      "(id, account_id, issuer_ref, subject_ref, status, created_at_ms, updated_at_ms, revoked_at_ms) " +
      "VALUES ('bind-old-2', 'acct-supt-old-2', 'cognito-portal', ?, 'active', ?, ?, NULL)",
  ).bind(USER_SUB, NOW_MS, NOW_MS).run();
  await oldDb.prepare("INSERT OR REPLACE INTO checkout_candidate_marker VALUES (1, 'synthetic_only')").run();
  // Owned recharge order so the ownership check passes and the schema
  // gate is what rejects the linked create.
  await oldDb.prepare(
    "INSERT INTO platform_payment_orders " +
      "(payment_order_ref, account_id, offer_ref, create_idempotency_key_digest, create_request_digest, " +
      "quote_version, expected_paid_coin_units, amount_minor, currency, currency_exponent, " +
      "quote_digest, adapter_key, payment_method, merchant_binding_ref, status, " +
      "expires_at, created_at, updated_at) " +
      "VALUES ('pay-rel-old-1', 'acct-supt-old-2', 'offer-rel', 'digest-old', ?, 1, 100, 1000, 'CNY', 2, " +
      "?, 'synth', 'alipay', 'mb-rel', 'pending', ?, ?, ?)",
  ).bind(REL_HEX64, REL_HEX64, REL_FUTURE, REL_NOW, REL_NOW).run();

  const create = async (body) => {
    const res = await handleCreateSupportRequest(
      req("/v1/me/support-requests", { method: "POST", jwt: USER_JWT(), key: nextKey(), body }),
      oldEnv,
      opts(),
    );
    return { status: res.status, json: await res.json() };
  };
  const plain = await create({ category: "other", message: "旧表结构下无关联创建应该成功。" });
  assert.equal(plain.status, 201, JSON.stringify(plain.json));
  assert.equal(plain.json.request.relatedOrderId, null);
  const linked = await create({
    category: "subscription",
    message: "带订单关联的创建在旧表结构下应明确失败。",
    relatedOrderId: "pay-rel-old-1",
    relatedOrderKind: "recharge",
  });
  assert.equal(linked.status, 503, JSON.stringify(linked.json));
  assert.equal(linked.json.error.code, "support_schema_not_ready");
  const count = await oldDb.prepare("SELECT COUNT(*) AS n FROM platform_support_tickets").first();
  assert.equal(count.n, 1);
});


test("admin reply 1-1200: short greeting + internal note pass; blank/overlong rejected; user side stays 6-1200", async () => {
  // Fresh clock window: earlier tests exhaust the fixed-clock
  // per-account rate limits.
  const T = NOW_S + 3 * 86400;
  const at = (handler, request) => call(handler, request, opts(T * 1000, T));
  const created = await at(handleCreateSupportRequest, req("/v1/me/support-requests", {
    method: "POST", jwt: portalToken(USER_SUB, T), key: nextKey(),
    body: { category: "other", message: "这条工单用于验证客服短回复。" },
  }));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const ticketId = created.json.request.id;
  const reply = (jwt, message, visibility) => at(handleAppendAdminMessage,
    req(`/v1/admin/support/tickets/${ticketId}/messages`, {
      method: "POST", jwt, key: nextKey(),
      body: visibility ? { message, visibility } : { message },
    }));
  // Yi 实测: 客服回复「你好」(2 字) previously rejected by the user-side
  // 6-1200 rule; admin reply is now 1-1200.
  const hello = await reply(adminToken(AGENT_SUB, T), "你好");
  assert.equal(hello.status, 201, JSON.stringify(hello.json));
  assert.equal(hello.json.message.body, "你好");
  const oneCharNote = await reply(adminToken(AGENT2_SUB, T), "好", "internal");
  assert.equal(oneCharNote.status, 201, JSON.stringify(oneCharNote.json));
  const blank = await reply(adminToken(AGENT_SUB, T), "   \n\t  ");
  assert.equal(blank.status, 400);
  assert.equal(blank.json.error.code, "validation_error");
  const overlong = await reply(adminToken(AGENT_SUB, T), "好".repeat(1201));
  assert.equal(overlong.status, 400);
  assert.match(overlong.json.error.message, /1-1200/);
  const atLimit = await reply(adminToken(AGENT_SUB, T), "好".repeat(1200));
  assert.equal(atLimit.status, 201, JSON.stringify(atLimit.json).slice(0, 200));
  // User side is NOT relaxed: create and user append still need 6+.
  const shortCreate = await at(handleCreateSupportRequest, req("/v1/me/support-requests", {
    method: "POST", jwt: portalToken(USER_SUB, T), key: nextKey(),
    body: { category: "other", message: "你好" },
  }));
  assert.equal(shortCreate.status, 400);
  assert.match(shortCreate.json.error.message, /6-1200/);
  const shortAppend = await at(handleAppendMyMessage,
    req(`/v1/me/support-requests/${ticketId}/messages`, {
      method: "POST", jwt: portalToken(USER_SUB, T), key: nextKey(), body: { message: "你好" },
    }));
  assert.equal(shortAppend.status, 400);
  assert.match(shortAppend.json.error.message, /6-1200/);
});

test("assignees: list only eligible handlers; ineligible assignment rejected; eligible assign audits", async () => {
  const T = NOW_S + 4 * 86400;
  const at = (handler, request) => call(handler, request, opts(T * 1000, T));
  const list = await at(handleListAdminSupportAssignees,
    req("/v1/admin/support/assignees", { jwt: adminToken(AGENT2_SUB, T) }));
  assert.equal(list.status, 200, JSON.stringify(list.json));
  const ids = list.json.items.map((item) => item.id);
  assert.ok(ids.includes("acct-supt-agent-1"));
  assert.ok(ids.includes("acct-supt-agent-2"));
  assert.ok(ids.includes("acct-supt-super-1"));
  // Plain read-only admin, portal users and suspended accounts are out.
  assert.ok(!ids.includes("acct-supt-admin-1"));
  assert.ok(!ids.includes("acct-supt-user-1"));
  assert.ok(!ids.includes("acct-supt-susp-1"));
  for (const item of list.json.items) {
    assert.ok(item.capabilities.includes("support.tickets.reply"));
    assert.equal(typeof item.displayName, "string");
    // No raw owner ref / email / subject leaks in the projection.
    assert.ok(!JSON.stringify(item).includes("owner-acct"));
    assert.ok(!JSON.stringify(item).includes("@example"));
  }
  const agent2 = list.json.items.find((item) => item.id === "acct-supt-agent-2");
  assert.equal(agent2.role, "support_agent");
  assert.ok(agent2.capabilities.includes("support.tickets.assign"));
  const anon = await at(handleListAdminSupportAssignees,
    req("/v1/admin/support/assignees", {}));
  assert.equal(anon.status, 401);
  assert.equal(isSupportPath("/v1/admin/support/assignees"), true);
  assert.equal(isSupportPath("/api/admin/support/assignees"), true);

  const created = await at(handleCreateSupportRequest, req("/v1/me/support-requests", {
    method: "POST", jwt: portalToken(USER_SUB, T), key: nextKey(),
    body: { category: "other", message: "这条工单用于验证指派名单校验。" },
  }));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const ticketId = created.json.request.id;
  const assign = (assignee, version) => at(handleAssignAdminSupportTicket,
    req(`/v1/admin/support/tickets/${ticketId}/assignment`, {
      method: "PATCH", jwt: adminToken(AGENT2_SUB, T), key: nextKey(),
      body: { assignee, version },
    }));
  for (const bad of ["acct-supt-admin-1", "acct-supt-user-1", "support_agent:1", "nobody-123"]) {
    const rejected = await assign(bad, 1);
    assert.equal(rejected.status, 400, `${bad}: ${JSON.stringify(rejected.json)}`);
    assert.equal(rejected.json.error.code, "assignee_not_eligible");
  }
  const detailBefore = await at(handleGetAdminSupportTicket,
    req(`/v1/admin/support/tickets/${ticketId}`, { jwt: adminToken(SUPER_SUB, T) }));
  assert.equal(detailBefore.json.ticket.assignee, null);
  assert.equal(detailBefore.json.ticket.version, 1);
  const assigned = await assign("acct-supt-agent-1", 1);
  assert.equal(assigned.status, 200, JSON.stringify(assigned.json));
  assert.equal(assigned.json.ticket.assignee, "acct-supt-agent-1");
  const events = await db.prepare(
    "SELECT event_type, metadata_json FROM platform_support_events WHERE ticket_id = ? AND event_type = 'assigned'",
  ).bind(ticketId).all();
  assert.equal(events.results.length, 1);
  assert.equal(JSON.parse(events.results[0].metadata_json).assignee, "acct-supt-agent-1");
});
