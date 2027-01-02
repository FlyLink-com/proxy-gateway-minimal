// Self-service registration provisioning (registration batch).
//
// Cognito owns sign-up + email verification; this route is called
// once after the new user confirms and logs in. It creates the D1
// business account and the cognito-portal identity binding for the
// verified token subject, plus the referral binding row (attributed
// when a valid referral touch token arrives via the BFF cookie
// bridge) and the coin wallet, all in the same epoch-fenced batch
// (plan C, Yi 2027-01-02: an account is born with its wallet; the
// credit paths also ensure one via
// WalletRepository.ensureWalletByAccount, so a wallet can never be
// missing at credit time). Idempotent: a subject that already has
// an active binding returns the existing account unchanged, so
// login-time retries and double submits never create a second
// account.
//
// Gate: REGISTRATION_WRITE_PRODUCTION_ENABLED="true" in production
// mode (default closed), epoch-fenced D1 batch, no BWH fallback.
// Anti-abuse: verified Cognito token only, exact single-field body,
// email digest uniqueness against existing accounts, and the pool's
// email verification + password policy upstream.

import { verifyCognitoAccessToken } from "./cognito-verifier.mjs";
import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import { createEpochFencedD1Global } from "./epoch-fenced-d1.mjs";
import { buildEnsureWalletStatement } from "./repositories/wallet-repository.mjs";
import { sha256Hex } from "./digests.mjs";

const MAX_BODY_BYTES = 4096;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const REFERRAL_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;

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

