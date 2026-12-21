// Subscription public origin resolution, shared by the portal,
// admin and runtime subscription surfaces.
//
// Production rule (unchanged): SUBSCRIPTION_PUBLIC_BASE_URL is only
// honoured as a bare https origin; anything else falls back to the
// production public origin, so a mis-set env can never mint links
// pointing at an attacker or plaintext origin.
//
// Isolated exception (desktop grant isolation only): when
// DESKTOP_GRANT_MODE === "isolated", a bare http loopback origin
// (127.0.0.1 / localhost / [::1]) is also honoured. The isolated
// instance runs on loopback with no https origin; without this the
// minted artifact URL fell back to the production sub domain and
// the isolated client's origin whitelist correctly refused to
// download it, so node sync could never complete in isolation.
// Non-loopback http and loopback http outside isolated mode still
// fall back to production.

export const PRODUCTION_PUBLIC_ORIGIN = "https://sub.flinkvpn.com";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function isIsolatedMode(env) {
  return env?.DESKTOP_GRANT_MODE === "isolated";
}

// The configured origin when it is acceptable, else null.
export function configuredPublicOrigin(env) {
  let configured;
  try {
    configured = new URL(String(env?.SUBSCRIPTION_PUBLIC_BASE_URL || "").trim());
  } catch {
    return null;
  }
  if (configured.username || configured.password
      || configured.pathname !== "/" || configured.search || configured.hash) {
    return null;
  }
  if (configured.protocol === "https:") return configured.origin;
  if (configured.protocol === "http:" && isIsolatedMode(env)
      && LOOPBACK_HOSTS.has(configured.hostname)) {
    return configured.origin;
  }
  return null;
}

export function publicBaseUrl(env) {
  return configuredPublicOrigin(env) ?? PRODUCTION_PUBLIC_ORIGIN;
}

// True when the isolated loopback exception is in effect; stored
// URLs minted earlier (e.g. under the production fallback) are then
// projected onto the loopback origin for display/download.
export function isolatedLoopbackOrigin(env) {
  if (!isIsolatedMode(env)) return null;
  const origin = configuredPublicOrigin(env);
  return origin && origin.startsWith("http://") ? origin : null;
}
