import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminAuthBoundary } from "../pages/admin-auth-boundary";

const mocks = vi.hoisted(() => ({
  restore: vi.fn(),
  start: vi.fn(),
  submitNewPassword: vi.fn(),
  submitTotp: vi.fn(),
  submitTotpSetup: vi.fn(),
  clear: vi.fn(),
  install: vi.fn(),
}));

vi.mock("../app/admin-cognito-auth", () => ({
  AdminCognitoLogin: class {
    start = mocks.start;
    submitNewPassword = mocks.submitNewPassword;
    submitTotp = mocks.submitTotp;
    submitTotpSetup = mocks.submitTotpSetup;
  },
  clearAdminCognitoSession: mocks.clear,
  installAdminAuthFetchInterceptor: mocks.install,
  restoreAdminCognitoSession: mocks.restore,
}));

const session = { kind: "session", accessToken: "tok", expiresAtMs: Date.now() + 900000 };

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("AdminAuthBoundary (Cognito)", () => {
  it("shows email login when no session can be restored", async () => {
    mocks.restore.mockResolvedValue(null);
    render(<AdminAuthBoundary>{() => <p>业务面板</p>}</AdminAuthBoundary>);
    expect(await screen.findByLabelText("邮箱")).toBeTruthy();
    expect(screen.getByLabelText("密码")).toBeTruthy();
    expect(screen.queryByText("业务面板")).toBeNull();
  });

  it("restores a Cognito session straight into the console", async () => {
    mocks.restore.mockResolvedValue(session);
    render(<AdminAuthBoundary>{() => <p>业务面板</p>}</AdminAuthBoundary>);
    expect(await screen.findByText("业务面板")).toBeTruthy();
    expect(mocks.install).toHaveBeenCalled();
  });

  it("first login walks new password then TOTP setup then session", async () => {
    mocks.restore.mockResolvedValue(null);
    mocks.start.mockResolvedValue({ kind: "newPassword" });
    mocks.submitNewPassword.mockResolvedValue({ kind: "totpSetup", secretCode: "SECRETCODE123" });
    mocks.submitTotpSetup.mockResolvedValue(session);
    render(<AdminAuthBoundary>{() => <p>业务面板</p>}</AdminAuthBoundary>);
    fireEvent.change(await screen.findByLabelText("邮箱"), { target: { value: "admin@example.test" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "temporary" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    fireEvent.change(await screen.findByLabelText("新密码"), { target: { value: "NewPassword123!" } });
    fireEvent.click(screen.getByRole("button", { name: "设置新密码" }));
    expect(await screen.findByText("SECRETCODE123")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("动态验证码"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "验证并登录" }));
    expect(await screen.findByText("业务面板")).toBeTruthy();
    expect(mocks.start).toHaveBeenCalledWith("admin@example.test", "temporary");
    expect(mocks.submitTotpSetup).toHaveBeenCalledWith("123456");
  });

  it("returning login asks for the TOTP code", async () => {
    mocks.restore.mockResolvedValue(null);
    mocks.start.mockResolvedValue({ kind: "totp" });
    mocks.submitTotp.mockResolvedValue(session);
    render(<AdminAuthBoundary>{() => <p>业务面板</p>}</AdminAuthBoundary>);
    fireEvent.change(await screen.findByLabelText("邮箱"), { target: { value: "admin@example.test" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "password" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    fireEvent.change(await screen.findByLabelText("动态验证码"), { target: { value: "654321" } });
    fireEvent.click(screen.getByRole("button", { name: "验证并登录" }));
    expect(await screen.findByText("业务面板")).toBeTruthy();
  });

  it("failed login stays on the login form with an error", async () => {
    mocks.restore.mockResolvedValue(null);
    mocks.start.mockRejectedValue(new Error("NotAuthorizedException"));
    render(<AdminAuthBoundary>{() => <p>业务面板</p>}</AdminAuthBoundary>);
    fireEvent.change(await screen.findByLabelText("邮箱"), { target: { value: "admin@example.test" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.queryByText("业务面板")).toBeNull();
  });
});
