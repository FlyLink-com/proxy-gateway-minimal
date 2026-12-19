// Admin giftcard routes + user redeem route (batch 2).
//
// Admin surface (/v1/admin/giftcards/*):
//   POST /v1/admin/giftcards                 create draft batch +
//                                            issue codes; plaintext
//                                            codes returned ONCE
//                                            (JSON + CSV), digests
//                                            only in D1 (C4)
//   POST /v1/admin/giftcards/:ref/publish    draft -> active
//   POST /v1/admin/giftcards/:ref/revoke     revoke batch + unclaimed
//   GET  /v1/admin/giftcards                 list (giftcard.read)
//   GET  /v1/admin/giftcards/nodes           registered issuance
//                                            nodes (giftcard.read)
//   GET  /v1/admin/giftcards/:ref            detail + redemptions +
//                                            per-lot / entitlement
//                                            usage (C5)
//   GET  /v1/admin/giftcards/:ref/export.csv redemption export,
//                                            fresh MFA + audited
// User surface:
//   POST /v1/me/giftcard/redeem              claim + inline fulfill
//   POST /v1/me/giftcard/gift-email          email a held card's
//                                            claim link to a friend
//   POST /v1/giftcard/preview                unauthenticated
//                                            face-value preview
//
// Gift email (2026-12-14): the holder of an unclaimed code may have
// its claim link emailed to a friend. Email is an optional delivery
// channel only -- the link carries the code, whoever holds it can
// claim, and the recipient address is never stored and never
// restricts claiming. Codes have no recorded owner (bearer
// instruments), so possession + a live unclaimed state (the preview
// lookup) is the strongest check the data model supports; login,
// the write gate and per-account/per-code rate limits bound abuse.
// Until RESEND_API_KEY + GIFTCARD_EMAIL_FROM are configured the
// route fails closed 503 email_not_configured and sends nothing.
//
// Authorization (D8, amended 2026-12-13): writes require
// requireAdminFreshSession (Cognito Admin + auth_time within
// 15 minutes, fresh MFA) AND giftcard.write -- deliberately NOT
// wallet.write, so a support_agent holding an explicit giftcard
// grant keeps客服 capability (B-04 mints support_agent empty
// scopes) without gaining wallet money authority. Reads require
// authenticateAdmin AND giftcard.read; export additionally
// requires the fresh-MFA session. Plain admins hold neither
// giftcard capability (giftcard-capabilities).
//
// Write gate: every write (Admin writes AND redeem, precheck §4)
// resolves the money write gate with the giftcard domain switch
// GIFT_CARD_WRITE_PRODUCTION_ENABLED. Production requires it to be
// exactly "true" (plus the money gate's other conditions); unset
// or anything else fails closed with 503 and zero writes. Reads
// (list/detail) do not consult the gate so status stays visible
// while the domain is closed; export writes an audit event and
// therefore does require the gate.
//
// Plaintext codes are generated here, returned in the create
// response only, and never stored, logged, or returned again.
// Redeem failures are one generic code (giftcard_code_invalid):
// existence, claimed state, audience and limit are not revealed.
//
// Preview evaluation (2026-12-12): the claim page needs the card
// face before login/registration, so preview is unauthenticated
// but code-possession is the credential -- codes are 24 random
// bytes (32 base64url chars), so enumeration is infeasible and
// the endpoint is not a usable oracle for codes the caller does
// not hold. Defences in depth: same default-off write gate as
// redeem (preview opens only with the domain, and its rate-limit
// counter is a guarded write), per-IP fixed-window limit counted
// before body validation/lookup, generic failure identical to
// redeem for malformed/unknown/claimed/revoked/expired/not-yet-
// open codes, and a face-only projection (kind/audience/title/
// face value/claim end; no refs, node, totals or remaining).
// Audience is on the face because the page must route the holder
// to register (unregistered) vs log in (registered); it reveals
// nothing to anyone not already holding a live code.

import { authenticateAdmin, requireAdminFreshSession } from "./admin-auth.mjs";
import { authenticatePortalAccount } from "./business-read-routes.mjs";
import { displayCycleUsageFromRollup } from "../../../shared/domain/billing/usage-billing-cycle.mjs";
import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import { randomBase64Url, sha256Hex } from "./digests.mjs";
import {
  GIFTCARD_READ,
  GIFTCARD_WRITE,
  hasGiftcardCapability,
  resolveGiftcardCapabilities,
} from "./giftcard-capabilities.mjs";
import {
  GIFTCARD_WRITE_PRODUCTION_FLAG,
  claimAndProcessGiftcardRedemption,
  giftcardGuard,
} from "./giftcard-fulfillment.mjs";
import {
  GiftcardRepository,
  GIFTCARD_LIMITS,
  GIFTCARD_SUBSCRIPTION_PLANS,
  deriveGiftcardStatus,
} from "./repositories/giftcard-repository.mjs";
import { maskAccountRef } from "./support-capabilities.mjs";
import {
  giftcardThemeSnapshotOf,
  resolveGiftcardThemeSelection,
} from "./giftcard-theme.mjs";
import {
  GIFTCARD_PURCHASE_ACCEPTED_COIN_TYPES,
  assertGiftcardPurchaseCoinTypes,
  assertNoGiftSourcedAllocations,
} from "./giftcard-antiloop.mjs";
import {
  buildGiftcardGiftEmail,
  isValidGiftEmailAddress,
  resolveGiftcardEmailProvider,
} from "./giftcard-email.mjs";

const MAX_BODY_BYTES = 8192;
const REF_PATTERN = /^gft_[a-f0-9]{32}$/;
const CODE_PATTERN = /^[A-Za-z0-9_-]{32}$/;
const NODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TITLE_PATTERN = /^[^\u0000-\u001f\u007f]{1,120}$/;
const NOTE_PATTERN = /^[^\u0000-\u001f\u007f]{0,500}$/;
const REASON_PATTERN = /^[^\u0000-\u001f\u007f]{1,200}$/;
const CHANNELS = new Set(["web", "mobile", "app"]);
const DAY_MS = 86_400_000;

const RATE_LIMITS = Object.freeze({
  adminWritePerMinute: 60,
  redeemPerAccountPerMinute: 10,
  redeemPerIpPerMinute: 30,
  previewPerIpPerMinute: 10,
  giftEmailPerAccountPerMinute: 5,
  giftEmailPerCodePerMinute: 3,
  purchasePerAccountPerMinute: 10,
});

function jsonResponse(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}
function jsonError(status, code, message) {
  return jsonResponse(status, { error: { code, message } });
}
function nowMsOf(options) {
  return Number.isSafeInteger(options?.nowMs) ? options.nowMs : Date.now();
}

