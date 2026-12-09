// Portal referral entry writes (referral batch): link creation and
// touch capture, mirroring the BWH portal-referral router/service
// semantics (server/routes/portal-referral.mjs,
// server/services/platform/portal-referral-service.mjs).
//
// - POST /v1/me/referral/link: Cognito + D1 binding account creates
//   its referral profile exactly once (existing active profile is
//   returned unchanged; disabled is 403). Response is the portal
//   referral client contract { profile: { eligible, linkPath,
//   policy, attributionDays } }; errors are { error: "<code>" }.
// - GET /r/:code: public touch capture. A valid active code with a
//   current policy inserts one touch row (digest only) and sets the
//   __Host-PortalReferral cookie, then 303-redirects to the landing
//   page. Invalid code, missing policy, prefetch, or a closed
//   referral gate redirect with no cookie and zero writes, exactly
//   like the BWH capture returning null.
//
// Both writes require the referral production gate
// (REFERRAL_WRITE_PRODUCTION_ENABLED="true" in production mode;
// synthetic mode rehearses against the fixture D1) and run in one
// epoch-fenced D1 batch. Nothing here switches production writes
// by itself; refund/subscription/metering/Agent are untouched.

import { authenticatePortalAccount } from "./business-read-routes.mjs";
import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import { createEpochFencedD1 } from "./epoch-fenced-d1.mjs";
import { sha256Hex } from "./digests.mjs";

const REFERRAL_CODE = /^[A-Za-z0-9_-]{32}$/;
const REFERRAL_COOKIE = "__Host-PortalReferral";
const REFERRAL_LANDING_URL = "https://gccwebos.com/#new-user";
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
function referralError(status, code) {
  return jsonResponse(status, { error: code });
}
function redirect(cookie) {
  const headers = {
    location: REFERRAL_LANDING_URL,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  };
  if (cookie) headers["set-cookie"] = cookie;
  return new Response(null, { status: 303, headers });
}

// 24 random bytes as base64url is exactly the 32-char referral
// code/token shape the BWH service mints (randomBytes(24)).
function randomCode() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function validPolicy(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const {
    policyRef, version, effectiveAt, rateBps, rounding,
    attributionDays, confirmationDays,
  } = value;
  if (typeof policyRef !== "string"
      || !/^[A-Za-z0-9][A-Za-z0-9_:-]{0,127}$/.test(policyRef)
      || !Number.isSafeInteger(version) || version < 1
      || typeof effectiveAt !== "string"
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(effectiveAt)
      || !Number.isSafeInteger(rateBps) || rateBps < 1 || rateBps > 10000
      || (rounding !== "floor" && rounding !== "half_up")
      || !Number.isSafeInteger(attributionDays)
      || attributionDays < 1 || attributionDays > 365
      || !Number.isSafeInteger(confirmationDays)
      || confirmationDays < 0 || confirmationDays > 365) return null;
  return {
    policyRef, version, effectiveAt, rateBps, rounding,
    attributionDays, confirmationDays,
  };
}

async function currentPolicy(db, at) {
  const row = await db.prepare(
    `SELECT policy_json FROM platform_referral_policies
      WHERE effective_at <= ? ORDER BY effective_at DESC LIMIT 1`,
  ).bind(at).first();
  if (!row) return null;
  try { return validPolicy(JSON.parse(row.policy_json)); } catch { return null; }
}

async function gateOrNull(env) {
  try {
    return await resolveMoneyWriteGate(env, {
      allowProduction: true,
      productionFlag: "REFERRAL_WRITE_PRODUCTION_ENABLED",
    });
  } catch {
    return null;
  }
}

