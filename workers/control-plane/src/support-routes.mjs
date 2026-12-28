// Support Center routes (FL-SUPPORT-CENTER-002, Phase 1).
//
// User surface (Worker /v1/me/support-requests/*):
//   POST /v1/me/support-requests                 create (201 / replay 200)
//   GET  /v1/me/support-requests                 my list (keyset, DESC;
//                                               filters: status, category;
//                                               q = id/title search)
//   GET  /v1/me/support-requests/:id             my detail + timeline
//   POST /v1/me/support-requests/:id/messages    append (201 / replay 200)
//   POST /v1/me/support-requests/:id/attachments v1 NOT opened -> index 404
// Admin surface (canonical /v1/admin/support/tickets/*, per the P0
//实测 relay landing prefix; /api/admin/support/tickets/* is served as a
// compatibility alias by the same handlers — U-23: the relay contract must
// forward to /v1/admin/..., and 02 §5's /api/admin/... prefix text is to
// be corrected at review; the two prefixes are one implementation, not
// two parallel ones):
//   GET   .../assignees                         eligible assignees (dropdown)
//   GET   .../tickets                           list (filters: status,
//                                               category, assignee, urgency,
//                                               platform; q = id/title search)
//   GET   .../tickets/:id                       detail (incl. internal notes
//                                               only with internal_notes.read)
//   PATCH .../tickets/:id/assignment            assign / unassign
//   POST  .../tickets/:id/messages              reply / internal note
//   POST  .../tickets/:id/status                status change / close / reopen
//   GET   .../tickets/:id/events                audit timeline
//
// Mounting deviation from 02 §5: admin reads are NOT registered in
// admin-backend-routes.mjs READ_ROUTES, because handleAdminBackend wraps
// every error in bareError ({error: "<code>"}), while §1.1 requires the
// unified {error:{code,message}} format for Support. Support admin routes
// are therefore dispatched in index.mjs before the /api/admin* branch, by
// handleSupportRequest() below. The handlers still authenticate with
// authenticateAdmin and re-check the six ruling capabilities here.
//
// Capability mapping (ruling six-item form; Phase 0 five-item form in
// 02 §8 maps as: support.read -> support.tickets.read, support.reply ->
// support.tickets.reply, support.status -> support.tickets.status.write,
// support.assign -> support.tickets.assign, internal notes ->
// support.internal_notes.read/write).
//
// State machine (04 §3.1, ruling §三.1/§三.2): admin reply never changes
// status; v1 has no auto-close; close requires a unified reason enum,
// `other` requires a <=500-char explanation. IN_PROGRESS -> OPEN clears
// the assignee (04 §3.2 suggestion, implemented).
//
// Idempotency (02 §1.5): reuses platform_write_idempotency_keys (0002);
// scope strings bind the concrete interface path (real ticket id, never
// a ":id" placeholder) to the acting account, and fingerprints cover
// the account, ticket id, and every semantic body field — so the same
// key used by a different account, on a different ticket, or with
// different semantics can never replay another request's result.
// Replay returns 200 + "idempotency-replayed": true in the body (and the
// same header), with the stored body verbatim; a reused key with a
// different fingerprint returns 409 idempotency_key_reused. The Support
// contract's key pattern is [A-Za-z0-9._:-]{16,128} (narrower than the
// challenge route's [!-~] pattern in index.mjs).

import { authenticatePortalAccount } from "./business-read-routes.mjs";
import { authenticateAdmin } from "./admin-auth.mjs";
import { InvalidCursorError } from "./cursor.mjs";
import { WriterAuthorityError, classifyAuthorityBatchFailure } from "./writer-authority.mjs";
import {
  resolveSupportWriteGate,
  SupportWriteGateError,
} from "./support-write-gate.mjs";
import {
  SUPPORT_TICKETS_READ,
  SUPPORT_TICKETS_REPLY,
  SUPPORT_TICKETS_STATUS_WRITE,
  SUPPORT_TICKETS_ASSIGN,
  SUPPORT_INTERNAL_NOTES_READ,
  SUPPORT_INTERNAL_NOTES_WRITE,
  resolveSupportCapabilitiesAndRole,
  hasSupportCapability,
  listEligibleSupportAssignees,
  isEligibleSupportAssignee,
  maskAccountRef,
  authorRoleForSupportRole,
} from "./support-capabilities.mjs";
import { notificationWritesEnabled } from "./notification-write-gate.mjs";
import { buildNotificationInsert } from "./repositories/notification-repository.mjs";
import {
  supportReplyNotification,
  supportResolvedNotification,
} from "./notification-events.mjs";
import {
  SupportTicketRepository,
  SupportValidationError,
  SupportConflictError,
  SupportSchemaNotReadyError,
  SUPPORT_STATUSES,
  SUPPORT_CATEGORIES,
  SUPPORT_CLIENT_TARGETS,
  SUPPORT_PLATFORMS,
  SUPPORT_URGENCIES,
  SUPPORT_CLOSE_REASONS,
  isLegalTransition,
  RATE_LIMIT_SCOPE_CREATE,
  RATE_LIMIT_SCOPE_MESSAGE,
  RATE_LIMIT_SCOPE_ADMIN_WRITE,
  RATE_LIMIT_USER_CREATE_PER_IP,
  RATE_LIMIT_USER_CREATE_PER_ACCOUNT,
  RATE_LIMIT_USER_MESSAGE_PER_IP,
  RATE_LIMIT_USER_MESSAGE_PER_ACCOUNT,
  RATE_LIMIT_ADMIN_WRITE_PER_ACCOUNT,
  REOPEN_WINDOW_MS,
  SUPPORT_SAFETY,
  makeSupportId,
  validateMessageText,
  validateAdminMessageText,
  validateTicketTitle,
  validateTicketPlatform,
  validateTicketUrgency,
  validateContactEmail,
  validateRelatedOrderId,
  validateRelatedOrderKind,
  hasNonDefaultUpgradeFields,
  fingerprintFor,
  summarizeTicket,
  projectTicketRow,
  projectMessageRow,
  projectEventRow,
  isoFromMs,
} from "./repositories/support-ticket-repository.mjs";

const MAX_BODY_BYTES = 4096;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/;
const TICKET_ID_PATTERN = /^supt_[a-z0-9]+_[a-z0-9]{6}$/;
const LIST_LIMIT_DEFAULT = 20;
const LIST_LIMIT_MAX = 100;

function jsonResponse(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

function jsonError(status, code, message) {
  return jsonResponse(status, { error: { code, message } });
}

function nowMsOf(options) {
  return Number.isSafeInteger(options?.nowMs) ? options.nowMs : Date.now();
}

function ipOf(request) {
  const ip = request.headers.get("cf-connecting-ip") ?? "";
  if (typeof ip === "string" && ip.length > 0 && ip.length <= 45 && !/\s/.test(ip)) return ip;
  return null;
}

async function readJsonBody(request) {
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
    return { error: jsonError(400, "invalid_body", "request body is too large") };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: jsonError(400, "invalid_body", "request body must be a JSON object") };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: jsonError(400, "invalid_body", "request body must be a JSON object") };
  }
  return { parsed };
}

function exactKeys(parsed, allowed, required) {
  const keys = Object.keys(parsed);
  for (const key of keys) {
    if (!allowed.includes(key)) return false;
  }
  for (const key of required) {
    if (!(key in parsed)) return false;
  }
  return true;
}

function requireIdempotencyKey(request) {
  const key = request.headers.get("idempotency-key");
  if (typeof key !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
    return {
      error: jsonError(
        400,
        "invalid_idempotency_key",
        "Idempotency-Key header is required (16-128 characters, [A-Za-z0-9._:-])",
      ),
    };
  }
  return { key };
}

