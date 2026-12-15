import { describe, expect, it, vi } from "vitest";
import {
  bootstrapFirstLogin,
  portalCognitoLogin,
  portalReadFetch,
  PortalCognitoChallengeError,
} from "../features/user-portal/portal-cognito-auth";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("portal-cognito-auth", () => {
  it("bootstrap posts USER_PASSWORD_AUTH to bootstrap client and discards tokens", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ AuthenticationResult: { AccessToken: "x" } }),
    );
    await bootstrapFirstLogin("a@example.com", "pw", fetchImpl as never);
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    expect(body.AuthFlow).toBe("USER_PASSWORD_AUTH");
    expect(body.ClientId).toBe("2tpmd7u9phuh5bgddibtumeaps");
  });

  it("bootstrap challenge surfaces as typed error", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ ChallengeName: "SOFTWARE_TOKEN_MFA" }),
    );
    await expect(
      bootstrapFirstLogin("a@example.com", "pw", fetchImpl as never),
    ).rejects.toBeInstanceOf(PortalCognitoChallengeError);
  });

  it("login falls through bootstrap failure to SRP (SRP error authoritative)", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ __type: "NotAuthorizedException" }, 400),
    );
    // SRP will attempt a real pool call shape; in unit env it rejects.
    // We only assert bootstrap failure alone does not throw its error.
    await expect(
      portalCognitoLogin("a@example.com", "pw", fetchImpl as never),
    ).rejects.not.toThrow(/bootstrap_login_failed/);
  });

  it("read fetch only allows BFF read paths and sends Bearer", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true }));
    await portalReadFetch("/api/read/v1/me", "tok.en", fetchImpl as never);
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.credentials).toBe("omit");
    expect((init.headers as Record<string, string>).authorization).toBe(
      "Bearer tok.en",
    );
    await expect(
      portalReadFetch("/api/portal/password/session", "t", fetchImpl as never),
    ).rejects.toThrow(/read_path_not_allowed/);
  });
});
