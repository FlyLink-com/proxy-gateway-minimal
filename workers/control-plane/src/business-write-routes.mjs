// Worker business write path (isolated slice): Cognito-authenticated
// checkout confirmation served directly by the Worker against D1.
//
// Architecture (Yi, 2026-12-08): AWS Cognito serves the Worker control
// plane directly — no BWH identity integration, no BWH session bridge.
// The caller presents a Cognito access token; the Worker verifies it,
// resolves the D1 identity binding to the internal account, and only
// then runs the money-domain write for that account.
//
// Scope honesty: isolated money-domain write segments — generic
// data_pack quote issuance, quote confirmation (order, wallet hold,
// lot allocations, ledger entries, both operation receipts in one
// epoch-fenced D1 batch) and user cancel inside the cancel window
// (commerce/checkout-generic-isolated.mjs +
// checkout-confirm-isolated.mjs), plus the scheduler tick
// (commerce/checkout-entitlement-scheduler-isolated.mjs: expired-hold
// recovery, due claim/capture, entitlement generation, desired-state
// notification via an injected notifier, delivered receipt), plus
// recharge crediting via synthetic callback, first-recharge
// referral accrual/settle/reversal and capture-after refund
// (commerce/recharge-referral-refund-isolated.mjs), plus isolated
// subscription distribution (issuance/link/desired-state/
// notification/lease/receipt) and cumulative usage metering
// (sample/rollup/cursor) in
// commerce/subscription-metering-isolated.mjs. Real node delivery,
// subscription rendering and real payment traffic are NOT in the
// Worker and business writes have NOT taken over: production
// writes remain on BWH until their own batch switches.
//
// Gate (business-write-gate.mjs): synthetic_only requires the D1
// checkout_candidate_marker synthetic_only row; money routes also
// accept the production gate (explicit production switch + XSD
// provider pin + D1 authority/epoch verification, no synthetic
// marker). Mis-opened/half-open/authority-mismatch fails closed
// 503 with zero writes. Subscription distribution accepts the
// production gate behind SUBSCRIPTION_WRITE_PRODUCTION_ENABLED and
// cumulative metering behind METERING_WRITE_PRODUCTION_ENABLED
// (both default closed); capture-after refund behind
// REFUND_WRITE_PRODUCTION_ENABLED (default closed).
// Referral steps
// and Admin money writes (admin-money-routes.mjs) additionally
// require REFERRAL_WRITE_PRODUCTION_ENABLED="true" in production
// mode (default closed; referral batch).
//
// Epoch: resolved server-side from the D1 writer authority row on
// every request (Yi 2026-12-08 recommended path). Callers do not
// supply x-writer-epoch on business routes; a stale or forged
// header is ignored. The epoch-fenced batch gate still re-checks
// atomically, so an authority flip mid-request aborts the write.
// The Agent protocol routes keep the header fence on purpose: a
// stale agent must be detected, not silently re-epoch'd.

import { authenticatePortalAccount } from "./business-read-routes.mjs";
import { isWriteAuthorized } from "./auth.mjs";
import {
  internalAuthAllowsChannels, resolveInternalNodeAuth,
} from "./internal-node-auth.mjs";
import { WriterAuthorityError } from "./writer-authority.mjs";
import { WriterAuthorityGlobalError } from "./writer-authority-global.mjs";
import { BusinessWriteGateError, resolveMoneyWriteGate } from "./business-write-gate.mjs";
import { projectOfferRow, projectOrderRow, projectQuoteResponse } from "./write-response-projection.mjs";
import { moneyReceiptCodecFromEnv } from "./money-digest-construction.mjs";
import { notificationWritesEnabled } from "./notification-write-gate.mjs";
import { log, requestIdFrom } from "./structured-log.mjs";
import { resolveSlopeBillingConfig } from "./slope-billing.mjs";
import {
  isWechatAmountSupported,
  WECHAT_AMOUNT_NOT_SUPPORTED_CODE,
  WECHAT_AMOUNT_NOT_SUPPORTED_MESSAGE,
} from "./wechat-amount-policy.mjs";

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
  ["business_write_not_enabled", 503],
  ["business_write_gate_mismatch", 503],
  ["callback_body_invalid", 400],
  ["callback_amount_invalid", 400],
  ["payment_not_succeeded", 409],
  ["payment_reconciliation_required", 409],
  ["receipt_codec_invalid", 503],
  ["payment_config_invalid", 503],
  ["invalid_quote_request", 400],
  ["order_not_found", 404],
  ["order_scope_denied", 403],
  ["cancel_not_allowed", 409],
  ["cancel_window_closed", 409],
  ["quote_not_issued", 503],
  ["invalid_commerce_reference", 400],
  ["checkout_lot_limit", 409],
  ["checkout_lot_overflow", 409],
  ["cancel_not_confirmed", 503],
  ["wallet_unavailable", 409],
  ["payment_order_not_found", 404],
  ["payment_event_conflict", 409],
  ["payment_order_not_payable", 409],
  ["payment_amount_mismatch", 409],
  ["callback_signature_invalid", 401],
  ["callback_secret_required", 503],
  ["recharge_order_not_created", 503],
  ["recharge_query_failed", 503],
  ["recharge_callback_not_accepted", 503],
  ["referral_accrual_not_found", 404],
  ["referral_accrual_failed", 503],
  ["referral_settle_failed", 503],
  ["referral_settle_reconciliation_required", 409],
  ["referral_reversal_failed", 503],
  ["referral_reversal_reconciliation_required", 409],
  ["refund_not_allowed", 409],
  ["order_already_refunded", 409],
  ["refund_reconciliation_required", 409],
  ["refund_not_completed", 503],
  ["invalid_ref", 400],
  ["invalid_material_digest", 400],
  ["invalid_lease", 400],
  ["invalid_receipt_status", 400],
  ["invalid_receipt_counts", 400],
  ["invalid_usage_counter", 400],
  ["invalid_observed_at", 400],
  ["entitlement_unavailable", 409],
  ["node_unavailable", 409],
  ["distribution_not_completed", 503],
  ["distribution_lease_conflict", 409],
  ["distribution_lease_expired", 410],
  ["distribution_lease_not_claimed", 503],
  ["desired_state_not_found", 404],
  ["distribution_receipt_not_recorded", 503],
  ["metering_scope_denied", 403],
  ["metering_not_recorded", 503],
]);

