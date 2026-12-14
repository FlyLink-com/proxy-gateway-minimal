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
//      (no approved model service yet: no fake production answers)
// Success is an SSE stream (delta/tool/ticket_preview/done/error).
// The browser never reaches this route directly: Portal BFF -> Relay
// (kind assistant_chat) -> Worker. Relay/model keys never leave the
// server side, and conversation originals are never logged.

import { authenticatePortalAccount } from "../business-read-routes.mjs";
import { resolveAssistantProvider } from "./provider.mjs";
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

  const provider = resolveAssistantProvider(env, options);
  if (!provider) {
    return jsonError(
      503,
      "assistant_not_configured",
      "the AI support assistant is not configured",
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
