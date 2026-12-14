// DeepSeek provider + rate limiter tests (2026-12-14). Synthetic
// upstream SSE only; no real model key, no network.
import test from "node:test";
import assert from "node:assert/strict";
import {
  createDeepSeekProvider,
  resolveAssistantProvider,
} from "../src/support-assistant/provider.mjs";
import {
  ASSISTANT_RATE_LIMITS,
  createAssistantRateLimiter,
} from "../src/support-assistant/rate-limit.mjs";

function sseResponse(chunks, status = 200) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), { status, headers: { "content-type": "text/event-stream" } });
}
const data = (obj) => `data: ${JSON.stringify(obj)}\n\n`;

test("resolve: no secret or bad model fails closed; secret builds provider", () => {
  assert.equal(resolveAssistantProvider({}, {}), null);
  assert.equal(resolveAssistantProvider(
    { SUPPORT_ASSISTANT_DEEPSEEK_API_KEY: "short" }, {}), null);
  assert.equal(resolveAssistantProvider({
    SUPPORT_ASSISTANT_DEEPSEEK_API_KEY: "sk-test-1234567890",
    SUPPORT_ASSISTANT_MODEL: "gpt-unknown",
  }, {}), null);
  const provider = resolveAssistantProvider({
    SUPPORT_ASSISTANT_DEEPSEEK_API_KEY: "sk-test-1234567890",
  }, {});
  assert.equal(provider.model, "deepseek-flash");
});

test("deepseek stream: text deltas + accumulated tool call", async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init, body: JSON.parse(init.body) };
    return sseResponse([
      data({ choices: [{ delta: { content: "你好" } }] }),
      data({ choices: [{ delta: { content: "，我来查" } }] }),
      data({ choices: [{ delta: { tool_calls: [{
        index: 0, id: "call_1", type: "function",
        function: { name: "get_my_orders", arguments: "{\"li" },
      }] } }] }),
      data({ choices: [{ delta: { tool_calls: [{
        index: 0, function: { arguments: "mit\":3}" },
      }] } }] }),
      "data: [DONE]\n\n",
    ]);
  };
  const provider = createDeepSeekProvider({
    apiKey: "sk-test-1234567890", model: "deepseek-flash", fetchImpl,
  });
  const events = [];
  for await (const event of provider.stream({
    system: "sys",
    messages: [
      { role: "user", text: "我的订单" },
      { role: "assistant", toolCalls: [{ id: "c0", name: "faq_search", args: { query: "订单" } }] },
      { role: "tool", toolCallId: "c0", name: "faq_search", result: { ok: true, result: { entries: [] } } },
    ],
    tools: [{ name: "get_my_orders", description: "orders", parameters: { type: "object", properties: {} } }],
    signal: undefined,
  })) events.push(event);
  assert.deepEqual(events, [
    { type: "text", text: "你好" },
    { type: "text", text: "，我来查" },
    { type: "tool_call", id: "call_1", name: "get_my_orders", args: { limit: 3 } },
  ]);
  assert.equal(seen.url, "https://api.deepseek.com/chat/completions");
  assert.equal(seen.body.model, "deepseek-flash");
  assert.equal(seen.body.stream, true);
  assert.ok(seen.body.max_tokens <= 1500);
  assert.equal(seen.body.messages[0].role, "system");
  assert.equal(seen.body.messages[2].tool_calls[0].function.name, "faq_search");
  assert.equal(seen.body.messages[3].role, "tool");
  assert.equal(seen.body.tools[0].type, "function");
  // Key only in Authorization header, never in body.
  assert.match(seen.init.headers.authorization, /^Bearer /);
  assert.ok(!seen.init.body.includes("sk-test"));
});

test("deepseek stream: upstream error throws without body echo", async () => {
  const provider = createDeepSeekProvider({
    apiKey: "sk-test-1234567890", model: "deepseek-flash",
    fetchImpl: async () => new Response("secret upstream detail", { status: 402 }),
  });
  await assert.rejects(async () => {
    for await (const _ of provider.stream({
      system: "s", messages: [{ role: "user", text: "hi" }], tools: [],
    })) { /* unreachable */ }
  }, (error) => {
    assert.match(error.message, /402/);
    assert.ok(!error.message.includes("secret upstream"));
    return true;
  });
});

test("rate limiter: per-account minute, token budget, global", () => {
  const limiter = createAssistantRateLimiter({
    ...ASSISTANT_RATE_LIMITS,
    perAccountPerMinute: 3,
    perAccountTokensPerHour: 10_000,
    globalPerMinute: 5,
  });
  const now = 1_000_000;
  assert.equal(limiter.tryAcquire("a", 100, now), true);
  assert.equal(limiter.tryAcquire("a", 100, now), true);
  assert.equal(limiter.tryAcquire("a", 100, now), true);
  assert.equal(limiter.tryAcquire("a", 100, now), false); // minute cap
  assert.equal(limiter.tryAcquire("b", 100, now), true);
  assert.equal(limiter.tryAcquire("c", 100, now), true);
  assert.equal(limiter.tryAcquire("d", 100, now), false); // global minute cap
  // After a minute, account a may go again; token budget still binds.
  assert.equal(limiter.tryAcquire("a", 9_800, now + 61_000), false);
  assert.equal(limiter.tryAcquire("a", 100, now + 61_000), true);
});