function domainError(error) {
  if (error instanceof BusinessWriteGateError) {
    return jsonError(503, error.code, "business write gate does not permit this request");
  }
  if (error instanceof WriterAuthorityError) {
    const status = error.code === "writer_epoch_required" ? 400
      : error.code === "writer_epoch_stale" ? 409 : 503;
    return jsonError(status, error.code, "write authority does not permit this request");
  }
  // Worker fencing batch 4: money paths fence on the GLOBAL row now.
  // Same mapping as the Agent error above, on the global codes:
  // stale global epoch -> 409, missing/required -> 400, everything
  // else (empty table, non-D1 phase) -> 503 fail-closed.
  if (error instanceof WriterAuthorityGlobalError) {
    const status = error.code === "writer_epoch_global_required" ? 400
      : error.code === "writer_epoch_global_stale" ? 409 : 503;
    return jsonError(status, error.code, "write authority does not permit this request");
  }
  const code = typeof error?.code === "string" ? error.code : null;
  if (code && DOMAIN_STATUS.has(code)) {
    return jsonError(DOMAIN_STATUS.get(code), code, "checkout write was not accepted");
  }
  return jsonError(503, "business_write_unavailable", "business write source is unavailable");
}

// Resolve the money write gate or a fail-closed response. The XSD
// recharge callback and recharge order creation allow the
// production gate (injected catalog + XSD entry client, prep10);
// checkout quote/confirm/cancel and scheduler capture still read
// synthetic fixture access/catalog/grant tables, so they stay
// synthetic-only rather than reading a second data truth in
// production. Subscription likewise; referral steps and refund pass
// their domain switch as productionFlag.
async function gateOrResponse(env, allowProduction, productionFlag = null) {
  try {
    return { gate: await resolveMoneyWriteGate(env, { allowProduction, productionFlag }) };
  } catch (error) {
    return { response: domainError(error) };
  }
}

async function readOrderProjection(env, orderRef) {
  const row = await env.CONTROL_DB.prepare(
    `SELECT o.order_ref, o.amount_units, o.offer_snapshot_json,
            o.allocation_snapshot_json, o.payment_status, o.cancel_until,
            o.created_at, o.updated_at,
            c.status AS fulfillment_status,
            c.safe_failure_code AS fulfillment_safe_code
       FROM platform_coin_commerce_orders o
       LEFT JOIN platform_coin_commerce_fulfillment_commands c
         ON c.order_ref = o.order_ref AND c.account_id = o.account_id
      WHERE o.order_ref = ?`,
  ).bind(orderRef).first();
  return projectOrderRow(row);
}

// POST /v1/me/checkout/confirm { quoteRef }
// Headers: Authorization: Bearer <Cognito access token>,
// Idempotency-Key. Epoch is server-injected. The account always comes from the
// verified token's D1 binding, never from the request body.
export async function handleConfirmCheckout(request, env, options) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const gated = await gateOrResponse(env, true, "CHECKOUT_WRITE_PRODUCTION_ENABLED");
  if (gated.response) return gated.response;
  const epoch = gated.gate.epoch;
  const idempotencyKey = request.headers.get("idempotency-key");
  if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return jsonError(400, "invalid_idempotency_key", "Idempotency-Key header is required (16-128 characters)");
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
      epoch, gateMode: gated.gate.mode,
      accountId: auth.account.id,
      quoteRef: parsed.quoteRef,
      idempotencyKey,
      receiptCodec: moneyReceiptCodecFromEnv(env),
      actor: { type: "portal_user", accountId: auth.account.id },
      identity: {
        bindingId: auth.bindingId,
        issuerRef: "cognito-portal",
        subjectRef: auth.actor.subject,
        expiresAtMs: auth.actor.expiresAt * 1000,
      },
    });
    const projected = await readOrderProjection(env, result.orderRef);
    if (!projected) return jsonError(503, "business_write_unavailable", "order projection is unavailable");
    return jsonResponse(
      result.replayed ? 200 : 201, projected,
      result.replayed ? { "idempotency-replayed": "true" } : {},
    );
  } catch (error) {
    return domainError(error);
  }
}