function randomRef(prefix) {
  // Lowercase hex suffix: account/binding refs must satisfy the
  // commerce reference shape (^[a-z][a-z0-9_]{2,95}$); base64url
  // mixed-case ids made every checkout quote fail validation.
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  const suffix = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${prefix}_${suffix}`;
}

function maskEmail(email) {
  const [local, domain] = email.split("@");
  const head = local.slice(0, 1);
  return `${head}***@${domain}`;
}

// POST /v1/me/registration/provision { email }
// Headers: Authorization: Bearer <Cognito access token>,
// Idempotency-Key, optional x-referral-token (BFF cookie bridge).
export async function handleRegistrationProvision(request, env, options) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  let gate;
  try {
    gate = await resolveMoneyWriteGate(env, {
      allowProduction: true,
      productionFlag: "REGISTRATION_WRITE_PRODUCTION_ENABLED",
    });
  } catch {
    return jsonError(503, "registration_unavailable", "registration is unavailable");
  }
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return jsonError(400, "invalid_body", "request body is too large");
  }
  let parsed;
  try { parsed = JSON.parse(rawBody); } catch { parsed = null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
      || Object.keys(parsed).length !== 1
      || typeof parsed.email !== "string"
      || !EMAIL_PATTERN.test(parsed.email.trim().toLowerCase())
      || parsed.email.length > 254) {
    return jsonError(400, "invalid_body", "request body must contain exactly: email");
  }
  const email = parsed.email.trim().toLowerCase();

  let actor;
  try {
    actor = options?.verifier
      ? await options.verifier(request, env)
      : await verifyCognitoAccessToken(request, env, "portal", options);
  } catch {
    return jsonError(401, "unauthorized", "a valid access token is required");
  }
  if (!actor || typeof actor.subject !== "string" || !actor.subject) {
    return jsonError(401, "unauthorized", "a valid access token is required");
  }

  const db = env.CONTROL_DB;
  const now = new Date();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  try {
    const existingBinding = await db.prepare(
      `SELECT account_id FROM platform_identity_bindings
        WHERE issuer_ref = 'cognito-portal' AND subject_ref = ? AND status = 'active'`,
    ).bind(actor.subject).first();
    if (existingBinding) {
      return jsonResponse(200, {
        registration: { status: "registered", replayed: true },
      });
    }

    const emailDigest = await sha256Hex(email);
    const duplicate = await db.prepare(
      `SELECT id FROM platform_accounts
        WHERE json_extract(metadata_json, '$.loginDigest') = ?
           OR json_extract(metadata_json, '$.contactDigest') = ?
        LIMIT 1`,
    ).bind(emailDigest, emailDigest).first();
    if (duplicate) {
      return jsonError(409, "account_already_exists", "account already exists");
    }

    const accountId = randomRef("acct");
    const bindingId = randomRef("bind");
    const metadata = {
      initialAccount: false,
      requireSecuritySetup: false,
      registrationSource: "self_service_cognito",
      singleSubscriptionOnly: true,
      subscriptionLimit: 1,
      loginRef: email,
      displayRef: email,
      displayEmailMasked: maskEmail(email),
      contactDigest: emailDigest,
      loginDigest: emailDigest,
      legalAgreementAccepted: true,
      legalAgreementAcceptedAt: nowIso,
    };

    const referralToken = request.headers.get("x-referral-token");
    const touchDigest = typeof referralToken === "string"
      && REFERRAL_TOKEN_PATTERN.test(referralToken)
      ? await sha256Hex(referralToken)
      : null;

    const fenced = createEpochFencedD1Global(db, gate.epoch);
    // Wallet in the same batch (plan C): the shared ensure
    // statement only lands when the account row above exists and
    // is active, and never twice -- so account and wallet are born
    // together or not at all, and a raced replay that somehow
    // reached this batch could not duplicate either.
    const walletStatement = buildEnsureWalletStatement({ accountId, at: nowIso });
    const statements = [
      fenced.prepare(
        `INSERT INTO platform_accounts
           (id, owner_ref, status, created_at, updated_at, metadata_json)
         VALUES (?, ?, 'active', ?, ?, ?)`,
      ).bind(accountId, accountId, nowIso, nowIso, JSON.stringify(metadata)),
      fenced.prepare(walletStatement.sql).bind(...walletStatement.args),
      fenced.prepare(
        `INSERT INTO platform_identity_bindings
           (id, account_id, issuer_ref, subject_ref, status,
            created_at_ms, updated_at_ms, revoked_at_ms)
         VALUES (?, ?, 'cognito-portal', ?, 'active', ?, ?, NULL)`,
      ).bind(bindingId, accountId, actor.subject, nowMs, nowMs),
      // Referral binding row always recorded once (unattributed when
      // no valid touch), mirroring recordReferralRegistration: a
      // replay never reassigns. Attribution resolves the touch
      // digest against active referrer profile/account and expiry.
      fenced.prepare(
        `INSERT INTO platform_referral_bindings
           (account_id, referrer_id, touch_digest, registered_at)
         SELECT ?, t.referrer_id, t.token_digest, ?
           FROM platform_referral_touches t
           JOIN platform_referral_profiles p ON p.account_id = t.referrer_id
           JOIN platform_accounts a ON a.id = p.account_id
          WHERE t.token_digest = ? AND t.observed_at <= ? AND t.expires_at > ?
            AND p.status = 'active' AND a.status = 'active'
            AND t.referrer_id <> ?
         UNION ALL
         SELECT ?, NULL, NULL, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM platform_referral_touches t
            JOIN platform_referral_profiles p ON p.account_id = t.referrer_id
            JOIN platform_accounts a ON a.id = p.account_id
            WHERE t.token_digest = ? AND t.observed_at <= ? AND t.expires_at > ?
              AND p.status = 'active' AND a.status = 'active'
              AND t.referrer_id <> ?)`,
      ).bind(
        accountId, nowIso, touchDigest, nowIso, nowIso, accountId,
        accountId, nowIso, touchDigest, nowIso, nowIso, accountId,
      ),
    ];
    await fenced.batch(statements);
    return jsonResponse(201, {
      registration: { status: "registered", replayed: false },
    });
  } catch {
    return jsonError(503, "registration_unavailable", "registration is unavailable");
  }
}