async function readJsonBody(request) {
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function exactKeys(parsed, allowed, required) {
  const keys = Object.keys(parsed);
  return keys.every((key) => allowed.includes(key))
    && required.every((key) => key in parsed);
}

async function resolveGate(env) {
  try {
    return {
      gate: await resolveMoneyWriteGate(env, {
        allowProduction: true,
        productionFlag: GIFTCARD_WRITE_PRODUCTION_FLAG,
      }),
    };
  } catch (error) {
    return {
      response: jsonError(
        503,
        typeof error?.code === "string" ? error.code : "business_write_not_enabled",
        "giftcard writes are not enabled in this environment",
      ),
    };
  }
}

// Admin write authorization: gate first (fail-closed zero-write),
// then fresh-MFA session, then giftcard.write capability.
async function adminWriteAuth(request, env, options) {
  const gated = await resolveGate(env);
  if (gated.response) return gated;
  const session = options?.sessionValidator
    ? await options.sessionValidator(request, env)
    : await requireAdminFreshSession(request, env, options);
  if (session.response) return { response: session.response };
  let capabilities;
  try {
    capabilities = await resolveGiftcardCapabilities(env.CONTROL_DB, session.actor.accountRef);
  } catch {
    return { response: jsonError(503, "source_unavailable", "capability source is unavailable") };
  }
  if (!hasGiftcardCapability(capabilities, GIFTCARD_WRITE)) {
    return { response: jsonError(403, "giftcard_forbidden", "giftcard.write capability is required") };
  }
  return { gate: gated.gate, actor: session.actor };
}

async function adminReadAuth(request, env, options, { fresh = false } = {}) {
  const session = options?.sessionValidator
    ? await options.sessionValidator(request, env)
    : fresh
      ? await requireAdminFreshSession(request, env, options)
      : await authenticateAdmin(request, env, options);
  if (session.response) return { response: session.response };
  let capabilities;
  try {
    capabilities = await resolveGiftcardCapabilities(env.CONTROL_DB, session.actor.accountRef);
  } catch {
    return { response: jsonError(503, "source_unavailable", "capability source is unavailable") };
  }
  if (!hasGiftcardCapability(capabilities, GIFTCARD_READ)) {
    return { response: jsonError(403, "giftcard_forbidden", "giftcard.read capability is required") };
  }
  return { actor: session.actor };
}

async function rateLimitOr429(db, gate, { scope, subjectRef, limit, nowMs }) {
  const { guardSql, guardArgs } = giftcardGuard(gate);
  const result = await new GiftcardRepository(db).checkRateLimit({
    scope,
    subjectRef,
    windowStartMs: Math.floor(nowMs / 60_000) * 60_000,
    limit,
    atMs: nowMs,
    guardSql,
    guardArgs,
  });
  if (!result.allowed) {
    return jsonResponse(
      429,
      { error: { code: "rate_limited", message: "rate limit exceeded" } },
      { "retry-after": "60" },
    );
  }
  return null;
}

function projectGiftcard(giftcard, counts, nowIso) {
  return {
    giftcardRef: giftcard.giftcardRef,
    kind: giftcard.kind,
    audience: giftcard.audience,
    title: giftcard.title,
    note: giftcard.note,
    nodeId: giftcard.nodeId,
    spec: giftcard.spec,
    totalCodes: giftcard.totalCodes,
    maxClaimsPerAccount: giftcard.maxClaimsPerAccount,
    claimStartAt: giftcard.claimStartAt,
    claimEndAt: giftcard.claimEndAt,
    status: counts ? deriveGiftcardStatus(giftcard, counts, nowIso) : giftcard.status,
    storedStatus: giftcard.status,
    counts: counts ?? null,
    createdByRef: giftcard.createdByRef,
    createdAt: giftcard.createdAt,
    publishedByRef: giftcard.publishedByRef,
    publishedAt: giftcard.publishedAt,
    revokedByRef: giftcard.revokedByRef,
    revokedAt: giftcard.revokedAt,
    revokeReason: giftcard.revokeReason,
    // Theme system v1 (0026): mirrored id/version pairs plus the
    // immutable backend-generated snapshot, locked at publish.
    themeId: giftcard.snapshot.themeId,
    themeVersion: giftcard.snapshot.themeVersion,
    packagingId: giftcard.snapshot.packagingId,
    packagingVersion: giftcard.snapshot.packagingVersion,
    animationId: giftcard.snapshot.animationId,
    animationVersion: giftcard.snapshot.animationVersion,
    effectsId: giftcard.snapshot.effectsId,
    effectsVersion: giftcard.snapshot.effectsVersion,
    soundId: giftcard.snapshot.soundId,
    soundVersion: giftcard.snapshot.soundVersion,
    snapshot: giftcard.snapshot,
    themeLockedAt: giftcard.themeLockedAt ?? null,
  };
}

// POST /v1/admin/giftcards
// coins:        { kind:"coins", audience?, title, note?, totalCodes,
//                 amountUnits, claimStartAt?, claimWindowDays?,
//                 themeId?, packagingId? }
// subscription: { kind:"subscription", audience?, title, note?,
//                 totalCodes, plan, nodeId, claimStartAt?,
//                 claimWindowDays?, themeId?, packagingId? }
// Theme (0026): themeId/packagingId select a catalog pairing
// (tech-future/tech-hologram, cute-flink/cute-robot,
// black-gold/blackgold-box, all v1); both omitted defaults to
// tech-future, packaging omitted derives from the theme, packaging
// alone identifies its theme. Unknown / mismatched / disabled
// selections are 400 giftcard_theme_invalid. The stored snapshot
// (incl. animation/effects/sound id+version) is generated by the
// backend from the catalog, never accepted from the client.
// Audience domain is unified for both kinds (migration 0022):
// registered/unregistered/all by account created_at vs
// claim_start_at (C3). Omitted audience keeps the pre-0022
// per-kind default (coins all, subscription registered) so old
// clients do not silently widen. nodeId is the Admin's explicit
// pick (C2, UI preselects autoIssuance).
export async function handleCreateGiftcard(request, env, options) {
  if (request.method !== "POST") return jsonError(405, "method_not_allowed", "method not allowed");
  const auth = await adminWriteAuth(request, env, options);
  if (auth.response) return auth.response;
  const nowMs = nowMsOf(options);
  const limited = await rateLimitOr429(env.CONTROL_DB, auth.gate, {
    scope: "giftcard_admin_write",
    subjectRef: auth.actor.accountRef,
    limit: RATE_LIMITS.adminWritePerMinute,
    nowMs,
  });
  if (limited) return limited;
  const parsed = await readJsonBody(request);
  const allowed = ["kind", "audience", "title", "note", "totalCodes",
    "amountUnits", "plan", "nodeId", "claimStartAt", "claimWindowDays",
    "themeId", "packagingId"];
  if (!parsed || !exactKeys(parsed, allowed, ["kind", "title", "totalCodes"])) {
    return jsonError(400, "invalid_body", "giftcard create body is invalid");
  }
  const { kind, title, totalCodes } = parsed;
  const note = parsed.note ?? "";
  if (!["coins", "subscription"].includes(kind)
      || typeof title !== "string" || !TITLE_PATTERN.test(title)
      || typeof note !== "string" || !NOTE_PATTERN.test(note)
      || !Number.isSafeInteger(totalCodes)
      || totalCodes < 1 || totalCodes > GIFTCARD_LIMITS.maxCodesPerBatch) {
    return jsonError(400, "invalid_body", "kind/title/note/totalCodes out of range");
  }
  const claimWindowDays = parsed.claimWindowDays ?? 30;
  if (!Number.isSafeInteger(claimWindowDays)
      || claimWindowDays < 1 || claimWindowDays > GIFTCARD_LIMITS.claimWindowMaxDays) {
    return jsonError(400, "invalid_body", "claimWindowDays must be 1..90");
  }
  const at = new Date(nowMs).toISOString();
  let claimStartAt = at;
  if (parsed.claimStartAt !== undefined) {
    if (typeof parsed.claimStartAt !== "string"
        || !Number.isFinite(Date.parse(parsed.claimStartAt))) {
      return jsonError(400, "invalid_body", "claimStartAt must be an ISO timestamp");
    }
    claimStartAt = new Date(Date.parse(parsed.claimStartAt)).toISOString();
    if (Date.parse(claimStartAt) < nowMs - 5 * 60_000) {
      return jsonError(400, "invalid_body", "claimStartAt must not be in the past");
    }
  }
  const claimEndAt = new Date(Date.parse(claimStartAt) + claimWindowDays * DAY_MS).toISOString();

  const audience = parsed.audience
    ?? (kind === "coins" ? "all" : "registered");
  if (!["registered", "unregistered", "all"].includes(audience)) {
    return jsonError(400, "invalid_body",
      "audience must be registered/unregistered/all");
  }
  let nodeId = null;
  let spec;
  if (kind === "coins") {
    if (parsed.plan !== undefined || parsed.nodeId !== undefined
        || !Number.isSafeInteger(parsed.amountUnits) || parsed.amountUnits <= 0
        || parsed.amountUnits * totalCodes > GIFTCARD_LIMITS.maxCoinsTotalPerBatch) {
      return jsonError(400, "invalid_body",
        "coins batch requires audience, amountUnits within the batch cap, and no plan/nodeId");
    }
    spec = {
      coinType: "bonus_coins",
      amountUnits: parsed.amountUnits,
      expiryDays: GIFTCARD_LIMITS.coinsExpiryDays,
    };
  } else {
    const plan = GIFTCARD_SUBSCRIPTION_PLANS[parsed.plan];
    if (!plan || parsed.amountUnits !== undefined
        || typeof parsed.nodeId !== "string" || !NODE_PATTERN.test(parsed.nodeId)
        || plan.monthlyTrafficGb * totalCodes > GIFTCARD_LIMITS.maxTrafficGbTotalPerBatch) {
      return jsonError(400, "invalid_body",
        "subscription batch requires a mall plan, an explicit nodeId, and traffic within the batch cap");
    }
    nodeId = parsed.nodeId;
    const node = await env.CONTROL_DB.prepare(
      "SELECT node_ref FROM platform_edge_registered_nodes WHERE node_ref=? AND status='active'",
    ).bind(nodeId).first().catch(() => null);
    if (!node) {
      return jsonError(400, "giftcard_node_unavailable",
        "nodeId must name an active registered node");
    }
    spec = {
      plan: parsed.plan,
      monthlyTrafficGb: plan.monthlyTrafficGb,
      durationDays: plan.durationDays,
      activation: "queued",
    };
  }

  const theme = resolveGiftcardThemeSelection({
    themeId: parsed.themeId, packagingId: parsed.packagingId,
  });
  if (theme.error) {
    return jsonError(400, "giftcard_theme_invalid",
      "themeId/packagingId must name an enabled catalog pairing");
  }
  const repo = new GiftcardRepository(env.CONTROL_DB);
  const { guardSql, guardArgs } = giftcardGuard(auth.gate);
  // Create idempotency (audit P1): an Idempotency-Key makes the
  // batch ref deterministic per actor+key, and draft+codes+events
  // land in ONE atomic D1 batch. A retry (double click, timeout)
  // collides on the PK, aborts the whole batch, and returns the
  // existing batch WITHOUT codes -- plaintext was returned once
  // (C4) and cannot be re-issued; the Admin must revoke+recreate
  // with a fresh key if it never received them. Same key with a
  // different request digest is a 409, never a silent second batch.
  const idempotencyKey = request.headers.get("idempotency-key");
  if (idempotencyKey !== null
      && !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(idempotencyKey)) {
    return jsonError(400, "invalid_idempotency_key",
      "Idempotency-Key must be 8..128 chars of [A-Za-z0-9._:-]");
  }
  const requestDigest = await sha256Hex(JSON.stringify({
    kind, audience, title, note, nodeId, spec, totalCodes,
    claimStartAt: parsed.claimStartAt ?? null, claimWindowDays,
    themeId: theme.snapshot.themeId, packagingId: theme.snapshot.packagingId,
  }));
  const giftcardRef = idempotencyKey
    ? "gft_" + (await sha256Hex(
        `giftcard-create\0${auth.actor.accountRef}\0${idempotencyKey}`)).slice(0, 32)
    : undefined;
  // C4: plaintext exists only in this response. Digests + prefix
  // are what reach D1; the plaintext is never stored or logged.
  const plaintexts = Array.from({ length: totalCodes }, () => randomBase64Url(24));
  const codes = [];
  for (const plaintext of plaintexts) {
    codes.push({
      codeRef: "gfc_" + crypto.randomUUID().replaceAll("-", ""),
      codeDigest: await sha256Hex(plaintext),
      codePrefix: plaintext.slice(0, 6),
    });
  }
  let created;
  try {
    created = await repo.createGiftcard({
      ...(giftcardRef ? { giftcardRef } : {}),
      kind, audience, title, note, nodeId, spec, totalCodes,
      themeSnapshot: theme.snapshot,
      claimStartAt, claimEndAt,
      createdByRef: auth.actor.accountRef, at, guardSql, guardArgs,
      codes,
      createMeta: idempotencyKey ? {
        idempotencyKeyDigest: await sha256Hex(idempotencyKey),
        requestDigest,
      } : null,
    });
  } catch (error) {
    if (error?.code === "giftcard_theme_schema_not_ready") {
      return jsonError(503, "giftcard_theme_schema_not_ready",
        "giftcard theme schema is not ready");
    }
    if (giftcardRef) {
      const existing = await repo.findGiftcardByRef(giftcardRef).catch(() => null);
      if (existing) {
        const events = await repo.listEventsByGiftcard(giftcardRef, { limit: 5 })
          .catch(() => []);
        const createdEvent = (events || []).find((e) => e.eventType === "created");
        if (createdEvent?.detail?.requestDigest === requestDigest) {
          const counts = await repo.getGiftcardCounts(giftcardRef);
          return jsonResponse(200, {
            giftcard: projectGiftcard(existing, counts, at),
            codes: [],
            codesCsv: "code\r\n",
            codesNotice: "idempotent replay: plaintext codes were returned once "
              + "on the first create and cannot be retrieved again; "
              + "revoke and recreate with a new Idempotency-Key if they were lost",
            idempotentReplay: true,
          }, { "idempotency-replayed": "true" });
        }
        return jsonError(409, "giftcard_idempotency_conflict",
          "Idempotency-Key was already used with a different create request");
      }
    }
    return jsonError(503, "giftcard_create_failed", "giftcard batch was not created");
  }
  if (created.inserted !== totalCodes) {
    return jsonError(503, "giftcard_codes_failed",
      "codes were not fully issued; revoke the draft batch and recreate it");
  }
  const giftcard = await repo.findGiftcardByRef(created.giftcardRef);
  const counts = await repo.getGiftcardCounts(created.giftcardRef);
  return jsonResponse(201, {
    giftcard: projectGiftcard(giftcard, counts, at),
    codes: plaintexts,
    codesCsv: "code\r\n" + plaintexts.join("\r\n") + "\r\n",
    codesNotice: "plaintext codes are returned once and cannot be retrieved again",
  });
}

export async function handlePublishGiftcard(request, env, options, giftcardRef) {
  if (request.method !== "POST") return jsonError(405, "method_not_allowed", "method not allowed");
  if (!REF_PATTERN.test(giftcardRef ?? "")) return jsonError(404, "giftcard_not_found", "giftcard not found");
  const auth = await adminWriteAuth(request, env, options);
  if (auth.response) return auth.response;
  const limited = await rateLimitOr429(env.CONTROL_DB, auth.gate, {
    scope: "giftcard_admin_write", subjectRef: auth.actor.accountRef,
    limit: RATE_LIMITS.adminWritePerMinute, nowMs: nowMsOf(options),
  });
  if (limited) return limited;
  const at = new Date(nowMsOf(options)).toISOString();
  const repo = new GiftcardRepository(env.CONTROL_DB);
  const { guardSql, guardArgs } = giftcardGuard(auth.gate);
  const { published } = await repo.publishGiftcard({
    giftcardRef, actorRef: auth.actor.accountRef, at, guardSql, guardArgs,
  });
  const giftcard = await repo.findGiftcardByRef(giftcardRef);
  if (!giftcard) return jsonError(404, "giftcard_not_found", "giftcard not found");
  if (!published && giftcard.status !== "active") {
    return jsonError(409, "giftcard_not_publishable", "only a draft batch can be published");
  }
  const counts = await repo.getGiftcardCounts(giftcardRef);
  return jsonResponse(200, { giftcard: projectGiftcard(giftcard, counts, at) });
}

export async function handleRevokeGiftcard(request, env, options, giftcardRef) {
  if (request.method !== "POST") return jsonError(405, "method_not_allowed", "method not allowed");
  if (!REF_PATTERN.test(giftcardRef ?? "")) return jsonError(404, "giftcard_not_found", "giftcard not found");
  const auth = await adminWriteAuth(request, env, options);
  if (auth.response) return auth.response;
  const limited = await rateLimitOr429(env.CONTROL_DB, auth.gate, {
    scope: "giftcard_admin_write", subjectRef: auth.actor.accountRef,
    limit: RATE_LIMITS.adminWritePerMinute, nowMs: nowMsOf(options),
  });
  if (limited) return limited;
  const parsed = await readJsonBody(request);
  if (!parsed || !exactKeys(parsed, ["reason"], ["reason"])
      || typeof parsed.reason !== "string" || !REASON_PATTERN.test(parsed.reason)) {
    return jsonError(400, "invalid_body", "revoke requires a reason");
  }
  const at = new Date(nowMsOf(options)).toISOString();
  const repo = new GiftcardRepository(env.CONTROL_DB);
  const { guardSql, guardArgs } = giftcardGuard(auth.gate);
  const { revoked } = await repo.revokeGiftcard({
    giftcardRef, actorRef: auth.actor.accountRef, reason: parsed.reason,
    at, guardSql, guardArgs,
  });
  const giftcard = await repo.findGiftcardByRef(giftcardRef);
  if (!giftcard) return jsonError(404, "giftcard_not_found", "giftcard not found");
  if (!revoked && giftcard.status !== "revoked") {
    return jsonError(409, "giftcard_not_revocable", "batch cannot be revoked from its current state");
  }
  const counts = await repo.getGiftcardCounts(giftcardRef);
  return jsonResponse(200, { giftcard: projectGiftcard(giftcard, counts, at) });
}

export async function handleListGiftcards(request, env, options) {
  if (request.method !== "GET") return jsonError(405, "method_not_allowed", "method not allowed");
  const auth = await adminReadAuth(request, env, options);
  if (auth.response) return auth.response;
  const url = new URL(request.url);
  const allowed = new Set(["kind", "audience", "status", "limit", "offset"]);
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key)) return jsonError(400, "invalid_query", `unknown query parameter: ${key}`);
  }
  const kind = url.searchParams.get("kind");
  const audience = url.searchParams.get("audience");
  const status = url.searchParams.get("status");
  if ((kind !== null && !["coins", "subscription"].includes(kind))
      || (audience !== null && !["registered", "unregistered", "all"].includes(audience))
      || (status !== null && !["draft", "active", "expired", "exhausted", "revoked"].includes(status))) {
    return jsonError(400, "invalid_query", "kind/audience/status filter is invalid");
  }
  const limitRaw = url.searchParams.get("limit");
  const offsetRaw = url.searchParams.get("offset");
  const limit = limitRaw === null ? 50 : Number(limitRaw);
  const offset = offsetRaw === null ? 0 : Number(offsetRaw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200
      || !Number.isSafeInteger(offset) || offset < 0) {
    return jsonError(400, "invalid_query", "limit/offset out of range");
  }
  const at = new Date(nowMsOf(options)).toISOString();
  // Derived statuses (expired/exhausted) are resolved in SQL over the
  // full candidate set inside listGiftcards, so paging stays exact.
  const rows = await new GiftcardRepository(env.CONTROL_DB).listGiftcards({
    kind, audience, status, limit, offset, now: at,
  });
  const items = rows
    .map((row) => projectGiftcard(row, row.counts, at))
    .filter((item) => status === null || item.status === status);
  return jsonResponse(200, { items });
}