// Shared gate for the generic segments: same isolation mode,
// idempotency-key and epoch requirements as confirm, single-field
// JSON body, account only from the verified token binding.
async function gatedWrite(request, env, options, field, allowProduction = false, productionFlag = null, optionalEnumField = null) {
  if (request.method !== "POST") {
    return { response: jsonError(405, "method_not_allowed", "method not allowed") };
  }
  const gated = await gateOrResponse(env, allowProduction, productionFlag);
  if (gated.response) return { response: gated.response };
  const epoch = gated.gate.epoch;
  const idempotencyKey = request.headers.get("idempotency-key");
  if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return { response: jsonError(400, "invalid_idempotency_key", "Idempotency-Key header is required (16-128 characters)") };
  }
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return { response: jsonError(400, "invalid_body", "request body is too large") };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { response: jsonError(400, "invalid_body", "request body must be a JSON object") };
  }
  const keys = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? Object.keys(parsed) : [];
  const optionalOk = !optionalEnumField
    || keys.every((k) => k === field || k === optionalEnumField.name)
    && (parsed[optionalEnumField.name] === undefined
      || optionalEnumField.values.includes(parsed[optionalEnumField.name]));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
      || keys.length < 1 || keys.length > (optionalEnumField ? 2 : 1)
      || typeof parsed[field] !== "string"
      || parsed[field].length < 1 || parsed[field].length > 128 || !optionalOk) {
    return { response: jsonError(400, "invalid_body", `request body must contain exactly: ${field}`) };
  }
  const auth = await authenticatePortalAccount(request, env, options);
  if (auth.response) return { response: auth.response };
  return {
    epoch, gateMode: gated.gate.mode, idempotencyKey, value: parsed[field],
    optionalValue: optionalEnumField ? (parsed[optionalEnumField.name] ?? null) : null,
    accountId: auth.account.id,
    actor: { type: "portal_user", accountId: auth.account.id },
    identity: {
      bindingId: auth.bindingId,
      issuerRef: "cognito-portal",
      subjectRef: auth.actor.subject,
      expiresAtMs: auth.actor.expiresAt * 1000,
    },
  };
}

// POST /v1/me/checkout/quote { offerRef } — generic data_pack quote
// issuance. Discount is not taken from the body (no discount reader
// ported; isolated slice issues at base price).
export async function handleIssueQuote(request, env, options) {
  const gate = await gatedWrite(request, env, options, "offerRef", true, "CHECKOUT_WRITE_PRODUCTION_ENABLED");
  if (gate.response) return gate.response;
  try {
    const { issueQuoteIsolated } = await import("./commerce/checkout-generic-isolated.mjs");
    const result = await issueQuoteIsolated({
      db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.gateMode, accountId: gate.accountId,
      offerRef: gate.value, idempotencyKey: gate.idempotencyKey,
      actor: gate.actor, identity: gate.identity,
      receiptCodec: moneyReceiptCodecFromEnv(env),
    });
    const offerRow = await env.CONTROL_DB.prepare(
      `SELECT * FROM platform_coin_commerce_offer_versions WHERE offer_version_ref = ?`,
    ).bind(result.offerVersionRef).first();
    const projected = projectQuoteResponse(result, projectOfferRow(offerRow));
    if (!projected) return jsonError(503, "business_write_unavailable", "quote projection is unavailable");
    return jsonResponse(result.replayed ? 200 : 201, projected,
      result.replayed ? { "idempotency-replayed": "true" } : {});
  } catch (error) {
    return domainError(error);
  }
}

// POST /v1/me/checkout/cancel { orderRef } — release the hold inside
// the cancel window; replaying the same key returns the same result.
export async function handleCancelCheckout(request, env, options) {
  const gate = await gatedWrite(request, env, options, "orderRef", true, "CHECKOUT_WRITE_PRODUCTION_ENABLED");
  if (gate.response) return gate.response;
  try {
    const { cancelOrderIsolated } = await import("./commerce/checkout-generic-isolated.mjs");
    const result = await cancelOrderIsolated({
      db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.gateMode, accountId: gate.accountId,
      orderRef: gate.value, idempotencyKey: gate.idempotencyKey,
      actor: gate.actor, identity: gate.identity,
      receiptCodec: moneyReceiptCodecFromEnv(env),
    });
    const projected = await readOrderProjection(env, result.orderRef);
    if (!projected) return jsonError(503, "business_write_unavailable", "order projection is unavailable");
    return jsonResponse(200, projected,
      result.replayed ? { "idempotency-replayed": "true" } : {});
  } catch (error) {
    return domainError(error);
  }
}

// POST /v1/internal/checkout/scheduler/tick — manual scheduler
// trigger (internal write token, synthetic isolation gate,
// server-injected epoch). Runs one tick: expired-hold recovery, due claim/capture,
// and fulfillment delivery. The desired-state notifier is injected
// by the composition root (options.notifier); the mounted route has
// none, so fulfillment commands stay pending and are never faked as
// delivered. The Worker's scheduled handler calls the same tick.
export async function handleSchedulerTick(request, env, options) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const gated = await gateOrResponse(env, true, "CHECKOUT_WRITE_PRODUCTION_ENABLED");
  if (gated.response) return gated.response;
  if (!(await isWriteAuthorized(request, env))) {
    return jsonError(401, "unauthorized", "a valid write token is required");
  }
  try {
    const { runSchedulerTickIsolated, entitlementEffectNotifier } = await import(
      "./commerce/checkout-entitlement-scheduler-isolated.mjs");
    const summary = await runSchedulerTickIsolated({
      db: env.CONTROL_DB, epoch: gated.gate.epoch, gateMode: gated.gate.mode,
      notifier: gated.gate.mode === "production"
        ? entitlementEffectNotifier : (options?.notifier ?? null),
      receiptCodec: moneyReceiptCodecFromEnv(env),
    });
    return jsonResponse(200, { scheduler: summary });
  } catch (error) {
    return domainError(error);
  }
}


