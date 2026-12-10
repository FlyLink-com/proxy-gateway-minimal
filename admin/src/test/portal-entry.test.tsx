import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { UserPortalPage } from "../features/user-portal/user-portal-page";
import { UserRegistrationPage } from "../features/user-portal/user-registration-page";
import { createLocalUserPortalClient } from "../features/user-portal/user-portal-preview-client";
import type { PortalSession } from "../features/user-portal/user-portal-client";
import {
  isPortalRegistrationPath,
  isPortalWebPath,
  portalAssetPath,
  portalDeviceRedirectTarget,
  portalDisplayPreferenceHref,
  portalRoutePath,
  shouldForceMobileLayout
} from "../features/user-portal/portal-entry";

beforeEach(() => { vi.stubGlobal("BroadcastChannel", undefined); });
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

describe("portal entry boundaries", () => {
  test("keeps explicit desktop and legacy portal routes distinct", () => {
    expect(isPortalWebPath("/web/")).toBe(true);
    expect(isPortalWebPath("/web/register/")).toBe(true);
    expect(isPortalWebPath("/portal/")).toBe(false);
    expect(isPortalRegistrationPath("/portal/register")).toBe(true);
    expect(isPortalRegistrationPath("/web/register")).toBe(true);
    expect(portalRoutePath("login", { pathname: "/web/" })).toBe("/web/");
    expect(portalRoutePath("register", { pathname: "/web/" })).toBe("/web/register/");
    expect(portalRoutePath("register", { pathname: "/portal/" })).toBe("/portal/register/");
  });

  test("maps desktop display choices to the mobile entry without dropping state", () => {
    const location = {
      pathname: "/web/",
      search: "?tenant=demo&display=auto&view=orders",
      hash: "#/wallet"
    };
    expect(portalDisplayPreferenceHref("mobile", location)).toBe(
      "/?tenant=demo&view=orders&display=mobile#/wallet"
    );
    expect(portalDisplayPreferenceHref("auto", {
      ...location,
      pathname: "/web/register/"
    })).toBe("/portal/register?tenant=demo&view=orders&display=auto#/wallet");
  });

  test("routes phones to the mobile entry and desktops to /web/", () => {
    const phone = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148 Safari/604.1";
    const android = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36";
    const desktop = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36";
    // Phone on the desktop entry goes back to mobile login, state preserved.
    expect(portalDeviceRedirectTarget(phone, { pathname: "/web/", search: "?view=orders", hash: "#portal=start" }))
      .toBe("/?view=orders&display=mobile#portal=start");
    expect(portalDeviceRedirectTarget(android, { pathname: "/web/register/", search: "", hash: "" }))
      .toBe("/portal/register?display=mobile");
    // Phone on the mobile entry stays.
    expect(portalDeviceRedirectTarget(phone, { pathname: "/", search: "", hash: "" })).toBeNull();
    expect(portalDeviceRedirectTarget(phone, { pathname: "/", search: "?display=mobile", hash: "" })).toBeNull();
    // Desktop on the mobile entry goes to /web/, state preserved.
    expect(portalDeviceRedirectTarget(desktop, { pathname: "/", search: "?view=wallet", hash: "#portal=wallet" }))
      .toBe("/web/?view=wallet#portal=wallet");
    expect(portalDeviceRedirectTarget(desktop, { pathname: "/portal/register", search: "", hash: "" }))
      .toBe("/web/register/");
    // Desktop on /web/ stays.
    expect(portalDeviceRedirectTarget(desktop, { pathname: "/web/", search: "", hash: "" })).toBeNull();
    // Explicit display choice wins over the device.
    expect(portalDeviceRedirectTarget(desktop, { pathname: "/", search: "?display=mobile", hash: "" })).toBeNull();
    expect(portalDeviceRedirectTarget(phone, { pathname: "/web/", search: "?display=desktop", hash: "" })).toBeNull();
    expect(portalDeviceRedirectTarget(phone, { pathname: "/", search: "?display=desktop", hash: "" }))
      .toBe("/web/?display=desktop");
    // Auto follows the device.
    expect(portalDeviceRedirectTarget(phone, { pathname: "/web/", search: "?display=auto", hash: "" }))
      .toBe("/?display=mobile");
    expect(portalDeviceRedirectTarget(desktop, { pathname: "/", search: "?display=auto", hash: "" }))
      .toBe("/web/?display=auto");
    // Non-entry paths never redirect.
    expect(portalDeviceRedirectTarget(phone, { pathname: "/web/assets/index.js", search: "", hash: "" })).toBeNull();
  });

  test("routes iOS desktop-website mode (Macintosh UA + touch) to mobile", () => {
    const iosDesktopMode = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
    const phoneSignals = { maxTouchPoints: 5, coarsePointer: true, viewportWidth: 390 };
    // Desktop-website mode on the desktop entry goes back to mobile.
    expect(portalDeviceRedirectTarget(iosDesktopMode, { pathname: "/web/", search: "", hash: "" }, phoneSignals))
      .toBe("/?display=mobile");
    // Desktop-website mode on the mobile entry stays.
    expect(portalDeviceRedirectTarget(iosDesktopMode, { pathname: "/", search: "", hash: "" }, phoneSignals))
      .toBeNull();
    expect(portalDeviceRedirectTarget(iosDesktopMode, { pathname: "/m/", search: "", hash: "" }, phoneSignals))
      .toBeNull();
    // A real Mac (no touch) still goes to /web/.
    expect(portalDeviceRedirectTarget(iosDesktopMode, { pathname: "/", search: "", hash: "" },
      { maxTouchPoints: 0, coarsePointer: false, viewportWidth: 1440 }))
      .toBe("/web/");
    // Touchscreen Windows laptop (fine pointer, wide viewport) stays desktop.
    const windows = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36";
    expect(portalDeviceRedirectTarget(windows, { pathname: "/", search: "", hash: "" },
      { maxTouchPoints: 10, coarsePointer: false, viewportWidth: 1440 }))
      .toBe("/web/");
    // Coarse pointer + touch with a desktop UA counts as a phone/tablet.
    expect(portalDeviceRedirectTarget(windows, { pathname: "/web/", search: "", hash: "" },
      { maxTouchPoints: 5, coarsePointer: true, viewportWidth: 800 }))
      .toBe("/?display=mobile");
    // Desktop on the legacy /m/ entry goes to /web/.
    expect(portalDeviceRedirectTarget(windows, { pathname: "/m/", search: "", hash: "" },
      { maxTouchPoints: 0, coarsePointer: false, viewportWidth: 1440 }))
      .toBe("/web/");
  });

  test("forces mobile layout for phones at wide layout viewports", () => {
    const phone = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148 Safari/604.1";
    const desktopMode = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15";
    const desktop = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36";
    expect(shouldForceMobileLayout(phone, { pathname: "/", search: "?_gl=1" })).toBe(true);
    expect(shouldForceMobileLayout(desktopMode, { pathname: "/" }, { maxTouchPoints: 5, coarsePointer: true, viewportWidth: 980 })).toBe(true);
    expect(shouldForceMobileLayout(desktop, { pathname: "/web/" }, { maxTouchPoints: 0, viewportWidth: 1280 })).toBe(false);
    expect(shouldForceMobileLayout(phone, { pathname: "/", search: "?display=desktop" })).toBe(false);
    expect(shouldForceMobileLayout(desktop, { pathname: "/", search: "?display=mobile" })).toBe(true);
  });

  test("routes between mobile and web hosts by device", () => {
    const phone = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148 Safari/604.1";
    const desktop = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36";
    expect(portalDeviceRedirectTarget(phone, { hostname: "web.gccwebos.com", pathname: "/" }))
      .toBe("https://mobile.flinkvpn.com/");
    expect(portalDeviceRedirectTarget(desktop, { hostname: "mobile.gccwebos.com", pathname: "/" }))
      .toBe("https://web.flinkvpn.com/");
    expect(portalDeviceRedirectTarget(phone, { hostname: "mobile.gccwebos.com", pathname: "/" })).toBeNull();
    expect(portalDeviceRedirectTarget(desktop, { hostname: "web.gccwebos.com", pathname: "/" })).toBeNull();
    expect(shouldForceMobileLayout(desktop, { hostname: "mobile.gccwebos.com", pathname: "/" })).toBe(true);
    expect(shouldForceMobileLayout(phone, { hostname: "web.gccwebos.com", pathname: "/" })).toBe(false);
  });

  test("prefixes public assets only for the desktop artifact", () => {
    expect(portalAssetPath("payment-alipay-icon.png", { pathname: "/web/" })).toBe(
      "/web/payment-alipay-icon.png"
    );
    expect(portalAssetPath("guide/clash-system-proxy.png", { pathname: "/portal/" })).toBe(
      "/guide/clash-system-proxy.png"
    );
  });

  test.each(["zh", "en"])("hides display switches across desktop login, registration and signed-in shell (%s)", async (locale) => {
    window.localStorage.setItem("gccwebos-site-locale", locale);
    const expectNoDisplaySwitch = () => {
      expect(document.querySelector(".portal-display-links")).toBeNull();
      expect(screen.queryByRole("navigation", { name: /显示模式|Display mode/ })).toBeNull();
    };
    window.history.replaceState(null, "", "/web/");
    render(<UserPortalPage portalClient={createLocalUserPortalClient()} />);
    await screen.findByRole("heading", { name: /账号登录|Sign in to GCC WebOS/ });
    expectNoDisplaySwitch();

    cleanup();
    window.history.replaceState(null, "", "/web/register/");
    render(<UserRegistrationPage portalClient={createLocalUserPortalClient()} />);
    await screen.findByRole("heading", { name: /创建你的账户|Create your account/ });
    expectNoDisplaySwitch();

    cleanup();
    const session: PortalSession = {
      status: "authenticated_preview", transport: "cookie",
      sessionRef: `portalctx_${"a".repeat(64)}`, userRef: "synthetic_display_test",
      displayName: "Display test", authMode: "password", registeredAt: "2026-09-20T00:00:00.000Z",
      safety: { noAdminApi: true, noPublicAuthActivated: true, noRawPasswordReturned: true }
    };
    window.history.replaceState(null, "", "/web/#portal=start");
    render(<UserPortalPage portalClient={{ ...createLocalUserPortalClient(), restoreSession: async () => session }} />);
    expectNoDisplaySwitch(); // Includes the initial restoring state.
    await screen.findByRole("navigation", { name: /用户中心导航|User center navigation/ });
    expectNoDisplaySwitch();
  });
});