export async function handleListGiftcardNodes(request, env, options) {
  if (request.method !== "GET") return jsonError(405, "method_not_allowed", "method not allowed");
  const auth = await adminReadAuth(request, env, options);
  if (auth.response) return auth.response;
  let rows;
  try {
    const result = await env.CONTROL_DB.prepare(
      `SELECT node_ref, region_ref, lifecycle, status, metadata_json
         FROM platform_edge_registered_nodes
        ORDER BY status='active' DESC, node_ref LIMIT 500`,
    ).all();
    rows = result.results ?? [];
  } catch {
    return jsonError(503, "source_unavailable", "node registry is unavailable");
  }
  const items = rows.map((row) => {
    let metadata = {};
    try { metadata = JSON.parse(row.metadata_json || "{}"); } catch { metadata = {}; }
    const name = typeof metadata.displayName === "string" && metadata.displayName
      ? metadata.displayName
      : typeof metadata.name === "string" && metadata.name
        ? metadata.name
        : row.region_ref ? `${row.node_ref}（${row.region_ref}）` : row.node_ref;
    return {
      id: row.node_ref,
      name,
      status: row.status,
      lifecycle: row.lifecycle,
      autoIssuance: metadata.autoIssuance === true,
    };
  });
  return jsonResponse(200, { items });
}

