// Account-level Ads consent write surface (2026-12-14 audit P1-2):
// POST /v1/me/ads-consent records the bound account's decision in
// the same D1 table the GET read surface projects
// (platform_ads_consent_decisions, migration 0032), so read and
// write can never disagree about which store is authoritative.
//
// Identity: Cognito Bearer -> D1 identity binding -> account, via
// the identical authenticatePortalAccount gate as the read routes.
// The account is never taken from the request: the body carries
// exactly { decision: "granted" | "denied" } and nothing else.
//
// Semantics mirror the legacy BWH store
// (server/services/platform/ads-consent-store.mjs): granted sets
// ad_user_data=1, denied sets ad_user_data=0, ad_personalization is
// structurally 0, updated_at is epoch milliseconds. The upsert is
// idempotent: replaying the same decision leaves the row (including
// updated_at) unchanged, so retries and double-clicks are safe
// without an idempotency key. Server-side conversion submission
// stays fail-closed: anything other than a granted row authorizes
// nothing, exactly as before this write surface existed.
//
// The write runs behind the shared business write gate (production
// authority/epoch verification, synthetic rehearsal mode) and one
// epoch-fenced D1 batch, like every other production write route.
// No per-domain flag is added: the deployment bindings are inherited
// unchanged, and a closed gate fails closed with 503 and zero
// writes rather than recording a decision it cannot fence.

import { authenticatePortalAccount } from "./business-read-routes.mjs";
import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import { createEpochFencedD1Global } from "./epoch-fenced-d1.mjs";

const MAX_BODY_BYTES = 4096;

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

function projectConsentRow(row) {
  return {
    decision: row.decision,
    adUserData: row.ad_user_data === null ? null : Boolean(row.ad_user_data),
    adPersonalization: row.ad_personalization === null
      ? null : Boolean(row.ad_personalization),
    updatedAt: row.updated_at,
  };
}

export async function handleRecordMyAdsConsent(request, env, options) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  if ([...new URL(request.url).searchParams.keys()].length !== 0) {
    return jsonError(400, "invalid_query", "query is invalid");
  }
  let gate;
  try {
    gate = await resolveMoneyWriteGate(env, { allowProduction: true });
  } catch {
    return jsonError(503, "ads_consent_unavailable", "ads consent is unavailable");
  }
  const auth = options?.authenticator
    ? await options.authenticator(request, env)
    : await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth.response;
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return jsonError(413, "ads_consent_invalid", "request body is too large");
  }
  let parsed;
  try { parsed = JSON.parse(rawBody); } catch { parsed = null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
      || Object.keys(parsed).length !== 1
      || !Object.hasOwn(parsed, "decision")
      || (parsed.decision !== "granted" && parsed.decision !== "denied")) {
    return jsonError(400, "ads_consent_invalid",
      "body must be exactly { decision: \"granted\" | \"denied\" }");
  }
  const decision = parsed.decision;
  const at = Number.isSafeInteger(options?.nowMs) ? options.nowMs : Date.now();
  try {
    const fenced = createEpochFencedD1Global(env.CONTROL_DB, gate.epoch);
    await fenced.prepare(
      `INSERT INTO platform_ads_consent_decisions
         (account_ref, decision, ad_user_data, ad_personalization, updated_at)
       VALUES (?, ?, ?, 0, ?)
       ON CONFLICT(account_ref) DO UPDATE SET
         decision = excluded.decision,
         ad_user_data = excluded.ad_user_data,
         ad_personalization = 0,
         updated_at = CASE
           WHEN platform_ads_consent_decisions.decision = excluded.decision
           THEN platform_ads_consent_decisions.updated_at
           ELSE excluded.updated_at END`,
    ).bind(auth.account.id, decision, decision === "granted" ? 1 : 0, at).run();
    const row = await env.CONTROL_DB.prepare(
      `SELECT decision, ad_user_data, ad_personalization, updated_at
         FROM platform_ads_consent_decisions WHERE account_ref = ?`,
    ).bind(auth.account.id).first();
    if (!row || row.decision !== decision) {
      return jsonError(503, "ads_consent_unavailable", "ads consent is unavailable");
    }
    return jsonResponse(200, { consent: projectConsentRow(row) });
  } catch {
    return jsonError(503, "ads_consent_unavailable", "ads consent is unavailable");
  }
}