function replayResponse(record, fingerprint) {
  if (record.request_fingerprint !== fingerprint) {
    return jsonError(
      409,
      "idempotency_key_reused",
      "Idempotency-Key was already used with a different request",
    );
  }
  let body;
  try {
    body = JSON.parse(record.response_body_json);
  } catch {
    return jsonError(503, "source_unavailable", "stored idempotency response is unreadable");
  }
  body = { ...body, "idempotency-replayed": true };
  return jsonResponse(200, body, { "idempotency-replayed": "true" });
}

function parseLimit(raw) {
  if (raw === null || raw === undefined) return LIST_LIMIT_DEFAULT;
  if (!/^[1-9][0-9]{0,2}$/.test(raw)) return null;
  const value = Number(raw);
  if (value < 1 || value > LIST_LIMIT_MAX) return null;
  return value;
}

function parseStatusQuery(raw) {
  if (raw === null || raw === undefined) return null;
  if (!SUPPORT_STATUSES.includes(raw)) return undefined;
  return raw;
}

function checkUnknownQuery(url, allowed) {
  for (const key of url.searchParams.keys()) {
    if (!allowed.includes(key)) return key;
  }
  return null;
}

function mapSupportError(error) {
  if (error instanceof SupportValidationError) {
    return jsonError(400, "validation_error", error.message);
  }
  if (error instanceof SupportConflictError) {
    return jsonError(409, error.code, error.message);
  }
  if (error instanceof SupportSchemaNotReadyError) {
    return jsonError(
      503,
      error.code,
      "support ticket fields are not available yet; please retry later",
    );
  }
  if (error instanceof SupportWriteGateError) {
    return jsonError(503, error.code, "support writes are not enabled in this environment");
  }
  if (error instanceof WriterAuthorityError) {
    return jsonError(503, "writer_epoch_stale", "write authority does not permit this request");
  }
  if (error instanceof InvalidCursorError) {
    return jsonError(400, "validation_error", "cursor is invalid");
  }
  const classified = classifyAuthorityBatchFailure(error);
  if (classified instanceof WriterAuthorityError) {
    return jsonError(503, "writer_epoch_stale", "write authority does not permit this request");
  }
  const message = String(error?.message ?? "");
  if (message.includes("UNIQUE constraint failed: platform_write_idempotency_keys")) {
    return jsonError(409, "idempotency_key_reused", "Idempotency-Key was already used");
  }
  if (message.includes("UNIQUE constraint failed: platform_support_messages")) {
    return jsonError(409, "version_conflict", "concurrent message append conflict");
  }
  if (message === "support_capability_source_unavailable") {
    return jsonError(503, "source_unavailable", "capability source is unavailable");
  }
  throw error;
}

async function rateLimitOr429(repo, { scope, subjectRef, nowMs, limit }) {
  const result = await repo.checkRateLimit({ scope, subjectRef, nowMs, limit });
  if (!result.limited) return null;
  return jsonResponse(
    429,
    { error: { code: "rate_limited", message: "rate limit exceeded" } },
    { "retry-after": String(result.retryAfterSeconds) },
  );
}

async function summarizeWithCounts(repo, ticket, { forAdmin, canSeeInternal }) {
  const firstMessageLength = await repo.firstUserVisibleMessageLength(ticket.id);
  const messageCount = await repo.countMessages(
    ticket.id,
    canSeeInternal ? null : "user_visible",
  );
  // Related-order compact projection (0024), resolved against the
  // ticket owner's account only: the order row was ownership-checked
  // at create time, and re-scoping here means a later account change
  // can never leak another account's order into the summary.
  const relatedOrder = ticket.relatedOrderId
    ? await repo.findOwnedRelatedOrder({
        accountId: ticket.accountId,
        relatedOrderId: ticket.relatedOrderId,
        relatedOrderKind: ticket.relatedOrderKind ?? null,
      })
    : null;
  return summarizeTicket(ticket, {
    firstMessageLength,
    messageCount,
    forAdmin,
    accountRef: forAdmin ? maskAccountRef(ticket.accountId) : undefined,
    relatedOrder,
  });
}

// --- User handlers ---

