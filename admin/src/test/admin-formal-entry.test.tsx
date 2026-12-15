import { cleanup, render, screen, waitFor, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ restore: vi.fn() }));
vi.mock("../app/admin-cognito-auth", () => ({
  AdminCognitoLogin: class {
    start = vi.fn();
    submitNewPassword = vi.fn();
    submitTotp = vi.fn();
    submitTotpSetup = vi.fn();
  },
  clearAdminCognitoSession: vi.fn(),
  installAdminAuthFetchInterceptor: vi.fn(),
  restoreAdminCognitoSession: mocks.restore,
}));

const LEGACY_SESSION_KEY = "proxy-gateway-admin-session";
const session = { kind: "session", accessToken: "tok", expiresAtMs: Date.now() + 900000 };

function pathOf(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof Request) return new URL(input.url, "http://localhost").pathname;
  if (input && typeof input === "object" && "url" in input) {
    return new URL(String((input as { url: string }).url), "http://localhost").pathname;
  }
  return String(input);
}

async function importApp() {
  vi.resetModules();
  const mod = await import("../App");
  return mod.App;
}

describe("admin formal entry (Cognito)", () => {
  const originalLocation = window.location.href;
  let fetchMock: ReturnType<typeof vi.fn>;
  let getItemSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.stubEnv("DEV", false);
    vi.stubEnv("VITE_ADMIN_BASELINE_PREVIEW", "false");
    fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    getItemSpy = vi.spyOn(Storage.prototype, "getItem");
    window.history.replaceState(null, "", "/");
    sessionStorage.setItem(LEGACY_SESSION_KEY, JSON.stringify({ baseUrl: "", consoleToken: "synthetic-legacy" }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    getItemSpy.mockRestore();
    sessionStorage.clear();
    window.history.replaceState(null, "", originalLocation);
  });

  it("pending session restore does not render nav or business GETs", async () => {
    let resolveRestore: (value: unknown) => void = () => {};
    mocks.restore.mockImplementation(() => new Promise((resolve) => { resolveRestore = resolve; }));
    const App = await importApp();
    render(<App />);
    await waitFor(() => expect(mocks.restore).toHaveBeenCalled());
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(screen.queryByLabelText("密码")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    await act(async () => { resolveRestore(null); });
    await waitFor(() => expect(screen.getByLabelText("密码")).toBeTruthy());
    expect(screen.getByLabelText("邮箱")).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Admin 导航" })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getItemSpy.mock.calls.some((call: unknown[]) => call[0] === LEGACY_SESSION_KEY)).toBe(false);
  });

  it("unauthenticated shows Cognito login and ignores legacy session", async () => {
    mocks.restore.mockResolvedValue(null);
    const App = await importApp();
    render(<App />);
    await waitFor(() => expect(screen.getByLabelText("邮箱")).toBeTruthy());
    expect(screen.queryByRole("navigation", { name: "Admin 导航" })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("authenticated Cognito session shows nav and reads only the dashboard summary", async () => {
    mocks.restore.mockResolvedValue(session);
    const App = await importApp();
    render(<App />);
    await waitFor(() => expect(screen.getByRole("navigation", { name: "Admin 导航" })).toBeTruthy());
    expect(screen.getByText("GCC WebOS · Admin Console")).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "Admin 导航" });
    expect(nav.querySelectorAll("button").length).toBe(12);
    await waitFor(() => {
      expect(fetchMock.mock.calls.map((call) => pathOf(call[0]))).toEqual([
        "/api/admin/operations/dashboard-summary",
      ]);
    });
  });
});
