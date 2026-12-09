// Portal Cognito authentication client (identity sync-cut, Draft).
//
// Target chain (see identity-prep-frontend-2026-12-08.md):
//   1. bootstrap client USER_PASSWORD_AUTH first login (hash-imported
//      users only, first time); bootstrap tokens are discarded.
//   2. main client SRP login in the same interaction.
//   3. access token (5 min) held in memory only; refresh token kept in
//      localStorage for renewal (persistent login); logout revokes + clears.
//   4. business reads go same-origin to the BFF read proxy
//      (/api/read/v1/*) with the access token as Bearer; the browser
//      never holds the relay ingress key or Access credentials.
//
// Wiring (identity sync-cut): the login page reaches this module only
// when VITE_PORTAL_COGNITO_LOGIN_ENABLED=true at build time. Default
// off keeps BWH password-session login exactly as before; flipping the
// flag is part of the identity switch, together with registration
// closure (option A) and the BFF ingress key on the server.
import {
  AuthenticationDetails,
  CognitoRefreshToken,
  CognitoUser,
  CognitoUserPool,
} from "amazon-cognito-identity-js";

export const PORTAL_COGNITO_CONFIG = Object.freeze({
  region: "ap-northeast-1",
  userPoolId: "ap-northeast-1_k52Oj4Qhc",
  mainClientId: "bdajqt4ifjkb5cfmlsn9emtv4",
  bootstrapClientId: "2tpmd7u9phuh5bgddibtumeaps",
});

export function isPortalCognitoLoginEnabled(
  env: { VITE_PORTAL_COGNITO_LOGIN_ENABLED?: unknown } = import.meta.env as { VITE_PORTAL_COGNITO_LOGIN_ENABLED?: unknown },
): boolean {
  return env.VITE_PORTAL_COGNITO_LOGIN_ENABLED === "true"
    || env.VITE_PORTAL_COGNITO_LOGIN_ENABLED === true;
}

const REFRESH_STORAGE_KEY = "portal-cognito-refresh-v1";
const EMAIL_STORAGE_KEY = "portal-cognito-email-v1";


// Persistent login: refresh token + email live in localStorage so a
// refresh / browser restart keeps the session (refresh validity 30d);
// sessionStorage values from older builds are migrated on read.
// Logout clears both storages.
function readPersistent(key: string): string | null {
  try {
    const value = localStorage.getItem(key);
    if (value) return value;
  } catch { /* fall through */ }
  try {
    const legacy = sessionStorage.getItem(key);
    if (legacy) {
      try { localStorage.setItem(key, legacy); sessionStorage.removeItem(key); } catch { /* keep legacy */ }
      return legacy;
    }
  } catch { /* ignore */ }
  return null;
}
function writePersistent(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* memory only */ }
  try { sessionStorage.removeItem(key); } catch { /* ignore */ }
}
function removePersistent(key: string): void {
  try { localStorage.removeItem(key); } catch { /* ignore */ }
  try { sessionStorage.removeItem(key); } catch { /* ignore */ }
}

export function readStoredPortalCognitoEmail(): string | null {
  return readPersistent(EMAIL_STORAGE_KEY);
}

export class PortalCognitoChallengeError extends Error {
  readonly challengeName: string;
  constructor(challengeName: string) {
    super(`cognito_challenge:${challengeName}`);
    this.challengeName = challengeName;
  }
}

export interface PortalCognitoSession {
  accessToken: string;
  expiresAtMs: number;
}

type FetchLike = typeof fetch;

function cognitoEndpoint(region: string): string {
  return `https://cognito-idp.${region}.amazonaws.com/`;
}