async function redemptionUsage(db, giftcard, redemption, atIso) {
  if (giftcard.kind === "coins") {
    if (!redemption.lotRef) return null;
    const lot = await db.prepare(
      `SELECT lot_ref, issued_units, available_units, held_units,
              consumed_units, expired_units, expires_at
         FROM platform_coin_lots WHERE lot_ref=?`,
    ).bind(redemption.lotRef).first().catch(() => null);
    if (!lot) return null;
    // C5: per-lot consumption detail from the existing lot columns.
    return {
      lotRef: lot.lot_ref,
      issuedUnits: lot.issued_units,
      availableUnits: lot.available_units,
      heldUnits: lot.held_units,
      consumedUnits: lot.consumed_units,
      expiredUnits: lot.expired_units,
      expiresAt: lot.expires_at,
    };
  }
  if (!redemption.entitlementRef) return null;
  const entitlement = await db.prepare(
    `SELECT id, plan, status, valid_from, valid_until, traffic_limit_bytes
       FROM platform_entitlements WHERE id=?`,
  ).bind(redemption.entitlementRef).first().catch(() => null);
  if (!entitlement) return null;
  // Unknown usage must not read as zero usage.
  let usedBytes = 0;
  let lastObservedAt = null;
  let usageUnavailable = false;
  let usageCycleUnknown = false;
  let usageLegacyHistoryBytes = 0;
  try {
    const { results } = await db.prepare(
      `SELECT upload_bytes, download_bytes, total_bytes, last_observed_at,
              cycle_started_at, cycle_baseline_upload_bytes,
              cycle_baseline_download_bytes, cycle_baseline_total_bytes
         FROM platform_usage_rollups WHERE entitlement_id=?`,
    ).bind(redemption.entitlementRef).all();
    // Current-cycle usage only: stale-cycle rollups read as zero,
    // inherited baselines are subtracted, and legacy rows without a
    // baseline are unknown (flagged, historical cumulative reported
    // separately) rather than reading as current usage.
    for (const row of results) {
      const display = displayCycleUsageFromRollup(row, {
        plan: entitlement.plan,
        validFrom: entitlement.valid_from,
        validUntil: entitlement.valid_until,
      }, atIso);
      usedBytes += display.totalBytes;
      usageCycleUnknown ||= display.cycleUnknown;
      usageLegacyHistoryBytes += display.legacyHistoryBytes;
      if (!lastObservedAt || row.last_observed_at > lastObservedAt) {
        lastObservedAt = row.last_observed_at;
      }
    }
  } catch {
    usageUnavailable = true;
  }
  return {
    entitlementRef: entitlement.id,
    plan: entitlement.plan,
    status: entitlement.status,
    validFrom: entitlement.valid_from,
    validUntil: entitlement.valid_until,
    trafficLimitBytes: entitlement.traffic_limit_bytes,
    usedBytes: usageUnavailable ? null : usedBytes,
    usageUnavailable,
    usageCycleUnknown: usageUnavailable ? false : usageCycleUnknown,
    usageLegacyHistoryBytes: usageUnavailable ? 0 : usageLegacyHistoryBytes,
    usageLastObservedAt: lastObservedAt,
  };
}

export async function handleGetGiftcard(request, env, options, giftcardRef) {
  if (request.method !== "GET") return jsonError(405, "method_not_allowed", "method not allowed");
  if (!REF_PATTERN.test(giftcardRef ?? "")) return jsonError(404, "giftcard_not_found", "giftcard not found");
  const auth = await adminReadAuth(request, env, options);
  if (auth.response) return auth.response;
  const repo = new GiftcardRepository(env.CONTROL_DB);
  const giftcard = await repo.findGiftcardByRef(giftcardRef);
  if (!giftcard) return jsonError(404, "giftcard_not_found", "giftcard not found");
  const at = new Date(nowMsOf(options)).toISOString();
  const counts = await repo.getGiftcardCounts(giftcardRef);
  const redemptions = await repo.listRedemptionsByGiftcard(giftcardRef, { limit: 1000 });
  const items = [];
  for (const redemption of redemptions) {
    items.push({
      redemptionRef: redemption.redemptionRef,
      accountRef: maskAccountRef(redemption.accountId),
      status: redemption.status,
      createdAt: redemption.createdAt,
      creditedAt: redemption.creditedAt,
      lastError: redemption.lastError,
      usage: await redemptionUsage(env.CONTROL_DB, giftcard, redemption, at),
    });
  }
  const events = await repo.listEventsByGiftcard(giftcardRef, { limit: 100 });
  return jsonResponse(200, {
    giftcard: projectGiftcard(giftcard, counts, at),
    redemptions: items,
    events: events.map((event) => ({
      eventType: event.eventType,
      actorType: event.actorType,
      actorRef: event.actorType === "account"
        ? maskAccountRef(event.actorRef) : event.actorRef,
      redemptionRef: event.redemptionRef,
      createdAt: event.createdAt,
    })),
  });
}