export async function handleCreateSupportRequest(request, env, options) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const nowMs = nowMsOf(options);
  const repo = new SupportTicketRepository(env.CONTROL_DB);
  let gate;
  try {
    gate = await resolveSupportWriteGate(env);
  } catch (error) {
    return mapSupportError(error);
  }
  const keyResult = requireIdempotencyKey(request);
  if (keyResult.error) return keyResult.error;
  const bodyResult = await readJsonBody(request);
  if (bodyResult.error) return bodyResult.error;
  const parsed = bodyResult.parsed;
  if (
    !exactKeys(
      parsed,
      ["category", "message", "clientTarget", "subscriptionRequestRef", "title", "platform", "urgency", "contactEmail", "relatedOrderId", "relatedOrderKind"],
      ["category", "message"],
    )
  ) {
    return jsonError(400, "validation_error", "request body keys must be exactly: category, message, clientTarget?, subscriptionRequestRef?, title?, platform?, urgency?, contactEmail?, relatedOrderId?, relatedOrderKind?");
  }
  if (!SUPPORT_CATEGORIES.includes(parsed.category)) {
    return jsonError(400, "validation_error", "category is invalid");
  }
  if (parsed.clientTarget !== undefined && !SUPPORT_CLIENT_TARGETS.includes(parsed.clientTarget)) {
    return jsonError(400, "validation_error", "clientTarget is invalid");
  }
  if (
    parsed.subscriptionRequestRef !== undefined &&
    (typeof parsed.subscriptionRequestRef !== "string" ||
      parsed.subscriptionRequestRef.length < 1 ||
      parsed.subscriptionRequestRef.length > 128)
  ) {
    return jsonError(400, "validation_error", "subscriptionRequestRef must be 1-128 characters");
  }
  let messageText;
  let upgrade;
  let relatedOrderId;
  let relatedOrderKind;
  try {
    messageText = validateMessageText(parsed.message);
    upgrade = {
      title: validateTicketTitle(parsed.title),
      platform: validateTicketPlatform(parsed.platform),
      urgency: validateTicketUrgency(parsed.urgency),
      contactEmail: validateContactEmail(parsed.contactEmail),
    };
    relatedOrderId = validateRelatedOrderId(parsed.relatedOrderId);
    relatedOrderKind = validateRelatedOrderKind(parsed.relatedOrderKind);
    if (relatedOrderKind !== null && relatedOrderId === null) {
      throw new SupportValidationError("relatedOrderKind requires relatedOrderId");
    }
  } catch (error) {
    return mapSupportError(error);
  }
  const auth = await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth.response;
  // Related-order ownership (0024): the referenced order must exist
  // AND belong to the creator. A missing ref and another account's
  // order return the same 400 related_order_not_found and no ticket
  // is written (checked before rate limiting / idempotency so a
  // rejected link consumes neither).
  let relatedOrder = null;
  if (relatedOrderId !== null) {
    try {
      relatedOrder = await repo.findOwnedRelatedOrder({
        accountId: auth.account.id,
        relatedOrderId,
        relatedOrderKind,
      });
    } catch (error) {
      return mapSupportError(error);
    }
    if (!relatedOrder) {
      return jsonError(
        400,
        "related_order_not_found",
        "related order does not exist for this account",
      );
    }
    // Pin the resolved kind so storage + fingerprint are exact even
    // when the client omitted it.
    relatedOrderKind = relatedOrder.kind;
  }
  const clientTarget = parsed.clientTarget ?? "clash";
  const subscriptionRequestRef = parsed.subscriptionRequestRef ?? null;
  try {
    const ip = ipOf(request);
    if (ip) {
      const limited = await rateLimitOr429(repo, {
        scope: RATE_LIMIT_SCOPE_CREATE,
        subjectRef: `ip:${ip}`,
        nowMs,
        limit: RATE_LIMIT_USER_CREATE_PER_IP,
      });
      if (limited) return limited;
    }
    const limited = await rateLimitOr429(repo, {
      scope: RATE_LIMIT_SCOPE_CREATE,
      subjectRef: auth.account.id,
      nowMs,
      limit: RATE_LIMIT_USER_CREATE_PER_ACCOUNT,
    });
    if (limited) return limited;
  } catch (error) {
    return mapSupportError(error);
  }
  const scope = `POST:/v1/me/support-requests#acct:${auth.account.id}`;
  // Upgrade fields join the fingerprint only when non-default, so a
  // pre-upgrade idempotency record (fingerprinted without them) still
  // replays for an unchanged old-client retry after this deploy.
  const fingerprint = await fingerprintFor(scope, {
    accountId: auth.account.id,
    category: parsed.category,
    message: messageText,
    clientTarget,
    subscriptionRequestRef,
    ...(hasNonDefaultUpgradeFields(upgrade) ? upgrade : {}),
    ...(relatedOrderId !== null ? { relatedOrderId, relatedOrderKind } : {}),
  });
  let existing;
  try {
    existing = await repo.findIdempotencyRecord(scope, keyResult.key);
  } catch (error) {
    return mapSupportError(error);
  }
  if (existing) return replayResponse(existing, fingerprint);
  const ticketId = makeSupportId("supt", nowMs);
  const messageId = makeSupportId("supm", nowMs);
  const eventId = makeSupportId("supe", nowMs);
  const outboxId = makeSupportId("supo", nowMs);
  const responseBody = {
    request: {
      id: ticketId,
      category: parsed.category,
      clientTarget,
      subscriptionRequestRef,
      title: upgrade.title,
      platform: upgrade.platform,
      urgency: upgrade.urgency,
      contactEmail: upgrade.contactEmail,
      relatedOrderId,
      relatedOrderKind,
      relatedOrder,
      status: "OPEN",
      messageProvided: true,
      messageLength: [...messageText].length,
      submittedAt: isoFromMs(nowMs),
      updatedAt: isoFromMs(nowMs),
      safety: { ...SUPPORT_SAFETY },
    },
  };
  try {
    await repo.createTicket({
      epoch: gate.epoch,
      ticket: {
        id: ticketId,
        accountId: auth.account.id,
        category: parsed.category,
        clientTarget,
        subscriptionRequestRef,
        title: upgrade.title,
        platform: upgrade.platform,
        urgency: upgrade.urgency,
        contactEmail: upgrade.contactEmail,
        relatedOrderId,
        relatedOrderKind,
        createdAtMs: nowMs,
      },
      message: { id: messageId, authorRef: auth.actor.subject, bodyText: messageText, createdAtMs: nowMs },
      event: {
        id: eventId,
        actorRef: auth.actor.subject,
        metadata: { category: parsed.category },
        createdAtMs: nowMs,
      },
      outbox: {
        id: outboxId,
        dedupKey: `${ticketId}:created:ticket_created`,
        payload: { ticketId, event: "ticket_created", status: "OPEN" },
        createdAtMs: nowMs,
      },
      idempotency: {
        scope,
        key: keyResult.key,
        fingerprint,
        responseStatus: 201,
        responseBodyJson: JSON.stringify(responseBody),
      },
    });
  } catch (error) {
    if (String(error?.message ?? "").includes("UNIQUE constraint failed: platform_write_idempotency_keys")) {
      const raced = await repo.findIdempotencyRecord(scope, keyResult.key);
      if (raced) return replayResponse(raced, fingerprint);
    }
    return mapSupportError(error);
  }
  return jsonResponse(201, responseBody);
}

export async function handleListMySupportRequests(request, env, options) {
  if (request.method !== "GET") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const auth = await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth.response;
  const url = new URL(request.url);
  const unknown = checkUnknownQuery(url, ["status", "category", "q", "limit", "cursor"]);
  if (unknown) return jsonError(400, "validation_error", `unknown query parameter: ${unknown}`);
  const status = parseStatusQuery(url.searchParams.get("status"));
  if (status === undefined) return jsonError(400, "validation_error", "status is invalid");
  const category = url.searchParams.get("category");
  if (category !== null && !SUPPORT_CATEGORIES.includes(category)) {
    return jsonError(400, "validation_error", "category is invalid");
  }
  // Search own tickets by id / title substring (same q contract as the
  // Admin list). 1-100 chars after trim, no control characters.
  const qRaw = url.searchParams.get("q");
  const q = qRaw === null ? null : qRaw.trim();
  if (q !== null && (q.length < 1 || [...q].length > 100 || /[\u0000-\u001f\u007f]/.test(q))) {
    return jsonError(400, "validation_error", "q is invalid");
  }
  const limit = parseLimit(url.searchParams.get("limit"));
  if (limit === null) return jsonError(400, "validation_error", "limit is invalid");
  const repo = new SupportTicketRepository(env.CONTROL_DB);
  let page;
  try {
    page = await repo.listUserTickets({
      accountId: auth.account.id,
      status,
      category,
      q,
      cursor: url.searchParams.get("cursor"),
      limit,
    });
  } catch (error) {
    return mapSupportError(error);
  }
  const items = [];
  for (const row of page.items) {
    items.push(
      await summarizeWithCounts(repo, projectTicketRow(row), {
        forAdmin: false,
        canSeeInternal: false,
      }),
    );
  }
  return jsonResponse(200, { items, nextCursor: page.nextCursor, hasNext: page.hasNext });
}

export async function handleGetMySupportRequest(request, env, options, ticketId) {
  if (request.method !== "GET") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const auth = await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth.response;
  if (!TICKET_ID_PATTERN.test(ticketId)) {
    return jsonError(404, "not_found", "support request not found");
  }
  const repo = new SupportTicketRepository(env.CONTROL_DB);
  let ticket;
  try {
    ticket = await repo.findTicketById(ticketId);
  } catch (error) {
    return mapSupportError(error);
  }
  if (!ticket || ticket.accountId !== auth.account.id) {
    return jsonError(404, "not_found", "support request not found");
  }
  const url = new URL(request.url);
  const unknown = checkUnknownQuery(url, ["limit", "cursor"]);
  if (unknown) return jsonError(400, "validation_error", `unknown query parameter: ${unknown}`);
  const limit = parseLimit(url.searchParams.get("limit"));
  if (limit === null) return jsonError(400, "validation_error", "limit is invalid");
  let page;
  try {
    page = await repo.listMessages({
      ticketId,
      visibility: "user_visible",
      cursor: url.searchParams.get("cursor"),
      limit,
    });
  } catch (error) {
    return mapSupportError(error);
  }
  const summary = await summarizeWithCounts(repo, ticket, { forAdmin: false, canSeeInternal: false });
  const { safety, ...detailRequest } = summary;
  return jsonResponse(200, {
    request: detailRequest,
    messages: page.items.map((row) => projectMessageRow(row)),
    nextCursor: page.nextCursor,
    hasNext: page.hasNext,
  });
}

