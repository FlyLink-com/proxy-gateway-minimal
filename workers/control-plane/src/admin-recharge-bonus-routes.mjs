// Admin recharge-bonus policy (0053): read / publish the
// per-offer bonus ladder overrides in
// platform_recharge_bonus_policy.
//
// Mirrors the Admin money policy surface
// (admin-money-routes.mjs handleAdminSettlementRate):
// authorization is an Admin session with fresh MFA and the
// wallet.write scope (requireAdminMoneySession); publishing
// additionally passes the money write gate
// (ADMIN_WRITE_PRODUCTION_ENABLED, the generic Admin write
// flag the node surface uses) and lands as an append-only
// versioned row in an epoch-fenced batch
// (publishRechargeBonusPolicyIsolated).
//
// Effective-immediately semantics: the catalog projection and
// order creation read the policy table on EVERY request (no
// cache anywhere in that path), so a successful PUT is the
// effective value for the next projection / order -- there is
// no invalidation step. Orders already created keep their
// pinned snapshot. This surface is deliberately NOT behind the
// RECHARGE_BONUS_ENABLED master switch: the ladder can be
// prepared and reviewed while the switch is off.

import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import { requireAdminMoneySession } from "./admin-auth.mjs";
import {
  effectiveBonusCoinUnits, isValidBonusCoinUnits,
  listRechargeBonusPolicy, publishRechargeBonusPolicyIsolated,
  rechargeBonusEnabled,
} from "./recharge-bonus-policy.mjs";
import { projectRechargeOffers } from "./recharge-offer-projection.mjs";

const MAX_BODY_BYTES = 4096;
const OFFER_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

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
  ["recharge_bonus_policy_invalid", 400],
  ["recharge_bonus_policy_conflict", 409],
  ["recharge_bonus_policy_unavailable", 503],
  ["checkout_isolation_required", 503],
]);

function domainError(error) {
  const code = typeof error?.code === "string" ? error.code : null;
  if (code && DOMAIN_STATUS.has(code)) {
    return jsonError(DOMAIN_STATUS.get(code), code,
      "admin recharge bonus policy write was not accepted");
  }
  return jsonError(503, "business_write_unavailable",
    "business write source is unavailable");
}

async function session(request, env, options) {
  const resolved = options?.sessionValidator
    ? await options.sessionValidator(request, env)
    : await requireAdminMoneySession(request, env);
  if (resolved.response) return { response: resolved.response };
  return { actor: resolved.actor };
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

// GET  /v1/admin/user-commerce/recharge-bonus-policy
// PUT  /v1/admin/user-commerce/recharge-bonus-policy
//        { offerRef, bonusCoinUnits }
export async function handleAdminRechargeBonusPolicy(request, env, options) {
  if (request.method === "GET") {
    const authed = await session(request, env, options);
    if (authed.response) return authed.response;
    try {
      const policyRows = await listRechargeBonusPolicy(env.CONTROL_DB);
      const byOffer = new Map(policyRows.map((row) => [row.offerRef, row]));
      // Env defaults come from the same projection the catalog
      // serves (bonus key forced on for this read, overrides
      // not applied), so what Admin sees is exactly the ladder
      // the resolution point starts from.
      const catalog = projectRechargeOffers(env?.RECHARGE_OFFER_CATALOG_JSON,
        { bonusEnabled: true });
      const entries = [];
      const seen = new Set();
      for (const offer of catalog ?? []) {
        seen.add(offer.offerRef);
        const policy = byOffer.get(offer.offerRef) ?? null;
        entries.push({
          offerRef: offer.offerRef,
          envBonusCoinUnits: offer.bonusCoinUnits,
          policyBonusCoinUnits: policy?.bonusCoinUnits ?? null,
          effectiveBonusCoinUnits: effectiveBonusCoinUnits(
            offer.bonusCoinUnits, policy?.bonusCoinUnits ?? null),
          policyVersion: policy?.version ?? null,
          updatedBy: policy?.updatedBy ?? null,
          updatedAt: policy?.updatedAt ?? null,
        });
      }
      for (const row of policyRows) {
        if (seen.has(row.offerRef)) continue;
        entries.push({
          offerRef: row.offerRef,
          envBonusCoinUnits: null,
          policyBonusCoinUnits: row.bonusCoinUnits,
          effectiveBonusCoinUnits: row.bonusCoinUnits,
          policyVersion: row.version,
          updatedBy: row.updatedBy,
          updatedAt: row.updatedAt,
        });
      }
      return jsonResponse(200, {
        rechargeBonusPolicy: {
          enabled: rechargeBonusEnabled(env),
          entries,
        },
      });
    } catch {
      return jsonError(503, "recharge_bonus_policy_unavailable",
        "recharge bonus policy is unavailable");
    }
  }
  if (request.method !== "PUT") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  let gate;
  try {
    gate = await resolveMoneyWriteGate(env, {
      allowProduction: true,
      productionFlag: "ADMIN_WRITE_PRODUCTION_ENABLED",
    });
  } catch (error) {
    return jsonError(503, error?.code ?? "business_write_not_enabled",
      "business write gate does not permit this request");
  }
  const authed = await session(request, env, options);
  if (authed.response) return authed.response;
  const parsed = await readJsonBody(request);
  if (!parsed || !exactKeys(parsed, ["offerRef", "bonusCoinUnits"])) {
    return jsonError(400, "invalid_body",
      "request body must contain exactly: offerRef, bonusCoinUnits");
  }
  if (typeof parsed.offerRef !== "string" || !OFFER_REF.test(parsed.offerRef)
      || !isValidBonusCoinUnits(parsed.bonusCoinUnits)) {
    return jsonError(400, "invalid_body",
      "offerRef / bonusCoinUnits out of range");
  }
  try {
    const result = await publishRechargeBonusPolicyIsolated({
      db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.mode,
      offerRef: parsed.offerRef, bonusCoinUnits: parsed.bonusCoinUnits,
      actorRef: authed.actor?.subject ?? null,
    });
    return jsonResponse(200, { rechargeBonusPolicy: result });
  } catch (error) {
    return domainError(error);
  }
}