/** Bootstrap first login; returns nothing usable by design. */
export async function bootstrapFirstLogin(
  email: string,
  password: string,
  fetchImpl: FetchLike = fetch,
  config = PORTAL_COGNITO_CONFIG,
): Promise<void> {
  const response = await fetchImpl(cognitoEndpoint(config.region), {
    method: "POST",
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": "AWSCognitoIdentityProviderService.InitiateAuth",
    },
    body: JSON.stringify({
      AuthFlow: "USER_PASSWORD_AUTH",
      ClientId: config.bootstrapClientId,
      AuthParameters: { USERNAME: email, PASSWORD: password },
    }),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    ChallengeName?: string;
    __type?: string;
  };
  if (!response.ok) {
    throw new Error(`bootstrap_login_failed:${payload.__type ?? response.status}`);
  }
  if (payload.ChallengeName) {
    throw new PortalCognitoChallengeError(payload.ChallengeName);
  }
  // AuthenticationResult intentionally discarded: the bootstrap client
  // is not in the Worker allowlist; SRP on the main client follows.
}

function mainPool(config = PORTAL_COGNITO_CONFIG): CognitoUserPool {
  return new CognitoUserPool({
    UserPoolId: config.userPoolId,
    ClientId: config.mainClientId,
  });
}

/** SRP login on the main client. */
export function srpLogin(
  email: string,
  password: string,
  config = PORTAL_COGNITO_CONFIG,
): Promise<PortalCognitoSession> {
  const user = new CognitoUser({ Username: email, Pool: mainPool(config) });
  const details = new AuthenticationDetails({
    Username: email,
    Password: password,
  });
  return new Promise((resolve, reject) => {
    user.authenticateUser(details, {
      onSuccess(session) {
        const refresh = session.getRefreshToken().getToken();
        try {
          writePersistent(REFRESH_STORAGE_KEY, refresh);
          writePersistent(EMAIL_STORAGE_KEY, email);
        } catch {
          // Storage unavailable: session lives in memory only.
        }
        resolve({
          accessToken: session.getAccessToken().getJwtToken(),
          expiresAtMs: session.getAccessToken().getExpiration() * 1000,
        });
      },
      onFailure(error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      },
      totpRequired() {
        reject(new PortalCognitoChallengeError("SOFTWARE_TOKEN_MFA"));
      },
      newPasswordRequired() {
        reject(new PortalCognitoChallengeError("NEW_PASSWORD_REQUIRED"));
      },
      mfaRequired() {
        reject(new PortalCognitoChallengeError("SMS_MFA"));
      },
    });
  });
}

/**
 * Full login: bootstrap first-login attempt, then SRP. Bootstrap is
 * only needed once for hash-imported users; if it fails because the
 * user already completed first login, SRP still proceeds.
 */
export async function portalCognitoLogin(
  email: string,
  password: string,
  fetchImpl: FetchLike = fetch,
): Promise<PortalCognitoSession> {
  try {
    await bootstrapFirstLogin(email, password, fetchImpl);
  } catch (error) {
    if (error instanceof PortalCognitoChallengeError) throw error;
    // Fall through to SRP; SRP result is authoritative.
  }
  return srpLogin(email, password);
}

/** Renew the access token from the stored refresh token. */
export function refreshPortalSession(
  email: string,
  config = PORTAL_COGNITO_CONFIG,
): Promise<PortalCognitoSession> {
  const stored = readPersistent(REFRESH_STORAGE_KEY);
  if (!stored) return Promise.reject(new Error("no_refresh_token"));
  const user = new CognitoUser({ Username: email, Pool: mainPool(config) });
  return new Promise((resolve, reject) => {
    user.refreshSession(
      new CognitoRefreshToken({ RefreshToken: stored }),
      (error, session) => {
        if (error || !session) {
          reject(error instanceof Error ? error : new Error("refresh_failed"));
          return;
        }
        resolve({
          accessToken: session.getAccessToken().getJwtToken(),
          expiresAtMs: session.getAccessToken().getExpiration() * 1000,
        });
      },
    );
  });
}

export function clearPortalCognitoSession(): void {
  removePersistent(REFRESH_STORAGE_KEY);
  removePersistent(EMAIL_STORAGE_KEY);
  // Also drop the SDK's own cached tokens so logout is complete.
  for (const storage of [globalThis.localStorage, globalThis.sessionStorage]) {
    try {
      const keys: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key?.startsWith("CognitoIdentityServiceProvider.")) keys.push(key);
      }
      for (const key of keys) storage.removeItem(key);
    } catch { /* ignore */ }
  }
}