export async function handleAppendMyMessage(request, env, options, ticketId) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const nowMs = nowMsOf(options);
  const repo = new SupportTicketRepository(env.CONTROL_DB);
  let gate;
  try {
    gate = await resolveSupportWriteGate(env);
  } catch (error) {
    return mapSupportError(error);
  }
  const keyResult = requireIdempotencyKey(request);
  if (keyResult.error) return keyResult.error;
  const bodyResult = await readJsonBody(request);
  if (bodyResult.error) return bodyResult.error;
  const parsed = bodyResult.parsed;
  if (!exactKeys(parsed, ["message"], ["message"])) {
    return jsonError(400, "validation_error", "request body keys must be exactly: message");
  }
  let messageText;
  try {
    messageText = validateMessageText(parsed.message);
  } catch (error) {
    return mapSupportError(error);
  }
  const auth = await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth.response;
  if (!TICKET_ID_PATTERN.test(ticketId)) {
    return jsonError(404, "not_found", "support request not found");
  }
  let ticket;
  try {
    ticket = await repo.findTicketById(ticketId);
  } catch (error) {
    return mapSupportError(error);
  }
  if (!ticket || ticket.accountId !== auth.account.id) {
    return jsonError(404, "not_found", "support request not found");
  }
  // Idempotency replay comes before the state rules and the rate
  // limits (same reason as handleChangeAdminSupportStatus): a retry of
  // an already-applied append must replay its stored 200 even though
  // the ticket has since moved on.
  const scope = `POST:/v1/me/support-requests/${ticketId}/messages#acct:${auth.account.id}`;
  const fingerprint = await fingerprintFor(scope, {
    accountId: auth.account.id,
    ticketId,
    message: messageText,
  });
  let existing;
  try {
    existing = await repo.findIdempotencyRecord(scope, keyResult.key);
  } catch (error) {
    return mapSupportError(error);
  }
  if (existing) return replayResponse(existing, fingerprint);
  // State rules (04 §4-§5): WAITING_USER / RESOLVED auto-recover to
  // IN_PROGRESS on a user message; CLOSED reopens only within 30 days
  // and only once (first user reopen); otherwise 409 state_conflict.
  let newStatus = null;
  let reopened = false;
  if (ticket.status === "CLOSED") {
    let reopenCount = 0;
    try {
      reopenCount = await repo.countUserReopens(ticketId);
    } catch (error) {
      return mapSupportError(error);
    }
    const withinWindow =
      ticket.closedAtMs !== null && nowMs - ticket.closedAtMs <= REOPEN_WINDOW_MS;
    if (!withinWindow || reopenCount >= 1) {
      return jsonError(409, "state_conflict", "closed support request cannot be reopened by the user; please contact an administrator");
    }
    reopened = true;
    newStatus = "IN_PROGRESS";
  } else if (ticket.status === "WAITING_USER" || ticket.status === "RESOLVED") {
    newStatus = "IN_PROGRESS";
  }
  try {
    const ip = ipOf(request);
    if (ip) {
      const limited = await rateLimitOr429(repo, {
        scope: RATE_LIMIT_SCOPE_MESSAGE,
        subjectRef: `ip:${ip}`,
        nowMs,
        limit: RATE_LIMIT_USER_MESSAGE_PER_IP,
      });
      if (limited) return limited;
    }
    const limited = await rateLimitOr429(repo, {
      scope: RATE_LIMIT_SCOPE_MESSAGE,
      subjectRef: auth.account.id,
      nowMs,
      limit: RATE_LIMIT_USER_MESSAGE_PER_ACCOUNT,
    });
    if (limited) return limited;
  } catch (error) {
    return mapSupportError(error);
  }
  const messageId = makeSupportId("supm", nowMs);
  const resultStatus = newStatus ?? ticket.status;
  const responseBody = {
    message: {
      id: messageId,
      authorRole: "user",
      body: messageText,
      createdAt: isoFromMs(nowMs),
    },
    request: {
      id: ticketId,
      status: resultStatus,
      updatedAt: isoFromMs(nowMs),
    },
    ...(reopened ? { reopened: true } : {}),
  };
  const events = [
    {
      id: makeSupportId("supe", nowMs),
      type: "replied",
      actorRef: auth.actor.subject,
      fromStatus: ticket.status,
      toStatus: resultStatus,
      metadata: {},
      createdAtMs: nowMs,
    },
  ];
  if (reopened) {
    events.push({
      id: makeSupportId("supe", nowMs),
      type: "reopened",
      actorRef: auth.actor.subject,
      fromStatus: "CLOSED",
      toStatus: "IN_PROGRESS",
      metadata: {},
      createdAtMs: nowMs,
    });
  } else if (newStatus !== null) {
    // User auto-recovery (WAITING_USER / RESOLVED -> IN_PROGRESS,
    // F-09/F-13) writes a second status_changed audit event.
    events.push({
      id: makeSupportId("supe", nowMs),
      type: "status_changed",
      actorRef: auth.actor.subject,
      fromStatus: ticket.status,
      toStatus: resultStatus,
      metadata: {},
      createdAtMs: nowMs,
    });
  }
  try {
    await repo.appendUserMessage({
      epoch: gate.epoch,
      ticketId,
      message: { id: messageId, authorRef: auth.actor.subject, bodyText: messageText, createdAtMs: nowMs },
      events,
      idempotency: {
        scope,
        key: keyResult.key,
        fingerprint,
        responseStatus: 201,
        responseBodyJson: JSON.stringify(responseBody),
      },
      newStatus,
      reopened,
      nowMs,
    });
  } catch (error) {
    if (String(error?.message ?? "").includes("UNIQUE constraint failed: platform_write_idempotency_keys")) {
      const raced = await repo.findIdempotencyRecord(scope, keyResult.key);
      if (raced) return replayResponse(raced, fingerprint);
    }
    return mapSupportError(error);
  }
  return jsonResponse(201, responseBody);
}

// --- Admin helpers ---

async function adminAuth(request, env, options) {
  const auth = await authenticateAdmin(request, env, options);
  if (auth.response) return { response: auth.response };
  try {
    const { capabilities, role } = await resolveSupportCapabilitiesAndRole(
      env.CONTROL_DB,
      auth.actor.accountRef,
    );
    return { actor: auth.actor, capabilities, role };
  } catch (error) {
    return { response: mapSupportError(error) };
  }
}

function requireCapability(capabilities, capability) {
  if (hasSupportCapability(capabilities, capability)) return null;
  return jsonError(
    403,
    "admin_capability_required",
    `admin capability required: ${capability}`,
  );
}

// --- Admin handlers ---

// Eligible-assignee list for the assignment / filter dropdowns.
// Same read capability as the ticket list; returns only the account
// identifier, a masked display name, the support role and the
// effective support capability summary — never a raw email, owner
// ref, Cognito subject or any other metadata.
export async function handleListAdminSupportAssignees(request, env, options) {
  if (request.method !== "GET") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const auth = await adminAuth(request, env, options);
  if (auth.response) return auth.response;
  const forbidden = requireCapability(auth.capabilities, SUPPORT_TICKETS_READ);
  if (forbidden) return forbidden;
  const url = new URL(request.url);
  const unknown = checkUnknownQuery(url, []);
  if (unknown) return jsonError(400, "validation_error", `unknown query parameter: ${unknown}`);
  let items;
  try {
    items = await listEligibleSupportAssignees(env.CONTROL_DB);
  } catch (error) {
    return mapSupportError(error);
  }
  return jsonResponse(200, { items });
}

