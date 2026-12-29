// Support Center repository: all D1 access for the Support slice
// (0015: platform_support_tickets / messages / events / attachments /
// outbox / rate_limits) plus the shared platform_write_idempotency_keys
// table (0002) reused for Support idempotency — no separate
// support_idempotency table exists by design.
//
// Writes are atomic D1 batches: the epoch-fenced gate statement is always
// first (WriterAuthorityRepository.gateStatement), then the ticket/message/
// event/outbox/idempotency statements in the same batch. A batch that
// fails anywhere rolls back everywhere (verified by the challenge-repo
// precedent and covered by T-11).
//
// Two documented deviations from the Phase 1 design docs, decided here
// because the pinned 0015 DDL is the source of truth:
// - Event action for creation is 'created' (DDL enum), not 'submitted'
//   (02 §2.1 / §5.6 examples). The DDL CHECK rejects 'submitted'.
// - A user message writes NO outbox row: the pinned outbox purpose enum
//   has no user_replied purpose (only ticket_created / agent_replied /
//   status_changed / ticket_resolved / ticket_closed), and v1 accepts
//   in-site polling (B-06). Admin queue visibility for user replies comes
//   from the ticket list (lastMessageAt), not from outbox.

import { WriterAuthorityRepository } from "../writer-authority.mjs";
import { decodeCursor, encodeCursor } from "../cursor.mjs";
import { sha256Hex } from "../digests.mjs";

export const SUPPORT_STATUSES = Object.freeze([
  "OPEN",
  "IN_PROGRESS",
  "WAITING_USER",
  "RESOLVED",
  "CLOSED",
]);

export const SUPPORT_CATEGORIES = Object.freeze([
  "subscription",
  "client_import",
  "account_security",
  "other",
]);

export const SUPPORT_CLIENT_TARGETS = Object.freeze(["clash", "karing"]);

// Support Center upgrade fields (0023). Category enum above is unchanged;
// platform / urgency are new, separate dimensions (not categories).
export const SUPPORT_PLATFORMS = Object.freeze([
  "windows",
  "macos",
  "android",
  "ios",
  "other",
]);

export const SUPPORT_URGENCIES = Object.freeze(["general", "urgent", "critical"]);
export const SUPPORT_URGENCY_DEFAULT = "general";

// Related-order link (0024): a ticket may reference one of the creator's
// own orders. "commerce" = platform_coin_commerce_orders.order_ref,
// "recharge" = platform_payment_orders.payment_order_ref. The kind
// discriminates the two order tables, whose refs share one namespace
// on the wire (both surface as orderRef in the portal).
export const SUPPORT_RELATED_ORDER_KINDS = Object.freeze(["commerce", "recharge"]);
const RELATED_ORDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const SUPPORT_CLOSE_REASONS = Object.freeze([
  "resolved",
  "duplicate",
  "invalid",
  "out_of_scope",
  "user_requested",
  "other",
]);

// Legal state edges (04 §3.1, F-01–F-19 minus deleted F-17 auto-close).
// v1 has no auto-close; RESOLVED -> CLOSED is admin manual close only.
export const SUPPORT_TRANSITIONS = Object.freeze({
  OPEN: ["IN_PROGRESS", "RESOLVED", "CLOSED"],
  IN_PROGRESS: ["WAITING_USER", "RESOLVED", "CLOSED", "OPEN"],
  WAITING_USER: ["IN_PROGRESS", "RESOLVED", "CLOSED"],
  RESOLVED: ["IN_PROGRESS", "WAITING_USER", "CLOSED"],
  CLOSED: ["IN_PROGRESS"],
});

export function isLegalTransition(fromStatus, toStatus) {
  return (SUPPORT_TRANSITIONS[fromStatus] ?? []).includes(toStatus);
}

export const RATE_LIMIT_WINDOW_MS = 60000;
export const RATE_LIMIT_SCOPE_CREATE = "support_request:create";
export const RATE_LIMIT_SCOPE_MESSAGE = "support_message:create";
export const RATE_LIMIT_SCOPE_ADMIN_WRITE = "support_admin_write";
// Design reference values (06 §9 / 02 §9; D-05 not yet ruled by Yi —
// treat as to-be-pinned): 10/60s per IP + 30/60s per account for user
// create/message; 30/min for admin writes.
export const RATE_LIMIT_USER_CREATE_PER_IP = 10;
export const RATE_LIMIT_USER_CREATE_PER_ACCOUNT = 30;
export const RATE_LIMIT_USER_MESSAGE_PER_IP = 10;
export const RATE_LIMIT_USER_MESSAGE_PER_ACCOUNT = 30;
export const RATE_LIMIT_ADMIN_WRITE_PER_ACCOUNT = 30;

export const REOPEN_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export class SupportValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "SupportValidationError";
    this.code = "validation_error";
  }
}

export class SupportConflictError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SupportConflictError";
    this.code = code;
  }
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

export async function fingerprintFor(scope, fields) {
  return sha256Hex(`${scope}\n${canonicalJson(fields)}`);
}

// supt_<ms base36>_<6 random base36> (02 §1.6); crypto random, never a
// process counter. Same shape for supm_/supe_/supo_ ids.
export function makeSupportId(prefix, nowMs) {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const rand = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  const suffix = rand.toString(36).padStart(6, "0").slice(-6);
  return `${prefix}_${Number(nowMs).toString(36)}_${suffix}`;
}

export function foldMessage(text) {
  return String(text).replace(/\s+/g, " ").trim();
}

// User-side message rule (create + user append): 6-1200 code points
// after whitespace folding. Unchanged by the Admin reply relaxation.
export function validateMessageText(raw) {
  if (typeof raw !== "string") throw new SupportValidationError("message must be a string");
  const folded = foldMessage(raw);
  const length = [...folded].length;
  if (length < 6 || length > 1200) {
    throw new SupportValidationError("message must be 6-1200 characters after whitespace folding");
  }
  return folded;
}