/** Same-origin BFF read proxy call; Bearer token only, no ingress key.
 *  Credentials are omitted on purpose: flag-on reads must not depend on
 *  (or be recognized by) any BWH cookie session -- no dual recognition. */
export async function portalReadFetch(
  path: string,
  accessToken: string,
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  if (!/^\/api\/read\/v1\/[a-z0-9/_\-.:]+(\?limit=[1-9]\d{0,2})?$/i.test(path)) {
    throw new Error("read_path_not_allowed");
  }
  return fetchImpl(path, {
    method: "GET",
    credentials: "omit",
    cache: "no-store",
    headers: { authorization: `Bearer ${accessToken}` },
  });
}

/** Same-origin BFF money-write proxy call (money batch). Bearer
 *  Cognito token + Idempotency-Key only, no ingress key, credentials
 *  omitted: flag-on writes go to the Worker via BFF/relay and never
 *  fall back to a BWH session (no dual write). Only the four user
 *  money writes are allowed; anything else throws before network. */
/** Self-service sign-up; Cognito sends the email verification code. */
export async function portalCognitoSignUp(
  email: string,
  password: string,
  fetchImpl: FetchLike = fetch,
  config = PORTAL_COGNITO_CONFIG,
): Promise<void> {
  const response = await fetchImpl(cognitoEndpoint(config.region), {
    method: "POST",
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": "AWSCognitoIdentityProviderService.SignUp",
    },
    body: JSON.stringify({
      ClientId: config.mainClientId,
      Username: email,
      Password: password,
      UserAttributes: [{ Name: "email", Value: email }],
    }),
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => ({}))) as { __type?: string };
    throw new Error(`cognito_signup_failed:${payload.__type ?? response.status}`);
  }
}

export async function portalCognitoConfirmSignUp(
  email: string,
  code: string,
  fetchImpl: FetchLike = fetch,
  config = PORTAL_COGNITO_CONFIG,
): Promise<void> {
  const response = await fetchImpl(cognitoEndpoint(config.region), {
    method: "POST",
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": "AWSCognitoIdentityProviderService.ConfirmSignUp",
    },
    body: JSON.stringify({
      ClientId: config.mainClientId,
      Username: email,
      ConfirmationCode: code,
    }),
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => ({}))) as { __type?: string };
    throw new Error(`cognito_confirm_failed:${payload.__type ?? response.status}`);
  }
}

export async function portalCognitoResendCode(
  email: string,
  fetchImpl: FetchLike = fetch,
  config = PORTAL_COGNITO_CONFIG,
): Promise<void> {
  const response = await fetchImpl(cognitoEndpoint(config.region), {
    method: "POST",
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": "AWSCognitoIdentityProviderService.ResendConfirmationCode",
    },
    body: JSON.stringify({ ClientId: config.mainClientId, Username: email }),
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => ({}))) as { __type?: string };
    throw new Error(`cognito_resend_failed:${payload.__type ?? response.status}`);
  }
}

export const PORTAL_WRITE_PATHS = [
  "/api/write/v1/me/checkout/quote",
  "/api/write/v1/me/checkout/confirm",
  "/api/write/v1/me/checkout/cancel",
  "/api/write/v1/me/recharge/orders",
  "/api/write/v1/me/referral/link",
  "/api/write/v1/me/subscription/generate",
  "/api/write/v1/me/subscription/reveal",
  "/api/write/v1/me/subscription/reset",
  "/api/write/v1/me/registration/provision",
] as const;

export async function portalWriteFetch(
  path: string,
  accessToken: string,
  idempotencyKey: string,
  body: Record<string, string>,
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  if (!(PORTAL_WRITE_PATHS as readonly string[]).includes(path)) {
    throw new Error("write_path_not_allowed");
  }
  if (!/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)) {
    throw new Error("write_idempotency_key_invalid");
  }
  return fetchImpl(path, {
    method: "POST",
    credentials: "omit",
    cache: "no-store",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      "idempotency-key": idempotencyKey,
    },
    body: JSON.stringify(body),
  });
}