// Redemption export: fresh MFA + giftcard.read + write gate (the
// audit event is a guarded write) + audit event recorded.
export async function handleExportGiftcard(request, env, options, giftcardRef) {
  if (request.method !== "GET") return jsonError(405, "method_not_allowed", "method not allowed");
  if (!REF_PATTERN.test(giftcardRef ?? "")) return jsonError(404, "giftcard_not_found", "giftcard not found");
  const gated = await resolveGate(env);
  if (gated.response) return gated.response;
  const auth = await adminReadAuth(request, env, options, { fresh: true });
  if (auth.response) return auth.response;
  const repo = new GiftcardRepository(env.CONTROL_DB);
  const giftcard = await repo.findGiftcardByRef(giftcardRef);
  if (!giftcard) return jsonError(404, "giftcard_not_found", "giftcard not found");
  const at = new Date(nowMsOf(options)).toISOString();
  const { guardSql, guardArgs } = giftcardGuard(gated.gate);
  const { recorded } = await repo.recordEvent({
    giftcardRef,
    eventType: "exported",
    actorType: "admin",
    actorRef: auth.actor.accountRef,
    detail: {},
    at,
    guardSql,
    guardArgs,
  });
  if (!recorded) {
    return jsonError(503, "giftcard_export_failed", "export audit was not recorded");
  }
  const redemptions = await repo.listRedemptionsByGiftcard(giftcardRef, { limit: 1000 });
  const lines = ["redemption_ref,account_ref,status,created_at,credited_at"];
  for (const redemption of redemptions) {
    lines.push([
      redemption.redemptionRef,
      maskAccountRef(redemption.accountId),
      redemption.status,
      redemption.createdAt,
      redemption.creditedAt ?? "",
    ].join(","));
  }
  return new Response(lines.join("\r\n") + "\r\n", {
    status: 200,
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "cache-control": "no-store",
      "content-disposition": `attachment; filename="giftcard-${giftcardRef}-redemptions.csv"`,
    },
  });
}

function genericRedeemError() {
  return jsonError(400, "giftcard_code_invalid", "code is invalid or expired");
}

// POST /v1/me/giftcard/redeem { code, channel? }
// Same write gate as Admin writes; portal login + active account;
// per-account and per-IP rate limits; generic failure; replaying
// one's own code returns the original redemption (idempotent).
export async function handleRedeemGiftcard(request, env, options) {
  if (request.method !== "POST") return jsonError(405, "method_not_allowed", "method not allowed");
  const gated = await resolveGate(env);
  if (gated.response) return gated.response;
  const auth = options?.authenticator
    ? await options.authenticator(request, env)
    : await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth.response;
  const accountId = auth.account.id;
  const nowMs = nowMsOf(options);
  const limitedAccount = await rateLimitOr429(env.CONTROL_DB, gated.gate, {
    scope: "giftcard_redeem:account",
    subjectRef: accountId,
    limit: RATE_LIMITS.redeemPerAccountPerMinute,
    nowMs,
  });
  if (limitedAccount) return limitedAccount;
  const ip = request.headers.get("cf-connecting-ip") ?? "";
  if (typeof ip === "string" && ip.length > 0 && ip.length <= 45 && !/\s/.test(ip)) {
    const limitedIp = await rateLimitOr429(env.CONTROL_DB, gated.gate, {
      scope: "giftcard_redeem:ip",
      subjectRef: (await sha256Hex(ip)).slice(0, 32),
      limit: RATE_LIMITS.redeemPerIpPerMinute,
      nowMs,
    });
    if (limitedIp) return limitedIp;
  }
  const parsed = await readJsonBody(request);
  if (!parsed || !exactKeys(parsed, ["code", "channel"], ["code"])
      || typeof parsed.code !== "string") {
    return genericRedeemError();
  }
  const code = parsed.code.trim();
  const channel = parsed.channel ?? "web";
  if (!CODE_PATTERN.test(code) || !CHANNELS.has(channel)) {
    return genericRedeemError();
  }
  const at = new Date(nowMs).toISOString();
  const repo = new GiftcardRepository(env.CONTROL_DB);
  const codeDigest = await sha256Hex(code);
  const { guardSql, guardArgs } = giftcardGuard(gated.gate);

  // Idempotent replay of one's own code: return the original
  // redemption and drive fulfillment if it is still due.
  const existingCode = await repo.findCodeByDigest(codeDigest);
  if (existingCode?.redemptionRef && existingCode.claimedByAccountId === accountId) {
    return redeemResult(env, gated.gate, existingCode.redemptionRef, nowMs, true);
  }

  let intent;
  try {
    intent = await repo.createClaimIntent({
      codeDigest,
      accountId,
      claimChannel: channel,
      at,
      expiresAt: new Date(nowMs + GIFTCARD_LIMITS.coinsExpiryDays * DAY_MS).toISOString(),
      guardSql,
      guardArgs,
    });
  } catch {
    // One-per-account partial unique index (second code in the same
    // batch) or a concurrent claim: same generic surface.
    return genericRedeemError();
  }
  if (!intent.created) return genericRedeemError();
  return redeemResult(env, gated.gate, intent.redemptionRef, nowMs, false);
}

async function redeemResult(env, gate, redemptionRef, nowMs, replayed) {
  const repo = new GiftcardRepository(env.CONTROL_DB);
  let redemption = await repo.findRedemptionByRef(redemptionRef);
  if (redemption && ["pending", "failed"].includes(redemption.status)) {
    await claimAndProcessGiftcardRedemption({
      db: env.CONTROL_DB, gate, redemptionRef, nowMs, env,
    }).catch(() => null);
    redemption = await repo.findRedemptionByRef(redemptionRef);
  }
  if (!redemption) return genericRedeemError();
  const giftcard = await repo.findGiftcardByRef(redemption.giftcardRef);
  const snapshot = giftcard ? giftcardThemeSnapshotOf(giftcard) : null;
  const body = {
    redemption: {
      redemptionRef: redemption.redemptionRef,
      status: redemption.status,
      kind: giftcard?.kind ?? null,
      title: giftcard?.title ?? null,
      creditedAt: redemption.creditedAt,
      replayed,
      // Theme snapshot (Web PR #84 contract): nested under
      // `snapshot` and flat themeId/themeVersion/packagingId.
      snapshot,
      themeId: snapshot?.themeId ?? null,
      themeVersion: snapshot?.themeVersion ?? null,
      packagingId: snapshot?.packagingId ?? null,
    },
  };
  if (redemption.status === "credited" && giftcard) {
    body.redemption.usage = await redemptionUsage(env.CONTROL_DB, giftcard, redemption, new Date(nowMs).toISOString());
    if (giftcard.kind === "coins") {
      body.redemption.amountUnits = giftcard.spec.amountUnits;
    }
  }
  const status = redemption.status === "credited" ? 200 : 202;
  return jsonResponse(status, body, replayed ? { "idempotency-replayed": "true" } : {});
}

// POST /v1/giftcard/preview { code }
// Unauthenticated face-value preview for the claim page; see the
// evaluation note at the top of this file. The client IP arrives
// as x-flylink-client-ip, set by the BFF from its trusted-proxy
// resolution and forwarded by the relay only on this route kind
// (ingress-key checked); cf-connecting-ip is the direct-Worker
// fallback. The raw IP is hashed before it reaches D1. When no
// IP is available the limiter keys on a shared bucket rather
// than skipping, so the endpoint never runs unlimited.
export async function handlePreviewGiftcard(request, env, options) {
  if (request.method !== "POST") return jsonError(405, "method_not_allowed", "method not allowed");
  const gated = await resolveGate(env);
  if (gated.response) return gated.response;
  const nowMs = nowMsOf(options);
  const forwardedIp = request.headers.get("x-flylink-client-ip") ?? "";
  const directIp = request.headers.get("cf-connecting-ip") ?? "";
  const ip = [forwardedIp, directIp].find(
    (value) => typeof value === "string" && value.length > 0
      && value.length <= 45 && !/\s/.test(value)) ?? "";
  const limited = await rateLimitOr429(env.CONTROL_DB, gated.gate, {
    scope: "giftcard_preview:ip",
    subjectRef: ip ? (await sha256Hex(ip)).slice(0, 32) : "no-ip",
    limit: RATE_LIMITS.previewPerIpPerMinute,
    nowMs,
  });
  if (limited) return limited;
  const parsed = await readJsonBody(request);
  if (!parsed || !exactKeys(parsed, ["code"], ["code"])
      || typeof parsed.code !== "string") {
    return genericRedeemError();
  }
  const code = parsed.code.trim();
  if (!CODE_PATTERN.test(code)) return genericRedeemError();
  const at = new Date(nowMs).toISOString();
  const preview = await new GiftcardRepository(env.CONTROL_DB)
    .findPreviewByDigest(await sha256Hex(code), at);
  if (!preview) return genericRedeemError();
  const face = preview.kind === "coins"
    ? {
      amountUnits: preview.spec.amountUnits,
      expiryDays: preview.spec.expiryDays,
    }
    : {
      plan: preview.spec.plan,
      monthlyTrafficGb: preview.spec.monthlyTrafficGb,
      durationDays: preview.spec.durationDays,
    };
  return jsonResponse(200, {
    preview: {
      kind: preview.kind,
      audience: preview.audience,
      title: preview.title,
      claimEndAt: preview.claimEndAt,
      ...face,
      // Theme snapshot (Web PR #84 contract): nested under
      // `snapshot` and flat themeId/themeVersion/packagingId. The
      // face stays presentation-only; no refs/totals are added.
      snapshot: preview.snapshot,
      themeId: preview.snapshot.themeId,
      themeVersion: preview.snapshot.themeVersion,
      packagingId: preview.snapshot.packagingId,
    },
  });
}