// Admin-side message rule (客服 reply + internal note): 1-1200 code
// points after whitespace folding, so a short greeting like 你好 is
// sendable; pure-whitespace still folds to empty and is rejected.
// Deliberately separate from validateMessageText so the user-side
// 6-1200 rule is not relaxed.
export function validateAdminMessageText(raw) {
  if (typeof raw !== "string") throw new SupportValidationError("message must be a string");
  const folded = foldMessage(raw);
  const length = [...folded].length;
  if (length < 1 || length > 1200) {
    throw new SupportValidationError("message must be 1-1200 characters after whitespace folding");
  }
  return folded;
}

// --- Upgrade-field validators (0023) ---
// All four fields are optional on create so pre-upgrade clients keep
// working unchanged: omitted or explicit null means "not provided".
// title folds whitespace exactly like message text; 6-100 code points.
// urgency defaults to "general" (also the DB default for old tickets).
// contactEmail is trimmed, max 254 chars, and must look like an email
// address; the frontend pre-fills the login email, the backend only
// validates the shape (no verification mail in v1).
const CONTACT_EMAIL_PATTERN =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export function validateTicketTitle(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new SupportValidationError("title must be a string");
  const folded = foldMessage(raw);
  const length = [...folded].length;
  if (length < 6 || length > 100) {
    throw new SupportValidationError("title must be 6-100 characters after whitespace folding");
  }
  return folded;
}

export function validateTicketPlatform(raw) {
  if (raw === undefined || raw === null) return null;
  if (!SUPPORT_PLATFORMS.includes(raw)) {
    throw new SupportValidationError(
      "platform must be one of: windows, macos, android, ios, other",
    );
  }
  return raw;
}

export function validateTicketUrgency(raw) {
  if (raw === undefined || raw === null) return SUPPORT_URGENCY_DEFAULT;
  if (!SUPPORT_URGENCIES.includes(raw)) {
    throw new SupportValidationError("urgency must be one of: general, urgent, critical");
  }
  return raw;
}

export function validateContactEmail(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new SupportValidationError("contactEmail must be a string");
  const trimmed = raw.trim();
  if (trimmed.length > 254 || !CONTACT_EMAIL_PATTERN.test(trimmed)) {
    throw new SupportValidationError("contactEmail must be a valid email address up to 254 characters");
  }
  return trimmed;
}

// True when a create carries new-field data that an old (pre-0023)
// schema cannot store; such a create must fail closed rather than
// silently drop the data. Default-only values are storable anywhere.
export function validateRelatedOrderId(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || !RELATED_ORDER_ID_PATTERN.test(raw)) {
    throw new SupportValidationError(
      "relatedOrderId must be 1-128 characters of [A-Za-z0-9._:-]",
    );
  }
  return raw;
}

export function validateRelatedOrderKind(raw) {
  if (raw === undefined || raw === null) return null;
  if (!SUPPORT_RELATED_ORDER_KINDS.includes(raw)) {
    throw new SupportValidationError("relatedOrderKind must be commerce or recharge");
  }
  return raw;
}

export function hasNonDefaultUpgradeFields({ title, platform, urgency, contactEmail }) {
  return (
    title !== null ||
    platform !== null ||
    contactEmail !== null ||
    urgency !== SUPPORT_URGENCY_DEFAULT
  );
}

export class SupportSchemaNotReadyError extends Error {
  constructor() {
    super("support ticket upgrade columns are not applied yet");
    this.name = "SupportSchemaNotReadyError";
    this.code = "support_schema_not_ready";
  }
}

