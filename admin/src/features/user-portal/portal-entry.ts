export type PortalDisplayPreference = "mobile" | "auto";

export type PortalEntryLocation = {
  pathname?: string;
  search?: string;
  hash?: string;
  hostname?: string;
};

export const PORTAL_MOBILE_ORIGIN = "https://mobile.flinkvpn.com";
export const PORTAL_WEB_ORIGIN = "https://web.flinkvpn.com";

export function isPortalMobileHost(hostname = currentLocation()?.hostname) {
  return hostname === "mobile.gccwebos.com" || hostname === "mobile.flinkvpn.com";
}

export function isPortalWebHost(hostname = currentLocation()?.hostname) {
  return hostname === "web.gccwebos.com" || hostname === "web.flinkvpn.com";
}

function currentLocation(): PortalEntryLocation | null {
  return typeof window === "undefined" ? null : window.location;
}

function normalizedPathname(pathname: string | undefined) {
  const normalized = String(pathname || "/").replace(/\/+$/u, "");
  return normalized || "/";
}

export function isPortalWebPath(
  pathname = currentLocation()?.pathname,
  hostname = currentLocation()?.hostname,
) {
  const normalized = normalizedPathname(pathname);
  return normalized === "/web" || normalized.startsWith("/web/") || isPortalWebHost(hostname);
}

export function isPortalRegistrationPath(pathname = currentLocation()?.pathname) {
  const normalized = normalizedPathname(pathname);
  return normalized === "/portal/register" || normalized === "/web/register" || normalized === "/register";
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
    "/", "/m", "/portal", "/portal/register", "/web", "/web/register", "/register",
  ]);
  if (!entryPaths.has(pathname)) return null;

  const params = new URLSearchParams(location?.search || "");
  const display = params.get("display");
  const mobile = isMobileDevice(userAgent, signals);
  const registrationPath = isPortalRegistrationPath(pathname);
  // Dedicated device hosts: phones belong on mobile.*, desktops on web.*.
  if (isPortalMobileHost(location?.hostname) && !mobile && display !== "mobile") {
    const query = params.toString();
    return `${PORTAL_WEB_ORIGIN}${registrationPath ? "/web/register/" : "/"}${query ? `?${query}` : ""}${location?.hash || ""}`;
  }
  if (isPortalWebHost(location?.hostname) && mobile && display !== "desktop") {
    const query = params.toString();
    return `${PORTAL_MOBILE_ORIGIN}${registrationPath ? "/portal/register" : "/"}${query ? `?${query}` : ""}${location?.hash || ""}`;
  }
  if (isPortalMobileHost(location?.hostname) || isPortalWebHost(location?.hostname)) {
    return null;
  }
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

/**
 * The mobile layout is driven by max-width media queries. Phones in
 * desktop-website mode report a wide layout viewport (~980px), so those
 * queries never match and the root entry renders the desktop layout even
 * though routing correctly kept the phone on the mobile entry. Force the
 * mobile layout for mobile devices on the mobile entry (an explicit
 * display=desktop choice still wins).
 */
export function shouldForceMobileLayout(
  userAgent: string | undefined,
  location: PortalEntryLocation | null = currentLocation(),
  signals: PortalDeviceSignals = {},
): boolean {
  const params = new URLSearchParams(location?.search || "");
  if (params.get("display") === "desktop") return false;
  if (params.get("display") === "mobile") return true;
  if (isPortalMobileHost(location?.hostname)) return true;
  if (isPortalWebHost(location?.hostname)) return false;
  return isMobileDevice(userAgent, signals);
}

function prefixMobileSelector(selector: string): string {
  const trimmed = selector.trim();
  if (!trimmed) return trimmed;
  if (/^(:root|html|body)\b/u.test(trimmed)) {
    return trimmed.replace(/^(:root|html|body)\b/u, "html.portal-force-mobile");
  }
  return `html.portal-force-mobile ${trimmed}`;
}

function splitSelectorList(selectorText: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of selectorText) {
    if (char === "(" || char === "[") depth += 1;
    if (char === ")" || char === "]") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (current.trim()) parts.push(current);
  return parts;
}

function collectMobileRules(rules: CSSRuleList, out: string[], insideMobileMedia = false) {
  for (const rule of Array.from(rules)) {
    if (rule instanceof CSSMediaRule) {
      const condition = rule.conditionText || rule.media.mediaText;
      const maxWidth = /(?:max-width:\s*|width\s*<=\s*)(\d+)px/u.exec(condition);
      if (maxWidth && Number(maxWidth[1]) <= 860 && !/min-width|width\s*>=/u.test(condition)) {
        collectMobileRules(rule.cssRules, out, true);
      }
    } else if (insideMobileMedia && rule instanceof CSSStyleRule) {
      const selectors = splitSelectorList(rule.selectorText)
        .map(prefixMobileSelector)
        .join(", ");
      out.push(`${selectors} { ${rule.style.cssText} }`);
    }
  }
}

/**
 * Clones every max-width media-query rule with a higher-specificity
 * `html.portal-force-mobile` prefix so the mobile layout applies at any
 * layout viewport width. Same-origin stylesheets only; cross-origin
 * sheets are skipped.
 */
export function applyForceMobileLayout(doc: Document = document): boolean {
  if (doc.getElementById("portal-force-mobile-style")) return true;
  const collected: string[] = [];
  for (const sheet of Array.from(doc.styleSheets)) {
    try {
      collectMobileRules(sheet.cssRules, collected);
    } catch {
      // Cross-origin stylesheet: not readable, skip.
    }
  }
  if (collected.length === 0) return false;
  doc.documentElement.classList.add("portal-force-mobile");
  const style = doc.createElement("style");
  style.id = "portal-force-mobile-style";
  style.textContent = collected.join("\n");
  doc.head.appendChild(style);
  return true;
}
