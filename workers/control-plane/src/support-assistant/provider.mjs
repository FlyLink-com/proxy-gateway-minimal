// AI support assistant model provider (2026-12-14).
//
// Approved model: Cloudflare Workers AI binding (env.AI), model
// @cf/zai-org/glm-4.7-flash. Selection (official catalog checked
// 2026-12-14): Zhipu GLM multilingual model optimized for dialogue
// and multi-turn tool calling, function calling + streaming
// supported, 131k context, and cheap in neurons (5,500 per M input
// tokens / 36,400 per M output tokens), so the 10,000 neurons/day
// free allocation covers roughly a hundred support conversations.
// No DeepSeek/Claude key exists or is needed: the AI binding is
// the only credential, and it never reaches the browser or logs.
//
// Free-only guarantee: every model round first reserves its
// worst-case neurons against the daily self-cap (usage.mjs, 9,000
// of the 10,000 free neurons) and settles to reported usage after.
// Cap reached, counting failure, missing binding, or a
// non-allowlisted model name all fail closed: the route answers
// assistant_not_configured / the stream errors and the UI shows
// "temporarily unable to reply" + ticket fallback. No fake
// answers, no paid call.
//
// Provider contract:
//   provider.stream({ system, messages, tools, signal })
//     -> AsyncIterable of events:
//        { type: "text", text }                       streamed delta
//        { type: "tool_call", id, name, args }        request one tool
//   messages: [{role:"user"|"assistant", text}]
//             | [{role:"assistant", toolCalls:[{id,name,args}]}]
//             | [{role:"tool", toolCallId, name, result}]  (server-fed)
//   tools: [{ name, description, parameters }]  (JSON-schema shaped)
//   signal: AbortSignal for client cancellation / timeout.

import {
  AssistantBudgetError,
  estimateNeurons,
} from "./usage.mjs";

export const ASSISTANT_MODEL_ALLOWLIST = Object.freeze([
  "@cf/zai-org/glm-4.7-flash",
]);
export const ASSISTANT_DEFAULT_MODEL = "@cf/zai-org/glm-4.7-flash";
// Per-round output cap: bounds neurons per round (800 output
// tokens = ~30 neurons) and keeps support answers concise.
export const ASSISTANT_MAX_OUTPUT_TOKENS = 800;

export function resolveAssistantProvider(env, options) {
  const candidate = options?.provider ?? env?.SUPPORT_ASSISTANT_PROVIDER;
  if (candidate && typeof candidate.stream === "function") return candidate;
  const ai = env?.AI;
  if (!ai || typeof ai.run !== "function") return null;
  // No budget guard, no model call: free-only is not optional.
  const budget = options?.budget;
  if (!budget || typeof budget.reserve !== "function"
      || typeof budget.settle !== "function") return null;
  const model = env?.SUPPORT_ASSISTANT_MODEL ?? ASSISTANT_DEFAULT_MODEL;
  if (!ASSISTANT_MODEL_ALLOWLIST.includes(model)) return null;
  return createWorkersAiProvider({ ai, model, budget });
}

function toAiMessages(system, messages) {
  const out = [{ role: "system", content: system }];
  for (const message of messages) {
    if (message.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: message.toolCallId,
        name: message.name,
        content: JSON.stringify(message.result ?? {}),
      });
    } else if (message.role === "assistant" && Array.isArray(message.toolCalls)) {
      out.push({
        role: "assistant",
        content: message.text ?? "",
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: {
            name: call.name,
            arguments: JSON.stringify(call.args ?? {}),
          },
        })),
      });
    } else if (message.role === "user" || message.role === "assistant") {
      out.push({ role: message.role, content: message.text ?? "" });
    }
  }
  return out;
}

function parseToolArgs(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw || "{}");
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

// Normalize one Workers AI payload (stream chunk or whole object)
// into {text, toolCalls, usage}. Shapes differ by model family, so
// parse defensively: classic {response}, OpenAI-style
// {choices:[{delta|message}]}, and {tool_calls:[{name,arguments}]}
// are all accepted. Reasoning fields are never surfaced as text.
function normalizeAiPayload(payload) {
  const out = { text: "", toolCalls: [], usage: null };
  if (!payload || typeof payload !== "object") return out;
  const usage = payload.usage;
  if (usage && (Number.isFinite(usage.prompt_tokens)
      || Number.isFinite(usage.completion_tokens))) {
    out.usage = {
      promptTokens: Number(usage.prompt_tokens) || 0,
      completionTokens: Number(usage.completion_tokens) || 0,
    };
  }
  if (typeof payload.response === "string") out.text += payload.response;
  const choice = Array.isArray(payload.choices) ? payload.choices[0] : null;
  const delta = choice?.delta ?? choice?.message ?? null;
  if (delta) {
    if (typeof delta.content === "string") out.text += delta.content;
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const name = call?.function?.name ?? call?.name;
        if (typeof name === "string" && name) {
          out.toolCalls.push({
            id: typeof call.id === "string" ? call.id : undefined,
            index: Number.isInteger(call.index) ? call.index : undefined,
            name,
            argsText: typeof call?.function?.arguments === "string"
              ? call.function.arguments : undefined,
            args: parseToolArgs(call?.function?.arguments ?? call?.arguments),
          });
        } else if (Number.isInteger(call?.index)
            && typeof call?.function?.arguments === "string") {
          // Streamed argument fragment for an earlier tool call.
          out.toolCalls.push({
            index: call.index,
            name: "",
            argsText: call.function.arguments,
            args: {},
          });
        }
      }
    }
  }
  if (Array.isArray(payload.tool_calls)) {
    for (const call of payload.tool_calls) {
      const name = call?.function?.name ?? call?.name;
      if (typeof name === "string" && name) {
        out.toolCalls.push({
          id: typeof call.id === "string" ? call.id : undefined,
          name,
          args: parseToolArgs(call?.function?.arguments ?? call?.arguments),
        });
      }
    }
  }
  return out;
}