// ---- Mall purchase (2026-12-14) ----
// POST /v1/me/giftcard/purchase { offerRef, themeId? }
// Debits ONLY paid_coins (anti-loop: bonus/reward/gift-sourced lots
// can never fund a gift-card purchase), issues one active
// single-code subscription batch at the catalog price, records the
// buyer (claim CAS refuses buyer==claimant), all in ONE D1 batch:
// purchase row (guarded insert aborts the batch on any stale fact),
// wallet operation receipt, lot debits, ledger entries, wallet
// version bump, batch, code, audit events. Idempotency-Key is
// required; a replay rotates the still-unclaimed code and returns
// the fresh link instead of charging twice.
const PURCHASE_OFFER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

async function portalAuth(request, env, options) {
  const gated = await resolveGate(env);
  if (gated.response) return gated;
  const auth = options?.authenticator
    ? await options.authenticator(request, env)
    : await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth;
  return { gate: gated.gate, accountId: auth.account.id };
}

function purchaseProjection(row, code, replayed) {
  return {
    purchaseRef: row.purchase_ref,
    offerRef: row.offer_ref,
    title: row.title,
    priceCoins: row.price_units,
    themeId: row.theme_id,
    status: row.code_status,
    claimEndAt: row.claim_end_at,
    createdAt: row.created_at,
    ...(code ? { code } : {}),
    replayed,
  };
}

