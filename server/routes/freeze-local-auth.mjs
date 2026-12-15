// Shared authorization for the loopback freeze entries
// (/api/admin/platform/d1-freeze-local, PR #992, and
// /api/admin/platform/c1-freeze-local, PR #993).
//
// Loopback remoteAddress alone is NOT proof of a local caller: when a
// public Admin HTTPS reverse proxy connects to the app via loopback,
// external requests also arrive with remoteAddress 127.0.0.1. These
// routes therefore require all of:
//
//   1. a loopback socket peer (127.0.0.1 / ::1, normalized; the
//      forwarded headers below never confer loopback identity), and
//   2. no proxy-forwarding headers at all (a request that arrived
//      through a reverse proxy is refused even with a valid key, so
//      the key can never be exercised from the public side), and
//   3. the dedicated local key in the `x-freeze-local-key` header,
//      compared in constant time against
//      `state.platform.freezeLocalKey` (env FREEZE_LOCAL_KEY).
//
// Fail closed: when no key is configured (or it is shorter than 32
// characters) the entries refuse every request. Provisioning the key
// on the host is an operator step; until then the freeze entries are
// disabled rather than anonymous.

import { createHash, timingSafeEqual } from "node:crypto";
import {
  DEFAULT_ADMIN_ALLOWED_CIDRS,
  createIpAllowlist,
  normalizeIpAddress
} from "../services/ip-address.mjs";

export const FREEZE_LOCAL_KEY_HEADER = "x-freeze-local-key";
export const FREEZE_LOCAL_KEY_MIN_LENGTH = 32;

const FORWARDED_HEADERS = [
  "forwarded",
  "via",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-forwarded-proto",
  "x-forwarded-server",
  "x-real-ip"
];

export const isLoopbackAddress = createIpAllowlist(DEFAULT_ADMIN_ALLOWED_CIDRS);

export function isLoopbackRequest(req) {
  return isLoopbackAddress(normalizeIpAddress(req.socket?.remoteAddress || ""));
}

export function hasForwardedHeaders(req) {
  const headers = req.headers ?? {};
  return FORWARDED_HEADERS.some((name) => headers[name] !== undefined);
}

function keyMatches(presented, configured) {
  if (typeof presented !== "string" || typeof configured !== "string") return false;
  if (configured.length < FREEZE_LOCAL_KEY_MIN_LENGTH) return false;
  // Hash both sides so the comparison is constant-time and does not
  // leak the configured length.
  const presentedDigest = createHash("sha256").update(presented).digest();
  const configuredDigest = createHash("sha256").update(configured).digest();
  return timingSafeEqual(presentedDigest, configuredDigest);
}

export function isFreezeLocalAuthorized(req, state) {
  if (!isLoopbackRequest(req)) return false;
  if (hasForwardedHeaders(req)) return false;
  return keyMatches(
    req.headers?.[FREEZE_LOCAL_KEY_HEADER],
    state?.platform?.freezeLocalKey
  );
}

export function requireFreezeLocal(state) {
  return function freezeLocalGuard(req, res, next) {
    if (!isLoopbackRequest(req)) {
      res.status(403).json({ error: "loopback_required" });
      return;
    }
    if (!isFreezeLocalAuthorized(req, state)) {
      res.status(403).json({ error: "freeze_local_key_required" });
      return;
    }
    next();
  };
}
