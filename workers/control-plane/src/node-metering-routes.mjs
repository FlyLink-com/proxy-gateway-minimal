// POST /v1/internal/metering/node-counters (phase 1, 2026-12-28).
//
// Node-level counters + heartbeats from the node metering agent.
// Auth reuses internal-node-auth: a node token may only report its
// own nodeRef and channels inside its allow-list (403 otherwise,
// fail-closed); the legacy global token may report any node
// (transition). Production requires the independent domain switch
// NODE_METERING_WRITE_PRODUCTION_ENABLED=true (default off), so
// the skeleton can be disabled without touching user metering.
// Mounting this route deploys/enables nothing by itself.

import { resolveMoneyWriteGate } from "./business-write-gate.mjs";
import {
  internalAuthAllowsChannels, resolveInternalNodeAuth,
} from "./internal-node-auth.mjs";
import { channelsForNodeRef }
  from "./commerce/node-traffic-metering-isolated.mjs";

const MAX_BODY_BYTES = 16384;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/;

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

export async function handleNodeCounters(request, env) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  let gate;
  try {
    gate = await resolveMoneyWriteGate(env, {
      allowProduction: true,
      productionFlag: "NODE_METERING_WRITE_PRODUCTION_ENABLED",
    });
  } catch (error) {
    return jsonError(503, error?.code ?? "business_write_not_enabled",
      "node metering write is not enabled");
  }
  const auth = await resolveInternalNodeAuth(request, env);
  if (!auth) {
    return jsonError(401, "unauthorized", "a valid write token is required");
  }
  if (auth.kind === "node"
      && !(auth.scopes instanceof Set && auth.scopes.has("metering.write"))) {
    return jsonError(403, "node_scope_forbidden",
      "node token is not authorized for metering");
  }
  const idempotencyKey = request.headers.get("idempotency-key");
  if (typeof idempotencyKey !== "string"
      || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return jsonError(400, "invalid_idempotency_key",
      "Idempotency-Key header is required (16-128 characters)");
  }
  const rawBody = await request.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return jsonError(400, "invalid_body", "request body is too large");
  }
  let parsed;
  try { parsed = JSON.parse(rawBody); } catch {
    return jsonError(400, "invalid_body", "request body must be a JSON object");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return jsonError(400, "invalid_body", "request body must be a JSON object");
  }
  // Node-token scope: own nodeRef only, channels subset of allow-list.
  if (auth.kind === "node" && parsed.nodeRef !== auth.nodeRef) {
    return jsonError(403, "node_scope_forbidden",
      "node token is not authorized for this node");
  }
  const counters = Array.isArray(parsed.counters) ? parsed.counters : [];
  const namedChannels = counters
    .map((counter) => counter?.channelRef)
    .filter((channel) => channel !== null && channel !== undefined);
  if (namedChannels.length > 0
      && !internalAuthAllowsChannels(auth, namedChannels)) {
    return jsonError(403, "node_channel_forbidden",
      "node token is not authorized for this channel");
  }
  const knownChannels = channelsForNodeRef(parsed.nodeRef);
  if (knownChannels
      && namedChannels.some((channel) => !knownChannels.includes(channel))) {
    return jsonError(403, "node_channel_forbidden",
      "channel does not belong to this node");
  }
  try {
    const { recordNodeCountersIsolated } = await import(
      "./commerce/node-traffic-metering-isolated.mjs");
    const result = await recordNodeCountersIsolated({
      db: env.CONTROL_DB, epoch: gate.epoch, gateMode: gate.mode,
      nodeRef: parsed.nodeRef, observedAt: parsed.observedAt,
      bootId: parsed.bootId ?? null,
      agentVersion: parsed.agentVersion ?? null,
      counters: parsed.counters, heartbeats: parsed.heartbeats,
    });
    return jsonResponse(200, { nodeMetering: result });
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : null;
    if (code && code.startsWith("invalid_")) {
      return jsonError(400, code, "node counters payload is invalid");
    }
    return jsonError(503, code ?? "node_metering_unavailable",
      "node metering write was not accepted");
  }
}
