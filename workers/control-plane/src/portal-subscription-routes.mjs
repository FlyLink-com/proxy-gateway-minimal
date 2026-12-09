// Portal subscription link generate/display on the Worker (Cognito
// login surface). The D1 backfill deliberately carries no raw
// subscription_url and artifacts are hash-only, so an existing
// delivered order cannot be "revealed" from stored material: the
// first generate/reveal for a bound account with an active,
// in-window entitlement mints a fresh artifact for the order's
// existing tenant, stores the resulting public URL on the portal
// request row, and returns it. Later calls return the stored URL
// unchanged (no silent rotation); reset explicitly rotates: mint a
// new artifact, revoke the order's previous artifact, replace URL.
//
// Routes (Cognito + D1 binding, same gate as /v1/me reads; writes
// additionally require the subscription production gate):
//   GET  /v1/me/subscription/requests  order list with current stored URL
//   POST /v1/me/subscription/generate  {planId, clientTarget}
//   POST /v1/me/subscription/reveal    {requestRef}
//   POST /v1/me/subscription/reset     {requestRef} + Idempotency-Key
// No entitlement is created, no coins move, and no BWH path is
// consulted: an account without a delivered order backed by an
// active entitlement fails closed instead of fabricating a link.

import { createHash } from "node:crypto";
import { authenticatePortalAccount } from "./business-read-routes.mjs";
import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import { createEpochFencedD1 } from "./epoch-fenced-d1.mjs";
import { isWriteAuthorized } from "./auth.mjs";
import { createPortalTotpSecretProtector } from
  "../../../server/services/platform/portal-totp-verifier.mjs";

const MAX_BODY_BYTES = 4096;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PLAN_IDS = new Set(["trial", "monthly", "monthly_basic", "monthly_plus", "yearly"]);
const CLIENT_TARGETS = new Set(["clash", "karing"]);

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
function jsonError(status, code) {
  return jsonResponse(status, { error: code });
}

function publicBaseUrl(env) {
  try {
    const configured = new URL(String(env?.SUBSCRIPTION_PUBLIC_BASE_URL || "").trim());
    if (configured.protocol === "https:" && !configured.username
        && configured.pathname === "/" && !configured.search && !configured.hash) {
      return configured.origin;
    }
  } catch { /* fall through to the production public origin */ }
  return "https://sub.gccwebos.com";
}

function randomArtifactSecret() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

const sha256Hex = (value) =>
  createHash("sha256").update(String(value), "utf8").digest("hex");

// Portal client contract shape (mapAccessRequest in the admin app).
function projectRequest(row, subscriptionUrl) {
  return {
    id: row.id,
    portalUserRef: row.portal_user_ref,
    plan: row.plan,
    clientTarget: row.client_target,
    durationDays: Number(row.duration_days),
    quantity: Number(row.quantity),
    status: row.status,
    nextAction: row.next_action,
    submittedAt: row.submitted_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    validUntil: row.valid_until,
    entitlementRef: row.entitlement_ref,
    accessGrantRef: row.access_grant_ref,
    ...(subscriptionUrl ? { subscriptionUrl } : {}),
  };
}

const REQUEST_COLUMNS = `p.id, p.portal_user_ref, p.plan, p.client_target,
  p.duration_days, p.quantity, p.status, p.next_action, p.submitted_at,
  p.updated_at, p.expires_at, p.valid_until, p.entitlement_ref,
  p.access_grant_ref, p.tenant_id, p.artifact_id, p.subscription_url`;

// A delivered order is link-eligible only while its entitlement and
// tenant are both active and in window; anything else must not mint
// or reveal material.
async function eligibleRequest(db, accountId, requestRef, atIso) {
  const refClause = requestRef ? "AND p.id = ?" : "";
  const binds = requestRef
    ? [accountId, requestRef, atIso, atIso, atIso]
    : [accountId, atIso, atIso, atIso];
  return db.prepare(
    `SELECT ${REQUEST_COLUMNS}
       FROM platform_portal_access_requests p
       JOIN platform_entitlements e ON e.id = p.entitlement_ref
       JOIN subscription_tenants t ON t.id = p.tenant_id
      WHERE p.portal_user_ref = ? ${refClause}
        AND p.status IN ('delivered', 'issued')
        AND e.account_id = p.portal_user_ref
        AND e.status = 'active' AND e.valid_from <= ? AND e.valid_until > ?
        AND t.status = 'active' AND t.expires_at > ?
      ORDER BY e.valid_until DESC, p.updated_at DESC, p.id DESC
      LIMIT 1`).bind(...binds).first();
}

async function gateOrNull(env) {
  try {
    return await resolveMoneyWriteGate(env, {
      allowProduction: true,
      productionFlag: "SUBSCRIPTION_WRITE_PRODUCTION_ENABLED",
    });
  } catch {
    return null;
  }
}