// XSD payment config from env (names only; values are non-secret
// config mirroring BWH state.mjs assembly). Payment method must
// match BWH PLATFORM_XSD_PAYMENT_METHOD; never guessed. Absent
// method leaves synthetic rehearsal labelled synthetic_fixture.
function xsdPaymentConfig(env, requestedMethod = null) {
  const method = requestedMethod ?? env?.XSD_PAYMENT_METHOD;
  if (method === undefined || method === null || method === "") return null;
  if (!["alipay", "wechat_pay"].includes(method)) return null;
  return { adapterKey: "xsd_v1", paymentMethod: method,
    merchantBindingRef: "xsd_production_primary" };
}

// POST /v1/me/recharge/orders { offerRef, paymentMethod? } —
// paymentMethod alipay|wechat_pay, defaulting to the env method
// for older clients. Synthetic fixture
// catalog, or production injected catalog + XSD entry client.
// Response is the Portal recharge order projection (17 fields).
export async function handleCreateRechargeOrder(request, env, options) {
  const gate = await gatedWrite(request, env, options, "offerRef", true, null,
    { name: "paymentMethod", values: ["alipay", "wechat_pay"] });
  if (gate.response) return gate.response;
  try {
    let catalogOffer = null;
    let createEntry = null;
    if (gate.gateMode === "production") {
      const { loadRechargeOffers } = await import("./recharge-offer-projection.mjs");
      const { xsdCreateEntryFromEnv } = await import("./xsd-create-client.mjs");
      // loadRechargeOffers resolves the bonus ladder too: with
      // RECHARGE_BONUS_ENABLED on, catalogOffer.bonusCoinUnits is
      // the effective value (Admin policy ?? env default) that
      // order creation pins into the snapshot; with the switch
      // off the key is absent and the snapshot pins 0.
      catalogOffer = (await loadRechargeOffers(env))
        ?.find((offer) => offer.offerRef === gate.value) ?? null;
      createEntry = xsdCreateEntryFromEnv(env, options?.fetchImpl ?? fetch);
      if (!catalogOffer || !createEntry || !xsdPaymentConfig(env, gate.optionalValue)) {
        return jsonError(503, "payment_config_invalid",
          "production recharge is not configured");
      }
      // XSD WeChat only accepts 30/50 CNY: refuse before any
      // order row exists, with a readable reason, instead of
      // creating an order the provider will reject.
      if (xsdPaymentConfig(env, gate.optionalValue).paymentMethod === "wechat_pay"
          && !isWechatAmountSupported(catalogOffer.amountMinor)) {
        return jsonError(400, WECHAT_AMOUNT_NOT_SUPPORTED_CODE,
          WECHAT_AMOUNT_NOT_SUPPORTED_MESSAGE);
      }
      // Circuit breaker (batch 0): a channel judged down by
      // the probe / real-order signals is refused BEFORE any
      // order row exists -- the user gets a readable "use the
      // other channel" answer instead of a provider failure.
      // The read fails open: a circuit storage problem never
      // blocks a healthy channel. Distinct code/message from
      // the amount rule above so users do not read it as
      // their own amount mistake.
      const { circuitOpenChannels, CIRCUIT_OPEN_ERROR_CODE,
        CIRCUIT_OPEN_ERROR_MESSAGE,
        CIRCUIT_OPEN_ORDER_PENDING_ERROR_CODE,
        CIRCUIT_OPEN_ORDER_PENDING_ERROR_MESSAGE } = await import(
        "./payment-circuit.mjs");
      const openCircuits = await circuitOpenChannels(env.CONTROL_DB);
      if (openCircuits.has(
        xsdPaymentConfig(env, gate.optionalValue).paymentMethod)) {
        // Idempotent replay is probed BEFORE the circuit
        // refusal: when the first create committed but its
        // response was lost, the same-key retry only re-reads
        // the stored order and never touches the channel, so
        // refusing it would wedge recovery on a healthy order.
        // Only a create that would write a new order -- or
        // re-request a provider entry for a stuck 'created'
        // order -- is refused here. A reused key with a
        // different request shape keeps the 409 the isolated
        // create would raise (the probe rejects it the same
        // way and domainError maps it). The two refusals carry
        // distinct codes: "none" (no order under this key)
        // keeps the plain circuit code, on which the client
        // clears its create intent; "needs_entry" (an order
        // already exists under this key) gets the
        // order-pending code, on which the client preserves
        // the intent so the created order stays recoverable
        // with the same key once the channel closes -- sharing
        // one code would make the client drop the key and let
        // the next click create a second order.
        const { findRechargeOrderReplay } = await import(
          "./commerce/recharge-referral-refund-isolated.mjs");
        const replay = await findRechargeOrderReplay({
          db: env.CONTROL_DB, accountId: gate.accountId,
          offerRef: gate.value, idempotencyKey: gate.idempotencyKey,
          receiptCodec: moneyReceiptCodecFromEnv(env),
          paymentConfig: xsdPaymentConfig(env, gate.optionalValue),
          gateMode: gate.gateMode,
        });
        if (replay.kind === "needs_entry") {
          return jsonError(503, CIRCUIT_OPEN_ORDER_PENDING_ERROR_CODE,
            CIRCUIT_OPEN_ORDER_PENDING_ERROR_MESSAGE);
        }
        if (replay.kind !== "replay") {
          return jsonError(503, CIRCUIT_OPEN_ERROR_CODE,
            CIRCUIT_OPEN_ERROR_MESSAGE);
        }
      }
    }
    const { createRechargeOrderIsolated } = await import(
      "./commerce/recharge-referral-refund-isolated.mjs");
    const { rechargeBonusEnabled } = await import("./recharge-bonus-policy.mjs");
    const result = await createRechargeOrderIsolated({
      db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.gateMode, accountId: gate.accountId,
      offerRef: gate.value, idempotencyKey: gate.idempotencyKey,
      identity: gate.identity,
      receiptCodec: moneyReceiptCodecFromEnv(env),
      paymentConfig: xsdPaymentConfig(env, gate.optionalValue),
      catalogOffer, createEntry,
      // The bonus snapshot key rides the order projection only
      // while the master switch is on; off must stay the exact
      // pre-0055 17-field shape (strict client key sets).
      bonusEnabled: rechargeBonusEnabled(env),
    });
    // BWH portal route answers 201 for create and idempotent replay
    // alike; the Portal client only accepts 201, so a 200 replay
    // would fail recovery and wedge the unresolved-create UI.
    // Aggregate QR target rides inside nextAction (order stays
    // 17 fields); absent HMAC key leaves direct entry only.
    if (result.order?.nextAction) {
      const { aggregatePayUrl } = await import("./aggregate-pay.mjs");
      // Scanner-facing origin is the relay domain, never the
      // Worker origin the relay forwarded to (Access-blocked).
      const aggregateOrigin = env.AGGREGATE_PAY_ORIGIN
        ?? (gate.gateMode === "production"
          ? "https://agent-control.flinkvpn.com"
          : new URL(request.url).origin);
      const aggregateUrl = await aggregatePayUrl(
        env, aggregateOrigin, result.order);
      if (aggregateUrl) result.order.nextAction.aggregateUrl = aggregateUrl;
    }
    log("info", "payment_order_created", {
      reqId: requestIdFrom(request), accountRef: gate.accountId,
      subjectRef: `payment:${result.order?.paymentMethod ?? "unknown"}`,
      status: result.order?.status ?? null,
      replayed: result.replayed === true,
    });
    return jsonResponse(201,
      { recharge: { order: result.order } },
      result.replayed ? { "idempotency-replayed": "true" } : {});
  } catch (error) {
    log("error", "payment_order_create_failed", {
      reqId: requestIdFrom(request), accountRef: gate.accountId,
      subjectRef: `payment:${gate.optionalValue ?? "unknown"}`,
      errorShape: error,
    });
    return domainError(error);
  }
}

