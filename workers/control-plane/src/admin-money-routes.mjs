// Admin money writes (referral batch, default-off): settlement-rate
// policy publish + reward clawback, mirroring the BWH
// admin-user-commerce routes and validation. Authorization is an
// Admin session with fresh MFA and the wallet.write scope
// (admin-auth.mjs requireAdminMoneySession). The referral production
// gate (REFERRAL_WRITE_PRODUCTION_ENABLED) must also be open in
// production mode; synthetic mode rehearses against the fixture D1.
// Nothing here switches production writes by itself.

import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import { requireAdminMoneySession } from "./admin-auth.mjs";

const MAX_BODY_BYTES = 4096;
const ACCOUNT = /^[A-Za-z0-9_-]{1,64}$/;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const LABEL = /^[^\u0000-\u001f\u007f]{1,32}$/;
const COINS = /^[1-9]\d{0,11}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
function jsonError(status, code, message) {
  return jsonResponse(status, { error: { code, message } });
}

const DOMAIN_STATUS = new Map([
  ["referral_policy_invalid", 400],
  ["referral_policy_retroactive", 409],
  ["referral_policy_conflict", 409],
  ["referral_policy_unavailable", 503],
  ["referral_clawback_invalid", 400],
  ["referral_clawback_conflict", 409],
  ["wallet_unavailable", 409],
  ["checkout_isolation_required", 503],
]);

function domainError(error) {
  const code = typeof error?.code === "string" ? error.code : null;
  if (code && DOMAIN_STATUS.has(code)) {
    return jsonError(DOMAIN_STATUS.get(code), code, "admin money write was not accepted");
  }
  return jsonError(503, "business_write_unavailable", "business write source is unavailable");
}

async function gateAndSession(request, env, options) {
  let gate;
  try {
    gate = await resolveMoneyWriteGate(env, {
      allowProduction: true,
      productionFlag: "REFERRAL_WRITE_PRODUCTION_ENABLED",
    });
  } catch (error) {
    return { response: jsonError(503, error?.code ?? "business_write_not_enabled",
      "business write gate does not permit this request") };
  }
  const session = options?.sessionValidator
    ? await options.sessionValidator(request, env)
    : await requireAdminMoneySession(request, env);
  if (session.response) return { response: session.response };
  return { gate, actor: session.actor };
}

async function readJsonBody(request) {
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) return null;
  try {
    const parsed = JSON.parse(rawBody);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed : null;
  } catch {
    return null;
  }
}

function exactKeys(input, keys) {
  const actual = Object.keys(input).sort();
  return actual.length === keys.length
    && keys.slice().sort().every((key, index) => actual[index] === key);
}

// PUT /v1/admin/user-commerce/settlement-rate
// { ratePercent, effectiveAt: "YYYY-MM-DD" }
export async function handleAdminSettlementRate(request, env, options) {
  if (request.method !== "PUT") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const gated = await gateAndSession(request, env, options);
  if (gated.response) return gated.response;
  const parsed = await readJsonBody(request);
  if (!parsed || !exactKeys(parsed, ["ratePercent", "effectiveAt"])) {
    return jsonError(400, "invalid_body",
      "request body must contain exactly: ratePercent, effectiveAt");
  }
  const percent = parsed.ratePercent;
  if (typeof percent !== "number" || !Number.isFinite(percent)
      || Object.is(percent, -0) || Math.round(percent * 10) !== percent * 10) {
    return jsonError(400, "invalid_body", "ratePercent must have at most one decimal");
  }
  const rateBps = Math.round(percent * 100);
  if (!Number.isSafeInteger(rateBps) || rateBps < 1 || rateBps > 10000
      || typeof parsed.effectiveAt !== "string" || !DAY.test(parsed.effectiveAt)) {
    return jsonError(400, "invalid_body", "ratePercent/effectiveAt out of range");
  }
  try {
    const { publishReferralPolicyIsolated } = await import(
      "./commerce/recharge-referral-refund-isolated.mjs");
    const result = await publishReferralPolicyIsolated({
      db: env.CONTROL_DB, epoch: gated.gate.epoch, gateMode: gated.gate.mode,
      rateBps, effectiveDay: parsed.effectiveAt,
    });
    return jsonResponse(200, { settlementRate: result });
  } catch (error) {
    return domainError(error);
  }
}

// POST /v1/admin/user-commerce/reward-clawbacks
// { accountId, coins: "123", reason, idempotencyKey? }
export async function handleAdminRewardClawback(request, env, options) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const gated = await gateAndSession(request, env, options);
  if (gated.response) return gated.response;
  const parsed = await readJsonBody(request);
  if (!parsed
      || !(exactKeys(parsed, ["accountId", "coins", "reason"])
        || exactKeys(parsed, ["accountId", "coins", "reason", "idempotencyKey"]))) {
    return jsonError(400, "invalid_body",
      "request body must contain: accountId, coins, reason, idempotencyKey?");
  }
  if (typeof parsed.accountId !== "string" || !ACCOUNT.test(parsed.accountId)
      || typeof parsed.coins !== "string" || !COINS.test(parsed.coins)
      || typeof parsed.reason !== "string" || !LABEL.test(parsed.reason)
      || (parsed.idempotencyKey !== undefined
        && (typeof parsed.idempotencyKey !== "string"
          || !IDEMPOTENCY_KEY.test(parsed.idempotencyKey)))) {
    return jsonError(400, "invalid_body", "clawback fields out of range");
  }
  const coins = Number(parsed.coins);
  if (!Number.isSafeInteger(coins) || coins < 1) {
    return jsonError(400, "invalid_body", "coins out of range");
  }
  const idempotencyKey = parsed.idempotencyKey !== undefined
    ? `key:${parsed.idempotencyKey}`
    : `request:${parsed.accountId}:${coins}:${parsed.reason}`;
  try {
    const { clawbackReferralRewardIsolated } = await import(
      "./commerce/recharge-referral-refund-isolated.mjs");
    const result = await clawbackReferralRewardIsolated({
      db: env.CONTROL_DB, epoch: gated.gate.epoch, gateMode: gated.gate.mode,
      accountId: parsed.accountId, coins, reason: parsed.reason, idempotencyKey,
    });
    return jsonResponse(200, { clawback: result });
  } catch (error) {
    return domainError(error);
  }
}
