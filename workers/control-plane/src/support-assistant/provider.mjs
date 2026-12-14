// AI support assistant model provider interface (2026-12-14).
//
// No model service is approved yet, so production has NO provider:
// resolveAssistantProvider returns null unless a provider object is
// injected (tests, or a future approved server-side binding), and the
// route then fails closed. There is deliberately no code path that
// reads a model API key from env or fabricates a production answer;
// model selection and key injection are pending Yi's decision.
//
// Provider contract:
//   provider.stream({ system, messages, tools, signal })
//     -> AsyncIterable of events:
//        { type: "text", text }                       streamed delta
//        { type: "tool_call", id, name, args }        request one tool
//   messages: [{role:"user"|"assistant", text}]
//             | [{role:"tool", toolCallId, name, result}]  (server-fed)
//   tools: [{ name, description, parameters }]  (JSON-schema shaped)
//   signal: AbortSignal for client cancellation / timeout.
// A provider must honour signal, surface errors by throwing, and
// never receive credentials: keys, when approved, stay server-side
// inside the provider implementation.

export function resolveAssistantProvider(env, options) {
  const candidate = options?.provider ?? env?.SUPPORT_ASSISTANT_PROVIDER;
  if (candidate && typeof candidate.stream === "function") return candidate;
  return null;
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
