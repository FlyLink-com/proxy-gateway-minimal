// AWS Cognito access-token verifier for the Worker control plane.
//
// Architecture (Yi, 2026-12-08): the AWS identity cloud serves the Worker
// control plane directly. There is deliberately NO BWH identity
// integration and NO BWH session bridge: Cognito proves the external
// identity, this module verifies the token, and the D1 identity binding
// (issuer_ref 'cognito-portal' / 'cognito-admin') resolves the internal
// account. Business routes live in the Worker against D1.
//
// Cognito access-token shape differs from Auth0: the client is carried in
// `client_id` (not `azp`), `token_use` must be 'access', `aud` is absent
// unless a resource server is configured, and the issuer is
// https://cognito-idp.<region>.amazonaws.com/<userPoolId> with JWKS at
// <issuer>/.well-known/jwks.json. Every check fails closed with a generic
// 'unauthorized' error; claim values never leak into errors or logs.

const MAX_JWT_BYTES = 8192;
const MAX_JWKS_BYTES = 65536;
const MAX_JWKS_KEYS = 20;
const CACHE_MS = 300000;
const CLOCK_SKEW_S = 60;
const DEFAULT_MAX_LIFETIME_S = 7200;
const UNKNOWN_KID_REFRESH_COOLDOWN_MS = 15000;
const ISSUER_PATTERN = /^https:\/\/cognito-idp\.[a-z]{2}(?:-[a-z]+)+-\d\.amazonaws\.com\/[A-Za-z0-9_-]+$/;
const SUBJECT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._|:/-]{0,191}$/;
// Cognito JWKS kids are standard-base64 strings and may contain '+', '/',
// and '=' padding (observed on the production pool 2026-12-08); accept the
// union of the standard-base64 and base64url alphabets, nothing else.
const KID_PATTERN = /^[A-Za-z0-9+/=_-]+$/;
const caches = new Map();
const inflight = new Map();
const unknownKidRefreshAt = new Map();
const textDecoder = new TextDecoder("utf-8", { fatal: true });
const textEncoder = new TextEncoder();

const configs = {
  portal: {
    issuer: "COGNITO_PORTAL_ISSUER",
    clients: "COGNITO_PORTAL_CLIENT_IDS",
    audience: "COGNITO_PORTAL_AUDIENCE",
    scope: "COGNITO_PORTAL_REQUIRED_SCOPE",
    requireMfa: "COGNITO_PORTAL_REQUIRE_MFA",
  },
  admin: {
    issuer: "COGNITO_ADMIN_ISSUER",
    clients: "COGNITO_ADMIN_CLIENT_IDS",
    audience: "COGNITO_ADMIN_AUDIENCE",
    scope: "COGNITO_ADMIN_REQUIRED_SCOPE",
    requireMfa: "COGNITO_ADMIN_REQUIRE_MFA",
  },
};

export class CognitoGatewayError extends Error {
  constructor() { super("unauthorized"); this.name = "CognitoGatewayError"; }
}
function deny() { throw new CognitoGatewayError(); }
function nonblank(v, max = 256) {
  return typeof v === "string" && v.length > 0 && v.length <= max && v.trim() === v;
}

function safeJson(bytes) {
  // Reject duplicate object member names rather than allowing
  // JSON.parse last-key-wins (same scanner discipline as oidc-gateway).
  const s = textDecoder.decode(bytes);
  let i = 0;
  function ws() { while (/\s/.test(s[i] ?? "")) i++; }
  function str() {
    const start = i++;
    while (i < s.length) {
      if (s[i] === "\\") { i += 2; continue; }
      if (s[i++] === '"') return JSON.parse(s.slice(start, i));
    }
    deny();
  }
  function value() {
    ws();
    if (s[i] === "{") {
      i++; const keys = new Set(); ws();
      if (s[i] === "}") { i++; return; }
      while (i < s.length) {
        ws(); if (s[i] !== '"') deny();
        const key = str(); if (keys.has(key)) deny(); keys.add(key);
        ws(); if (s[i++] !== ":") deny();
        value(); ws();
        const delim = s[i++]; if (delim === "}") return;
        if (delim !== ",") deny();
      }
      deny();
    }
    if (s[i] === "[") {
      i++; ws(); if (s[i] === "]") { i++; return; }
      while (i < s.length) {
        value(); ws(); const delim = s[i++]; if (delim === "]") return;
        if (delim !== ",") deny();
      }
      deny();
    }
    if (s[i] === '"') { str(); return; }
    while (i < s.length && !/[\s,\]}]/.test(s[i])) i++;
  }
  try {
    value(); ws(); if (i !== s.length) deny();
    const parsed = JSON.parse(s);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) deny();
    return parsed;
  } catch { deny(); }
}

