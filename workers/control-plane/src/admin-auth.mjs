// Admin authentication: AWS Cognito (flylink-cognito-admin-prod) serves
// the Worker directly, replacing the former Auth0 BFF. The browser logs
// in to the Admin pool with SRP + forced TOTP (pool MFA is ON and only
// administrators can create accounts), then presents the Cognito access
// token as a Bearer credential. The Worker verifies the token
// (cognito-verifier.mjs, surface "admin"), resolves the D1 identity
// binding (issuer_ref "cognito-admin", subject = Cognito sub) to the
// internal account, and requires that account to be active. No provider
// token is stored; there is no cookie session and no BWH/Auth0 bridge.
//
// Money writes additionally require a fresh authentication: the token
// auth_time (the moment password + TOTP completed; refresh keeps the
// original auth_time) must be within MFA_MAX_AGE_MS. Cognito access
// tokens do not attest MFA in amr/acr, so pool-level MFA ON plus fresh
// auth_time is the MFA evidence; a refreshed token alone cannot extend
// money-write authority beyond the fresh window.

import { verifyCognitoAccessToken } from "./cognito-verifier.mjs";
import { AccountRepository } from "./repositories/account-repository.mjs";
import { IdentityBindingRepository } from "./repositories/identity-binding-repository.mjs";
import { resolveSupportCapabilitiesAndRole } from "./support-capabilities.mjs";

const MFA_MAX_AGE_MS = 15 * 60 * 1000;

function response(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function adminConfigured(env) {
  return typeof env?.COGNITO_ADMIN_ISSUER === "string" && env.COGNITO_ADMIN_ISSUER.length > 0
    && typeof env?.COGNITO_ADMIN_CLIENT_IDS === "string" && env.COGNITO_ADMIN_CLIENT_IDS.length > 0;
}

// Returns { actor } on success or { response } fail-closed. The actor
// carries the wallet.write scope minted by the active cognito-admin
// binding (super-admin capability, mirroring the BWH admin model) —
// EXCEPT a support_agent (FL-SUPPORT-CENTER-002 B-04):客服 never
// inherits wallet.write, so an account whose bound metadata role is
// support_agent gets no wallet scope and requireAdminMoneySession
// refuses it. Role read failure fails closed (503), never mints.
export async function authenticateAdmin(request, env, options = {}) {
  if (!adminConfigured(env) || !env?.CONTROL_DB) {
    return { response: response(503, { error: { code: "admin_auth_unavailable" } }) };
  }
  let verified;
  try {
    verified = await verifyCognitoAccessToken(request, env, "admin", options);
  } catch {
    return { response: response(401, { error: { code: "unauthorized" } }) };
  }
  let resolved;
  try {
    resolved = await new IdentityBindingRepository(env.CONTROL_DB).resolve({
      issuerRef: "cognito-admin",
      subjectRef: verified.subject,
    });
  } catch {
    return { response: response(503, { error: { code: "admin_auth_unavailable" } }) };
  }
  if (resolved.outcome !== "resolved") {
    return { response: response(403, { error: { code: "identity_not_bound" } }) };
  }
  let account;
  try {
    account = await new AccountRepository(env.CONTROL_DB).findById(resolved.accountRef);
  } catch {
    return { response: response(503, { error: { code: "admin_auth_unavailable" } }) };
  }
  if (!account || account.status !== "active") {
    return { response: response(403, { error: { code: "identity_not_bound" } }) };
  }
  let supportRole;
  try {
    ({ role: supportRole } = await resolveSupportCapabilitiesAndRole(
      env.CONTROL_DB, resolved.accountRef));
  } catch {
    return { response: response(503, { error: { code: "admin_auth_unavailable" } }) };
  }
  return {
    actor: {
      surface: "admin",
      issuer: verified.issuer,
      subject: verified.subject,
      clientId: verified.clientId,
      accountRef: resolved.accountRef,
      bindingId: resolved.bindingId,
      scopes: supportRole === "support_agent" ? [] : ["wallet.write"],
      supportRole,
      authTime: verified.authTime,
      issuedAt: verified.issuedAt,
      expiresAt: verified.expiresAt,
    },
  };
}

function sessionBody(actor, now) {
  return {
    authenticated: true,
    actor: { surface: "admin", accountRef: actor.accountRef, scopes: actor.scopes },
    authTime: actor.authTime,
    expiresAt: new Date(actor.expiresAt * 1000).toISOString(),
    mfaFresh: Number.isSafeInteger(actor.authTime)
      && now - actor.authTime * 1000 <= MFA_MAX_AGE_MS
      && actor.authTime * 1000 <= now + 60000,
  };
}

// GET /v1/auth/admin/identity and POST /v1/auth/admin/session: verify
// the presented Cognito Admin access token and report the session.
export async function getAdminSession(request, env, options = {}) {
  if (request.method !== "GET" && request.method !== "POST") {
    return response(405, { error: { code: "method_not_allowed" } });
  }
  const now = options.now ?? Date.now();
  const result = await authenticateAdmin(request, env, options);
  if (result.response) return result.response;
  return response(200, sessionBody(result.actor, now));
}

// Logout is client-side (discard + revoke refresh token at Cognito);
// the Worker holds no session state to revoke.
export async function logoutAdminSession(request, env) {
  if (request.method !== "POST") {
    return response(405, { error: { code: "method_not_allowed" } });
  }
  if (!adminConfigured(env)) {
    return response(503, { error: { code: "admin_auth_unavailable" } });
  }
  return response(200, { ok: true });
}

function isFreshAuthentication(actor, now) {
  return Number.isSafeInteger(actor.authTime)
    && actor.authTime * 1000 <= now + 60000
    && now - actor.authTime * 1000 <= MFA_MAX_AGE_MS;
}

// Admin fresh-MFA authorization WITHOUT the wallet.write scope: a
// verified Cognito Admin token with an active cognito-admin binding
// and fresh authentication (password + TOTP within MFA_MAX_AGE_MS).
// Domain capability checks stay with the caller (e.g. giftcard.write
// / giftcard.read in giftcard-routes.mjs). This exists so a
// support_agent who also holds an explicit domain grant is not
// forced to choose between客服 capability and that domain: B-04
// mints support_agent empty scopes (never wallet.write), and
// borrowing wallet.write for a non-wallet domain would couple the
// two authorizations. It grants no money authority by itself.
export async function requireAdminFreshSession(request, env, options = {}) {
  const now = options.now ?? Date.now();
  const result = await authenticateAdmin(request, env, options);
  if (result.response) return result;
  if (!isFreshAuthentication(result.actor, now)) {
    return { response: response(403, { error: { code: "admin_fresh_mfa_required" } }) };
  }
  return { actor: result.actor };
}

// Admin money-write authorization: a verified Cognito Admin token with
// an active cognito-admin binding, the wallet.write scope, and fresh
// authentication (password + TOTP within MFA_MAX_AGE_MS).
export async function requireAdminMoneySession(request, env, options = {}) {
  const now = options.now ?? Date.now();
  const result = await authenticateAdmin(request, env, options);
  if (result.response) return result;
  const { actor } = result;
  if (!isFreshAuthentication(actor, now) || !actor.scopes.includes("wallet.write")) {
    return { response: response(403, { error: { code: "admin_money_forbidden" } }) };
  }
  return { actor };
}

export const ADMIN_AUTH_POLICY = Object.freeze({
  provider: "aws-cognito",
  mfaMaxAgeMs: MFA_MAX_AGE_MS,
  session: "bearer-access-token-no-cookie",
});
