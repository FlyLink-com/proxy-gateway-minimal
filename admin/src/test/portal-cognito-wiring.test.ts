import { describe, expect, it, vi } from "vitest";
import { createHttpUserPortalClient } from "../features/user-portal/user-portal-http";
import { isPortalCognitoLoginEnabled } from "../features/user-portal/portal-cognito-auth";

const humanVerification = { challengeId: "synthetic", challengeAnswer: "synthetic", honeypot: "" } as never;

function meResponse(status = 200) {
  return new Response(
    JSON.stringify({ account: { id: "acct-synth-1", status: "active" } }),
    { status, headers: { "content-type": "application/json" } },
  );
}

describe("portal cognito wiring (flag gated)", () => {
  it("flag defaults off and only explicit true enables", () => {
    expect(isPortalCognitoLoginEnabled({})).toBe(false);
    expect(isPortalCognitoLoginEnabled({ VITE_PORTAL_COGNITO_LOGIN_ENABLED: "false" })).toBe(false);
    expect(isPortalCognitoLoginEnabled({ VITE_PORTAL_COGNITO_LOGIN_ENABLED: "true" })).toBe(true);
  });

  it("flag on: password login goes Cognito -> BFF /me, no BWH session call", async () => {
    const fetchFn = vi.fn(async () => { throw new Error("bwh_must_not_be_called"); });
    const cognitoLogin = vi.fn(async () => ({ accessToken: "tok", expiresAtMs: 1_900_000_000_000 }));
    const cognitoReadFetch = vi.fn(async () => meResponse());
    const client = createHttpUserPortalClient({
      fetchFn: fetchFn as never,
      cognitoLoginEnabled: true,
      cognitoLogin,
      cognitoReadFetch,
    });
    const session = await client.authenticate({
      mode: "password",
      accountId: "a@example.com",
      password: "pw",
      humanVerification,
    });
    expect(cognitoLogin).toHaveBeenCalledWith("a@example.com", "pw");
    expect(cognitoReadFetch).toHaveBeenCalledWith("/api/read/v1/me", "tok");
    expect(fetchFn).not.toHaveBeenCalled();
    expect(session).toMatchObject({ userRef: "acct-synth-1", displayName: "a@example.com" });
  });

  it("flag on: unbound /me fails closed", async () => {
    const client = createHttpUserPortalClient({
      cognitoLoginEnabled: true,
      cognitoLogin: async () => ({ accessToken: "tok", expiresAtMs: 1_900_000_000_000 }),
      cognitoReadFetch: async () => meResponse(403),
    });
    await expect(client.authenticate({
      mode: "password", accountId: "a@example.com", password: "pw", humanVerification,
    })).rejects.toThrow();
  });

  it("flag on: restore uses refresh + /me; logout clears without BWH", async () => {
    const fetchFn = vi.fn(async () => { throw new Error("bwh_must_not_be_called"); });
    const cognitoClearSession = vi.fn();
    const client = createHttpUserPortalClient({
      fetchFn: fetchFn as never,
      cognitoLoginEnabled: true,
      cognitoStoredEmail: () => "a@example.com",
      cognitoRefresh: async () => ({ accessToken: "tok2", expiresAtMs: 1_900_000_000_000 }),
      cognitoReadFetch: async () => meResponse(),
      cognitoClearSession,
    });
    const restored = await client.restoreSession?.();
    expect(restored?.userRef).toBe("acct-synth-1");
    await client.logout?.({ sessionRef: "unused" });
    expect(cognitoClearSession).toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("flag off: password login still uses BWH session endpoint", async () => {
    const calls: string[] = [];
    const fetchFn = vi.fn(async (input: string) => {
      calls.push(String(input));
      return new Response(JSON.stringify({
        session: {
          sessionRef: `portalctx_${"a".repeat(64)}`,
          transport: "cookie",
          expiresAt: "2027-01-01T00:00:00.000Z",
          issuedAt: "2026-12-08T00:00:00.000Z",
          userRef: "acct-synth-1",
          displayName: "a@example.com",
          authMethod: "password",
          status: "active",
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const cognitoLogin = vi.fn(async () => { throw new Error("cognito_must_not_be_called"); });
    const client = createHttpUserPortalClient({
      fetchFn: fetchFn as never,
      cognitoLoginEnabled: false,
      cognitoLogin,
    });
    const session = await client.authenticate({
      mode: "password", accountId: "a@example.com", password: "pw", humanVerification,
    });
    expect(cognitoLogin).not.toHaveBeenCalled();
    expect(calls.some((url) => url.includes("/api/portal/password/session"))).toBe(true);
    expect(session.userRef).toBe("acct-synth-1");
  });
});