function b64url(s, max = MAX_JWT_BYTES) {
  if (typeof s !== "string" || s.length < 1 || s.length > max || !/^[A-Za-z0-9_-]+$/.test(s)) deny();
  try {
    const normalized = s.replace(/-/g, "+").replace(/_/g, "/");
    const b64 = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(b64);
    const canonical = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    if (canonical !== s) deny();
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch { deny(); }
}

function readConfiguration(env, surface) {
  const names = configs[surface];
  if (!names || !env) deny();
  const issuer = env[names.issuer];
  const clientsRaw = env[names.clients];
  if (!nonblank(issuer, 1024) || !ISSUER_PATTERN.test(issuer)) deny();
  if (!nonblank(clientsRaw, 2048)) deny();
  const clients = clientsRaw.split(",").map((x) => x.trim());
  if (!clients.length
    || clients.some((x) => !/^[A-Za-z0-9_-]{3,256}$/.test(x))
    || new Set(clients).size !== clients.length) deny();
  // A shared surface identity would make a cross-surface (cross-pool)
  // mistake difficult to see: portal and admin must not share an issuer
  // or a client id.
  const other = surface === "portal" ? "admin" : "portal";
  if (env[configs[other].issuer] === issuer) deny();
  const otherClientsRaw = env[configs[other].clients];
  if (typeof otherClientsRaw === "string") {
    const otherClients = new Set(otherClientsRaw.split(",").map((x) => x.trim()));
    if (clients.some((x) => otherClients.has(x))) deny();
  }
  const audience = env[names.audience];
  if (audience !== undefined && !nonblank(audience, 512)) deny();
  const requiredScope = env[names.scope];
  if (requiredScope !== undefined
    && (!nonblank(requiredScope, 512) || !/^[A-Za-z0-9:_./-]+(?: [A-Za-z0-9:_./-]+)*$/.test(requiredScope))) deny();
  const requireMfaRaw = env[names.requireMfa];
  if (requireMfaRaw !== undefined && requireMfaRaw !== "true" && requireMfaRaw !== "false") deny();
  const maxRaw = env.COGNITO_MAX_TOKEN_LIFETIME_SECONDS;
  const maxLifetime = maxRaw === undefined ? DEFAULT_MAX_LIFETIME_S : Number(maxRaw);
  if (!Number.isSafeInteger(maxLifetime) || maxLifetime < 60 || maxLifetime > 86400) deny();
  return {
    issuer,
    clients: new Set(clients),
    audience: audience ?? null,
    requiredScopes: requiredScope ? requiredScope.split(" ") : [],
    requireMfa: requireMfaRaw === "true",
    maxLifetime,
  };
}

function validJwk(jwk) {
  if (!jwk || typeof jwk !== "object" || Array.isArray(jwk)) deny();
  if (!nonblank(jwk.kid, 128) || !KID_PATTERN.test(jwk.kid)
    || jwk.kty !== "RSA" || jwk.alg !== "RS256" || jwk.use !== "sig") deny();
  if (["d", "p", "q", "dp", "dq", "qi", "oth", "k"].some((x) => x in jwk)) deny();
  if (jwk.key_ops !== undefined
    && (!Array.isArray(jwk.key_ops) || jwk.key_ops.length !== 1 || jwk.key_ops[0] !== "verify")) deny();
  const n = b64url(jwk.n, 1500);
  const e = b64url(jwk.e, 12);
  const exponent = e.reduce((number, byte) => number * 256 + byte, 0);
  if (n.length < 256 || n.length > 1024 || e.length < 1 || e.length > 4
    || exponent < 3 || (exponent & 1) === 0) deny();
}

async function fetchJwks(issuer, fetcher) {
  const response = await fetcher(`${issuer}/.well-known/jwks.json`, {
    method: "GET", redirect: "manual", headers: { accept: "application/json" },
  });
  if (!response.ok) deny();
  if (Number(response.headers.get("content-length")) > MAX_JWKS_BYTES) deny();
  let bytes;
  if (response.body) {
    const reader = response.body.getReader(); const chunks = []; let count = 0;
    try {
      while (true) {
        const { value, done } = await reader.read(); if (done) break;
        count += value.length; if (count > MAX_JWKS_BYTES) deny(); chunks.push(value);
      }
      bytes = new Uint8Array(count); let p = 0;
      for (const chunk of chunks) { bytes.set(chunk, p); p += chunk.length; }
    } finally { reader.releaseLock(); }
  } else {
    bytes = textEncoder.encode(await response.text());
    if (bytes.length > MAX_JWKS_BYTES) deny();
  }
  const data = safeJson(bytes);
  if (!Array.isArray(data.keys) || !data.keys.length || data.keys.length > MAX_JWKS_KEYS) deny();
  const keys = new Map();
  for (const jwk of data.keys) {
    validJwk(jwk);
    if (keys.has(jwk.kid)) deny();
    keys.set(jwk.kid, { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true });
  }
  return keys;
}

async function getKeys(issuer, fetcher, force = false) {
  const cached = caches.get(issuer);
  if (!force && cached && cached.expires > Date.now()) return cached.keys;
  if (!inflight.has(issuer)) {
    const refresh = (async () => {
      const keys = await fetchJwks(issuer, fetcher);
      caches.set(issuer, { keys, expires: Date.now() + CACHE_MS });
      return keys;
    })();
    inflight.set(issuer, refresh);
    refresh.finally(() => { if (inflight.get(issuer) === refresh) inflight.delete(issuer); }).catch(() => {});
  }
  return inflight.get(issuer);
}

async function refreshForUnknownKid(issuer, fetcher) {
  if (inflight.has(issuer)) return getKeys(issuer, fetcher, true);
  const last = unknownKidRefreshAt.get(issuer) ?? 0;
  if (Date.now() - last < UNKNOWN_KID_REFRESH_COOLDOWN_MS) {
    return caches.get(issuer)?.keys ?? new Map();
  }
  unknownKidRefreshAt.set(issuer, Date.now());
  return getKeys(issuer, fetcher, true);
}

function jwtFromRequest(request) {
  const header = request.headers.get("authorization");
  if (!header || header.length > MAX_JWT_BYTES + 7) deny();
  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(header);
  if (!match || match[1].length > MAX_JWT_BYTES) deny();
  const [h, p, s] = match[1].split(".");
  const parsedHeader = safeJson(b64url(h));
  if (Object.keys(parsedHeader).some((k) => !["alg", "kid", "typ"].includes(k))) deny();
  if (parsedHeader.alg !== "RS256" || !nonblank(parsedHeader.kid, 128)
    || !KID_PATTERN.test(parsedHeader.kid)
    || (parsedHeader.typ !== undefined && parsedHeader.typ !== "JWT")) deny();
  return {
    header: parsedHeader,
    claims: safeJson(b64url(p)),
    signature: b64url(s),
    signed: textEncoder.encode(`${h}.${p}`),
  };
}

function verifiedClaims(claims, config, surface, nowSeconds) {
  if (claims.iss !== config.issuer) deny();
  // ID tokens (token_use 'id') prove a login transaction; they are never
  // API bearer credentials.
  if (claims.token_use !== "access") deny();
  if (typeof claims.sub !== "string" || !SUBJECT_PATTERN.test(claims.sub)) deny();
  if (!nonblank(claims.client_id, 256) || !config.clients.has(claims.client_id)) deny();
  if (claims.azp !== undefined && claims.azp !== claims.client_id) deny();
  if (config.audience !== null) {
    const audOk = claims.aud === config.audience
      || (Array.isArray(claims.aud) && claims.aud.includes(config.audience));
    if (!audOk) deny();
  } else if (claims.aud !== undefined) {
    // Without a configured resource-server audience, an aud claim is only
    // acceptable when it names exactly this client.
    const audOk = claims.aud === claims.client_id
      || (Array.isArray(claims.aud) && claims.aud.length === 1 && claims.aud[0] === claims.client_id);
    if (!audOk) deny();
  }
  if (!Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp)
    || (claims.nbf !== undefined && !Number.isSafeInteger(claims.nbf))
    || (claims.auth_time !== undefined && !Number.isSafeInteger(claims.auth_time))) deny();
  if (claims.exp <= claims.iat || claims.exp - claims.iat > config.maxLifetime
    || claims.exp <= nowSeconds - CLOCK_SKEW_S
    || claims.iat > nowSeconds + CLOCK_SKEW_S
    || (claims.nbf !== undefined && claims.nbf > nowSeconds + CLOCK_SKEW_S)
    || (claims.auth_time !== undefined && claims.auth_time > nowSeconds + CLOCK_SKEW_S)) deny();
  let scopes = [];
  if (claims.scope !== undefined) {
    if (!nonblank(claims.scope, 4096)
      || !/^[A-Za-z0-9:_./-]+(?: [A-Za-z0-9:_./-]+)*$/.test(claims.scope)) deny();
    scopes = [...new Set(claims.scope.split(" "))];
  }
  for (const required of config.requiredScopes) {
    if (!scopes.includes(required)) deny();
  }
  // MFA evidence: Cognito does not attest MFA in every access token.
  // Only an explicit amr 'mfa' entry or acr 'mfa' counts; absence is
  // reported as not satisfied, never assumed. Surfaces that require MFA
  // (COGNITO_<SURFACE>_REQUIRE_MFA=true) fail closed without evidence.
  let authenticationMethods = [];
  if (claims.amr !== undefined) {
    if (!Array.isArray(claims.amr) || claims.amr.length > 16
      || claims.amr.some((x) => typeof x !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(x))) deny();
    authenticationMethods = [...new Set(claims.amr)];
  }
  if (claims.acr !== undefined && !nonblank(claims.acr, 128)) deny();
  const mfaSatisfied = authenticationMethods.includes("mfa") || claims.acr === "mfa";
  if (config.requireMfa && !mfaSatisfied) deny();
  return {
    surface,
    issuer: config.issuer,
    subject: claims.sub,
    clientId: claims.client_id,
    scopes,
    authenticationMethods,
    mfaSatisfied,
    issuedAt: claims.iat,
    expiresAt: claims.exp,
    authTime: claims.auth_time ?? null,
  };
}

/** Verify exactly one surface; the caller must select surface from a fixed route. */
export async function verifyCognitoAccessToken(request, env, surface, {
  fetcher = fetch,
  nowSeconds = Math.floor(Date.now() / 1000),
} = {}) {
  try {
    const config = readConfiguration(env, surface);
    const token = jwtFromRequest(request);
    // Cheap claim checks are preliminary; nothing is trusted until the
    // signature verifies against the pool JWKS.
    const actor = verifiedClaims(token.claims, config, surface, nowSeconds);
    let keys = await getKeys(config.issuer, fetcher);
    let jwk = keys.get(token.header.kid);
    if (!jwk) {
      keys = await refreshForUnknownKid(config.issuer, fetcher);
      jwk = keys.get(token.header.kid);
    }
    if (!jwk) deny();
    const key = await crypto.subtle.importKey(
      "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"],
    );
    const valid = await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" }, key, token.signature, token.signed,
    );
    if (!valid) deny();
    return actor;
  } catch { deny(); }
}

// Testing-only reset to keep isolated fixtures deterministic.
export function resetCognitoJwksCacheForTests() {
  caches.clear(); inflight.clear(); unknownKidRefreshAt.clear();
}