// POST /v1/me/checkout/refund { orderRef } — capture-after refund
// (entitlement revoked in the same batch). Production mode
// additionally requires REFUND_WRITE_PRODUCTION_ENABLED="true"
// (default closed) on top of the money gate's production mode +
// authority/epoch verification.
export async function handleRefundCheckout(request, env, options) {
  const gate = await gatedWrite(request, env, options, "orderRef", true,
    "REFUND_WRITE_PRODUCTION_ENABLED");
  if (gate.response) return gate.response;
  try {
    const { refundCapturedOrderIsolated } = await import(
      "./commerce/recharge-referral-refund-isolated.mjs");
    const result = await refundCapturedOrderIsolated({
      db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.gateMode,
      accountId: gate.accountId,
      orderRef: gate.value, idempotencyKey: gate.idempotencyKey,
      identity: gate.identity,
      receiptCodec: moneyReceiptCodecFromEnv(env),
    });
    return jsonResponse(200,
      { refund: { ref: result.refundRef, status: result.status } },
      result.replayed ? { "idempotency-replayed": "true" } : {});
  } catch (error) {
    return domainError(error);
  }
}

// POST /v1/internal/recharge/callback — synthetic payment callback.
// No Cognito (provider surface); synthetic isolation gate,
// server-injected epoch and
// HMAC signature over the canonical fields are required. The secret
// is a fixture env value, never a real provider credential.
export async function handleRechargeCallback(request, env) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const gated = await gateOrResponse(env, false);
  if (gated.response) return gated.response;
  const epoch = gated.gate.epoch;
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
  const keys = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? Object.keys(parsed).sort() : [];
  if (keys.join(",") !== "amountMinor,currency,paymentOrderRef,providerEventRef"
      || typeof parsed.paymentOrderRef !== "string"
      || typeof parsed.providerEventRef !== "string"
      || !Number.isSafeInteger(parsed.amountMinor) || parsed.amountMinor <= 0
      || typeof parsed.currency !== "string" || !/^[A-Z]{3}$/.test(parsed.currency)) {
    return jsonError(400, "invalid_body", "request body fields are invalid");
  }
  try {
    const { acceptRechargeCallbackIsolated } = await import(
      "./commerce/recharge-referral-refund-isolated.mjs");
    const { accrueReferralIsolated } = await import(
      "./commerce/recharge-referral-refund-isolated.mjs");
    const result = await acceptRechargeCallbackIsolated({
      db: env.CONTROL_DB, epoch,
      notificationWriteEnabled: notificationWritesEnabled(env),
      paymentOrderRef: parsed.paymentOrderRef,
      providerEventRef: parsed.providerEventRef,
      amountMinor: parsed.amountMinor, currency: parsed.currency,
      signature: request.headers.get("x-synthetic-signature"),
      secret: env.SYNTHETIC_CALLBACK_SECRET,
      receiptCodec: moneyReceiptCodecFromEnv(env),
    });
    return jsonResponse(200,
      { paymentOrder: { ref: result.paymentOrderRef, status: result.status } },
      result.replayed ? { "idempotency-replayed": "true" } : {});
  } catch (error) {
    // Desensitized diagnostics: error code, form field names and
    // provider status only (never values/signatures), so a failed
    // provider resend can be diagnosed from Worker logs.
    let keys = [];
    let providerStatus = null;
    try {
      const entries = [...new URLSearchParams(rawBody).entries()];
      keys = entries.map(([key]) => key).sort();
      providerStatus = entries.find(([key]) => key === "status")?.[1] ?? null;
    } catch { /* keep empty */ }
    console.error("xsd_callback_rejected",
      typeof error?.code === "string" ? error.code : "unknown",
      JSON.stringify(keys), providerStatus);
    return domainError(error);
  }
}