export async function handleListAdminSupportTickets(request, env, options) {
  if (request.method !== "GET") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const auth = await adminAuth(request, env, options);
  if (auth.response) return auth.response;
  const forbidden = requireCapability(auth.capabilities, SUPPORT_TICKETS_READ);
  if (forbidden) return forbidden;
  const url = new URL(request.url);
  const unknown = checkUnknownQuery(url, ["status", "assignee", "category", "urgency", "platform", "q", "limit", "cursor"]);
  if (unknown) return jsonError(400, "validation_error", `unknown query parameter: ${unknown}`);
  const status = parseStatusQuery(url.searchParams.get("status"));
  if (status === undefined) return jsonError(400, "validation_error", "status is invalid");
  const category = url.searchParams.get("category");
  if (category !== null && !SUPPORT_CATEGORIES.includes(category)) {
    return jsonError(400, "validation_error", "category is invalid");
  }
  const assignee = url.searchParams.get("assignee");
  if (assignee !== null && (assignee.length < 1 || assignee.length > 128)) {
    return jsonError(400, "validation_error", "assignee is invalid");
  }
  const urgency = url.searchParams.get("urgency");
  if (urgency !== null && !SUPPORT_URGENCIES.includes(urgency)) {
    return jsonError(400, "validation_error", "urgency is invalid");
  }
  const platform = url.searchParams.get("platform");
  if (platform !== null && !SUPPORT_PLATFORMS.includes(platform)) {
    return jsonError(400, "validation_error", "platform is invalid");
  }
  // Search by ticket id / title substring (case-insensitive for ASCII
  // via SQLite LIKE). 1-100 chars, no control characters.
  const qRaw = url.searchParams.get("q");
  const q = qRaw === null ? null : qRaw.trim();
  if (q !== null && (q.length < 1 || [...q].length > 100 || /[\u0000-\u001f\u007f]/.test(q))) {
    return jsonError(400, "validation_error", "q is invalid");
  }
  const limit = parseLimit(url.searchParams.get("limit"));
  if (limit === null) return jsonError(400, "validation_error", "limit is invalid");
  const repo = new SupportTicketRepository(env.CONTROL_DB);
  const canSeeInternal = hasSupportCapability(auth.capabilities, SUPPORT_INTERNAL_NOTES_READ);
  let page;
  try {
    page = await repo.listAdminTickets({
      status,
      assignee,
      category,
      urgency,
      platform,
      q,
      cursor: url.searchParams.get("cursor"),
      limit,
    });
  } catch (error) {
    return mapSupportError(error);
  }
  const items = [];
  for (const row of page.items) {
    items.push(
      await summarizeWithCounts(repo, projectTicketRow(row), {
        forAdmin: true,
        canSeeInternal,
      }),
    );
  }
  return jsonResponse(200, { items, nextCursor: page.nextCursor, hasNext: page.hasNext });
}

export async function handleGetAdminSupportTicket(request, env, options, ticketId) {
  if (request.method !== "GET") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const auth = await adminAuth(request, env, options);
  if (auth.response) return auth.response;
  const forbidden = requireCapability(auth.capabilities, SUPPORT_TICKETS_READ);
  if (forbidden) return forbidden;
  if (!TICKET_ID_PATTERN.test(ticketId)) {
    return jsonError(404, "not_found", "support ticket not found");
  }
  const repo = new SupportTicketRepository(env.CONTROL_DB);
  let ticket;
  try {
    ticket = await repo.findTicketById(ticketId);
  } catch (error) {
    return mapSupportError(error);
  }
  if (!ticket) return jsonError(404, "not_found", "support ticket not found");
  const url = new URL(request.url);
  const unknown = checkUnknownQuery(url, ["limit", "cursor"]);
  if (unknown) return jsonError(400, "validation_error", `unknown query parameter: ${unknown}`);
  const limit = parseLimit(url.searchParams.get("limit"));
  if (limit === null) return jsonError(400, "validation_error", "limit is invalid");
  const canSeeInternal = hasSupportCapability(auth.capabilities, SUPPORT_INTERNAL_NOTES_READ);
  let page;
  let reopenedCount = 0;
  let reopenedAtMs = null;
  try {
    page = await repo.listMessages({
      ticketId,
      visibility: canSeeInternal ? null : "user_visible",
      cursor: url.searchParams.get("cursor"),
      limit,
    });
    reopenedCount = await repo.countUserReopens(ticketId);
    reopenedAtMs = await repo.lastUserReopenAtMs(ticketId);
  } catch (error) {
    return mapSupportError(error);
  }
  const firstMessageLength = await repo.firstUserVisibleMessageLength(ticketId);
  const detail = {
    id: ticket.id,
    accountRef: maskAccountRef(ticket.accountId),
    category: ticket.category,
    clientTarget: ticket.clientTarget,
    subscriptionRequestRef: ticket.subscriptionRequestRef,
    title: ticket.title ?? null,
    platform: ticket.platform ?? null,
    urgency: ticket.urgency ?? "general",
    contactEmail: ticket.contactEmail ?? null,
    relatedOrderId: ticket.relatedOrderId ?? null,
    relatedOrderKind: ticket.relatedOrderKind ?? null,
    relatedOrder: ticket.relatedOrderId
      ? await repo.findOwnedRelatedOrder({
          accountId: ticket.accountId,
          relatedOrderId: ticket.relatedOrderId,
          relatedOrderKind: ticket.relatedOrderKind ?? null,
        })
      : null,
    status: ticket.status,
    assignee: ticket.assignedTo ?? null,
    version: ticket.version,
    messageProvided: true,
    messageLength: firstMessageLength,
    submittedAt: isoFromMs(ticket.createdAtMs),
    updatedAt: isoFromMs(ticket.updatedAtMs),
    reopenedCount,
    reopenedAt: isoFromMs(reopenedAtMs),
  };
  return jsonResponse(200, {
    ticket: detail,
    messages: page.items.map((row) => projectMessageRow(row)),
    attachments: [],
    nextCursor: page.nextCursor,
    hasNext: page.hasNext,
  });
}