function abortError() {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

// Real Workers AI provider. Reserves worst-case neurons before the
// call, streams text deltas as they arrive, accumulates tool calls,
// and settles the reservation to reported usage (or keeps the
// worst case when usage is not reported) in all exits, including
// abort and upstream error.
export function createWorkersAiProvider({ ai, model, budget } = {}) {
  return {
    model,
    async *stream({ system, messages, tools, signal }) {
      const aiMessages = toAiMessages(system, messages);
      const aiTools = (tools ?? []).map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
      // Input token upper bound: character count of everything sent
      // (CJK tokenizes at <=1 token/char; tool definitions included).
      const inputChars = JSON.stringify(aiMessages).length
        + JSON.stringify(aiTools).length;
      const reserved = estimateNeurons(
        inputChars, ASSISTANT_MAX_OUTPUT_TOKENS,
      ) + 1;
      let granted;
      try {
        granted = await budget.reserve(reserved);
      } catch {
        throw new AssistantBudgetError("assistant_budget_unavailable");
      }
      if (!granted) throw new AssistantBudgetError();

      let usage = null;
      let sawText = false;
      const toolCalls = new Map();
      let toolSeq = 0;
      const recordToolCalls = (calls) => {
        for (const call of calls) {
          const index = call.index ?? toolSeq;
          const current = toolCalls.get(index)
            ?? { id: undefined, name: "", argsText: "", args: {} };
          if (call.id) current.id = call.id;
          if (call.name) current.name = call.name;
          if (typeof call.argsText === "string") {
            current.argsText += call.argsText;
          }
          if (call.args && Object.keys(call.args).length > 0) {
            current.args = call.args;
          }
          toolCalls.set(index, current);
          if (call.index === undefined) toolSeq += 1;
        }
      };
      const handlePayload = function* (payload) {
        const normalized = normalizeAiPayload(payload);
        if (normalized.usage) usage = normalized.usage;
        recordToolCalls(normalized.toolCalls);
        if (normalized.text) {
          sawText = true;
          yield { type: "text", text: normalized.text };
        }
      };

      try {
        if (signal?.aborted) throw abortError();
        const runPromise = ai.run(model, {
          messages: aiMessages,
          tools: aiTools,
          max_tokens: ASSISTANT_MAX_OUTPUT_TOKENS,
          temperature: 0.3,
          stream: true,
        });
        const result = signal
          ? await Promise.race([
            runPromise,
            new Promise((_, reject) => {
              signal.addEventListener(
                "abort", () => reject(abortError()), { once: true },
              );
            }),
          ])
          : await runPromise;

        if (result && typeof result.getReader === "function") {
          const reader = result.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          const handleLine = function* (line) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) return;
            const data = trimmed.slice(5).trim();
            if (!data || data === "[DONE]") return;
            let parsed;
            try { parsed = JSON.parse(data); } catch { return; }
            yield* handlePayload(parsed);
          };
          try {
            for (;;) {
              if (signal?.aborted) {
                try { await reader.cancel(); } catch { /* ignore */ }
                throw abortError();
              }
              const { done, value } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              let newline = buffer.indexOf("\n");
              while (newline >= 0) {
                const line = buffer.slice(0, newline);
                buffer = buffer.slice(newline + 1);
                yield* handleLine(line);
                newline = buffer.indexOf("\n");
              }
            }
            if (buffer.trim()) yield* handleLine(buffer);
          } finally {
            try { reader.releaseLock(); } catch { /* ignore */ }
          }
        } else if (result && typeof result === "object") {
          yield* handlePayload(result);
        } else if (typeof result === "string" && result) {
          sawText = true;
          yield { type: "text", text: result };
        }
      } catch (error) {
        if (error?.name === "AbortError" || signal?.aborted) {
          throw abortError();
        }
        // Upstream detail is never echoed into errors or logs.
        throw new Error("assistant provider unavailable");
      } finally {
        const actual = usage
          ? estimateNeurons(usage.promptTokens, usage.completionTokens)
          : reserved;
        try {
          await budget.settle(reserved, actual);
        } catch {
          // Settle failure leaves the reservation counted against
          // the cap: conservative and fail-closed.
        }
      }

      let emitted = 0;
      for (const [index, call] of [...toolCalls.entries()].sort(
        (a, b) => a[0] - b[0],
      )) {
        if (!call.name) continue;
        emitted += 1;
        yield {
          type: "tool_call",
          id: call.id || `tool-${index}`,
          name: call.name,
          args: call.argsText
            ? parseToolArgs(call.argsText)
            : (call.args ?? {}),
        };
      }
      if (!sawText && emitted === 0) {
        throw new Error("assistant provider unavailable");
      }
    },
  };
}

// Test-only fake provider. Script is an array of rounds; each round
// is an array of events yielded for one stream() call. Records every
// call input on provider.calls for assertions. Never wired from env
// strings and never used to answer real users.
export function createFakeProvider(script = []) {
  const rounds = [...script];
  const provider = {
    calls: [],
    async *stream(input) {
      provider.calls.push(input);
      const round = rounds.length > 0 ? rounds.shift() : [];
      for (const event of round) {
        if (input.signal?.aborted) throw abortError();
        if (event?.type === "delay") {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, event.ms ?? 50);
            input.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(abortError());
            }, { once: true });
          });
          continue;
        }
        if (event?.type === "throw") {
          const error = new Error(event.message ?? "fake provider failure");
          if (event.code) error.code = event.code;
          throw error;
        }
        yield event;
      }
    },
  };
  return provider;
}