// POST /v1/internal/recharge/reconcile — query-verified补账 tick
// (internal write token). Optional { paymentOrderRef } reconciles
// one order; empty body reconciles recent entry_ready orders.
// Crediting reuses the callback verified-fact path and dedupe key.
export async function handleRechargeReconcile(request, env, options) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const gated = await gateOrResponse(env, true);
  if (gated.response) return gated.response;
  if (!(await isWriteAuthorized(request, env))) {
    return jsonError(401, "unauthorized", "a valid write token is required");
  }
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return jsonError(400, "invalid_body", "request body is too large");
  }
  let paymentOrderRef = null;
  if (rawBody.trim()) {
    let parsed;
    try { parsed = JSON.parse(rawBody); } catch {
      return jsonError(400, "invalid_body", "request body must be a JSON object");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
        || Object.keys(parsed).some((key) => key !== "paymentOrderRef")
        || (parsed.paymentOrderRef !== undefined
          && (typeof parsed.paymentOrderRef !== "string"
            || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(parsed.paymentOrderRef)))) {
      return jsonError(400, "invalid_body", "request body fields are invalid");
    }
    paymentOrderRef = parsed.paymentOrderRef ?? null;
  }
  try {
    const { xsdQueryOrderFromEnv } = await import("./xsd-query-client.mjs");
    const queryOrder = xsdQueryOrderFromEnv(env, options?.fetchImpl ?? fetch);
    if (!queryOrder) {
      return jsonError(503, "payment_config_invalid",
        "production recharge query is not configured");
    }
    const { runRechargeReconcileTick } = await import("./recharge-reconcile.mjs");
    const summary = await runRechargeReconcileTick({
      db: env.CONTROL_DB, epoch: gated.gate.epoch, gateMode: gated.gate.mode,
      queryOrder, receiptCodec: moneyReceiptCodecFromEnv(env),
      paymentConfig: xsdPaymentConfig(env), paymentOrderRef,
      notificationWriteEnabled: notificationWritesEnabled(env),
    });
    return jsonResponse(200, { reconcile: summary });
  } catch (error) {
    return domainError(error);
  }
}

// POST /v1/internal/referral/{accrue,settle,reverse} — internal
// write-token surface for referral lifecycle steps. Production mode
// additionally requires the referral domain switch
// REFERRAL_WRITE_PRODUCTION_ENABLED="true" (default closed).
export async function handleReferralStep(request, env, step) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const gated = await gateOrResponse(
    env, true, "REFERRAL_WRITE_PRODUCTION_ENABLED");
  if (gated.response) return gated.response;
  if (!(await isWriteAuthorized(request, env))) {
    return jsonError(401, "unauthorized", "a valid write token is required");
  }
  const epoch = gated.gate.epoch;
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
  if (!parsed || typeof parsed.accountId !== "string" || !parsed.accountId) {
    return jsonError(400, "invalid_body", "accountId is required");
  }
  try {
    const mod = await import("./commerce/recharge-referral-refund-isolated.mjs");
    const gateMode = gated.gate.mode;
    const result = step === "accrue"
      ? await mod.accrueReferralIsolated({ db: env.CONTROL_DB, epoch, gateMode, accountId: parsed.accountId })
      : step === "settle"
        ? await mod.settleReferralIsolated({ db: env.CONTROL_DB, epoch, gateMode, accountId: parsed.accountId, notificationWriteEnabled: notificationWritesEnabled(env) })
        : await mod.reverseReferralForRefundIsolated({
          db: env.CONTROL_DB, epoch, gateMode, accountId: parsed.accountId,
          cumulativeRefundedPaidUnits: parsed.cumulativeRefundedPaidUnits,
          observationRef: parsed.observationRef,
        });
    return jsonResponse(200, { referral: result });
  } catch (error) {
    return domainError(error);
  }
}