async function authenticate(request, env, options) {
  const auth = options?.authenticator
    ? await options.authenticator(request, env)
    : await authenticatePortalAccount(request, env, options);
  if (auth.response) {
    return {
      response: auth.response.status === 401
        ? jsonError(401, "invalid_session")
        : jsonError(403, "subscription_account_ineligible"),
    };
  }
  return auth;
}

async function readBody(request, allowedKeys) {
  if ([...new URL(request.url).searchParams.keys()].length !== 0) return null;
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const keys = Object.keys(parsed).sort();
  if (keys.join(",") !== [...allowedKeys].sort().join(",")) return null;
  return parsed;
}

// Mint (or return the already-minted) link for an eligible order.
// The insert+update run in one epoch-fenced batch guarded on the
// stored URL still being empty, so concurrent first clicks converge
// on exactly one artifact/URL.
async function mintOrReveal(env, gate, row, atIso) {
  if (row.subscription_url) return row.subscription_url;
  const secret = randomArtifactSecret();
  const artifactId = `art_${sha256Hex(secret).slice(0, 32)}`;
  const url = `${publicBaseUrl(env)}/sub/a/${secret}`;
  const fenced = createEpochFencedD1(env.CONTROL_DB, gate.epoch);
  await fenced.batch([
    // Rotate the legacy tenant token in the same batch: the old
    // /sub/clash.yaml?token= link must die when a new link is issued,
    // otherwise the previous subscription keeps rendering forever.
    // Guarded on the stored URL still being empty so a concurrent
    // first-click loser cannot rotate the token away from the winner.
    fenced.prepare(
      `UPDATE subscription_tenants
          SET token_hash = ?, token_prefix = ?, updated_at = ?
        WHERE id = ? AND EXISTS (SELECT 1 FROM platform_portal_access_requests
                       WHERE id = ? AND (subscription_url IS NULL
                                          OR subscription_url = ''))`)
      .bind(sha256Hex(secret), secret.slice(0, 12), atIso, row.tenant_id, row.id),
    fenced.prepare(
      `DELETE FROM subscription_temp_links
        WHERE tenant_id = ? AND EXISTS (SELECT 1 FROM platform_portal_access_requests
                       WHERE id = ? AND (subscription_url IS NULL
                                          OR subscription_url = ''))`)
      .bind(row.tenant_id, row.id),
    fenced.prepare(
      `INSERT INTO subscription_artifacts
         (id, tenant_id, artifact_hash, artifact_prefix, status,
          refresh_count, created_at, updated_at)
       SELECT ?, ?, ?, ?, 'active', 0, ?, ?
        WHERE EXISTS (SELECT 1 FROM platform_portal_access_requests
                       WHERE id = ? AND (subscription_url IS NULL
                                          OR subscription_url = ''))`)
      .bind(artifactId, row.tenant_id, sha256Hex(secret),
        secret.slice(0, 12), atIso, atIso, row.id),
    fenced.prepare(
      `UPDATE platform_portal_access_requests
          SET subscription_url = ?, artifact_id = ?, updated_at = ?
        WHERE id = ? AND (subscription_url IS NULL OR subscription_url = '')`)
      .bind(url, artifactId, atIso, row.id),
  ]);
  const stored = await env.CONTROL_DB.prepare(
    "SELECT subscription_url FROM platform_portal_access_requests WHERE id = ?")
    .bind(row.id).first();
  return stored?.subscription_url || null;
}

export async function handleMySubscriptionRequests(request, env, options) {
  if (request.method !== "GET") return jsonError(405, "subscription_request_invalid");
  if ([...new URL(request.url).searchParams.keys()].length !== 0) {
    return jsonError(400, "subscription_request_invalid");
  }
  const auth = await authenticate(request, env, options);
  if (auth.response) return auth.response;
  try {
    const { results } = await env.CONTROL_DB.prepare(
      `SELECT ${REQUEST_COLUMNS}
         FROM platform_portal_access_requests p
        WHERE p.portal_user_ref = ?
        ORDER BY p.submitted_at ASC, p.id ASC
        LIMIT 50`).bind(auth.account.id).all();
    return jsonResponse(200, {
      // Carry the currently stored URL so a page reload displays the
      // live (post-reset) link instead of a stale in-memory one.
      items: results.map((row) => projectRequest(row, row.subscription_url || null)),
    });
  } catch {
    return jsonError(503, "subscription_unavailable");
  }
}