export async function handlePurchaseGiftcard(request, env, options) {
  if (request.method !== "POST") return jsonError(405, "method_not_allowed", "method not allowed");
  const auth = await portalAuth(request, env, options);
  if (auth.response) return auth.response;
  const { accountId } = auth;
  const nowMs = nowMsOf(options);
  const limited = await rateLimitOr429(env.CONTROL_DB, auth.gate, {
    scope: "giftcard_purchase:account", subjectRef: accountId,
    limit: RATE_LIMITS.purchasePerAccountPerMinute, nowMs,
  });
  if (limited) return limited;
  const idempotencyKey = request.headers.get("idempotency-key");
  if (!idempotencyKey || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(idempotencyKey)) {
    return jsonError(400, "invalid_idempotency_key",
      "Idempotency-Key must be 8..128 chars of [A-Za-z0-9._:-]");
  }
  const parsed = await readJsonBody(request);
  if (!parsed || !exactKeys(parsed, ["offerRef", "themeId"], ["offerRef"])
      || typeof parsed.offerRef !== "string"
      || !PURCHASE_OFFER_PATTERN.test(parsed.offerRef)) {
    return jsonError(400, "invalid_body", "purchase body is invalid");
  }
  const theme = resolveGiftcardThemeSelection({ themeId: parsed.themeId });
  if (theme.error) {
    return jsonError(400, "giftcard_theme_invalid",
      "themeId must name an enabled catalog theme");
  }
  const db = env.CONTROL_DB;
  const repo = new GiftcardRepository(db);
  const { guardSql, guardArgs } = giftcardGuard(auth.gate);
  const at = new Date(nowMs).toISOString();
  const idempotencyKeyDigest = await sha256Hex(idempotencyKey);
  const requestDigest = await sha256Hex(JSON.stringify({
    offerRef: parsed.offerRef, themeId: theme.snapshot.themeId,
  }));

  // Replay: same buyer+key returns the original purchase with a
  // rotated code (old link dies), never a second debit.
  const existing = await repo.findPurchaseByIdempotency(accountId, idempotencyKeyDigest)
    .catch(() => null);
  if (existing) {
    if (existing.request_digest !== requestDigest) {
      return jsonError(409, "giftcard_idempotency_conflict",
        "Idempotency-Key was already used with a different purchase request");
    }
    if (existing.code_status !== "unclaimed") {
      return jsonResponse(200, { purchase: purchaseProjection(existing, null, true) },
        { "idempotency-replayed": "true" });
    }
    const code = randomBase64Url(24);
    const rotated = await repo.rotatePurchasedCode({
      purchaseRef: existing.purchase_ref, buyerAccountId: accountId,
      codeDigest: await sha256Hex(code), codePrefix: code.slice(0, 6),
      at, guardSql, guardArgs,
    });
    if (!rotated.rotated) {
      return jsonError(409, "giftcard_purchase_conflict",
        "card is no longer reissuable");
    }
    return jsonResponse(200, { purchase: purchaseProjection(existing, code, true) },
      { "idempotency-replayed": "true" });
  }

  const offer = await db.prepare(
    `SELECT offer_ref, offer_version_ref, category, delivery_kind,
            base_coin_units, duration_days, monthly_traffic_gb, title_zh
       FROM platform_coin_commerce_offer_versions
      WHERE offer_ref=? AND status='published'`,
  ).bind(parsed.offerRef).first().catch(() => null);
  const plan = offer ? GIFTCARD_SUBSCRIPTION_PLANS[offer.offer_version_ref] : null;
  if (!offer || offer.category !== "plan"
      || offer.delivery_kind !== "subscription_plan" || !plan
      || plan.monthlyTrafficGb !== offer.monthly_traffic_gb
      || plan.durationDays !== offer.duration_days
      || !Number.isSafeInteger(offer.base_coin_units)
      || offer.base_coin_units < 1) {
    return jsonError(400, "offer_unavailable",
      "offer is not a giftable published plan");
  }
  const priceUnits = offer.base_coin_units;
  assertGiftcardPurchaseCoinTypes(GIFTCARD_PURCHASE_ACCEPTED_COIN_TYPES);

  const node = await db.prepare(
    `SELECT node_ref FROM platform_edge_registered_nodes
      WHERE status='active'
        AND json_extract(metadata_json,'$.autoIssuance')=1
      ORDER BY node_ref LIMIT 1`,
  ).first().catch(() => null);
  if (!node) {
    return jsonError(503, "giftcard_node_unavailable",
      "no auto-issuance node is registered");
  }

  const wallet = await db.prepare(
    "SELECT wallet_ref,status,version FROM platform_coin_wallets WHERE account_id=?",
  ).bind(accountId).first().catch(() => null);
  if (!wallet || wallet.status !== "active") {
    return jsonError(402, "insufficient_paid_coins",
      "paid coin balance is insufficient");
  }
  const { results: lots } = await db.prepare(
    `SELECT lot_ref, available_units, source_type FROM platform_coin_lots
      WHERE wallet_ref=? AND coin_type='paid_coins' AND available_units>0
        AND source_type NOT IN ('giftcard_coins_grant')
      ORDER BY created_at, lot_ref`,
  ).bind(wallet.wallet_ref).all();
  const allocations = [];
  let remaining = priceUnits;
  for (const lot of lots) {
    if (remaining === 0) break;
    const take = Math.min(lot.available_units, remaining);
    allocations.push({
      lotRef: lot.lot_ref, amountUnits: take,
      coinType: "paid_coins", sourceType: lot.source_type,
    });
    remaining -= take;
  }
  if (remaining > 0) {
    return jsonError(402, "insufficient_paid_coins",
      "paid coin balance is insufficient; gift and reward coins cannot buy gift cards");
  }
  assertNoGiftSourcedAllocations(allocations);

  const claimEndAt = new Date(nowMs + 90 * DAY_MS).toISOString();
  const title = `${offer.title_zh}礼品卡`;
  const spec = {
    plan: offer.offer_version_ref,
    monthlyTrafficGb: plan.monthlyTrafficGb,
    durationDays: plan.durationDays,
    activation: "queued",
  };
  const snapshot = theme.snapshot;
  const purchaseRef = "gfp_" + (await sha256Hex(
    `giftcard-purchase\0${accountId}\0${idempotencyKey}`)).slice(0, 32);
  const giftcardRef = "gft_" + crypto.randomUUID().replaceAll("-", "");
  const codeRef = "gfc_" + crypto.randomUUID().replaceAll("-", "");
  const operationRef = "coinop_" + crypto.randomUUID().replaceAll("-", "");
  const code = randomBase64Url(24);
  const codeDigest = await sha256Hex(code);
  const prevVersion = wallet.version;
  const nextVersion = prevVersion + 1;
  const p = (sql, ...args) => db.prepare(sql).bind(...args);
  const lotGuards = allocations.map(() =>
    `EXISTS(SELECT 1 FROM platform_coin_lots WHERE lot_ref=?
       AND wallet_ref=? AND coin_type='paid_coins' AND available_units>=?
       AND source_type NOT IN ('giftcard_coins_grant'))`).join(" AND ");
  const lotGuardArgs = allocations.flatMap((a) => [a.lotRef, wallet.wallet_ref, a.amountUnits]);
  try {
    await db.batch([
      // Guarded purchase insert FIRST (FKs deferrable, targets land
      // later in this batch): any stale fact nulls buyer_account_id
      // (NOT NULL since 0030, unlike the TEXT PRIMARY KEY which SQLite
      // allows to be NULL) and aborts the whole batch with zero
      // writes. Migration 0031 also pins purchase_ref NOT NULL.
      p(`INSERT INTO platform_giftcard_purchases(purchase_ref,buyer_account_id,
            giftcard_ref,code_ref,offer_ref,offer_version_ref,price_units,
            coin_type,wallet_ref,operation_ref,idempotency_key_digest,
            request_digest,status,created_at)
          SELECT ?, CASE WHEN (${guardSql})
            AND EXISTS(SELECT 1 FROM platform_accounts
              WHERE id=? AND status='active')
            AND EXISTS(SELECT 1 FROM platform_coin_wallets
              WHERE wallet_ref=? AND account_id=? AND status='active' AND version=?)
            AND EXISTS(SELECT 1 FROM platform_coin_commerce_offer_versions
              WHERE offer_ref=? AND offer_version_ref=? AND status='published'
                AND base_coin_units=?)
            AND EXISTS(SELECT 1 FROM platform_edge_registered_nodes
              WHERE node_ref=? AND status='active'
                AND json_extract(metadata_json,'$.autoIssuance')=1)
            AND ${lotGuards}
            THEN ? ELSE NULL END,?,?,?,?,?,'paid_coins',?,?,?,?, 'completed',?`,
        purchaseRef, ...guardArgs, accountId, wallet.wallet_ref, accountId,
        prevVersion, offer.offer_ref, offer.offer_version_ref, priceUnits,
        node.node_ref, ...lotGuardArgs, accountId, giftcardRef, codeRef,
        offer.offer_ref,
        offer.offer_version_ref, priceUnits, wallet.wallet_ref, operationRef,
        idempotencyKeyDigest, requestDigest, at),
      p(`INSERT INTO platform_coin_operation_receipts(operation_ref,wallet_ref,
            actor_scope,operation_type,idempotency_key_digest,request_digest,
            status,previous_wallet_version,resulting_wallet_version,
            resulting_wallet_status,result_ref,safe_result_code,
            created_at,completed_at)
          VALUES(?,?,'portal:' || ?,'giftcard_purchase',?,?,'succeeded',?,?,
            'active',?,'giftcard_purchase_completed',?,?)`,
        operationRef, wallet.wallet_ref, accountId, idempotencyKeyDigest,
        requestDigest, prevVersion, nextVersion, purchaseRef, at, at),
      ...allocations.map((a) => p(
        `UPDATE platform_coin_lots
            SET available_units=available_units-?,
                consumed_units=consumed_units+?, updated_at=?
          WHERE lot_ref=? AND available_units>=?`,
        a.amountUnits, a.amountUnits, at, a.lotRef, a.amountUnits)),
      ...allocations.map((a) => p(
        `INSERT INTO platform_coin_ledger_entries(entry_ref,operation_ref,
            wallet_ref,lot_ref,operation,amount_units,hold_ref,order_ref,
            source_type,source_ref,actor_type,actor_ref,
            previous_wallet_version,resulting_wallet_version,
            resulting_wallet_status,occurred_at)
          VALUES(?,?,?,?, 'giftcard_purchase_debit',?,NULL,?,
            'giftcard_purchase',?,'account',?,?,?,'active',?)`,
        "coinentry_" + crypto.randomUUID().replaceAll("-", ""),
        operationRef, wallet.wallet_ref, a.lotRef, a.amountUnits,
        purchaseRef, purchaseRef, accountId, prevVersion, nextVersion, at)),
      p(`UPDATE platform_coin_wallets SET version=?, updated_at=?
          WHERE wallet_ref=? AND version=?`,
        nextVersion, at, wallet.wallet_ref, prevVersion),
      p(`INSERT INTO platform_giftcards(giftcard_ref,kind,audience,title,note,
            node_id,spec_json,total_codes,max_claims_per_account,
            claim_start_at,claim_end_at,status,created_by_ref,created_at,
            published_by_ref,published_at,updated_at,
            theme_id,theme_version,packaging_id,packaging_version,
            animation_id,animation_version,effects_id,effects_version,
            sound_id,sound_version,theme_snapshot_json,theme_locked_at)
          VALUES(?,'subscription','all',?,'',?,?,1,1,?,?,'active',?,?,?,?,?,
            ?,?,?,?,?,?,?,?,?,?,?,?)`,
        giftcardRef, title, node.node_ref, JSON.stringify(spec), at, claimEndAt,
        accountId, at, accountId, at, at,
        snapshot.themeId, snapshot.themeVersion,
        snapshot.packagingId, snapshot.packagingVersion,
        snapshot.animationId, snapshot.animationVersion,
        snapshot.effectsId, snapshot.effectsVersion,
        snapshot.soundId, snapshot.soundVersion,
        JSON.stringify(snapshot), at),
      p(`INSERT INTO platform_giftcard_codes(code_ref,giftcard_ref,code_digest,
            code_prefix,status,created_at)
          VALUES(?,?,?,?,'unclaimed',?)`,
        codeRef, giftcardRef, codeDigest, code.slice(0, 6), at),
      p(`INSERT INTO platform_giftcard_events(event_ref,giftcard_ref,
            redemption_ref,event_type,actor_type,actor_ref,detail_json,created_at)
          VALUES(?,?,NULL,'created','account',?,?,?)`,
        "gfev_" + crypto.randomUUID().replaceAll("-", ""), giftcardRef, accountId,
        JSON.stringify({ purchaseRef, offerRef: offer.offer_ref, priceUnits }), at),
      p(`INSERT INTO platform_giftcard_events(event_ref,giftcard_ref,
            redemption_ref,event_type,actor_type,actor_ref,detail_json,created_at)
          VALUES(?,?,NULL,'published','account',?,'{}',?)`,
        "gfev_" + crypto.randomUUID().replaceAll("-", ""), giftcardRef, accountId, at),
    ]);
  } catch {
    // Concurrent replay of the same key: return the winner rotated.
    const winner = await repo.findPurchaseByIdempotency(accountId, idempotencyKeyDigest)
      .catch(() => null);
    if (winner && winner.request_digest === requestDigest
        && winner.code_status === "unclaimed") {
      const fresh = randomBase64Url(24);
      const rotated = await repo.rotatePurchasedCode({
        purchaseRef: winner.purchase_ref, buyerAccountId: accountId,
        codeDigest: await sha256Hex(fresh), codePrefix: fresh.slice(0, 6),
        at, guardSql, guardArgs,
      }).catch(() => ({ rotated: false }));
      if (rotated.rotated) {
        return jsonResponse(200, { purchase: purchaseProjection(winner, fresh, true) },
          { "idempotency-replayed": "true" });
      }
    }
    return jsonError(409, "giftcard_purchase_conflict",
      "purchase could not be completed; retry with the same Idempotency-Key");
  }
  return jsonResponse(201, {
    purchase: {
      purchaseRef, offerRef: offer.offer_ref, title, priceCoins: priceUnits,
      themeId: snapshot.themeId, status: "unclaimed", claimEndAt,
      createdAt: at, code, replayed: false,
    },
  });
}

// GET /v1/me/giftcard/my-gifts -- buyer's purchased cards + stats.
export async function handleMyGifts(request, env, options) {
  if (request.method !== "GET") return jsonError(405, "method_not_allowed", "method not allowed");
  const auth = await portalAuth(request, env, options);
  if (auth.response) return auth.response;
  const rows = await new GiftcardRepository(env.CONTROL_DB)
    .listPurchasesByBuyer(auth.accountId, { limit: 50 }).catch(() => null);
  if (!rows) return jsonError(503, "source_unavailable", "my gifts are unavailable");
  const nowIso = new Date(nowMsOf(options)).toISOString();
  const items = rows.map((row) => ({
    purchaseRef: row.purchase_ref,
    offerRef: row.offer_ref,
    title: row.title,
    priceCoins: row.price_units,
    themeId: row.theme_id,
    status: row.code_status === "unclaimed" && nowIso >= row.claim_end_at
      ? "expired" : row.code_status,
    claimEndAt: row.claim_end_at,
    createdAt: row.created_at,
    claimedAt: row.claimed_at,
  }));
  return jsonResponse(200, {
    items,
    stats: {
      sent: items.length,
      pending: items.filter((i) => i.status === "unclaimed").length,
      claimed: items.filter((i) => i.status === "claimed").length,
    },
  });
}