// Internal subscription/metering surface: write token + isolation
// gate + server-injected epoch. Distribution is a system command (the
// entitlement already exists); metering is a collector observation.
// Production mode additionally requires the caller's domain switch
// (subscription by default; metering route passes its own), default
// closed. Agent production start is separate and not implied.
async function internalJson(request, env,
  productionFlag = "SUBSCRIPTION_WRITE_PRODUCTION_ENABLED",
  { allowNodeToken = false } = {}) {
  if (request.method !== "POST") {
    return { response: jsonError(405, "method_not_allowed", "method not allowed") };
  }
  const gated = await gateOrResponse(env, true, productionFlag);
  if (gated.response) return { response: gated.response };
  // Node-scoped tokens (INTERNAL_NODE_TOKENS_JSON) are accepted only
  // where allowNodeToken is set (metering); distribution/lease/receipt
  // stay on the legacy global write token. Channel subset is checked
  // by the handler once the body is parsed.
  const nodeAuth = allowNodeToken
    ? await resolveInternalNodeAuth(request, env) : null;
  if (!nodeAuth && !(await isWriteAuthorized(request, env))) {
    return { response: jsonError(401, "unauthorized", "a valid write token is required") };
  }
  const epoch = gated.gate.epoch;
  const idempotencyKey = request.headers.get("idempotency-key");
  if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return { response: jsonError(400, "invalid_idempotency_key", "Idempotency-Key header is required (16-128 characters)") };
  }
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return { response: jsonError(400, "invalid_body", "request body is too large") };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { response: jsonError(400, "invalid_body", "request body must be a JSON object") };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { response: jsonError(400, "invalid_body", "request body must be a JSON object") };
  }
  return { epoch, gateMode: gated.gate.mode, idempotencyKey, parsed, nodeAuth };
}

function nodeChannelForbidden(gate) {
  if (!gate.nodeAuth) return null;
  // Node skeleton phase 1: a scoped D1/legacy node token must hold
  // metering.write; global auth (kind global, no scopes) is the
  // transition path and stays unrestricted.
  if (gate.nodeAuth.kind === "node"
      && !(gate.nodeAuth.scopes instanceof Set
        && gate.nodeAuth.scopes.has("metering.write"))) {
    return jsonError(403, "node_scope_forbidden",
      "node token is not authorized for metering");
  }
  const channelRef = gate.parsed.channelRef;
  if (internalAuthAllowsChannels(gate.nodeAuth, [channelRef])) return null;
  return jsonError(403, "node_channel_forbidden",
    "node token is not authorized for this channel");
}

export async function handleSubscriptionDistribute(request, env) {
  const gate = await internalJson(request, env);
  if (gate.response) return gate.response;
  try {
    const { distributeSubscriptionIsolated } = await import(
      "./commerce/subscription-metering-isolated.mjs");
    const result = await distributeSubscriptionIsolated({
      db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.gateMode, idempotencyKey: gate.idempotencyKey,
      accountId: gate.parsed.accountId, entitlementId: gate.parsed.entitlementId,
      nodeRef: gate.parsed.nodeRef, channelRef: gate.parsed.channelRef,
      edgeCredentialRef: gate.parsed.edgeCredentialRef,
      materialDigest: gate.parsed.materialDigest,
    });
    return jsonResponse(result.replayed ? 200 : 201, { distribution: result },
      result.replayed ? { "idempotency-replayed": "true" } : {});
  } catch (error) {
    return domainError(error);
  }
}

export async function handleSubscriptionLease(request, env) {
  const gate = await internalJson(request, env);
  if (gate.response) return gate.response;
  try {
    const { claimDistributionLeaseIsolated } = await import(
      "./commerce/subscription-metering-isolated.mjs");
    const result = await claimDistributionLeaseIsolated({
      db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.gateMode, idempotencyKey: gate.idempotencyKey,
      agentRef: gate.parsed.agentRef, nodeRef: gate.parsed.nodeRef,
      channelRef: gate.parsed.channelRef,
      desiredStateRef: gate.parsed.desiredStateRef,
      ...(gate.parsed.leaseMs === undefined ? {} : { leaseMs: gate.parsed.leaseMs }),
    });
    return jsonResponse(result.replayed ? 200 : 201, { lease: result },
      result.replayed ? { "idempotency-replayed": "true" } : {});
  } catch (error) {
    return domainError(error);
  }
}

export async function handleSubscriptionReceipt(request, env) {
  const gate = await internalJson(request, env);
  if (gate.response) return gate.response;
  try {
    const { recordDistributionReceiptIsolated } = await import(
      "./commerce/subscription-metering-isolated.mjs");
    const result = await recordDistributionReceiptIsolated({
      db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.gateMode, idempotencyKey: gate.idempotencyKey,
      channelRef: gate.parsed.channelRef,
      desiredStateRef: gate.parsed.desiredStateRef,
      status: gate.parsed.status,
      configTestOk: gate.parsed.configTestOk,
      serviceActive: gate.parsed.serviceActive,
      listenerUdp443: gate.parsed.listenerUdp443,
      addCount: gate.parsed.addCount ?? 0,
      revokeCount: gate.parsed.revokeCount ?? 0,
      rotateCount: gate.parsed.rotateCount ?? 0,
      unchangedCount: gate.parsed.unchangedCount ?? 0,
      leaseRef: gate.parsed.leaseRef ?? null,
    });
    return jsonResponse(200, { receipt: result },
      result.replayed ? { "idempotency-replayed": "true" } : {});
  } catch (error) {
    return domainError(error);
  }
}

export async function handleMeteringCumulative(request, env) {
  const gate = await internalJson(
    request, env, "METERING_WRITE_PRODUCTION_ENABLED",
    { allowNodeToken: true });
  if (gate.response) return gate.response;
  const forbidden = nodeChannelForbidden(gate);
  if (forbidden) return forbidden;
  try {
    const { recordCumulativeUsageIsolated } = await import(
      "./commerce/subscription-metering-isolated.mjs");
    const result = await recordCumulativeUsageIsolated({
      db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.gateMode,
      sourceRef: gate.parsed.sourceRef, channelRef: gate.parsed.channelRef,
      edgeCredentialRef: gate.parsed.edgeCredentialRef,
      accountId: gate.parsed.accountId, entitlementId: gate.parsed.entitlementId,
      requestId: gate.parsed.requestId, observedAt: gate.parsed.observedAt,
      cumulativeUploadBytes: gate.parsed.cumulativeUploadBytes,
      cumulativeDownloadBytes: gate.parsed.cumulativeDownloadBytes,
      baseline: gate.parsed.baseline === true,
      slopeBilling: resolveSlopeBillingConfig(env),
    });
    return jsonResponse(200, { metering: result });
  } catch (error) {
    return domainError(error);
  }
}