async function generateOrReveal(request, env, options, requestRef) {
  if (request.method !== "POST") return jsonError(405, "subscription_request_invalid");
  const gate = await gateOrNull(env);
  if (!gate) return jsonError(503, "subscription_unavailable");
  const auth = await authenticate(request, env, options);
  if (auth.response) return auth.response;
  const atIso = new Date().toISOString();
  try {
    const row = await eligibleRequest(env.CONTROL_DB, auth.account.id, requestRef, atIso);
    if (!row) return jsonError(403, "subscription_not_active");
    const url = await mintOrReveal(env, gate, row, atIso);
    if (!url) return jsonError(503, "subscription_unavailable");
    return jsonResponse(200, { request: projectRequest(row, url) });
  } catch {
    return jsonError(503, "subscription_unavailable");
  }
}

export async function handleGenerateSubscriptionLink(request, env, options) {
  const body = await readBody(request, ["planId", "clientTarget"]);
  if (!body || !PLAN_IDS.has(body.planId) || !CLIENT_TARGETS.has(body.clientTarget)) {
    return jsonError(400, "subscription_request_invalid");
  }
  return generateOrReveal(request, env, options, null);
}

export async function handleRevealSubscriptionLink(request, env, options) {
  const body = await readBody(request, ["requestRef"]);
  if (!body || !REF_RE.test(body.requestRef ?? "")) {
    return jsonError(400, "subscription_request_invalid");
  }
  return generateOrReveal(request, env, options, body.requestRef);
}


// Reset must block the previously downloaded subscription on owned
// nodes, not only kill the link: rotate the per-order edge credential
// material rendered into the new subscription. Material is derived
// deterministically from the reset secret so an idempotent replay
// converges on the same credentials. TUIC keeps its uuid (the runtime
// user map is keyed by uuid) and rotates only the password; every
// other channel rotates uuid+password. The BWH runtime sync pulls the
// protected material and rewrites the owned-node user configs, so the
// old uuid/password pair stops authenticating.
function rotatedMaterial(secret, channelRef, current) {
  const digest = (label) => sha256Hex(
    `portal-subscription-reset-material:${secret}:${channelRef}:${label}`);
  const hex = digest("uuid");
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-`
    + `${"89ab"[parseInt(hex[16], 16) % 4]}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  const password = Buffer.from(digest("password"), "hex")
    .toString("base64url").slice(0, 32);
  const keepUuid = /tuic/i.test(channelRef) && current?.uuid;
  return { uuid: keepUuid ? current.uuid : uuid, password };
}

function materialDigest(material) {
  return `sha256:${createHash("sha256").update(material.uuid)
    .update("\0").update(material.password).digest("hex")}`;
}

async function credentialRotationStatements(env, fenced, row, secret, atIso) {
  let credentials;
  try {
    const { results } = await env.CONTROL_DB.prepare(
      `SELECT edge_channel_ref, edge_credential_ref
         FROM platform_portal_edge_credentials WHERE request_id = ?`)
      .bind(row.id).all();
    credentials = results || [];
  } catch (error) {
    // No edge-credential table means no per-order material to rotate
    // (legacy/synthetic tenants); any other failure fails closed.
    return /no such table/i.test(String(error?.message || error)) ? [] : null;
  }
  if (!credentials.length) return [];
  let protector;
  try {
    protector = createPortalTotpSecretProtector({
      key: env.THIRD_PARTY_SUBSCRIPTION_SECRET_KEY });
  } catch { return null; }
  const statements = [];
  for (const credential of credentials) {
    let current = null;
    try {
      const stored = await env.CONTROL_DB.prepare(
        `SELECT protected_material FROM subscription_credential_materials
          WHERE credential_ref = ?`).bind(credential.edge_credential_ref).first();
      if (stored?.protected_material) {
        current = JSON.parse(protector.unprotect(stored.protected_material));
      }
    } catch { return null; }
    const material = rotatedMaterial(
      secret, credential.edge_channel_ref, current);
    const digest = materialDigest(material);
    statements.push(fenced.prepare(
      `INSERT INTO subscription_credential_materials
         (credential_ref, material_digest, protected_material, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(credential_ref) DO UPDATE SET
         material_digest = excluded.material_digest,
         protected_material = excluded.protected_material,
         updated_at = excluded.updated_at`)
      .bind(credential.edge_credential_ref, digest,
        protector.protect(JSON.stringify(material)), atIso, atIso));
    statements.push(fenced.prepare(
      `UPDATE platform_portal_edge_credentials
          SET edge_material_digest = ?
        WHERE request_id = ? AND edge_credential_ref = ?`)
      .bind(digest, row.id, credential.edge_credential_ref));
  }
  return statements;
}

