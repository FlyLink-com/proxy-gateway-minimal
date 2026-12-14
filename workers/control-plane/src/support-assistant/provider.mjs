// AI support assistant model provider (2026-12-14).
//
// Approved model: DeepSeek (Chinese support, low cost) via the
// OpenAI-compatible chat completions API at api.deepseek.com.
// The API key is a Worker secret (SUPPORT_ASSISTANT_DEEPSEEK_API_KEY)
// injected server-side only; it never reaches the browser, logs, or
// the model prompt. Without the secret (or with a non-allowlisted
// model name) resolveAssistantProvider returns null and the route
// fails closed with assistant_not_configured: no fake answers.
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

export const ASSISTANT_MODEL_ALLOWLIST = Object.freeze([
  "deepseek-flash",
  "deepseek-v4-pro",
]);
export const ASSISTANT_DEFAULT_MODEL = "deepseek-flash";
export const ASSISTANT_MAX_OUTPUT_TOKENS = 1_500;

const DEEPSEEK_CHAT_URL = "https://api.deepseek.com/chat/completions";

export function resolveAssistantProvider(env, options) {
  const candidate = options?.provider ?? env?.SUPPORT_ASSISTANT_PROVIDER;
  if (candidate && typeof candidate.stream === "function") return candidate;
  const apiKey = env?.SUPPORT_ASSISTANT_DEEPSEEK_API_KEY;
  if (typeof apiKey !== "string" || apiKey.trim().length < 8) return null;
  const model = env?.SUPPORT_ASSISTANT_MODEL ?? ASSISTANT_DEFAULT_MODEL;
  if (!ASSISTANT_MODEL_ALLOWLIST.includes(model)) return null;
  return createDeepSeekProvider({
    apiKey: apiKey.trim(),
    model,
    fetchImpl: options?.providerFetch,
  });
}

function toDeepSeekMessages(system, messages) {
  const out = [{ role: "system", content: system }];
  for (const message of messages) {
    if (message.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: message.toolCallId,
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

// Real DeepSeek provider. Streams text deltas as they arrive and
// accumulates streamed tool-call fragments, yielding each complete
// tool call once the stream finishes that round. Honours the abort
// signal (client cancel / service timeout) and throws on any
// non-2xx upstream response without echoing the response body
// (which could contain account material) into errors or logs.
export function createDeepSeekProvider({ apiKey, model, fetchImpl } = {}) {
  const doFetch = fetchImpl ?? globalThis.fetch;
  return {
    model,
    async *stream({ system, messages, tools, signal }) {
      const response = await doFetch(DEEPSEEK_CHAT_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: toDeepSeekMessages(system, messages),
          tools: (tools ?? []).map((tool) => ({
            type: "function",
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            },
          })),
          tool_choice: "auto",
          stream: true,
          max_tokens: ASSISTANT_MAX_OUTPUT_TOKENS,
          temperature: 0.3,
        }),
        signal,
      });
      if (!response.ok || !response.body) {
        try { await response.body?.cancel(); } catch { /* ignore */ }
        throw new Error(`assistant provider unavailable (${response.status})`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const toolCalls = new Map();
      const handleLine = function* (line) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) return;
        const data = trimmed.slice(5).trim();
        if (!data || data === "[DONE]") return;
        let parsed;
        try { parsed = JSON.parse(data); } catch { return; }
        const delta = parsed?.choices?.[0]?.delta;
        if (!delta) return;
        if (typeof delta.content === "string" && delta.content) {
          yield { type: "text", text: delta.content };
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const fragment of delta.tool_calls) {
            const index = Number.isInteger(fragment.index)
              ? fragment.index
              : toolCalls.size;
            const current = toolCalls.get(index)
              ?? { id: "", name: "", argsText: "" };
            if (typeof fragment.id === "string" && fragment.id) {
              current.id = fragment.id;
            }
            if (typeof fragment.function?.name === "string") {
              current.name += fragment.function.name;
            }
            if (typeof fragment.function?.arguments === "string") {
              current.argsText += fragment.function.arguments;
            }
            toolCalls.set(index, current);
          }
        }
      };
      try {
        for (;;) {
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
      for (const [index, call] of [...toolCalls.entries()].sort(
        (a, b) => a[0] - b[0],
      )) {
        if (!call.name) continue;
        let args = {};
        try { args = JSON.parse(call.argsText || "{}"); } catch { args = {}; }
        yield {
          type: "tool_call",
          id: call.id || `tool-${index}`,
          name: call.name,
          args,
        };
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
        if (input.signal?.aborted) {
          const error = new Error("aborted");
          error.name = "AbortError";
          throw error;
        }
        if (event?.type === "delay") {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, event.ms ?? 50);
            input.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            }, { once: true });
          });
          continue;
        }
        if (event?.type === "throw") {
          throw new Error(event.message ?? "fake provider failure");
        }
        yield event;
      }
    },
  };
  return provider;
}