// POST /v1/me/giftcard/my-gifts/:purchaseRef/reissue
export async function handleReissueGiftcard(request, env, options, purchaseRef) {
  if (request.method !== "POST") return jsonError(405, "method_not_allowed", "method not allowed");
  if (!/^gfp_[a-f0-9]{32}$/.test(purchaseRef ?? "")) {
    return jsonError(404, "giftcard_not_found", "purchase not found");
  }
  const auth = await portalAuth(request, env, options);
  if (auth.response) return auth.response;
  const nowMs = nowMsOf(options);
  const limited = await rateLimitOr429(env.CONTROL_DB, auth.gate, {
    scope: "giftcard_purchase:account", subjectRef: auth.accountId,
    limit: RATE_LIMITS.purchasePerAccountPerMinute, nowMs,
  });
  if (limited) return limited;
  const at = new Date(nowMs).toISOString();
  const { guardSql, guardArgs } = giftcardGuard(auth.gate);
  const code = randomBase64Url(24);
  const rotated = await new GiftcardRepository(env.CONTROL_DB).rotatePurchasedCode({
    purchaseRef, buyerAccountId: auth.accountId,
    codeDigest: await sha256Hex(code), codePrefix: code.slice(0, 6),
    at, guardSql, guardArgs,
  }).catch(() => ({ rotated: false }));
  if (!rotated.rotated) {
    return jsonError(409, "giftcard_purchase_conflict",
      "card is claimed, expired, or not yours");
  }
  const row = await env.CONTROL_DB.prepare(
    `SELECT p.purchase_ref,p.offer_ref,p.price_units,p.created_at,
            g.title,g.claim_end_at,g.theme_id,c.status AS code_status
       FROM platform_giftcard_purchases p
       JOIN platform_giftcards g ON g.giftcard_ref=p.giftcard_ref
       JOIN platform_giftcard_codes c ON c.code_ref=p.code_ref
      WHERE p.purchase_ref=? AND p.buyer_account_id=?`,
  ).bind(purchaseRef, auth.accountId).first();
  return jsonResponse(200, { purchase: purchaseProjection(row, code, false) });
}

const GIFT_EMAIL_MESSAGE_PATTERN = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]{0,200}$/;

// POST /v1/me/giftcard/gift-email { code, email, message? }
// Login + write gate (same as redeem); per-account and per-code
// rate limits; the code must be live and unclaimed (preview lookup,
// generic failure otherwise, so claimed/unknown/expired are
// indistinguishable); the recipient address is used only as the
// mail `to` and is never stored. Unconfigured provider fails
// closed BEFORE the code lookup, so the 503 leaks nothing about
// the code. Provider failure is a generic 502 with no detail.
export async function handleGiftEmailGiftcard(request, env, options) {
  if (request.method !== "POST") return jsonError(405, "method_not_allowed", "method not allowed");
  const gated = await resolveGate(env);
  if (gated.response) return gated.response;
  const auth = options?.authenticator
    ? await options.authenticator(request, env)
    : await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth.response;
  const accountId = auth.account.id;
  const nowMs = nowMsOf(options);
  const limitedAccount = await rateLimitOr429(env.CONTROL_DB, gated.gate, {
    scope: "giftcard_gift_email:account",
    subjectRef: accountId,
    limit: RATE_LIMITS.giftEmailPerAccountPerMinute,
    nowMs,
  });
  if (limitedAccount) return limitedAccount;
  const parsed = await readJsonBody(request);
  if (!parsed || !exactKeys(parsed, ["code", "email", "message"], ["code", "email"])
      || typeof parsed.code !== "string" || typeof parsed.email !== "string") {
    return jsonError(400, "invalid_body", "gift-email body is invalid");
  }
  const code = parsed.code.trim();
  const email = parsed.email.trim();
  const message = parsed.message ?? "";
  if (!CODE_PATTERN.test(code)) return genericRedeemError();
  if (!isValidGiftEmailAddress(email)) {
    return jsonError(400, "invalid_email", "email address is invalid");
  }
  if (typeof message !== "string" || !GIFT_EMAIL_MESSAGE_PATTERN.test(message)) {
    return jsonError(400, "invalid_body", "message must be at most 200 characters");
  }
  const provider = resolveGiftcardEmailProvider(env, options?.emailFetchImpl);
  if (!provider) {
    return jsonError(503, "email_not_configured",
      "gift email is not configured in this environment");
  }
  const at = new Date(nowMs).toISOString();
  const codeDigest = await sha256Hex(code);
  const preview = await new GiftcardRepository(env.CONTROL_DB)
    .findPreviewByDigest(codeDigest, at);
  if (!preview) return genericRedeemError();
  const limitedCode = await rateLimitOr429(env.CONTROL_DB, gated.gate, {
    scope: "giftcard_gift_email:code",
    subjectRef: codeDigest.slice(0, 32),
    limit: RATE_LIMITS.giftEmailPerCodePerMinute,
    nowMs,
  });
  if (limitedCode) return limitedCode;
  const mail = buildGiftcardGiftEmail({ env, code, preview, message });
  // Idempotency: the BFF requires and forwards an Idempotency-Key;
  // pass a well-formed one to the provider so a retry after a lost
  // response dedupes instead of delivering twice. Malformed/absent
  // keys simply send without provider dedupe (rate limits still
  // bound repeats); no send record is stored either way.
  const idempotencyKey = request.headers.get("idempotency-key");
  try {
    await provider.send({
      to: email, subject: mail.subject, text: mail.text, html: mail.html,
      idempotencyKey: typeof idempotencyKey === "string"
        && /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(idempotencyKey)
        ? idempotencyKey : undefined,
    });
  } catch {
    return jsonError(502, "email_send_failed", "gift email could not be sent");
  }
  return jsonResponse(200, { sent: true });
}

export function isGiftcardPath(pathname) {
  return pathname === "/v1/giftcard/preview"
    || pathname === "/v1/me/giftcard/redeem"
    || pathname === "/v1/me/giftcard/gift-email"
    || pathname === "/v1/me/giftcard/purchase"
    || pathname === "/v1/me/giftcard/my-gifts"
    || /^\/v1\/me\/giftcard\/my-gifts\/[^/]+\/reissue$/.test(pathname)
    || pathname === "/v1/admin/giftcards"
    || pathname.startsWith("/v1/admin/giftcards/");
}

export async function handleGiftcardRequest(request, env, options) {
  const { pathname } = new URL(request.url);
  if (pathname === "/v1/giftcard/preview") {
    return handlePreviewGiftcard(request, env, options);
  }
  if (pathname === "/v1/me/giftcard/redeem") {
    return handleRedeemGiftcard(request, env, options);
  }
  if (pathname === "/v1/me/giftcard/gift-email") {
    return handleGiftEmailGiftcard(request, env, options);
  }
  if (pathname === "/v1/me/giftcard/purchase") {
    return handlePurchaseGiftcard(request, env, options);
  }
  if (pathname === "/v1/me/giftcard/my-gifts") {
    return handleMyGifts(request, env, options);
  }
  const reissue = /^\/v1\/me\/giftcard\/my-gifts\/([^/]+)\/reissue$/.exec(pathname);
  if (reissue) return handleReissueGiftcard(request, env, options, reissue[1]);
  if (pathname === "/v1/admin/giftcards") {
    if (request.method === "POST") return handleCreateGiftcard(request, env, options);
    if (request.method === "GET") return handleListGiftcards(request, env, options);
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  if (pathname === "/v1/admin/giftcards/nodes") {
    return handleListGiftcardNodes(request, env, options);
  }
  const match = /^\/v1\/admin\/giftcards\/([^/]+)(?:\/(publish|revoke|export\.csv))?$/.exec(pathname);
  if (!match) return jsonError(404, "not_found", "route not found");
  const giftcardRef = match[1];
  if (match[2] === "publish") return handlePublishGiftcard(request, env, options, giftcardRef);
  if (match[2] === "revoke") return handleRevokeGiftcard(request, env, options, giftcardRef);
  if (match[2] === "export.csv") return handleExportGiftcard(request, env, options, giftcardRef);
  return handleGetGiftcard(request, env, options, giftcardRef);
}