export async function handleAssignAdminSupportTicket(request, env, options, ticketId) {
  if (request.method !== "PATCH") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const nowMs = nowMsOf(options);
  const repo = new SupportTicketRepository(env.CONTROL_DB);
  let gate;
  try {
    gate = await resolveSupportWriteGate(env);
  } catch (error) {
    return mapSupportError(error);
  }
  const keyResult = requireIdempotencyKey(request);
  if (keyResult.error) return keyResult.error;
  const bodyResult = await readJsonBody(request);
  if (bodyResult.error) return bodyResult.error;
  const parsed = bodyResult.parsed;
  if (!exactKeys(parsed, ["assignee", "version"], ["assignee", "version"])) {
    return jsonError(400, "validation_error", "request body keys must be exactly: assignee, version");
  }
  if (
    parsed.assignee !== null &&
    (typeof parsed.assignee !== "string" ||
      parsed.assignee.trim().length < 1 ||
      parsed.assignee.length > 128)
  ) {
    return jsonError(400, "validation_error", "assignee must be a non-empty string up to 128 characters or null");
  }
  if (!Number.isSafeInteger(parsed.version) || parsed.version < 1) {
    return jsonError(400, "validation_error", "version must be a positive integer");
  }
  const auth = await adminAuth(request, env, options);
  if (auth.response) return auth.response;
  const forbidden = requireCapability(auth.capabilities, SUPPORT_TICKETS_ASSIGN);
  if (forbidden) return forbidden;
  if (!TICKET_ID_PATTERN.test(ticketId)) {
    return jsonError(404, "not_found", "support ticket not found");
  }
  let ticket;
  try {
    ticket = await repo.findTicketById(ticketId);
  } catch (error) {
    return mapSupportError(error);
  }
  if (!ticket) return jsonError(404, "not_found", "support ticket not found");
  // Idempotency replay comes before the rate limit: a retry of an
  // already-applied assignment replays its stored 200 without
  // consuming another rate-limit unit.
  const scope = `PATCH:/api/admin/support/tickets/${ticketId}/assignment#actor:${auth.actor.accountRef}`;
  const assignee = parsed.assignee === null ? null : parsed.assignee.trim();
  const fingerprint = await fingerprintFor(scope, {
    actorAccountRef: auth.actor.accountRef,
    ticketId,
    assignee,
    version: parsed.version,
  });
  let existing;
  try {
    existing = await repo.findIdempotencyRecord(scope, keyResult.key);
  } catch (error) {
    return mapSupportError(error);
  }
  if (existing) return replayResponse(existing, fingerprint);
  // The assignee must be a real eligible handler (active account +
  // active cognito-admin binding + reply capability), not an
  // arbitrary hand-typed identifier. Unassign (null) is always
  // allowed. Checked after replay so a retry of an already-applied
  // assignment still replays even if eligibility later changed.
  if (assignee !== null) {
    let eligible;
    try {
      eligible = await isEligibleSupportAssignee(env.CONTROL_DB, assignee);
    } catch (error) {
      return mapSupportError(error);
    }
    if (!eligible) {
      return jsonError(
        400,
        "assignee_not_eligible",
        "assignee is not an eligible support assignee",
      );
    }
  }
  try {
    const limited = await rateLimitOr429(repo, {
      scope: RATE_LIMIT_SCOPE_ADMIN_WRITE,
      subjectRef: auth.actor.accountRef,
      nowMs,
      limit: RATE_LIMIT_ADMIN_WRITE_PER_ACCOUNT,
    });
    if (limited) return limited;
  } catch (error) {
    return mapSupportError(error);
  }
  const responseBody = {
    ticket: {
      id: ticketId,
      status: ticket.status,
      assignee,
      version: ticket.version + 1,
      updatedAt: isoFromMs(nowMs),
    },
  };
  try {
    await repo.assignTicket({
      epoch: gate.epoch,
      ticketId,
      assignee,
      version: parsed.version,
      event: {
        id: makeSupportId("supe", nowMs),
        actorType: authorRoleForSupportRole(auth.role),
        actorRef: auth.actor.subject,
        fromStatus: ticket.status,
        toStatus: ticket.status,
        metadata: { previousAssignee: ticket.assignedTo ?? null, assignee },
        createdAtMs: nowMs,
      },
      idempotency: {
        scope,
        key: keyResult.key,
        fingerprint,
        responseStatus: 200,
        responseBodyJson: JSON.stringify(responseBody),
      },
      nowMs,
    });
  } catch (error) {
    if (String(error?.message ?? "").includes("UNIQUE constraint failed: platform_write_idempotency_keys")) {
      const raced = await repo.findIdempotencyRecord(scope, keyResult.key);
      if (raced) return replayResponse(raced, fingerprint);
    }
    return mapSupportError(error);
  }
  return jsonResponse(200, responseBody);
}

export async function handleAppendAdminMessage(request, env, options, ticketId) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const nowMs = nowMsOf(options);
  const repo = new SupportTicketRepository(env.CONTROL_DB);
  let gate;
  try {
    gate = await resolveSupportWriteGate(env);
  } catch (error) {
    return mapSupportError(error);
  }
  const keyResult = requireIdempotencyKey(request);
  if (keyResult.error) return keyResult.error;
  const bodyResult = await readJsonBody(request);
  if (bodyResult.error) return bodyResult.error;
  const parsed = bodyResult.parsed;
  if (!exactKeys(parsed, ["message", "visibility", "version"], ["message"])) {
    return jsonError(400, "validation_error", "request body keys must be exactly: message, visibility?, version?");
  }
  let messageText;
  try {
    // Admin reply / internal note: 1-1200 (short greetings allowed).
    // The user-side 6-1200 rule (validateMessageText) is unchanged.
    messageText = validateAdminMessageText(parsed.message);
  } catch (error) {
    return mapSupportError(error);
  }
  const visibility = parsed.visibility ?? "user";
  if (visibility !== "user" && visibility !== "internal") {
    return jsonError(400, "validation_error", "visibility must be 'user' or 'internal'");
  }
  const version =
    parsed.version === undefined ? null : parsed.version;
  if (version !== null && (!Number.isSafeInteger(version) || version < 1)) {
    return jsonError(400, "validation_error", "version must be a positive integer");
  }
  const auth = await adminAuth(request, env, options);
  if (auth.response) return auth.response;
  const requiredCapability =
    visibility === "internal" ? SUPPORT_INTERNAL_NOTES_WRITE : SUPPORT_TICKETS_REPLY;
  const forbidden = requireCapability(auth.capabilities, requiredCapability);
  if (forbidden) return forbidden;
  if (!TICKET_ID_PATTERN.test(ticketId)) {
    return jsonError(404, "not_found", "support ticket not found");
  }
  let ticket;
  try {
    ticket = await repo.findTicketById(ticketId);
  } catch (error) {
    return mapSupportError(error);
  }
  if (!ticket) return jsonError(404, "not_found", "support ticket not found");
  // Idempotency replay comes before the CLOSED rejection and the rate
  // limit (same reason as handleChangeAdminSupportStatus): a retry of
  // an already-applied reply must replay its stored 201 even though
  // the ticket has since been closed.
  const scope = `POST:/api/admin/support/tickets/${ticketId}/messages#actor:${auth.actor.accountRef}`;
  const fingerprint = await fingerprintFor(scope, {
    actorAccountRef: auth.actor.accountRef,
    ticketId,
    message: messageText,
    visibility,
    version,
  });
  let existing;
  try {
    existing = await repo.findIdempotencyRecord(scope, keyResult.key);
  } catch (error) {
    return mapSupportError(error);
  }
  if (existing) return replayResponse(existing, fingerprint);
  // CLOSED cannot be replied to (or internally noted) without a reopen
  // first; RESOLVED stays RESOLVED on an admin reply (follow-up, not a
  // state change — ruling §三.1).
  if (ticket.status === "CLOSED") {
    return jsonError(409, "state_conflict", "closed support ticket cannot receive messages; reopen it first");
  }
  try {
    const limited = await rateLimitOr429(repo, {
      scope: RATE_LIMIT_SCOPE_ADMIN_WRITE,
      subjectRef: auth.actor.accountRef,
      nowMs,
      limit: RATE_LIMIT_ADMIN_WRITE_PER_ACCOUNT,
    });
    if (limited) return limited;
  } catch (error) {
    return mapSupportError(error);
  }
  const messageId = makeSupportId("supm", nowMs);
  const authorRole = authorRoleForSupportRole(auth.role);
  const responseBody = {
    message: {
      id: messageId,
      authorRole,
      visibility,
      body: messageText,
      createdAt: isoFromMs(nowMs),
    },
    ticket: {
      id: ticketId,
      status: ticket.status,
      version: ticket.version + 1,
      updatedAt: isoFromMs(nowMs),
    },
  };
  try {
    await repo.appendAdminMessage({
      epoch: gate.epoch,
      ticketId,
      message: {
        id: messageId,
        authorType: authorRole,
        authorRef: auth.actor.subject,
        visibility: visibility === "internal" ? "internal" : "user_visible",
        bodyText: messageText,
        createdAtMs: nowMs,
      },
      event: {
        id: makeSupportId("supe", nowMs),
        type: visibility === "internal" ? "internal_noted" : "replied",
        actorType: authorRole,
        actorRef: auth.actor.subject,
        fromStatus: ticket.status,
        toStatus: ticket.status,
        metadata: { visibility },
        createdAtMs: nowMs,
      },
      outbox:
        visibility === "user"
          ? {
              id: makeSupportId("supo", nowMs),
              dedupKey: `${ticketId}:replied:agent_replied:${messageId}`,
              recipientAccountId: ticket.accountId,
              payload: { ticketId, event: "agent_replied", status: ticket.status },
              createdAtMs: nowMs,
            }
          : null,
      idempotency: {
        scope,
        key: keyResult.key,
        fingerprint,
        responseStatus: 201,
        responseBodyJson: JSON.stringify(responseBody),
      },
      version,
      nowMs,
      // User notification beside the outbox write: only a
      // user-visible reply notifies, only with the notification
      // write gate open, dedup derived from the outbox dedup key.
      notification:
        visibility === "user" && notificationWritesEnabled(env)
          ? buildNotificationInsert(
              supportReplyNotification({
                accountId: ticket.accountId,
                ticketId,
                outboxDedupKey: `${ticketId}:replied:agent_replied:${messageId}`,
                nowMs,
              }),
              { guardSql: "changes() = 1" },
            )
          : null,
    });
  } catch (error) {
    if (String(error?.message ?? "").includes("UNIQUE constraint failed: platform_write_idempotency_keys")) {
      const raced = await repo.findIdempotencyRecord(scope, keyResult.key);
      if (raced) return replayResponse(raced, fingerprint);
    }
    return mapSupportError(error);
  }
  return jsonResponse(201, responseBody);
}

