// Admin Cognito authentication client (Yi ruling 2026-12-09).
//
// The Admin login page goes through the AWS identity cloud:
// flylink-cognito-admin-prod (Tokyo ap-northeast-1, Essentials, email
// login, admin-only account creation, MFA ON with TOTP). The browser
// logs in with SRP; first login handles NEW_PASSWORD_REQUIRED (the
// temporary password from the Cognito invitation email) and MFA_SETUP
// (authenticator enrollment), later logins handle SOFTWARE_TOKEN_MFA.
// The access token (15 minutes) lives in memory only and is attached
// as a Bearer credential to same-origin /api/admin* and Admin money
// write calls; the refresh token (1 day) is kept in sessionStorage
// for renewal within the tab session. No BWH password/TOTP session
// and no Auth0 flow remain on the Admin surface.
import {
  AuthenticationDetails,
  CognitoRefreshToken,
  CognitoUser,
  CognitoUserPool,
  type CognitoUserSession,
} from "amazon-cognito-identity-js";

export const ADMIN_COGNITO_CONFIG = Object.freeze({
  region: "ap-northeast-1",
  userPoolId: "ap-northeast-1_GwSkQ8ZQV",
  clientId: "4lrp82n6hl4i9145tut175fpv4",
});

const REFRESH_STORAGE_KEY = "admin-cognito-refresh-v1";
const EMAIL_STORAGE_KEY = "admin-cognito-email-v1";

export type AdminCognitoStep =
  | { kind: "session"; accessToken: string; expiresAtMs: number }
  | { kind: "newPassword" }
  | { kind: "totpSetup"; secretCode: string }
  | { kind: "totp" };

let memoryAccessToken: string | null = null;
let memoryExpiresAtMs = 0;

export function getAdminAccessToken(): string | null {
  return memoryAccessToken && memoryExpiresAtMs > Date.now() ? memoryAccessToken : null;
}

function rememberSession(email: string, session: CognitoUserSession): AdminCognitoStep {
  memoryAccessToken = session.getAccessToken().getJwtToken();
  memoryExpiresAtMs = session.getAccessToken().getExpiration() * 1000;
  try {
    sessionStorage.setItem(REFRESH_STORAGE_KEY, session.getRefreshToken().getToken());
    sessionStorage.setItem(EMAIL_STORAGE_KEY, email);
  } catch {
    // Storage unavailable: session lives in memory only.
  }
  return { kind: "session", accessToken: memoryAccessToken, expiresAtMs: memoryExpiresAtMs };
}

export function clearAdminCognitoSession(): void {
  memoryAccessToken = null;
  memoryExpiresAtMs = 0;
  try {
    sessionStorage.removeItem(REFRESH_STORAGE_KEY);
    sessionStorage.removeItem(EMAIL_STORAGE_KEY);
  } catch {
    // ignore
  }
}

function pool(config = ADMIN_COGNITO_CONFIG): CognitoUserPool {
  return new CognitoUserPool({ UserPoolId: config.userPoolId, ClientId: config.clientId });
}

/**
 * One Admin login interaction. Each method resolves with the next
 * step: a session, or the challenge the UI must collect next.
 */
export class AdminCognitoLogin {
  private user: CognitoUser | null = null;
  private email = "";

  private callbacks(
    resolve: (step: AdminCognitoStep) => void,
    reject: (error: Error) => void,
  ) {
    return {
      onSuccess: (session: CognitoUserSession) => resolve(rememberSession(this.email, session)),
      onFailure: (error: Error) => reject(error instanceof Error ? error : new Error(String(error))),
      newPasswordRequired: () => resolve({ kind: "newPassword" }),
      mfaSetup: () => {
        if (!this.user) {
          reject(new Error("mfa_setup_unavailable"));
          return;
        }
        this.user.associateSoftwareToken({
          associateSecretCode: (secretCode: string) => resolve({ kind: "totpSetup", secretCode }),
          onFailure: (error: Error) => reject(error instanceof Error ? error : new Error(String(error))),
        });
      },
      totpRequired: () => resolve({ kind: "totp" }),
      selectMFAType: () => resolve({ kind: "totp" }),
      mfaRequired: () => reject(new Error("unsupported_mfa_type")),
    };
  }

  start(email: string, password: string): Promise<AdminCognitoStep> {
    this.email = email.trim().toLowerCase();
    this.user = new CognitoUser({ Username: this.email, Pool: pool() });
    const details = new AuthenticationDetails({ Username: this.email, Password: password });
    return new Promise((resolve, reject) => {
      this.user?.authenticateUser(details, this.callbacks(resolve, reject));
    });
  }

  submitNewPassword(newPassword: string): Promise<AdminCognitoStep> {
    if (!this.user) return Promise.reject(new Error("login_not_started"));
    return new Promise((resolve, reject) => {
      this.user?.completeNewPasswordChallenge(newPassword, {}, this.callbacks(resolve, reject));
    });
  }

  submitTotp(code: string): Promise<AdminCognitoStep> {
    if (!this.user) return Promise.reject(new Error("login_not_started"));
    return new Promise((resolve, reject) => {
      this.user?.sendMFACode(code, this.callbacks(resolve, reject), "SOFTWARE_TOKEN_MFA");
    });
  }

  submitTotpSetup(code: string): Promise<AdminCognitoStep> {
    if (!this.user) return Promise.reject(new Error("login_not_started"));
    return new Promise((resolve, reject) => {
      this.user?.verifySoftwareToken(code, "FlyLink Admin", {
        onSuccess: (session: CognitoUserSession) => resolve(rememberSession(this.email, session)),
        onFailure: (error: Error) => reject(error instanceof Error ? error : new Error(String(error))),
      });
    });
  }
}

/** Renew the access token from the stored refresh token, if any. */
export function restoreAdminCognitoSession(): Promise<AdminCognitoStep | null> {
  let refresh: string | null = null;
  let email: string | null = null;
  try {
    refresh = sessionStorage.getItem(REFRESH_STORAGE_KEY);
    email = sessionStorage.getItem(EMAIL_STORAGE_KEY);
  } catch {
    return Promise.resolve(null);
  }
  if (!refresh || !email) return Promise.resolve(null);
  const user = new CognitoUser({ Username: email, Pool: pool() });
  return new Promise((resolve) => {
    user.refreshSession(new CognitoRefreshToken({ RefreshToken: refresh }), (error, session) => {
      if (error || !session) {
        clearAdminCognitoSession();
        resolve(null);
        return;
      }
      resolve(rememberSession(email, session));
    });
  });
}

const ADMIN_API_PATH = /^\/api\/(?:admin(?:\/|$)|admin-auth(?:\/|$)|write\/v1\/admin(?:\/|$))/;

export function isAdminApiPath(url: string): boolean {
  try {
    const parsed = new URL(url, window.location.origin);
    return parsed.origin === window.location.origin && ADMIN_API_PATH.test(parsed.pathname);
  } catch {
    return false;
  }
}

let interceptorInstalled = false;

/**
 * Attach the in-memory Admin access token to same-origin Admin API
 * calls. Installed once by the auth boundary; requests without a
 * token (or to other paths) pass through unchanged.
 */
export function installAdminAuthFetchInterceptor(): void {
  if (interceptorInstalled || typeof window === "undefined") return;
  interceptorInstalled = true;
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const token = getAdminAccessToken();
    if (!token || !isAdminApiPath(url)) return originalFetch(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has("authorization")) headers.set("authorization", `Bearer ${token}`);
    return originalFetch(input, { ...init, headers });
  };
}
