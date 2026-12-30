// Node-facing skeleton endpoints (phase 1, 2026-12-28).
//
//   POST /v1/internal/node/enroll       install token -> API token
//                                       + per-node protector key
//   POST /v1/internal/node/receipts     listener/sync/metering/
//                                       version/heartbeat receipts
//   GET  /v1/internal/node/config       own channels + server
//                                       configs + backfill progress
//   POST /v1/internal/node/backfill/run drive own backfill chunk
//
// Auth: enroll by one-time install token (hash-checked, single
// use); everything else by D1-issued per-node API token with the
// matching scope, own node only -- a node token can never report
// receipts, read config or run backfill for another node. Legacy
// global/secret-map tokens are NOT accepted here: skeleton surfaces
// require the revocable D1 token (JP enrolls via adopt + install
// token, its metering/materials paths keep working meanwhile).
// Production requires NODE_SKELETON_WRITE_PRODUCTION_ENABLED=true
// (default off) on top of the business write gate; mounting these
// routes enables nothing by itself.

import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import { createEpochFencedD1Global } from "./epoch-fenced-d1.mjs";
import { resolveInternalNodeAuth } from "./internal-node-auth.mjs";
import {
  NODE_SKELETON_WRITE_FLAG, NodeSkeletonError, enrollNode,
  internalAuthHasScope, nodeProtectorKeyStatus, recordNodeReceipt,
  runBackfillChunk,
} from "./node-skeleton.mjs";
import {
  RatePolicyError, agentRateDesired, agentRateReceipt,
} from "./node-rate-policy.mjs";
import { createPortalTotpSecretProtector } from
  "../../../shared/domain/security/portal-totp-verifier.mjs";

const MAX_BODY_BYTES = 16384;

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
function jsonError(status, code, message) {
  return jsonResponse(status, { error: { code, message } });
}

async function gateOrResponse(env) {
  try {
    const gate = await resolveMoneyWriteGate(env, {
      allowProduction: true,
      productionFlag: NODE_SKELETON_WRITE_FLAG,
    });
    return { gate, db: createEpochFencedD1Global(env.CONTROL_DB, gate.epoch) };
  } catch (error) {
    return {
      response: jsonError(503, error?.code ?? "business_write_not_enabled",
        "node skeleton write is not enabled"),
    };
  }
}

async function readBody(request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed : null;
  } catch {
    return null;
  }
}

async function requireNodeScope(request, env, scope) {
  const auth = await resolveInternalNodeAuth(request, env);
  if (!auth || auth.kind !== "node" || auth.source !== "d1") {
    return { response: jsonError(401, "unauthorized",
      "a per-node API token is required") };
  }
  if (!internalAuthHasScope(auth, scope)) {
    return { response: jsonError(403, "node_scope_forbidden",
      "node token is not authorized for this operation") };
  }
  return { auth };
}

export async function handleNodeEnroll(request, env) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const gated = await gateOrResponse(env);
  if (gated.response) return gated.response;
  const body = await readBody(request);
  if (!body) return jsonError(400, "invalid_body", "JSON body required");
  try {
    const result = await enrollNode({
      db: gated.db, env,
      installToken: body.installToken, versions: body.versions,
    });
    return jsonResponse(201, { node: result });
  } catch (error) {
    if (error instanceof NodeSkeletonError) {
      return jsonError(error.status, error.code, error.code);
    }
    return jsonError(503, "node_enroll_unavailable", "enroll failed");
  }
}

export async function handleNodeReceipt(request, env) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const gated = await gateOrResponse(env);
  if (gated.response) return gated.response;
  const scoped = await requireNodeScope(request, env, "receipts.write");
  if (scoped.response) return scoped.response;
  const body = await readBody(request);
  if (!body) return jsonError(400, "invalid_body", "JSON body required");
  // Own node only: a body naming another node is refused, never
  // silently rewritten.
  if (body.nodeRef !== undefined && body.nodeRef !== scoped.auth.nodeRef) {
    return jsonError(403, "node_scope_forbidden",
      "node token is not authorized for this node");
  }
  try {
    const result = await recordNodeReceipt({
      db: gated.db, nodeRef: scoped.auth.nodeRef,
      kind: body.kind, ok: body.ok, detail: body.detail,
      versions: body.versions,
    });
    return jsonResponse(200, { receipt: result });
  } catch (error) {
    if (error instanceof NodeSkeletonError) {
      return jsonError(error.status, error.code, error.code);
    }
    return jsonError(503, "node_receipt_unavailable", "receipt failed");
  }
}

