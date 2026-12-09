export type PortalDisplayPreference = "mobile" | "auto";

export type PortalEntryLocation = {
  pathname?: string;
  search?: string;
  hash?: string;
};

function currentLocation(): PortalEntryLocation | null {
  return typeof window === "undefined" ? null : window.location;
}

function normalizedPathname(pathname: string | undefined) {
  const normalized = String(pathname || "/").replace(/\/+$/u, "");
  return normalized || "/";
}

export function isPortalWebPath(pathname = currentLocation()?.pathname) {
  const normalized = normalizedPathname(pathname);
  return normalized === "/web" || normalized.startsWith("/web/");
}

export function isPortalRegistrationPath(pathname = currentLocation()?.pathname) {
  const normalized = normalizedPathname(pathname);
  return normalized === "/portal/register" || normalized === "/web/register";
}

export function portalRoutePath(
  route: "login" | "register",
  location: PortalEntryLocation | null = currentLocation(),
) {
  const prefix = isPortalWebPath(location?.pathname) ? "/web" : "/portal";
  return route === "register" ? `${prefix}/register/` : `${prefix}/`;
}

/**
 * Builds the desktop switch links. The target deliberately uses the mobile
 * root entry; the mobile entry consumes only `display` and preserves the rest
 * of the URL state.
 */
export function portalDisplayPreferenceHref(
  preference: PortalDisplayPreference,
  location: PortalEntryLocation | null = currentLocation(),
) {
  const params = new URLSearchParams(location?.search || "");
  params.delete("display");
  params.set("display", preference);
  const query = params.toString();
  const targetPath = isPortalRegistrationPath(location?.pathname)
    ? "/portal/register"
    : "/";
  return `${targetPath}${query ? `?${query}` : ""}${location?.hash || ""}`;
}

const MOBILE_USER_AGENT = /Android|iPhone|iPad|iPod|Mobile/iu;

export function isMobileUserAgent(userAgent: string | undefined) {
  return typeof userAgent === "string" && MOBILE_USER_AGENT.test(userAgent);
}

export type PortalDeviceSignals = {
  maxTouchPoints?: number;
  coarsePointer?: boolean;
  viewportWidth?: number;
};

/**
 * iOS Safari "Request Desktop Website" sends a Macintosh user agent, so the
 * UA alone misroutes phones to the desktop entry. Touch hardware plus a
 * coarse pointer or a narrow viewport identifies those phones; a desktop
 * with a touchscreen keeps a fine pointer and a wide viewport, so it is
 * not affected.
 */
export function isMobileDevice(
  userAgent: string | undefined,
  signals: PortalDeviceSignals = {},
) {
  if (isMobileUserAgent(userAgent)) return true;
  const touch = (signals.maxTouchPoints ?? 0) > 0;
  if (!touch) return false;
  if (typeof userAgent === "string" && /Macintosh/iu.test(userAgent)) return true;
  if (signals.coarsePointer) return true;
  return typeof signals.viewportWidth === "number" && signals.viewportWidth <= 820;
}

/**
 * Device routing for the portal entry pages: phone browsers belong on the
 * mobile root entry, desktop browsers on /web/. An explicit
 * display=mobile|desktop choice wins over the user agent; display=auto (or
 * no choice) follows the device. Returns the redirect target, or null when
 * the current entry already matches. Query state and hash are preserved.
 */
export function portalDeviceRedirectTarget(
  userAgent: string | undefined,
  location: PortalEntryLocation | null = currentLocation(),
  signals: PortalDeviceSignals = {},
): string | null {
  const pathname = normalizedPathname(location?.pathname);
  const entryPaths = new Set([
    "/", "/m", "/portal", "/portal/register", "/web", "/web/register",
  ]);
  if (!entryPaths.has(pathname)) return null;

  const params = new URLSearchParams(location?.search || "");
  const display = params.get("display");
  const mobile = isMobileDevice(userAgent, signals);
  const registration = isPortalRegistrationPath(pathname);
  const build = (targetPath: string, nextDisplay: string | null) => {
    const next = new URLSearchParams(params);
    if (nextDisplay === null) next.delete("display");
    else next.set("display", nextDisplay);
    const query = next.toString();
    return `${targetPath}${query ? `?${query}` : ""}${location?.hash || ""}`;
  };

  if (isPortalWebPath(pathname)) {
    // Desktop entry: send phones back to the mobile entry unless the user
    // explicitly chose the desktop display.
    if (mobile && display !== "desktop") {
      return build(registration ? "/portal/register" : "/", "mobile");
    }
    return null;
  }
  // Mobile entry: send desktop browsers to /web/ unless the user explicitly
  // chose the mobile display; phones that explicitly chose desktop follow.
  if ((!mobile && display !== "mobile") || (mobile && display === "desktop")) {
    return build(registration ? "/web/register/" : "/web/", display);
  }
  return null;
}

export function portalAssetPath(
  assetPath: string,
  location: PortalEntryLocation | null = currentLocation(),
) {
  const normalizedAssetPath = String(assetPath || "").replace(/^\/+/, "");
  return `${isPortalWebPath(location?.pathname) ? "/web" : ""}/${normalizedAssetPath}`;
}