export async function handleMeteringDelta(request, env) {
  const gate = await internalJson(
    request, env, "METERING_WRITE_PRODUCTION_ENABLED",
    { allowNodeToken: true });
  if (gate.response) return gate.response;
  const forbidden = nodeChannelForbidden(gate);
  if (forbidden) return forbidden;
  try {
    const { recordDeltaUsageIsolated } = await import(
      "./commerce/subscription-metering-isolated.mjs");
    const result = await recordDeltaUsageIsolated({
      db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.gateMode,
      sourceRef: gate.parsed.sourceRef, channelRef: gate.parsed.channelRef,
      edgeCredentialRef: gate.parsed.edgeCredentialRef,
      accountId: gate.parsed.accountId, entitlementId: gate.parsed.entitlementId,
      requestId: gate.parsed.requestId, observedAt: gate.parsed.observedAt,
      intervalStartedAt: gate.parsed.intervalStartedAt,
      intervalEndedAt: gate.parsed.intervalEndedAt,
      uploadBytes: gate.parsed.uploadBytes,
      downloadBytes: gate.parsed.downloadBytes,
      baseline: gate.parsed.baseline === true,
      slopeBilling: resolveSlopeBillingConfig(env),
    });
    return jsonResponse(200, { metering: result });
  } catch (error) {
    return domainError(error);
  }
}

// POST /v1/internal/recharge/callback/xsd — XSD provider callback
// entering the Worker through the controlled relay entry (money
// batch). Production gate (or synthetic for rehearsal), XSD MD5
// form signature verified with the injected merchant secret
// (env XSD_MERCHANT_ID / XSD_CALLBACK_SECRET; never a production
// credential read by code). Bad signature, wrong merchant,
// non-succeeded status, amount mismatch and replay conflict all
// credit zero; replaying the same provider event returns the
// credited result without double-crediting.
export async function handleXsdRechargeCallback(request, env) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const gated = await gateOrResponse(env, true);
  if (gated.response) return gated.response;
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return jsonError(400, "invalid_body", "request body is too large");
  }
  try {
    const { verifyXsdCallback } = await import("./xsd-callback.mjs");
    const fact = verifyXsdCallback({
      rawBody,
      merchantId: env.XSD_MERCHANT_ID,
      merchantSecret: env.XSD_CALLBACK_SECRET,
      merchantScopeDigest: env.XSD_MERCHANT_SCOPE_DIGEST,
    });
    const { acceptRechargeCallbackIsolated } = await import(
      "./commerce/recharge-referral-refund-isolated.mjs");
    const { accrueReferralIsolated } = await import(
      "./commerce/recharge-referral-refund-isolated.mjs");
    const result = await acceptRechargeCallbackIsolated({
      db: env.CONTROL_DB, epoch: gated.gate.epoch, gateMode: gated.gate.mode,
      notificationWriteEnabled: notificationWritesEnabled(env),
      paymentOrderRef: fact.paymentOrderRef,
      providerEventRef: fact.providerEventRef,
      amountMinor: fact.amountMinor, currency: fact.currency,
      verifiedBy: "xsd",
      receiptCodec: moneyReceiptCodecFromEnv(env),
      verifiedFact: fact,
      paymentConfig: xsdPaymentConfig(env),
    });
    // Referral batch: after a credited callback, accrue the
    // first-recharge reward in the same request when the referral
    // domain switch is open. Accrue is idempotent; a failure here
    // never un-credits the payment (the referral tick reconciles),
    // and only the error code is logged.
    if (gated.gate.mode === "production"
        && env.REFERRAL_WRITE_PRODUCTION_ENABLED === "true"
        && result.status === "credited") {
      try {
        const order = await env.CONTROL_DB.prepare(
          "SELECT account_id FROM platform_payment_orders WHERE payment_order_ref=?")
          .bind(result.paymentOrderRef).first();
        if (order?.account_id) {
          await accrueReferralIsolated({
            db: env.CONTROL_DB, epoch: gated.gate.epoch,
            gateMode: gated.gate.mode, accountId: order.account_id,
          });
        }
      } catch (error) {
        console.error("referral_accrue_after_callback_failed",
          typeof error?.code === "string" ? error.code : "unknown");
      }
    }
    // Provider ack contract (mirrors the BWH XSD adapter
    // webhookSuccessAck): 200 text/plain "SUCCESS" for both the
    // first credit and an idempotent replay, so XSD stops
    // retrying. A JSON body is not the provider's ack shape.
    console.log("xsd_callback_accepted", result.status,
      result.replayed ? "replayed" : "credited");
    return new Response("SUCCESS", {
      status: 200,
      headers: {
        "content-type": "text/plain",
        "cache-control": "no-store",
        ...(result.replayed ? { "idempotency-replayed": "true" } : {}),
      },
    });
  } catch (error) {
    return domainError(error);
  }
}