export async function handleNodeConfig(request, env) {
  if (request.method !== "GET") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const scoped = await requireNodeScope(request, env, "config.read");
  if (scoped.response) return scoped.response;
  const nodeRef = scoped.auth.nodeRef;
  try {
    const skeleton = await env.CONTROL_DB.prepare(
      "SELECT state, display_name, render_priority FROM platform_node_skeleton WHERE node_ref = ?",
    ).bind(nodeRef).first();
    if (!skeleton) return jsonError(404, "node_not_found", "node not found");
    const { results } = await env.CONTROL_DB.prepare(
      `SELECT channel_ref, protocol, priority, protected_server_config
         FROM platform_node_channels WHERE node_ref = ?
        ORDER BY priority ASC, channel_ref ASC`,
    ).bind(nodeRef).all();
    let protector = null;
    try {
      protector = createPortalTotpSecretProtector({
        key: env.THIRD_PARTY_SUBSCRIPTION_SECRET_KEY,
      });
    } catch { protector = null; }
    if (!protector) {
      return jsonError(503, "node_config_unavailable", "config unavailable");
    }
    const channels = [];
    for (const row of results ?? []) {
      let server = null;
      try {
        const plain = protector.unprotect(row.protected_server_config);
        server = typeof plain === "string" ? JSON.parse(plain) : null;
      } catch { server = null; }
      if (!server) {
        return jsonError(503, "node_config_unavailable", "config unavailable");
      }
      channels.push({
        channelRef: row.channel_ref, protocol: row.protocol,
        priority: row.priority, serverConfig: server,
      });
    }
    const job = await env.CONTROL_DB.prepare(
      `SELECT id, state, total, done, failed FROM platform_node_backfill_jobs
        WHERE node_ref = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
    ).bind(nodeRef).first();
    // Protector rotation visibility (ids + overlap deadline only,
    // never key material): the agent can tell its env key id is in
    // the overlap window and an env swap is due.
    const protectorKeys = await nodeProtectorKeyStatus(
      env.CONTROL_DB, nodeRef);
    return jsonResponse(200, {
      node: {
        nodeRef, state: skeleton.state,
        displayName: skeleton.display_name,
        ...protectorKeys,
        channels,
        backfill: job ? {
          jobId: job.id, state: job.state,
          total: job.total, done: job.done, failed: job.failed,
        } : null,
      },
    });
  } catch {
    return jsonError(503, "node_config_unavailable", "config unavailable");
  }
}

export async function handleNodeBackfillRun(request, env) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const gated = await gateOrResponse(env);
  if (gated.response) return gated.response;
  const scoped = await requireNodeScope(request, env, "backfill.run");
  if (scoped.response) return scoped.response;
  const body = await readBody(request) ?? {};
  if (body.nodeRef !== undefined && body.nodeRef !== scoped.auth.nodeRef) {
    return jsonError(403, "node_scope_forbidden",
      "node token is not authorized for this node");
  }
  try {
    const result = await runBackfillChunk({
      db: gated.db, env, nodeRef: scoped.auth.nodeRef,
      jobId: body.jobId ?? null, limit: body.limit,
    });
    return jsonResponse(200, { backfill: result });
  } catch (error) {
    if (error instanceof NodeSkeletonError) {
      return jsonError(error.status, error.code, error.code);
    }
    return jsonError(503, "node_backfill_unavailable", "backfill failed");
  }
}

// Rate policy desired/receipt (phase A). Machine writes run under
// the admin write gate (already open in production), not the
// skeleton write flag: design gates rate writes on the write
// master switch + node.write + fresh MFA for humans, and on the
// per-node rate scopes for the agent. Own node only, from token.
async function rateGateOrResponse(env) {
  try {
    const gate = await resolveMoneyWriteGate(env, {
      allowProduction: true,
      productionFlag: "ADMIN_WRITE_PRODUCTION_ENABLED",
    });
    return { gate, db: createEpochFencedD1Global(env.CONTROL_DB, gate.epoch) };
  } catch (error) {
    return {
      response: jsonError(503, error?.code ?? "business_write_not_enabled",
        "rate policy write is not enabled"),
    };
  }
}

export async function handleNodeRateDesired(request, env) {
  if (request.method !== "GET") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const scoped = await requireNodeScope(request, env, "rate.read");
  if (scoped.response) return scoped.response;
  const gated = await rateGateOrResponse(env);
  if (gated.response) return gated.response;
  try {
    return jsonResponse(200, await agentRateDesired({
      db: gated.db, env, nodeRef: scoped.auth.nodeRef,
    }));
  } catch (error) {
    if (error instanceof RatePolicyError) {
      return jsonError(error.status, error.code, error.code);
    }
    return jsonError(503, "rate_policy_unavailable", "desired failed");
  }
}

export async function handleNodeRateReceipt(request, env) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const scoped = await requireNodeScope(request, env, "rate.receipt.write");
  if (scoped.response) return scoped.response;
  const gated = await rateGateOrResponse(env);
  if (gated.response) return gated.response;
  const body = await readBody(request);
  if (!body) return jsonError(400, "invalid_body", "JSON body required");
  if (body.nodeRef !== undefined && body.nodeRef !== scoped.auth.nodeRef) {
    return jsonError(403, "node_scope_forbidden",
      "node token is not authorized for this node");
  }
  try {
    return jsonResponse(200, await agentRateReceipt({
      db: gated.db, env, nodeRef: scoped.auth.nodeRef, body,
    }));
  } catch (error) {
    if (error instanceof RatePolicyError) {
      return jsonError(error.status, error.code, error.code);
    }
    return jsonError(503, "rate_policy_unavailable", "receipt failed");
  }
}
