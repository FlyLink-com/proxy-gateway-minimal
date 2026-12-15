import { describe, expect, it } from "vitest";
import { ADMIN_COGNITO_CONFIG, isAdminApiPath } from "../app/admin-cognito-auth";

describe("admin Cognito config", () => {
  it("points at the production Admin pool in Tokyo", () => {
    expect(ADMIN_COGNITO_CONFIG.region).toBe("ap-northeast-1");
    expect(ADMIN_COGNITO_CONFIG.userPoolId).toBe("ap-northeast-1_GwSkQ8ZQV");
    expect(ADMIN_COGNITO_CONFIG.clientId).toBe("4lrp82n6hl4i9145tut175fpv4");
  });

  it("only Admin API paths receive the Bearer token", () => {
    expect(isAdminApiPath("/api/admin/subscriptions")).toBe(true);
    expect(isAdminApiPath("/api/admin-auth/session")).toBe(true);
    expect(isAdminApiPath("/api/write/v1/admin/user-commerce/settlement-rate")).toBe(true);
    expect(isAdminApiPath("/api/portal/coins/wallet")).toBe(false);
    expect(isAdminApiPath("/api/write/v1/me/checkout/confirm")).toBe(false);
    expect(isAdminApiPath("https://example.test/api/admin/subscriptions")).toBe(false);
  });
});