function validateCloseInput(toStatus, reason, reasonDetail) {
  if (toStatus === "CLOSED") {
    if (reason === undefined || reason === null) {
      throw new SupportValidationError("reason is required when closing a support ticket");
    }
    if (typeof reason !== "string" || !SUPPORT_CLOSE_REASONS.includes(reason)) {
      throw new SupportValidationError("reason must be one of: resolved, duplicate, invalid, out_of_scope, user_requested, other");
    }
    if (reason === "other") {
      if (
        typeof reasonDetail !== "string" ||
        reasonDetail.trim().length < 1 ||
        [...reasonDetail.trim()].length > 500
      ) {
        throw new SupportValidationError("reasonDetail is required (1-500 characters) when reason is 'other'");
      }
      return { reason, reasonDetail: reasonDetail.trim() };
    }
    if (reasonDetail !== undefined && reasonDetail !== null) {
      throw new SupportValidationError("reasonDetail must not be provided unless reason is 'other'");
    }
    return { reason, reasonDetail: null };
  }
  if (reason !== undefined && reason !== null) {
    if (typeof reason !== "string" || reason.trim().length < 1 || [...reason.trim()].length > 500) {
      throw new SupportValidationError("reason must be 1-500 characters");
    }
  }
  if (reasonDetail !== undefined && reasonDetail !== null) {
    throw new SupportValidationError("reasonDetail must not be provided unless closing with reason 'other'");
  }
  return { reason: reason === undefined ? null : reason.trim(), reasonDetail: null };
}

export async function handleChangeAdminSupportStatus(request, env, options, ticketId) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const nowMs = nowMsOf(options);
  const repo = new SupportTicketRepository(env.CONTROL_DB);
  let gate;
  try {
    gate = await resolveSupportWriteGate(env);
  } catch (error) {
    return mapSupportError(error);
  }
  const keyResult = requireIdempotencyKey(request);
  if (keyResult.error) return keyResult.error;
  const bodyResult = await readJsonBody(request);
  if (bodyResult.error) return bodyResult.error;
  const parsed = bodyResult.parsed;
  if (!exactKeys(parsed, ["status", "version", "reason", "reasonDetail"], ["status", "version"])) {
    return jsonError(400, "validation_error", "request body keys must be exactly: status, version, reason?, reasonDetail?");
  }
  if (typeof parsed.status !== "string" || !SUPPORT_STATUSES.includes(parsed.status)) {
    return jsonError(400, "validation_error", "status is invalid");
  }
  if (!Number.isSafeInteger(parsed.version) || parsed.version < 1) {
    return jsonError(400, "validation_error", "version must be a positive integer");
  }
  let closeInput;
  try {
    closeInput = validateCloseInput(parsed.status, parsed.reason, parsed.reasonDetail);
  } catch (error) {
    return mapSupportError(error);
  }
  const auth = await adminAuth(request, env, options);
  if (auth.response) return auth.response;
  const forbidden = requireCapability(auth.capabilities, SUPPORT_TICKETS_STATUS_WRITE);
  if (forbidden) return forbidden;
  if (!TICKET_ID_PATTERN.test(ticketId)) {
    return jsonError(404, "not_found", "support ticket not found");
  }
  let ticket;
  try {
    ticket = await repo.findTicketById(ticketId);
  } catch (error) {
    return mapSupportError(error);
  }
  if (!ticket) return jsonError(404, "not_found", "support ticket not found");
  // Idempotency replay comes before every state-dependent rejection:
  // a retry of an already-applied write must replay its stored 200
  // even though the ticket has since moved on (same status / new
  // version), and must not consume another rate-limit unit.
  const scope = `POST:/api/admin/support/tickets/${ticketId}/status#actor:${auth.actor.accountRef}`;
  const fingerprint = await fingerprintFor(scope, {
    actorAccountRef: auth.actor.accountRef,
    ticketId,
    status: parsed.status,
    version: parsed.version,
    reason: closeInput.reason,
    reasonDetail: closeInput.reasonDetail,
  });
  let existing;
  try {
    existing = await repo.findIdempotencyRecord(scope, keyResult.key);
  } catch (error) {
    return mapSupportError(error);
  }
  if (existing) return replayResponse(existing, fingerprint);
  if (parsed.status === ticket.status) {
    return jsonError(409, "state_conflict", "support ticket is already in the requested status");
  }
  if (!isLegalTransition(ticket.status, parsed.status)) {
    return jsonError(
      409,
      "state_conflict",
      `illegal status transition: ${ticket.status} -> ${parsed.status}`,
    );
  }
  try {
    const limited = await rateLimitOr429(repo, {
      scope: RATE_LIMIT_SCOPE_ADMIN_WRITE,
      subjectRef: auth.actor.accountRef,
      nowMs,
      limit: RATE_LIMIT_ADMIN_WRITE_PER_ACCOUNT,
    });
    if (limited) return limited;
  } catch (error) {
    return mapSupportError(error);
  }
  const isClose = parsed.status === "CLOSED";
  const isReopen = ticket.status === "CLOSED" && parsed.status === "IN_PROGRESS";
  const responseBody = {
    ticket: {
      id: ticketId,
      status: parsed.status,
      version: ticket.version + 1,
      updatedAt: isoFromMs(nowMs),
    },
  };
  const events = [
    {
      id: makeSupportId("supe", nowMs),
      type: isClose ? "closed" : isReopen ? "reopened" : "status_changed",
      actorType: authorRoleForSupportRole(auth.role),
      actorRef: auth.actor.subject,
      fromStatus: ticket.status,
      toStatus: parsed.status,
      metadata: {
        ...(closeInput.reason ? { reason: closeInput.reason } : {}),
        ...(closeInput.reasonDetail ? { reasonDetail: closeInput.reasonDetail } : {}),
      },
      createdAtMs: nowMs,
    },
  ];
  const outboxes = [
    {
      id: makeSupportId("supo", nowMs),
      dedupKey: `${ticketId}:status_changed:status_changed:${ticket.version + 1}`,
      eventType: "status_changed",
      recipientAccountId: ticket.accountId,
      purpose: "status_changed",
      payload: { ticketId, event: "status_changed", status: parsed.status },
      createdAtMs: nowMs,
    },
  ];
  if (parsed.status === "RESOLVED") {
    outboxes.push({
      id: makeSupportId("supo", nowMs),
      dedupKey: `${ticketId}:status_changed:ticket_resolved:${ticket.version + 1}`,
      eventType: "status_changed",
      recipientAccountId: ticket.accountId,
      purpose: "ticket_resolved",
      payload: { ticketId, event: "ticket_resolved", status: "RESOLVED" },
      createdAtMs: nowMs,
    });
  }
  if (isClose) {
    outboxes.push({
      id: makeSupportId("supo", nowMs),
      dedupKey: `${ticketId}:closed:ticket_closed:${ticket.version + 1}`,
      eventType: "closed",
      recipientAccountId: ticket.accountId,
      purpose: "ticket_closed",
      payload: { ticketId, event: "ticket_closed", status: "CLOSED" },
      createdAtMs: nowMs,
    });
  }
  try {
    await repo.changeStatus({
      epoch: gate.epoch,
      ticketId,
      toStatus: parsed.status,
      version: parsed.version,
      reason: closeInput.reason,
      reasonDetail: closeInput.reasonDetail,
      events,
      outboxes,
      idempotency: {
        scope,
        key: keyResult.key,
        fingerprint,
        responseStatus: 200,
        responseBodyJson: JSON.stringify(responseBody),
      },
      nowMs,
      // User notification beside the ticket_resolved outbox:
      // only the RESOLVED transition notifies, only with the
      // notification write gate open, dedup derived from the
      // resolved outbox dedup key.
      notification:
        parsed.status === "RESOLVED" && notificationWritesEnabled(env)
          ? buildNotificationInsert(
              supportResolvedNotification({
                accountId: ticket.accountId,
                ticketId,
                outboxDedupKey:
                  `${ticketId}:status_changed:ticket_resolved:${ticket.version + 1}`,
                nowMs,
              }),
              { guardSql: "changes() = 1" },
            )
          : null,
    });
  } catch (error) {
    if (String(error?.message ?? "").includes("UNIQUE constraint failed: platform_write_idempotency_keys")) {
      const raced = await repo.findIdempotencyRecord(scope, keyResult.key);
      if (raced) return replayResponse(raced, fingerprint);
    }
    return mapSupportError(error);
  }
  return jsonResponse(200, responseBody);
}