// Owned-node runtime sync (BWH): the node host pulls the current
// protected credential material for its channels with the Worker
// write token (same credential as metering) and rewrites its local
// hysteria2/tuic/xray user configs. Material stays protector-
// encrypted in transit; the host decrypts with its local key.
export async function handleCredentialMaterialSync(request, env) {
  if (request.method !== "POST") return jsonError(405, "subscription_request_invalid");
  if (!(await isWriteAuthorized(request, env))) {
    return jsonError(401, "unauthorized");
  }
  const body = await readBody(request, ["channels"]);
  if (!body || !Array.isArray(body.channels) || body.channels.length === 0
      || body.channels.length > 16
      || body.channels.some((c) => typeof c !== "string" || !REF_RE.test(c))) {
    return jsonError(400, "subscription_request_invalid");
  }
  try {
    const placeholders = body.channels.map(() => "?").join(", ");
    const { results } = await env.CONTROL_DB.prepare(
      `SELECT c.edge_channel_ref AS channel, c.edge_credential_ref AS ref,
              c.edge_material_digest AS digest, m.protected_material AS protected
         FROM platform_portal_edge_credentials c
         JOIN subscription_credential_materials m
           ON m.credential_ref = c.edge_credential_ref
        WHERE c.edge_channel_ref IN (${placeholders})`)
      .bind(...body.channels).all();
    return jsonResponse(200, { items: results || [] });
  } catch {
    return jsonError(503, "subscription_unavailable");
  }
}

export async function handleResetSubscriptionLink(request, env, options) {
  if (request.method !== "POST") return jsonError(405, "subscription_request_invalid");
  const idempotencyKey = request.headers.get("idempotency-key") ?? "";
  if (!/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)) {
    return jsonError(400, "subscription_request_invalid");
  }
  const body = await readBody(request, ["requestRef"]);
  if (!body || !REF_RE.test(body.requestRef ?? "")) {
    return jsonError(400, "subscription_request_invalid");
  }
  const gate = await gateOrNull(env);
  if (!gate) return jsonError(503, "subscription_unavailable");
  const auth = await authenticate(request, env, options);
  if (auth.response) return auth.response;
  const atIso = new Date().toISOString();
  try {
    const row = await eligibleRequest(
      env.CONTROL_DB, auth.account.id, body.requestRef, atIso);
    if (!row) return jsonError(403, "subscription_not_active");
    // Deterministic artifact per idempotency key: a retried reset
    // converges on the same new link instead of rotating twice.
    const secret = sha256Hex(
      `portal-subscription-reset:${auth.account.id}:${row.id}:${idempotencyKey}`)
      .slice(0, 43);
    const artifactId = `art_${sha256Hex(secret).slice(0, 32)}`;
    if (row.artifact_id === artifactId && row.subscription_url) {
      return jsonResponse(200, {
        request: {
          ...projectRequest(row, row.subscription_url),
          event: { type: "subscription_link_reset", occurredAt: row.updated_at },
        },
      });
    }
    const url = `${publicBaseUrl(env)}/sub/a/${secret}`;
    const fenced = createEpochFencedD1(env.CONTROL_DB, gate.epoch);
    const rotation = await credentialRotationStatements(
      env, fenced, row, secret, atIso);
    if (rotation === null) return jsonError(503, "subscription_unavailable");
    await fenced.batch([
      ...rotation,
      fenced.prepare(
        `INSERT INTO subscription_artifacts
           (id, tenant_id, artifact_hash, artifact_prefix, status,
            refresh_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', 0, ?, ?)
         ON CONFLICT(id) DO NOTHING`)
        .bind(artifactId, row.tenant_id, sha256Hex(secret),
          secret.slice(0, 12), atIso, atIso),
      fenced.prepare(
        `UPDATE subscription_artifacts
            SET status = 'revoked', updated_at = ?
          WHERE tenant_id = ? AND status = 'active' AND id <> ?`)
        .bind(atIso, row.tenant_id, artifactId),
      // Revoke the legacy tenant token + temp links too: reset must
      // kill every previous subscription link form, not only the
      // artifact form. The new secret becomes the tenant token, so
      // /sub/clash.yaml?token=<new> renders the new subscription.
      fenced.prepare(
        `UPDATE subscription_tenants
            SET token_hash = ?, token_prefix = ?, updated_at = ?
          WHERE id = ?`)
        .bind(sha256Hex(secret), secret.slice(0, 12), atIso, row.tenant_id),
      fenced.prepare(
        "DELETE FROM subscription_temp_links WHERE tenant_id = ?")
        .bind(row.tenant_id),
      fenced.prepare(
        `UPDATE platform_portal_access_requests
            SET subscription_url = ?, artifact_id = ?, updated_at = ?
          WHERE id = ?`)
        .bind(url, artifactId, atIso, row.id),
    ]);
    return jsonResponse(200, {
      request: {
        ...projectRequest({ ...row, updated_at: atIso }, url),
        event: { type: "subscription_link_reset", occurredAt: atIso },
      },
    });
  } catch {
    return jsonError(503, "subscription_unavailable");
  }
}
