// Admin Cognito access-token verifier (BWH side).
//
// Yi ruling 2026-12-09: the Admin login page goes through the AWS
// identity cloud (flylink-cognito-admin-prod, Tokyo, MFA ON, admin-only
// account creation). The browser logs in with SRP + TOTP and presents
// the Cognito access token as a Bearer credential on /api/admin* calls.
// This module verifies that token against the pool JWKS and an explicit
// subject allowlist; it never sees a password and stores nothing.
//
// Configuration (env, all optional with production defaults):
//   COGNITO_ADMIN_ISSUER     pool issuer URL
//   COGNITO_ADMIN_CLIENT_IDS comma-separated client ids
//   COGNITO_ADMIN_SUBJECTS   comma-separated allowed Cognito subs
// Setting any of them to an empty/invalid value fails closed.

import { createPublicKey, verify as cryptoVerify } from "node:crypto";

export const ADMIN_COGNITO_DEFAULTS = Object.freeze({
  issuer: "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_GwSkQ8ZQV",
  clientIds: ["4lrp82n6hl4i9145tut175fpv4"],
  subjects: ["47d4ca48-3011-70f2-57f4-039113b92f28"],
});

const ISSUER_PATTERN = /^https:\/\/cognito-idp\.[a-z]{2}(?:-[a-z]+)+-\d\.amazonaws\.com\/[A-Za-z0-9_-]+$/;
const CACHE_MS = 300000;
const CLOCK_SKEW_S = 60;
let jwksCache = null;

function parseList(raw, fallback) {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string") return null;
  const items = raw.split(",").map((x) => x.trim()).filter(Boolean);
  return items.length ? items : null;
}

export function resolveAdminCognitoConfig(env = process.env) {
  const issuer = env.COGNITO_ADMIN_ISSUER ?? ADMIN_COGNITO_DEFAULTS.issuer;
  const clientIds = parseList(env.COGNITO_ADMIN_CLIENT_IDS, ADMIN_COGNITO_DEFAULTS.clientIds);
  const subjects = parseList(env.COGNITO_ADMIN_SUBJECTS, ADMIN_COGNITO_DEFAULTS.subjects);
  if (typeof issuer !== "string" || !ISSUER_PATTERN.test(issuer) || !clientIds || !subjects) {
    return null;
  }
  return { issuer, clientIds: new Set(clientIds), subjects: new Set(subjects) };
}

function decodeJsonSegment(segment) {
  const parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid");
  return parsed;
}

async function fetchJwks(issuer, fetchImpl) {
  if (jwksCache && jwksCache.issuer === issuer && jwksCache.expires > Date.now()) {
    return jwksCache.keys;
  }
  const response = await fetchImpl(`${issuer}/.well-known/jwks.json`, {
    method: "GET", redirect: "manual", headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error("jwks_unavailable");
  const data = await response.json();
  if (!Array.isArray(data.keys) || !data.keys.length || data.keys.length > 20) {
    throw new Error("jwks_unavailable");
  }
  const keys = new Map();
  for (const jwk of data.keys) {
    if (jwk.kty !== "RSA" || jwk.alg !== "RS256" || jwk.use !== "sig"
      || typeof jwk.kid !== "string" || !jwk.kid) throw new Error("jwks_unavailable");
    keys.set(jwk.kid, createPublicKey({ key: jwk, format: "jwk" }));
  }
  jwksCache = { issuer, keys, expires: Date.now() + CACHE_MS };
  return keys;
}

export function resetAdminCognitoJwksCacheForTests() {
  jwksCache = null;
}

// Returns a session summary in the legacy Admin session shape, or null
// for any failure (fail closed, no distinction exposed to callers).
export async function verifyAdminCognitoBearer(authorization, {
  env = process.env,
  fetchImpl = fetch,
  nowMs = Date.now(),
} = {}) {
  try {
    const config = resolveAdminCognitoConfig(env);
    if (!config || typeof authorization !== "string" || authorization.length > 8192) return null;
    const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization);
    if (!match) return null;
    const [headerSeg, payloadSeg, signatureSeg] = match[1].split(".");
    const header = decodeJsonSegment(headerSeg);
    const claims = decodeJsonSegment(payloadSeg);
    if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) return null;
    const nowS = Math.floor(nowMs / 1000);
    if (claims.iss !== config.issuer || claims.token_use !== "access") return null;
    if (typeof claims.sub !== "string" || !config.subjects.has(claims.sub)) return null;
    if (typeof claims.client_id !== "string" || !config.clientIds.has(claims.client_id)) return null;
    if (!Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)
      || !Number.isSafeInteger(claims.auth_time)) return null;
    if (claims.exp <= nowS - CLOCK_SKEW_S || claims.iat > nowS + CLOCK_SKEW_S
      || claims.auth_time > nowS + CLOCK_SKEW_S || claims.exp - claims.iat > 3600) return null;
    const keys = await fetchJwks(config.issuer, fetchImpl);
    const key = keys.get(header.kid);
    if (!key) return null;
    const valid = cryptoVerify(
      "RSA-SHA256",
      Buffer.from(`${headerSeg}.${payloadSeg}`),
      key,
      Buffer.from(signatureSeg, "base64url"),
    );
    if (!valid) return null;
    return {
      sessionRef: `cognito-admin:${claims.sub}`,
      operatorRef: `cognito-admin:${claims.sub}`,
      authMethod: "totp",
      status: "active",
      issuedAt: new Date(claims.auth_time * 1000).toISOString(),
      expiresAt: new Date(claims.exp * 1000).toISOString(),
    };
  } catch {
    return null;
  }
}
