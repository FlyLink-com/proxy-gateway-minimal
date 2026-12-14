// AI support assistant orchestration (2026-12-14).
// Streams provider text deltas, executes registered read-only tools
// between provider rounds (bounded rounds), and surfaces a ticket
// preview event when prepare_ticket_preview succeeds. Cancellation
// (client disconnect) and provider timeout abort the provider call.
// Nothing here writes to D1 and nothing logs conversation originals.

import {
  ASSISTANT_SYSTEM_PROMPT,
  buildProviderMessages,
} from "./context.mjs";
import {
  ASSISTANT_TOOL_DEFINITIONS,
  createAssistantToolRegistry,
  executeAssistantTool,
} from "./tools.mjs";
import { ASSISTANT_LIMITS } from "./validation.mjs";

// Yields SSE-shaped events: {event, data}.
export async function* runAssistant({
  provider,
  db,
  accountId,
  messages,
  signal,
  providerTimeoutMs = ASSISTANT_LIMITS.providerTimeoutMs,
  toolTimeoutMs = ASSISTANT_LIMITS.toolTimeoutMs,
}) {
  const registry = createAssistantToolRegistry({ db, accountId });
  const conversation = buildProviderMessages(messages);
  let outputChars = 0;

  for (let round = 0; round <= ASSISTANT_LIMITS.maxToolRounds; round += 1) {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, providerTimeoutMs);

    const toolCalls = [];
    try {
      const stream = provider.stream({
        system: ASSISTANT_SYSTEM_PROMPT,
        messages: conversation,
        tools: ASSISTANT_TOOL_DEFINITIONS,
        signal: controller.signal,
      });
      for await (const event of stream) {
        if (signal?.aborted) return;
        if (!event || typeof event !== "object") continue;
        if (event.type === "text" && typeof event.text === "string") {
          const remaining = ASSISTANT_LIMITS.maxOutputChars - outputChars;
          if (remaining <= 0) continue;
          const text = [...event.text].slice(0, remaining).join("");
          outputChars += [...text].length;
          if (text) yield { event: "delta", data: { text } };
        } else if (event.type === "tool_call"
            && typeof event.name === "string") {
          toolCalls.push({
            id: typeof event.id === "string" ? event.id : `tool-${round}-${toolCalls.length}`,
            name: event.name,
            args: event.args ?? {},
          });
        }
      }
    } catch {
      if (signal?.aborted) return;
      yield {
        event: "error",
        data: { code: timedOut ? "assistant_timeout" : "assistant_unavailable" },
      };
      return;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }

    if (toolCalls.length === 0) {
      yield { event: "done", data: {} };
      return;
    }
    if (round === ASSISTANT_LIMITS.maxToolRounds) {
      yield { event: "error", data: { code: "assistant_tool_limit" } };
      return;
    }

    conversation.push({ role: "assistant", toolCalls });
    for (const call of toolCalls) {
      yield { event: "tool", data: { name: call.name, status: "running" } };
      const outcome = await executeAssistantTool(
        registry, call.name, call.args, { timeoutMs: toolTimeoutMs },
      );
      if (signal?.aborted) return;
      yield {
        event: "tool",
        data: { name: call.name, status: outcome.ok ? "done" : "error" },
      };
      if (call.name === "prepare_ticket_preview"
          && outcome.ok
          && outcome.result?.preview) {
        yield {
          event: "ticket_preview",
          data: { preview: outcome.result.preview },
        };
      }
      conversation.push({
        role: "tool",
        toolCallId: call.id,
        name: call.name,
        result: outcome,
      });
    }
  }
}