export function isoFromMs(ms) {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

const TICKET_BASE_COLUMNS =
  "id, account_id, category, client_target, subscription_request_ref, status, " +
  "assigned_to, version, last_message_at_ms, closed_at_ms, close_reason, " +
  "close_reason_detail, created_at_ms, updated_at_ms";

// 0023 columns, projected as constants when the migration has not been
// applied yet so new Worker code never errors on a missing column and
// old tickets / pre-migration reads still return the full field shape
// (title/platform/contactEmail null, urgency "general").
const TICKET_UPGRADE_COLUMNS = "title, platform, urgency, contact_email";
const TICKET_UPGRADE_COLUMNS_ABSENT =
  "NULL AS title, NULL AS platform, 'general' AS urgency, NULL AS contact_email";
// 0024 columns, same constant-projection treatment as 0023.
const TICKET_RELATED_ORDER_COLUMNS = "related_order_id, related_order_kind";
const TICKET_RELATED_ORDER_COLUMNS_ABSENT =
  "NULL AS related_order_id, NULL AS related_order_kind";

function ticketColumns(hasUpgradeColumns, hasRelatedOrderColumns = false) {
  return (
    TICKET_BASE_COLUMNS +
    ", " +
    (hasUpgradeColumns ? TICKET_UPGRADE_COLUMNS : TICKET_UPGRADE_COLUMNS_ABSENT) +
    ", " +
    (hasRelatedOrderColumns
      ? TICKET_RELATED_ORDER_COLUMNS
      : TICKET_RELATED_ORDER_COLUMNS_ABSENT)
  );
}

// Schema probe cache, keyed by the D1 binding object. Only a positive
// result is cached (columns are never dropped once applied); a
// negative result is re-probed on every call so applying 0023 takes
// effect immediately, without waiting for an isolate recycle.
const upgradeSchemaCache = new WeakMap();
const relatedOrderSchemaCache = new WeakMap();

export function projectTicketRow(row) {
  return {
    id: row.id,
    accountId: row.account_id,
    category: row.category,
    clientTarget: row.client_target,
    subscriptionRequestRef: row.subscription_request_ref ?? null,
    status: row.status,
    assignedTo: row.assigned_to ?? null,
    version: row.version,
    lastMessageAtMs: row.last_message_at_ms ?? null,
    closedAtMs: row.closed_at_ms ?? null,
    closeReason: row.close_reason ?? null,
    closeReasonDetail: row.close_reason_detail ?? null,
    title: row.title ?? null,
    platform: row.platform ?? null,
    urgency: row.urgency ?? SUPPORT_URGENCY_DEFAULT,
    contactEmail: row.contact_email ?? null,
    relatedOrderId: row.related_order_id ?? null,
    relatedOrderKind: row.related_order_kind ?? null,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

export const SUPPORT_SAFETY = Object.freeze({
  noRawMessageReturned: true,
  noSubscriptionUrl: true,
  noRawCustomerData: true,
  noPaymentActivation: true,
  noRuntimeMutation: true,
  noProductionMutation: true,
});

// Summary projection shared by user + admin lists (02 §1.8): never returns
// message original text. messageLength is the FIRST user-visible message's
// character count; messageCount counts only messages the caller may see
// (internal notes excluded for callers without internal_notes.read).
export function summarizeTicket(
  ticket,
  { firstMessageLength, messageCount, forAdmin, accountRef, relatedOrder = null },
) {
  const summary = {
    id: ticket.id,
    category: ticket.category,
    clientTarget: ticket.clientTarget,
    title: ticket.title ?? null,
    platform: ticket.platform ?? null,
    urgency: ticket.urgency ?? SUPPORT_URGENCY_DEFAULT,
    contactEmail: ticket.contactEmail ?? null,
    // Related-order link (0024): the id/kind the creator attached plus
    // the compact order projection resolved at read time (null when no
    // order is linked, or when the order row no longer resolves for
    // this account — never another account's order data).
    relatedOrderId: ticket.relatedOrderId ?? null,
    relatedOrderKind: ticket.relatedOrderKind ?? null,
    relatedOrder,
    status: ticket.status,
    messageProvided: true,
    messageLength: firstMessageLength,
    submittedAt: isoFromMs(ticket.createdAtMs),
    updatedAt: isoFromMs(ticket.updatedAtMs),
    lastMessageAt: isoFromMs(ticket.lastMessageAtMs),
    safety: { noRawMessageReturned: true },
  };
  if (forAdmin) {
    summary.accountRef = accountRef;
    summary.assignee = ticket.assignedTo ?? null;
    summary.messageCount = messageCount;
  } else {
    summary.assigned = ticket.assignedTo !== null;
  }
  return summary;
}

export function projectMessageRow(row) {
  return {
    id: row.id,
    authorRole: row.author_type,
    // The user surface never exposes a visibility field (02 §6); only
    // internal notes carry one, so readers can tell them apart.
    visibility: row.visibility === "internal" ? "internal" : undefined,
    body: row.body_text,
    createdAt: isoFromMs(row.created_at_ms),
  };
}

export function projectEventRow(row) {
  let metadata = {};
  try {
    metadata = JSON.parse(row.metadata_json ?? "{}");
  } catch {
    metadata = {};
  }
  return {
    id: row.id,
    action: row.event_type,
    actorRole: row.actor_type,
    fromStatus: row.from_status ?? null,
    toStatus: row.to_status ?? null,
    createdAt: isoFromMs(row.created_at_ms),
    metadata,
  };
}

export class SupportTicketRepository {
  constructor(db) {
    this.db = db;
  }

  gate(epoch) {
    return new WriterAuthorityRepository(this.db).gateStatement(epoch);
  }

  // Whether migration 0023 has been applied to the bound database.
  // All four columns must be present; a partial application is treated
  // as not-ready (reads project constants, non-default writes fail
  // closed) rather than guessing per column.
  async ticketColumnNames() {
    const { results } = await this.db
      .prepare("PRAGMA table_info(platform_support_tickets)")
      .all();
    return new Set((results ?? []).map((row) => row.name));
  }

  async hasUpgradeColumns() {
    if (upgradeSchemaCache.get(this.db) === true) return true;
    const names = await this.ticketColumnNames();
    const value = ["title", "platform", "urgency", "contact_email"].every((name) =>
      names.has(name),
    );
    if (value) upgradeSchemaCache.set(this.db, true);
    return value;
  }

  // Whether migration 0024 has been applied. Same caching policy as
  // hasUpgradeColumns: only a positive result is cached.
  async hasRelatedOrderColumns() {
    if (relatedOrderSchemaCache.get(this.db) === true) return true;
    const names = await this.ticketColumnNames();
    const value = ["related_order_id", "related_order_kind"].every((name) =>
      names.has(name),
    );
    if (value) relatedOrderSchemaCache.set(this.db, true);
    return value;
  }

  async schemaFlags() {
    const [upgrade, relatedOrder] = await Promise.all([
      this.hasUpgradeColumns(),
      this.hasRelatedOrderColumns(),
    ]);
    return { upgrade, relatedOrder };
  }

  // Resolve a related-order reference against the order tables,
  // scoped to the owning account. Returns the compact projection
  // { id, kind, status, amountUnits|amountMinor..., createdAt } or
  // null when no row with that ref belongs to the account — a
  // nonexistent ref and another account's order are deliberately
  // indistinguishable (no existence oracle across accounts).
  // kind === null searches commerce first, then recharge.
  async findOwnedRelatedOrder({ accountId, relatedOrderId, relatedOrderKind }) {
    const kinds = relatedOrderKind ? [relatedOrderKind] : ["commerce", "recharge"];
    for (const kind of kinds) {
      const row = kind === "commerce"
        ? await this.db
            .prepare(
              "SELECT order_ref, payment_status, amount_units, created_at " +
                "FROM platform_coin_commerce_orders " +
                "WHERE order_ref = ? AND account_id = ?",
            )
            .bind(relatedOrderId, accountId)
            .first()
        : await this.db
            .prepare(
              "SELECT payment_order_ref, status, amount_minor, currency, " +
                "expected_paid_coin_units, created_at " +
                "FROM platform_payment_orders " +
                "WHERE payment_order_ref = ? AND account_id = ?",
            )
            .bind(relatedOrderId, accountId)
            .first();
      if (!row) continue;
      return kind === "commerce"
        ? {
            id: row.order_ref,
            kind,
            status: row.payment_status,
            amountUnits: row.amount_units,
            createdAt: row.created_at,
          }
        : {
            id: row.payment_order_ref,
            kind,
            status: row.status,
            amountMinor: row.amount_minor,
            currency: row.currency,
            expectedPaidCoinUnits: row.expected_paid_coin_units,
            createdAt: row.created_at,
          };
    }
    return null;
  }

  async findTicketById(id) {
    const flags = await this.schemaFlags();
    const columns = ticketColumns(flags.upgrade, flags.relatedOrder);
    const row = await this.db
      .prepare(`SELECT ${columns} FROM platform_support_tickets WHERE id = ?`)
      .bind(id)
      .first();
    return row ? projectTicketRow(row) : null;
  }

  async findIdempotencyRecord(scope, key) {
    return this.db
      .prepare(
        "SELECT scope, idempotency_key, request_fingerprint, response_status, " +
          "response_body_json FROM platform_write_idempotency_keys " +
          "WHERE scope = ? AND idempotency_key = ?",
      )
      .bind(scope, key)
      .first();
  }

  // gated: when true the insert becomes INSERT ... SELECT ... WHERE
  // changes() = 1 — the established agent-repository idiom for "only
  // when the preceding guarded UPDATE matched a row". A stale-version
  // write (UPDATE matched 0 rows) then leaves no idempotency row
  // behind: a batch that later throws version_conflict must not have
  // already persisted side effects. (A plain EXISTS on version would
  // be wrong: the current version can coincidentally equal supplied+1
  // after a failed UPDATE.)
  idempotencyInsert(scope, key, fingerprint, responseStatus, responseBodyJson, createdAt, gated = false) {
    if (!gated) {
      return this.db
        .prepare(
          "INSERT INTO platform_write_idempotency_keys " +
            "(scope, idempotency_key, request_fingerprint, response_status, response_body_json, created_at) " +
            "VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(scope, key, fingerprint, responseStatus, responseBodyJson, createdAt);
    }
    return this.db
      .prepare(
        "INSERT INTO platform_write_idempotency_keys " +
          "(scope, idempotency_key, request_fingerprint, response_status, response_body_json, created_at) " +
          "SELECT ?, ?, ?, ?, ?, ? WHERE changes() = 1",
      )
      .bind(scope, key, fingerprint, responseStatus, responseBodyJson, createdAt);
  }

  async firstUserVisibleMessageLength(ticketId) {
    const row = await this.db
      .prepare(
        "SELECT body_text FROM platform_support_messages " +
          "WHERE ticket_id = ? AND visibility = 'user_visible' ORDER BY seq ASC LIMIT 1",
      )
      .bind(ticketId)
      .first();
    return row ? [...row.body_text].length : 0;
  }

  async countMessages(ticketId, visibility) {
    const row = await this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM platform_support_messages WHERE ticket_id = ?" +
          (visibility ? " AND visibility = ?" : ""),
      )
      .bind(ticketId, ...(visibility ? [visibility] : []))
      .first();
    return row ? Number(row.n) : 0;
  }

  async countUserReopens(ticketId) {
    const row = await this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM platform_support_events " +
          "WHERE ticket_id = ? AND event_type = 'reopened' AND actor_type = 'user'",
      )
      .bind(ticketId)
      .first();
    return row ? Number(row.n) : 0;
  }

  async lastUserReopenAtMs(ticketId) {
    const row = await this.db
      .prepare(
        "SELECT MAX(created_at_ms) AS t FROM platform_support_events " +
          "WHERE ticket_id = ? AND event_type = 'reopened' AND actor_type = 'user'",
      )
      .bind(ticketId)
      .first();
    return row && row.t !== null ? Number(row.t) : null;
  }

  async listUserTickets({ accountId, status, category, q, cursor, limit }) {
    let cursorMs = null;
    let cursorId = null;
    if (cursor) {
      const decoded = decodeCursor(cursor);
      cursorMs = Date.parse(decoded.createdAt);
      cursorId = decoded.id;
    }
    // Own tickets only (account_id predicate always present); optional
    // status/category filters and q = id/title substring search. Before
    // 0023 the title column does not exist, so q searches the id only
    // (same pre-0023 degradation as the Admin list).
    const flags = await this.schemaFlags();
    const hasUpgrade = flags.upgrade;
    const filters = ["account_id = ?"];
    const values = [accountId];
    if (status) {
      filters.push("status = ?");
      values.push(status);
    }
    if (category) {
      filters.push("category = ?");
      values.push(category);
    }
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
      if (hasUpgrade) {
        filters.push("(id LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\')");
        values.push(like, like);
      } else {
        filters.push("id LIKE ? ESCAPE '\\'");
        values.push(like);
      }
    }
    const rows = await this.db
      .prepare(
        `SELECT ${ticketColumns(flags.upgrade, flags.relatedOrder)} FROM platform_support_tickets ` +
          `WHERE ${filters.join(" AND ")}` +
          (cursorMs !== null
            ? " AND (created_at_ms < ? OR (created_at_ms = ? AND id < ?))"
            : "") +
          " ORDER BY created_at_ms DESC, id DESC LIMIT ?",
      )
      .bind(
        ...values,
        ...(cursorMs !== null ? [cursorMs, cursorMs, cursorId] : []),
        limit + 1,
      )
      .all();
    return paginate(rows.results ?? [], limit);
  }

  async listAdminTickets({ status, assignee, category, urgency, platform, q, cursor, limit }) {
    let cursorMs = null;
    let cursorId = null;
    if (cursor) {
      const decoded = decodeCursor(cursor);
      cursorMs = Date.parse(decoded.createdAt);
      cursorId = decoded.id;
    }
    const filters = [];
    const values = [];
    if (status) {
      filters.push("status = ?");
      values.push(status);
    }
    if (category) {
      filters.push("category = ?");
      values.push(category);
    }
    if (assignee === "unassigned") {
      filters.push("assigned_to IS NULL");
    } else if (assignee) {
      filters.push("assigned_to = ?");
      values.push(assignee);
    }
    // 0023 filters/search. Before 0023 is applied the columns do not
    // exist: urgency/platform filters then match only the projected
    // defaults (urgency "general", platform null) and q searches the
    // ticket id only, instead of erroring on a missing column.
    const flags = await this.schemaFlags();
    const hasUpgrade = flags.upgrade;
    if (urgency) {
      if (hasUpgrade) {
        filters.push("urgency = ?");
        values.push(urgency);
      } else if (urgency !== SUPPORT_URGENCY_DEFAULT) {
        filters.push("1 = 0");
      }
    }
    if (platform) {
      if (hasUpgrade) {
        filters.push("platform = ?");
        values.push(platform);
      } else {
        filters.push("1 = 0");
      }
    }
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
      if (hasUpgrade) {
        filters.push("(id LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\')");
        values.push(like, like);
      } else {
        filters.push("id LIKE ? ESCAPE '\\'");
        values.push(like);
      }
    }
    const rows = await this.db
      .prepare(
        `SELECT ${ticketColumns(flags.upgrade, flags.relatedOrder)} FROM platform_support_tickets ` +
          (filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "") +
          (cursorMs !== null
            ? `${filters.length > 0 ? " AND" : " WHERE"} ` +
              "(created_at_ms < ? OR (created_at_ms = ? AND id < ?))"
            : "") +
          " ORDER BY created_at_ms DESC, id DESC LIMIT ?",
      )
      .bind(...values, ...(cursorMs !== null ? [cursorMs, cursorMs, cursorId] : []), limit + 1)
      .all();
    return paginate(rows.results ?? [], limit);
  }

  async listMessages({ ticketId, visibility, cursor, limit }) {
    let cursorMs = null;
    let cursorId = null;
    if (cursor) {
      const decoded = decodeCursor(cursor);
      cursorMs = Date.parse(decoded.createdAt);
      cursorId = decoded.id;
    }
    const rows = await this.db
      .prepare(
        "SELECT id, ticket_id, seq, author_type, author_ref, visibility, body_text, created_at_ms " +
          "FROM platform_support_messages WHERE ticket_id = ?" +
          (visibility ? " AND visibility = ?" : "") +
          (cursorMs !== null
            ? " AND (created_at_ms > ? OR (created_at_ms = ? AND id > ?))"
            : "") +
          " ORDER BY created_at_ms ASC, id ASC LIMIT ?",
      )
      .bind(
        ticketId,
        ...(visibility ? [visibility] : []),
        ...(cursorMs !== null ? [cursorMs, cursorMs, cursorId] : []),
        limit + 1,
      )
      .all();
    return paginate(rows.results ?? [], limit);
  }

  async listEvents({ ticketId, cursor, limit }) {
    let cursorMs = null;
    let cursorId = null;
    if (cursor) {
      const decoded = decodeCursor(cursor);
      cursorMs = Date.parse(decoded.createdAt);
      cursorId = decoded.id;
    }
    const rows = await this.db
      .prepare(
        "SELECT id, ticket_id, event_type, actor_type, actor_ref, from_status, to_status, " +
          "metadata_json, created_at_ms FROM platform_support_events WHERE ticket_id = ?" +
          (cursorMs !== null
            ? " AND (created_at_ms > ? OR (created_at_ms = ? AND id > ?))"
            : "") +
          " ORDER BY created_at_ms ASC, id ASC LIMIT ?",
      )
      .bind(
        ticketId,
        ...(cursorMs !== null ? [cursorMs, cursorMs, cursorId] : []),
        limit + 1,
      )
      .all();
    return paginate(rows.results ?? [], limit);
  }

  // Rate limit: one 60s window per (scope, subject_ref). Best-effort
  // counter (a SELECT + UPSERT outside the guarded write batch; a write
  // that later fails validation does not reach this point, but a write
  // that fails AFTER the check still consumes one unit — documented).
  async checkRateLimit({ scope, subjectRef, nowMs, limit }) {
    const windowStartMs = Math.floor(nowMs / RATE_LIMIT_WINDOW_MS) * RATE_LIMIT_WINDOW_MS;
    const row = await this.db
      .prepare(
        "SELECT count FROM platform_support_rate_limits " +
          "WHERE scope = ? AND subject_ref = ? AND window_start_ms = ?",
      )
      .bind(scope, subjectRef, windowStartMs)
      .first();
    const count = row ? Number(row.count) : 0;
    if (count >= limit) {
      return {
        limited: true,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil((windowStartMs + RATE_LIMIT_WINDOW_MS - nowMs) / 1000),
        ),
      };
    }
    await this.db
      .prepare(
        "INSERT INTO platform_support_rate_limits " +
          "(scope, subject_ref, window_start_ms, count, updated_at_ms) VALUES (?, ?, ?, 1, ?) " +
          "ON CONFLICT(scope, subject_ref, window_start_ms) DO UPDATE SET " +
          "count = platform_support_rate_limits.count + 1, updated_at_ms = excluded.updated_at_ms",
      )
      .bind(scope, subjectRef, windowStartMs, nowMs)
      .run();
    return { limited: false, retryAfterSeconds: 0 };
  }

  // --- Atomic write batches (gate statement first) ---

  async createTicket({ epoch, ticket, message, event, outbox, idempotency }) {
    const upgrade = {
      title: ticket.title ?? null,
      platform: ticket.platform ?? null,
      urgency: ticket.urgency ?? SUPPORT_URGENCY_DEFAULT,
      contactEmail: ticket.contactEmail ?? null,
    };
    const flags = await this.schemaFlags();
    const hasUpgrade = flags.upgrade;
    const relatedOrderId = ticket.relatedOrderId ?? null;
    const relatedOrderKind = ticket.relatedOrderKind ?? null;
    if (!flags.relatedOrder && relatedOrderId !== null) {
      // Pre-0024 schema: same fail-closed rule as 0023 — never
      // silently drop the order link the user attached.
      throw new SupportSchemaNotReadyError();
    }
    if (!hasUpgrade && hasNonDefaultUpgradeFields(upgrade)) {
      // Pre-0023 schema: never silently drop user-supplied data and
      // never error on a missing column; fail closed with a typed
      // error the route maps to 503 support_schema_not_ready.
      throw new SupportSchemaNotReadyError();
    }
    // Four schema shapes (0023 x 0024); each insert lists exactly the
    // columns that exist so a pre-migration database never errors on a
    // missing column and no user data is silently dropped (the two
    // fail-closed checks above cover the lossy combinations).
    const insertColumns = [
      "id", "account_id", "category", "client_target",
      "subscription_request_ref", "status", "assigned_to", "version",
      "last_message_at_ms", "closed_at_ms", "close_reason",
      "close_reason_detail", "created_at_ms", "updated_at_ms",
    ];
    const insertValues = [
      "?", "?", "?", "?", "?", "'OPEN'", "NULL", "1", "?", "NULL",
      "NULL", "NULL", "?", "?",
    ];
    const insertBinds = [
      ticket.id,
      ticket.accountId,
      ticket.category,
      ticket.clientTarget,
      ticket.subscriptionRequestRef ?? null,
      ticket.createdAtMs,
      ticket.createdAtMs,
      ticket.createdAtMs,
    ];
    if (hasUpgrade) {
      insertColumns.push("title", "platform", "urgency", "contact_email");
      insertValues.push("?", "?", "?", "?");
      insertBinds.push(upgrade.title, upgrade.platform, upgrade.urgency, upgrade.contactEmail);
    }
    if (flags.relatedOrder) {
      insertColumns.push("related_order_id", "related_order_kind");
      insertValues.push("?", "?");
      insertBinds.push(relatedOrderId, relatedOrderKind);
    }
    const ticketInsert = this.db
      .prepare(
        "INSERT INTO platform_support_tickets " +
          `(${insertColumns.join(", ")}) VALUES (${insertValues.join(", ")})`,
      )
      .bind(...insertBinds);
    const results = await this.db.batch([
      this.gate(epoch),
      ticketInsert,
      this.db
        .prepare(
          "INSERT INTO platform_support_messages " +
            "(id, ticket_id, seq, author_type, author_ref, visibility, body_text, created_at_ms) " +
            "VALUES (?, ?, 1, 'user', ?, 'user_visible', ?, ?)",
        )
        .bind(message.id, ticket.id, message.authorRef, message.bodyText, message.createdAtMs),
      this.db
        .prepare(
          "INSERT INTO platform_support_events " +
            "(id, ticket_id, event_type, actor_type, actor_ref, from_status, to_status, " +
            "metadata_json, created_at_ms) VALUES (?, ?, 'created', 'user', ?, NULL, 'OPEN', ?, ?)",
        )
        .bind(event.id, ticket.id, event.actorRef, JSON.stringify(event.metadata), event.createdAtMs),
      this.db
        .prepare(
          "INSERT INTO platform_support_outbox " +
            "(id, ticket_id, message_id, dedup_key, event_type, recipient_kind, " +
            "recipient_account_id, recipient_email_masked, purpose, payload_json, status, " +
            "attempt_count, next_attempt_at_ms, last_error_code, sent_at_ms, created_at_ms, updated_at_ms) " +
            "VALUES (?, ?, ?, ?, 'created', 'support_agent', ?, NULL, 'ticket_created', ?, " +
            "'pending', 0, NULL, NULL, NULL, ?, ?)",
        )
        .bind(
          outbox.id,
          ticket.id,
          message.id,
          outbox.dedupKey,
          ticket.accountId,
          JSON.stringify(outbox.payload),
          outbox.createdAtMs,
          outbox.createdAtMs,
        ),
      this.idempotencyInsert(
        idempotency.scope,
        idempotency.key,
        idempotency.fingerprint,
        idempotency.responseStatus,
        idempotency.responseBodyJson,
        isoFromMs(ticket.createdAtMs),
      ),
    ]);
    assertBatchOk(results, "createTicket");
    return this.findTicketById(ticket.id);
  }

  // User appends a message. Status auto-recovery (WAITING_USER / RESOLVED
  // -> IN_PROGRESS, F-09/F-13) and user reopen (CLOSED -> IN_PROGRESS,
  // F-14) happen inside the same batch; seq is computed in-SQL so two
  // concurrent appends cannot silently share a seq (UNIQUE backstop).
  async appendUserMessage({ epoch, ticketId, message, events, idempotency, newStatus, reopened, nowMs }) {
    const closeClear = reopened
      ? ", closed_at_ms = NULL, close_reason = NULL, close_reason_detail = NULL"
      : "";
    const statusSet = newStatus ? ", status = ?" : "";
    const statements = [
      this.gate(epoch),
      this.db
        .prepare(
          "UPDATE platform_support_tickets SET version = version + 1, " +
            "last_message_at_ms = ?, updated_at_ms = ?" +
            statusSet +
            closeClear +
            " WHERE id = ?",
        )
        .bind(nowMs, nowMs, ...(newStatus ? [newStatus] : []), ticketId),
      this.db
        .prepare(
          "INSERT INTO platform_support_messages " +
            "(id, ticket_id, seq, author_type, author_ref, visibility, body_text, created_at_ms) " +
            "VALUES (?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM platform_support_messages " +
            "WHERE ticket_id = ?), 'user', ?, 'user_visible', ?, ?)",
        )
        .bind(message.id, ticketId, ticketId, message.authorRef, message.bodyText, message.createdAtMs),
    ];
    for (const event of events) {
      statements.push(
        this.db
          .prepare(
            "INSERT INTO platform_support_events " +
              "(id, ticket_id, event_type, actor_type, actor_ref, from_status, to_status, " +
              "metadata_json, created_at_ms) VALUES (?, ?, ?, 'user', ?, ?, ?, ?, ?)",
          )
          .bind(
            event.id,
            ticketId,
            event.type,
            event.actorRef,
            event.fromStatus ?? null,
            event.toStatus ?? null,
            JSON.stringify(event.metadata ?? {}),
            event.createdAtMs,
          ),
      );
    }
    statements.push(
      this.idempotencyInsert(
        idempotency.scope,
        idempotency.key,
        idempotency.fingerprint,
        idempotency.responseStatus,
        idempotency.responseBodyJson,
        isoFromMs(nowMs),
      ),
    );
    const results = await this.db.batch(statements);
    assertBatchOk(results, "appendUserMessage");
    return this.findTicketById(ticketId);
  }

  // Admin appends a message (reply or internal note). Reply never changes
  // status (ruling §三.1). version is optional: when supplied it is an
  // optimistic-lock predicate (WHERE version = ?); when absent the update
  // still bumps version by 1.
  async appendAdminMessage({ epoch, ticketId, message, event, outbox, idempotency, version, nowMs, notification = null }) {
    // Dependent rows are gated on changes() = 1, as in assignTicket
    // (the chain propagates: a 0 from the guarded UPDATE stops every
    // later insert). With no supplied version the UPDATE has no
    // predicate and always matches, so the rows are written as before.
    const statements = [
      this.gate(epoch),
      this.db
        .prepare(
          "UPDATE platform_support_tickets SET version = version + 1, " +
            "last_message_at_ms = ?, updated_at_ms = ? WHERE id = ?" +
            (version !== null && version !== undefined ? " AND version = ?" : ""),
        )
        .bind(nowMs, nowMs, ticketId, ...(version !== null && version !== undefined ? [version] : [])),
      this.db
        .prepare(
          "INSERT INTO platform_support_messages " +
            "(id, ticket_id, seq, author_type, author_ref, visibility, body_text, created_at_ms) " +
            "SELECT ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM platform_support_messages " +
            "WHERE ticket_id = ?), ?, ?, ?, ?, ? WHERE changes() = 1",
        )
        .bind(
          message.id,
          ticketId,
          ticketId,
          message.authorType,
          message.authorRef,
          message.visibility,
          message.bodyText,
          message.createdAtMs,
        ),
      this.db
        .prepare(
          "INSERT INTO platform_support_events " +
            "(id, ticket_id, event_type, actor_type, actor_ref, from_status, to_status, " +
            "metadata_json, created_at_ms) " +
            "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1",
        )
        .bind(
          event.id,
          ticketId,
          event.type,
          event.actorType,
          event.actorRef,
          event.fromStatus ?? null,
          event.toStatus ?? null,
          JSON.stringify(event.metadata ?? {}),
          event.createdAtMs,
        ),
    ];
    if (outbox) {
      statements.push(
        this.db
          .prepare(
            "INSERT INTO platform_support_outbox " +
              "(id, ticket_id, message_id, dedup_key, event_type, recipient_kind, " +
              "recipient_account_id, recipient_email_masked, purpose, payload_json, status, " +
              "attempt_count, next_attempt_at_ms, last_error_code, sent_at_ms, created_at_ms, updated_at_ms) " +
              "SELECT ?, ?, ?, ?, 'replied', 'user', ?, NULL, 'agent_replied', ?, " +
              "'pending', 0, NULL, NULL, NULL, ?, ? WHERE changes() = 1",
          )
          .bind(
            outbox.id,
            ticketId,
            message.id,
            outbox.dedupKey,
            outbox.recipientAccountId,
            JSON.stringify(outbox.payload),
            outbox.createdAtMs,
            outbox.createdAtMs,
          ),
      );
    }
    statements.push(
      this.idempotencyInsert(
        idempotency.scope,
        idempotency.key,
        idempotency.fingerprint,
        idempotency.responseStatus,
        idempotency.responseBodyJson,
        isoFromMs(nowMs),
        true,
      ),
    );
    // User notification (2026-12-28): appended AFTER the gated
    // idempotency insert and itself gated on changes() = 1, so it
    // lands atomically with the reply/status change, a
    // stale-version batch writes none, and a dedup-ignored insert
    // (0 changes) breaks nothing downstream. Null when the
    // notification write gate is closed: the batch is then
    // byte-identical to the pre-notification shape.
    if (notification) {
      statements.push(this.db.prepare(notification.sql).bind(...notification.args));
    }
    const results = await this.db.batch(statements);
    // The ticket UPDATE is statement index 1; 0 affected rows means the
    // supplied version was stale.
    if (version !== null && version !== undefined) {
      const updated = results?.[1]?.meta?.changes;
      if (updated !== 1) {
        throw new SupportConflictError("version_conflict", "ticket version does not match");
      }
    }
    assertBatchOk(results, "appendAdminMessage");
    return this.findTicketById(ticketId);
  }

  async assignTicket({ epoch, ticketId, assignee, version, event, idempotency, nowMs }) {
    // The event + idempotency rows are gated on changes() = 1 (see
    // idempotencyInsert): when the guarded UPDATE matched 0 rows both
    // inserts write nothing, and the version_conflict below throws with
    // no side effects left behind.
    const results = await this.db.batch([
      this.gate(epoch),
      this.db
        .prepare(
          "UPDATE platform_support_tickets SET assigned_to = ?, version = version + 1, " +
            "updated_at_ms = ? WHERE id = ? AND version = ?",
        )
        .bind(assignee, nowMs, ticketId, version),
      this.db
        .prepare(
          "INSERT INTO platform_support_events " +
            "(id, ticket_id, event_type, actor_type, actor_ref, from_status, to_status, " +
            "metadata_json, created_at_ms) " +
            "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1",
        )
        .bind(
          event.id,
          ticketId,
          assignee === null ? "unassigned" : "assigned",
          event.actorType,
          event.actorRef,
          event.fromStatus ?? null,
          event.toStatus ?? null,
          JSON.stringify(event.metadata ?? {}),
          event.createdAtMs,
        ),
      this.idempotencyInsert(
        idempotency.scope,
        idempotency.key,
        idempotency.fingerprint,
        idempotency.responseStatus,
        idempotency.responseBodyJson,
        isoFromMs(nowMs),
        true,
      ),
    ]);
    const updated = results?.[1]?.meta?.changes;
    if (updated !== 1) {
      throw new SupportConflictError("version_conflict", "ticket version does not match");
    }
    assertBatchOk(results, "assignTicket");
    return this.findTicketById(ticketId);
  }

  async changeStatus({ epoch, ticketId, toStatus, version, reason, reasonDetail, events, outboxes, idempotency, nowMs, notification = null }) {
    const isClose = toStatus === "CLOSED";
    const isReopen = events.some((event) => event.type === "reopened");
    let setClause =
      "status = ?, version = version + 1, updated_at_ms = ?";
    const binds = [toStatus, nowMs];
    if (isClose) {
      setClause += ", closed_at_ms = ?, close_reason = ?, close_reason_detail = ?";
      binds.push(nowMs, reason, reasonDetail ?? null);
    } else if (isReopen) {
      setClause += ", closed_at_ms = NULL, close_reason = NULL, close_reason_detail = NULL";
    }
    // F-08 (04 §3.2 suggestion, implemented): moving back to OPEN clears
    // the assignee — the ticket returns to the unassigned pool.
    if (toStatus === "OPEN") {
      setClause += ", assigned_to = NULL";
    }
    // Dependent rows are gated on changes() = 1, as in assignTicket:
    // a stale-version write leaves no event, outbox or idempotency
    // rows behind. Each gated insert reads the previous statement's
    // changes(), so the gate propagates down the chain (a 0 anywhere
    // stops every later insert).
    const statements = [
      this.gate(epoch),
      this.db
        .prepare(
          `UPDATE platform_support_tickets SET ${setClause} WHERE id = ? AND version = ?`,
        )
        .bind(...binds, ticketId, version),
    ];
    for (const event of events) {
      statements.push(
        this.db
          .prepare(
            "INSERT INTO platform_support_events " +
              "(id, ticket_id, event_type, actor_type, actor_ref, from_status, to_status, " +
              "metadata_json, created_at_ms) " +
              "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1",
          )
          .bind(
            event.id,
            ticketId,
            event.type,
            event.actorType,
            event.actorRef,
            event.fromStatus ?? null,
            event.toStatus ?? null,
            JSON.stringify(event.metadata ?? {}),
            event.createdAtMs,
          ),
      );
    }
    for (const outbox of outboxes) {
      statements.push(
        this.db
          .prepare(
            "INSERT INTO platform_support_outbox " +
              "(id, ticket_id, message_id, dedup_key, event_type, recipient_kind, " +
              "recipient_account_id, recipient_email_masked, purpose, payload_json, status, " +
              "attempt_count, next_attempt_at_ms, last_error_code, sent_at_ms, created_at_ms, updated_at_ms) " +
              "SELECT ?, ?, NULL, ?, ?, 'user', ?, NULL, ?, ?, " +
              "'pending', 0, NULL, NULL, NULL, ?, ? WHERE changes() = 1",
          )
          .bind(
            outbox.id,
            ticketId,
            outbox.dedupKey,
            outbox.eventType,
            outbox.recipientAccountId,
            outbox.purpose,
            JSON.stringify(outbox.payload),
            outbox.createdAtMs,
            outbox.createdAtMs,
          ),
      );
    }
    statements.push(
      this.idempotencyInsert(
        idempotency.scope,
        idempotency.key,
        idempotency.fingerprint,
        idempotency.responseStatus,
        idempotency.responseBodyJson,
        isoFromMs(nowMs),
        true,
      ),
    );
    // User notification (2026-12-28): appended AFTER the gated
    // idempotency insert and itself gated on changes() = 1, so it
    // lands atomically with the reply/status change, a
    // stale-version batch writes none, and a dedup-ignored insert
    // (0 changes) breaks nothing downstream. Null when the
    // notification write gate is closed: the batch is then
    // byte-identical to the pre-notification shape.
    if (notification) {
      statements.push(this.db.prepare(notification.sql).bind(...notification.args));
    }
    const results = await this.db.batch(statements);
    const updated = results?.[1]?.meta?.changes;
    if (updated !== 1) {
      throw new SupportConflictError("version_conflict", "ticket version does not match");
    }
    assertBatchOk(results, "changeStatus");
    return this.findTicketById(ticketId);
  }
}

function paginate(rows, limit) {
  const hasNext = rows.length > limit;
  const page = hasNext ? rows.slice(0, limit) : rows;
  let nextCursor = null;
  if (hasNext && page.length > 0) {
    const last = page[page.length - 1];
    nextCursor = encodeCursor({
      createdAt: new Date(last.created_at_ms).toISOString(),
      id: last.id,
    });
  }
  return { items: page, nextCursor, hasNext };
}

function assertBatchOk(results, label) {
  if (!Array.isArray(results)) return;
  for (const result of results) {
    if (result && result.success === false) {
      throw new Error(`support batch failed (${label}): ${result.error ?? "unknown"}`);
    }
  }
}
