// Node-scoped internal tokens (JP child onboarding).
//
// Historically every owned node held the same global write token
// (CONTROL_PLANE_WRITE_TOKEN): a compromised child node could pull
// every channel's credential material and forge metering for any
// channel. INTERNAL_NODE_TOKENS_JSON adds per-node tokens, each bound
// to an allow-list of channels:
//
//   {
//     "node-vultr-jp-01": {
//       "token": "<node token, secret value, never in the repo>",
//       "channels": ["channel-vultr-jp-01-hy2", "...-tuic", "...-vless-..."]
//     }
//   }
//
// Semantics:
// - The legacy global token still authorizes everything (transition:
//   BWH keeps working untouched until it is rotated onto a node token,
//   after which the global token can be retired by removing it).
// - A node token authorizes only requests whose channel set is a
//   subset of its allow-list; a superset is 403 fail-closed.
// - When INTERNAL_NODE_TOKENS_JSON is unset/empty, behaviour is
//   exactly the legacy behaviour (global token only).
// - Malformed entries never grant access: unparseable config, missing
//   token, or an empty/invalid channel list simply does not match.
// - A node token must differ from the global token and from every
//   other node token: if the presented token matches both the global
//   token and a node entry, or matches multiple node entries, auth
//   fails closed (null) instead of silently widening scope.
//   Tokens are compared over SHA-256 digests (constant time, no
//   length leak), same as auth.mjs.

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

async function sha256(text) {
  const digest = await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(text));
  return new Uint8Array(digest);
}

function digestsEqual(a, b) {
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

function bearerToken(request) {
  const header = request.headers.get("authorization");
  if (typeof header !== "string") return null;
  const match = /^Bearer ([^\s]+)$/.exec(header);
  return match ? match[1] : null;
}

// Parse INTERNAL_NODE_TOKENS_JSON into [{nodeRef, token, channels:Set}].
// Invalid entries are dropped (never grant); returns [] when unset.
export function parseInternalNodeTokens(env) {
  const raw = env?.INTERNAL_NODE_TOKENS_JSON;
  if (typeof raw !== "string" || !raw.trim()) return [];
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return [];
  }
  const entries = [];
  for (const [nodeRef, value] of Object.entries(parsed)) {
    if (!REF_RE.test(nodeRef)) continue;
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const token = typeof value.token === "string" ? value.token : "";
    if (token.length < 16) continue;
    if (!Array.isArray(value.channels) || value.channels.length === 0
        || value.channels.length > 16
        || value.channels.some((c) => typeof c !== "string" || !REF_RE.test(c))) {
      continue;
    }
    entries.push({ nodeRef, token, channels: new Set(value.channels) });
  }
  return entries;
}

// Resolve the caller of an internal node-facing endpoint.
// Returns { kind: "global" } for the legacy write token,
// { kind: "node", nodeRef, channels } for a node token, or null.
//
// Node skeleton phase 1: D1-issued per-node tokens (napi_ prefix,
// hash-stored, scoped, revocable -- node-skeleton.mjs) resolve here
// too, so metering/materials accept them with the same channel-
// subset rule. Legacy secret-map tokens keep exactly the scopes
// they already exercise (metering.write + materials.read); the new
// skeleton surfaces (receipts/backfill/config) require a D1 token.
export async function resolveInternalNodeAuth(request, env) {
  const presented = bearerToken(request);
  if (!presented) return null;
  if (presented.startsWith("napi_")) {
    const { resolveNodeApiToken } = await import("./node-skeleton.mjs");
    return resolveNodeApiToken(request, env);
  }
  const presentedDigest = await sha256(presented);
  const globalToken = env?.CONTROL_PLANE_WRITE_TOKEN;
  const matchesGlobal = typeof globalToken === "string"
    && globalToken.length > 0
    && digestsEqual(presentedDigest, await sha256(globalToken));
  const nodeMatches = [];
  for (const entry of parseInternalNodeTokens(env)) {
    if (digestsEqual(presentedDigest, await sha256(entry.token))) {
      nodeMatches.push(entry);
    }
  }
  // Ambiguous identity (node token reused as global, or shared across
  // nodes) fails closed: scope must never widen by configuration error.
  if (nodeMatches.length > 1) return null;
  if (nodeMatches.length === 1) {
    if (matchesGlobal) return null;
    const [entry] = nodeMatches;
    return {
      kind: "node", source: "secret", nodeRef: entry.nodeRef,
      channels: entry.channels,
      scopes: new Set(["metering.write", "materials.read"]),
    };
  }
  if (matchesGlobal) {
    return { kind: "global", nodeRef: null, channels: null };
  }
  return null;
}

// True when `auth` may touch every channel in `channels`.
// Global auth is unrestricted (transition); node auth is subset-only.
export function internalAuthAllowsChannels(auth, channels) {
  if (!auth) return false;
  if (auth.kind === "global") return true;
  if (!Array.isArray(channels) || channels.length === 0) return false;
  return channels.every((c) => typeof c === "string" && auth.channels.has(c));
}