export async function handleCreateReferralLink(request, env, options) {
  if (request.method !== "POST") {
    return referralError(405, "referral_request_invalid");
  }
  if ([...new URL(request.url).searchParams.keys()].length !== 0) {
    return referralError(403, "referral_request_invalid");
  }
  const gate = await gateOrNull(env);
  if (!gate) return referralError(503, "referral_unavailable");
  const auth = options?.authenticator
    ? await options.authenticator(request, env)
    : await authenticatePortalAccount(request, env, options);
  if (auth.response) {
    return auth.response.status === 401
      ? referralError(401, "invalid_session")
      : referralError(403, "referral_account_ineligible");
  }
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return referralError(413, "referral_request_invalid");
  }
  let parsed;
  try { parsed = JSON.parse(rawBody); } catch { parsed = null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
      || Object.keys(parsed).length !== 0) {
    return referralError(403, "referral_request_invalid");
  }
  const accountId = auth.account.id;
  const at = new Date().toISOString();
  try {
    const existing = await env.CONTROL_DB.prepare(
      "SELECT code, status FROM platform_referral_profiles WHERE account_id = ?",
    ).bind(accountId).first();
    if (existing?.status === "disabled") {
      return referralError(403, "referral_account_ineligible");
    }
    const policy = await currentPolicy(env.CONTROL_DB, at);
    if (!policy) return referralError(503, "referral_policy_unavailable");
    if (!existing) {
      const fenced = createEpochFencedD1(env.CONTROL_DB, gate.epoch);
      await fenced.batch([
        fenced.prepare(
          `INSERT INTO platform_referral_profiles(account_id, code, status, created_at)
           SELECT ?, ?, 'active', ?
            WHERE EXISTS (SELECT 1 FROM platform_accounts
                           WHERE id = ? AND status = 'active')
              AND NOT EXISTS (SELECT 1 FROM platform_referral_profiles
                               WHERE account_id = ?)`,
        ).bind(accountId, randomCode(), at, accountId, accountId),
      ]);
    }
    const row = await env.CONTROL_DB.prepare(
      "SELECT code, status FROM platform_referral_profiles WHERE account_id = ?",
    ).bind(accountId).first();
    if (row?.status !== "active" || !REFERRAL_CODE.test(row.code ?? "")) {
      return referralError(503, "referral_unavailable");
    }
    return jsonResponse(200, {
      profile: {
        eligible: true,
        linkPath: `/r/${row.code}`,
        policy,
        attributionDays: policy.attributionDays,
      },
    });
  } catch {
    return referralError(503, "referral_unavailable");
  }
}

export async function handleReferralTouch(request, env, code) {
  if (request.method !== "GET") {
    return referralError(405, "referral_request_invalid");
  }
  // Link scanners and prefetchers must not create attribution state.
  if (request.headers.get("purpose") === "prefetch"
      || (request.headers.get("sec-purpose") ?? "").includes("prefetch")) {
    return redirect(null);
  }
  if (!REFERRAL_CODE.test(code ?? "")) return redirect(null);
  const gate = await gateOrNull(env);
  if (!gate) return redirect(null);
  const at = new Date();
  const atIso = at.toISOString();
  try {
    const policy = await currentPolicy(env.CONTROL_DB, atIso);
    if (!policy) return redirect(null);
    const token = randomCode();
    const expiresAt = new Date(
      at.getTime() + policy.attributionDays * 86_400_000).toISOString();
    const fenced = createEpochFencedD1(env.CONTROL_DB, gate.epoch);
    const [result] = await fenced.batch([
      fenced.prepare(
        `INSERT INTO platform_referral_touches
           (token_digest, referrer_id, observed_at, expires_at)
         SELECT ?, p.account_id, ?, ?
           FROM platform_referral_profiles p
           JOIN platform_accounts a ON a.id = p.account_id
          WHERE p.code = ? AND p.status = 'active' AND a.status = 'active'`,
      ).bind(await sha256Hex(token), atIso, expiresAt, code),
    ]);
    if ((result?.meta?.changes ?? 0) !== 1) return redirect(null);
    return redirect(
      `${REFERRAL_COOKIE}=${token}; Path=/; HttpOnly; Secure; `
      + `SameSite=Lax; Max-Age=${policy.attributionDays * 86400}`);
  } catch {
    return referralError(503, "referral_unavailable");
  }
}
