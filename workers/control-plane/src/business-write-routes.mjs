// Worker business write path (isolated slice): Cognito-authenticated
// checkout confirmation served directly by the Worker against D1.
//
// Architecture (Yi, 2026-12-08): AWS Cognito serves the Worker control
// plane directly — no BWH identity integration, no BWH session bridge.
// The caller presents a Cognito access token; the Worker verifies it,
// resolves the D1 identity binding to the internal account, and only
// then runs the money-domain write for that account.
//
// Scope honesty: this is the first money-domain write segment —
// quote confirmation creating the order, wallet hold, lot allocations,
// ledger entries and both operation receipts in one epoch-fenced D1
// batch (commerce/checkout-confirm-isolated.mjs). Capture/fulfillment,
// recharge crediting and referral accrual are NOT mounted here and
// business writes have NOT taken over: production writes remain on BWH
// until their own batch switches.
//
// Isolation gate: the route only runs when the deployment explicitly
// sets BUSINESS_WRITE_ISOLATION_MODE=synthetic_only AND the bound D1
// carries the checkout_candidate_marker synthetic_only row (enforced
// inside confirmCheckoutIsolated). Without both, it fails closed 503,
// so mounting the route cannot accept production traffic by accident.
//
// Epoch: the caller supplies x-writer-epoch, mirroring the existing
// bounded-write route. How a browser user write obtains the epoch
// (internal injection model) is undecided; that decision gates any
// production enablement of this route.

import { authenticatePortalAccount } from "./business-read-routes.mjs";
import { parseWriterEpoch, WriterAuthorityError } from "./writer-authority.mjs";

// The commerce confirm module (and the shared server domain modules it
// imports) uses node:crypto, which the Worker runtime cannot evaluate
// without nodejs_compat. It is therefore loaded lazily, only after the
// isolation gate passes, so mounting this route can never break the
// production Worker's other routes at startup.

const MAX_BODY_BYTES = 4096;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/;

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

// Domain rejection -> HTTP status. Unknown codes fail closed 503:
// an unclassified money-write failure is never reported as success
// or as a client error the caller might blindly retry past.
const DOMAIN_STATUS = new Map([
  ["invalid_idempotency_key", 400],
  ["checkout_actor_denied", 403],
  ["checkout_identity_required", 403],
  ["checkout_identity_changed", 403],
  ["purchase_eligibility_denied", 403],
  ["quote_stale", 409],
  ["quote_expired", 409],
  ["insufficient_coins", 409],
  ["offer_unavailable", 409],
  ["idempotency_key_reused", 409],
  ["checkout_not_confirmed", 409],
  ["checkout_reconciliation_required", 409],
  ["checkout_isolation_required", 503],
  ["receipt_codec_invalid", 503],
]);

function domainError(error) {
  if (error instanceof WriterAuthorityError) {
    const status = error.code === "writer_epoch_required" ? 400
      : error.code === "writer_epoch_stale" ? 409 : 503;
    return jsonError(status, error.code, "write authority does not permit this request");
  }
  const code = typeof error?.code === "string" ? error.code : null;
  if (code && DOMAIN_STATUS.has(code)) {
    return jsonError(DOMAIN_STATUS.get(code), code, "checkout confirmation was not accepted");
  }
  return jsonError(503, "business_write_unavailable", "business write source is unavailable");
}

// POST /v1/me/checkout/confirm { quoteRef }
// Headers: Authorization: Bearer <Cognito access token>,
// Idempotency-Key, x-writer-epoch. The account always comes from the
// verified token's D1 binding, never from the request body.
export async function handleConfirmCheckout(request, env, options) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  if (!env || env.BUSINESS_WRITE_ISOLATION_MODE !== "synthetic_only") {
    return jsonError(503, "business_write_not_enabled", "business write path is not enabled");
  }
  const idempotencyKey = request.headers.get("idempotency-key");
  if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return jsonError(400, "invalid_idempotency_key", "Idempotency-Key header is required (16-128 characters)");
  }
  let epoch;
  try {
    epoch = parseWriterEpoch(request.headers.get("x-writer-epoch"));
  } catch (error) {
    return domainError(error);
  }
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return jsonError(400, "invalid_body", "request body is too large");
  }
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return jsonError(400, "invalid_body", "request body must be a JSON object");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
      || Object.keys(parsed).length !== 1 || typeof parsed.quoteRef !== "string"
      || parsed.quoteRef.length < 1 || parsed.quoteRef.length > 128) {
    return jsonError(400, "invalid_body", "request body must contain exactly: quoteRef");
  }

  const auth = await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth.response;

  try {
    const { confirmCheckoutIsolated } = await import("./commerce/checkout-confirm-isolated.mjs");
    const result = await confirmCheckoutIsolated({
      db: env.CONTROL_DB,
      epoch,
      accountId: auth.account.id,
      quoteRef: parsed.quoteRef,
      idempotencyKey,
      actor: { type: "portal_user", accountId: auth.account.id },
      identity: {
        bindingId: auth.bindingId,
        issuerRef: "cognito-portal",
        subjectRef: auth.actor.subject,
        expiresAtMs: auth.actor.expiresAt * 1000,
      },
    });
    return jsonResponse(
      result.replayed ? 200 : 201,
      { order: { ref: result.orderRef, paymentStatus: "held" } },
      result.replayed ? { "idempotency-replayed": "true" } : {},
    );
  } catch (error) {
    return domainError(error);
  }
}
