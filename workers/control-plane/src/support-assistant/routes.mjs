// AI support assistant route (2026-12-14):
//   POST /v1/me/support-assistant/respond
//
// Gate order, all fail-closed:
//   1. method + no query string
//   2. independent switch PORTAL_SUPPORT_ASSISTANT_ENABLED === "true"
//      (default off; independent of BUSINESS_WRITE / SUPPORT_WRITE)
//   3. Cognito Bearer + D1 binding -> account (authenticatePortalAccount)
//   4. strict body validation (user/assistant text turns only)
//   5. provider must be configured, else 503 assistant_not_configured
//      (Workers AI binding + daily neuron budget guard; no model
//      key exists and no fake production answers are ever served)
// Success is an SSE stream (delta/tool/ticket_preview/done/error).
// The browser never reaches this route directly: Portal BFF -> Relay
// (kind assistant_chat) -> Worker. Relay/model keys never leave the
// server side, and conversation originals are never logged.

import { authenticatePortalAccount } from "../business-read-routes.mjs";
import {
  ASSISTANT_MAX_OUTPUT_TOKENS,
  resolveAssistantProvider,
} from "./provider.mjs";
import { sharedAssistantRateLimiter } from "./rate-limit.mjs";
import {
  createD1AssistantBudget,
  resolveDailyNeuronCap,
} from "./usage.mjs";
import { runAssistant } from "./service.mjs";
import {
  ASSISTANT_LIMITS,
  AssistantValidationError,
  validateRespondBody,
} from "./validation.mjs";

export const SUPPORT_ASSISTANT_PATH = "/v1/me/support-assistant/respond";

function jsonError(status, code, message) {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export function isSupportAssistantPath(pathname) {
  return pathname === SUPPORT_ASSISTANT_PATH;
}

export async function handleSupportAssistantRespond(request, env, options = {}) {
  if (request.method !== "POST") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const url = new URL(request.url);
  if ([...url.searchParams.keys()].length > 0) {
    return jsonError(400, "invalid_query", "query is invalid");
  }
  if (env?.PORTAL_SUPPORT_ASSISTANT_ENABLED !== "true") {
    return jsonError(
      503,
      "assistant_not_enabled",
      "the AI support assistant is not enabled",
    );
  }
  const auth = await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth.response;

  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > ASSISTANT_LIMITS.maxBodyBytes) {
    return jsonError(400, "invalid_body", "request body is too large");
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return jsonError(400, "invalid_body", "request body must be a JSON object");
  }
  let messages;
  try {
    messages = validateRespondBody(parsed);
  } catch (error) {
    if (error instanceof AssistantValidationError) {
      return jsonError(400, error.code, "request body is invalid");
    }
    throw error;
  }

  // Optional small-scope allowlist: when set (comma-separated account
  // ids), only those accounts may use the assistant; everyone else
  // sees the same not-enabled response as when the switch is off.
  const allowlist = typeof env?.PORTAL_SUPPORT_ASSISTANT_ACCOUNT_ALLOWLIST === "string"
    ? env.PORTAL_SUPPORT_ASSISTANT_ACCOUNT_ALLOWLIST.split(",")
      .map((id) => id.trim()).filter(Boolean)
    : [];
  if (allowlist.length > 0 && !allowlist.includes(auth.account.id)) {
    return jsonError(
      503,
      "assistant_not_enabled",
      "the AI support assistant is not enabled",
    );
  }

  const capNeurons = resolveDailyNeuronCap(env);
  const budget = options.budget ?? (capNeurons === null || !env.CONTROL_DB
    ? null
    : createD1AssistantBudget({
      db: env.CONTROL_DB, capNeurons, nowMs: options.nowMs,
    }));
  const provider = resolveAssistantProvider(env, { ...options, budget });
  if (!provider) {
    return jsonError(
      503,
      "assistant_not_configured",
      "the AI support assistant is not configured",
    );
  }

  // Abuse guard before any model call: per-account + global rate
  // and estimated-token budget, fail-closed with 429. The daily
  // neuron hard cap itself is enforced per model round by the
  // provider's reserve/settle budget guard (usage.mjs).
  const limiter = options.rateLimiter ?? sharedAssistantRateLimiter;
  const inputChars = messages.reduce(
    (sum, message) => sum + [...message.text].length, 0,
  );
  const estimatedTokens = inputChars + ASSISTANT_MAX_OUTPUT_TOKENS;
  if (!limiter.tryAcquire(auth.account.id, estimatedTokens, options.nowMs)) {
    return jsonError(
      429,
      "assistant_rate_limited",
      "the AI support assistant is busy, please try again later",
    );
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      try {
        for await (const { event, data } of runAssistant({
          provider,
          db: env.CONTROL_DB,
          accountId: auth.account.id,
          messages,
          signal: request.signal,
          providerTimeoutMs: options.providerTimeoutMs,
          toolTimeoutMs: options.toolTimeoutMs,
        })) {
          controller.enqueue(
            encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
          );
        }
      } catch {
        try {
          controller.enqueue(encoder.encode(
            `event: error\ndata: ${JSON.stringify({ code: "assistant_unavailable" })}\n\n`,
          ));
        } catch { /* client already gone */ }
      } finally {
        try { controller.close(); } catch { /* already closed */ }
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}