export async function handleListAdminSupportEvents(request, env, options, ticketId) {
  if (request.method !== "GET") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const auth = await adminAuth(request, env, options);
  if (auth.response) return auth.response;
  const forbidden = requireCapability(auth.capabilities, SUPPORT_TICKETS_READ);
  if (forbidden) return forbidden;
  if (!TICKET_ID_PATTERN.test(ticketId)) {
    return jsonError(404, "not_found", "support ticket not found");
  }
  const repo = new SupportTicketRepository(env.CONTROL_DB);
  let ticket;
  try {
    ticket = await repo.findTicketById(ticketId);
  } catch (error) {
    return mapSupportError(error);
  }
  if (!ticket) return jsonError(404, "not_found", "support ticket not found");
  const url = new URL(request.url);
  const unknown = checkUnknownQuery(url, ["limit", "cursor"]);
  if (unknown) return jsonError(400, "validation_error", `unknown query parameter: ${unknown}`);
  const limit = parseLimit(url.searchParams.get("limit"));
  if (limit === null) return jsonError(400, "validation_error", "limit is invalid");
  let page;
  try {
    page = await repo.listEvents({
      ticketId,
      cursor: url.searchParams.get("cursor"),
      limit,
    });
  } catch (error) {
    return mapSupportError(error);
  }
  return jsonResponse(200, {
    items: page.items.map((row) => projectEventRow(row)),
    nextCursor: page.nextCursor,
    hasNext: page.hasNext,
  });
}

// --- Dispatcher (called from index.mjs before the generic /api/admin*
// branch, so Support keeps the unified error format) ---

const USER_TICKETS_RE = /^\/v1\/me\/support-requests$/;
const USER_TICKET_RE = /^\/v1\/me\/support-requests\/([^/]+)$/;
const USER_MESSAGES_RE = /^\/v1\/me\/support-requests\/([^/]+)\/messages$/;
const ADMIN_ASSIGNEES_RE = /^\/(?:v1|api)\/admin\/support\/assignees$/;
const ADMIN_TICKETS_RE = /^\/(?:v1|api)\/admin\/support\/tickets$/;
const ADMIN_TICKET_RE = /^\/(?:v1|api)\/admin\/support\/tickets\/([^/]+)$/;
const ADMIN_ASSIGNMENT_RE = /^\/(?:v1|api)\/admin\/support\/tickets\/([^/]+)\/assignment$/;
const ADMIN_MESSAGES_RE = /^\/(?:v1|api)\/admin\/support\/tickets\/([^/]+)\/messages$/;
const ADMIN_STATUS_RE = /^\/(?:v1|api)\/admin\/support\/tickets\/([^/]+)\/status$/;
const ADMIN_EVENTS_RE = /^\/(?:v1|api)\/admin\/support\/tickets\/([^/]+)\/events$/;

export function isSupportPath(pathname) {
  return (
    USER_TICKETS_RE.test(pathname) ||
    USER_TICKET_RE.test(pathname) ||
    USER_MESSAGES_RE.test(pathname) ||
    ADMIN_ASSIGNEES_RE.test(pathname) ||
    ADMIN_TICKETS_RE.test(pathname) ||
    ADMIN_TICKET_RE.test(pathname) ||
    ADMIN_ASSIGNMENT_RE.test(pathname) ||
    ADMIN_MESSAGES_RE.test(pathname) ||
    ADMIN_STATUS_RE.test(pathname) ||
    ADMIN_EVENTS_RE.test(pathname)
  );
}

export async function handleSupportRequest(request, env, options) {
  const pathname = new URL(request.url).pathname;
  let match;
  if (USER_TICKETS_RE.test(pathname)) {
    return request.method === "POST"
      ? handleCreateSupportRequest(request, env, options)
      : handleListMySupportRequests(request, env, options);
  }
  if ((match = USER_MESSAGES_RE.exec(pathname))) {
    return handleAppendMyMessage(request, env, options, match[1]);
  }
  if ((match = USER_TICKET_RE.exec(pathname))) {
    return handleGetMySupportRequest(request, env, options, match[1]);
  }
  if (ADMIN_ASSIGNEES_RE.test(pathname)) {
    return handleListAdminSupportAssignees(request, env, options);
  }
  if (ADMIN_TICKETS_RE.test(pathname)) {
    return handleListAdminSupportTickets(request, env, options);
  }
  if ((match = ADMIN_ASSIGNMENT_RE.exec(pathname))) {
    return handleAssignAdminSupportTicket(request, env, options, match[1]);
  }
  if ((match = ADMIN_MESSAGES_RE.exec(pathname))) {
    return handleAppendAdminMessage(request, env, options, match[1]);
  }
  if ((match = ADMIN_STATUS_RE.exec(pathname))) {
    return handleChangeAdminSupportStatus(request, env, options, match[1]);
  }
  if ((match = ADMIN_EVENTS_RE.exec(pathname))) {
    return handleListAdminSupportEvents(request, env, options, match[1]);
  }
  if ((match = ADMIN_TICKET_RE.exec(pathname))) {
    return handleGetAdminSupportTicket(request, env, options, match[1]);
  }
  return null;
}
