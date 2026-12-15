// Workers AI provider + neuron budget + rate limiter tests
// (2026-12-14). Synthetic AI binding only; no model key, no
// network, no real neurons.
import test from "node:test";
import assert from "node:assert/strict";
import {
  ASSISTANT_DEFAULT_MODEL,
  createWorkersAiProvider,
  resolveAssistantProvider,
} from "../src/support-assistant/provider.mjs";
import {
  ASSISTANT_DAILY_NEURON_CAP,
  createMemoryAssistantBudget,
  estimateNeurons,
  resolveDailyNeuronCap,
} from "../src/support-assistant/usage.mjs";
import { planAssistantPrefetch } from "../src/support-assistant/intent.mjs";
import {
  ASSISTANT_RATE_LIMITS,
  createAssistantRateLimiter,
} from "../src/support-assistant/rate-limit.mjs";

function sseStream(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}
const data = (obj) => `data: ${JSON.stringify(obj)}\n\n`;

test("resolve: no AI binding / no budget / bad model fails closed", () => {
  const budget = createMemoryAssistantBudget();
  assert.equal(resolveAssistantProvider({}, { budget }), null);
  assert.equal(resolveAssistantProvider({ AI: { run: async () => ({}) } }, {}), null);
  assert.equal(resolveAssistantProvider({
    AI: { run: async () => ({}) },
    SUPPORT_ASSISTANT_MODEL: "gpt-unknown",
  }, { budget }), null);
  // A DeepSeek key alone no longer configures anything.
  assert.equal(resolveAssistantProvider({
    SUPPORT_ASSISTANT_DEEPSEEK_API_KEY: "sk-test-1234567890",
  }, { budget }), null);
  const provider = resolveAssistantProvider(
    { AI: { run: async () => ({}) } }, { budget },
  );
  assert.equal(provider.model, ASSISTANT_DEFAULT_MODEL);
  assert.equal(ASSISTANT_DEFAULT_MODEL, "@cf/zai-org/glm-4.7-flash");
});

test("neuron estimate uses official glm-4.7-flash rates", () => {
  // 5,500 neurons/M input, 36,400 neurons/M output.
  assert.equal(estimateNeurons(1_000_000, 0), 5_500);
  assert.equal(estimateNeurons(0, 1_000_000), 36_400);
  assert.equal(estimateNeurons(1000, 500), Math.ceil(5.5 + 18.2));
  assert.equal(ASSISTANT_DAILY_NEURON_CAP, 9_000);
  assert.equal(resolveDailyNeuronCap({}), 9_000);
  assert.equal(resolveDailyNeuronCap(
    { SUPPORT_ASSISTANT_DAILY_NEURON_CAP: "100" }), 100);
  assert.equal(resolveDailyNeuronCap(
    { SUPPORT_ASSISTANT_DAILY_NEURON_CAP: "10000" }), null);
  assert.equal(resolveDailyNeuronCap(
    { SUPPORT_ASSISTANT_DAILY_NEURON_CAP: "abc" }), null);
});

test("workers ai stream: text deltas + tool call + usage settle", async () => {
  let seen;
  const ai = {
    async run(model, input) {
      seen = { model, input };
      return sseStream([
        data({ response: "你好" }),
        data({ choices: [{ delta: { content: "，我来查" } }] }),
        data({ tool_calls: [{ name: "get_my_orders", arguments: { limit: 3 } }] }),
        data({ usage: { prompt_tokens: 1000, completion_tokens: 100 } }),
        "data: [DONE]\n\n",
      ]);
    },
  };
  const budget = createMemoryAssistantBudget();
  const provider = createWorkersAiProvider({
    ai, model: ASSISTANT_DEFAULT_MODEL, budget,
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
    { type: "tool_call", id: "tool-0", name: "get_my_orders", args: { limit: 3 } },
  ]);
  assert.equal(seen.model, "@cf/zai-org/glm-4.7-flash");
  assert.equal(seen.input.stream, true);
  assert.ok(seen.input.max_tokens <= 800);
  assert.equal(seen.input.messages[0].role, "system");
  assert.equal(seen.input.messages[2].tool_calls[0].function.name, "faq_search");
  assert.equal(seen.input.messages[3].role, "tool");
  assert.equal(seen.input.tools[0].type, "function");
  // Settled to reported usage, reservation fully released.
  assert.equal(budget.usedNeurons, estimateNeurons(1000, 100));
  assert.equal(budget.reservedNeurons, 0);
});

test("workers ai: object result, no usage keeps worst-case settle", async () => {
  const ai = {
    async run() {
      return { response: "余额已查到。", tool_calls: [] };
    },
  };
  const budget = createMemoryAssistantBudget();
  const provider = createWorkersAiProvider({
    ai, model: ASSISTANT_DEFAULT_MODEL, budget,
  });
  const events = [];
  for await (const event of provider.stream({
    system: "sys", messages: [{ role: "user", text: "余额" }], tools: [],
  })) events.push(event);
  assert.deepEqual(events, [{ type: "text", text: "余额已查到。" }]);
  assert.ok(budget.usedNeurons > 0);
  assert.equal(budget.reservedNeurons, 0);
});

test("budget exhausted: model never called, budget error thrown", async () => {
  let calls = 0;
  const ai = { async run() { calls += 1; return { response: "x" }; } };
  const budget = createMemoryAssistantBudget({ capNeurons: 10 });
  const provider = createWorkersAiProvider({
    ai, model: ASSISTANT_DEFAULT_MODEL, budget,
  });
  await assert.rejects(async () => {
    for await (const _ of provider.stream({
      system: "sys", messages: [{ role: "user", text: "hi" }], tools: [],
    })) { /* unreachable */ }
  }, (error) => error.code === "assistant_budget_exhausted");
  assert.equal(calls, 0);
});

test("budget storage failure fails closed before model call", async () => {
  let calls = 0;
  const ai = { async run() { calls += 1; return { response: "x" }; } };
  const budget = {
    async reserve() { throw new Error("d1 down"); },
    async settle() {},
  };
  const provider = createWorkersAiProvider({
    ai, model: ASSISTANT_DEFAULT_MODEL, budget,
  });
  await assert.rejects(async () => {
    for await (const _ of provider.stream({
      system: "sys", messages: [{ role: "user", text: "hi" }], tools: [],
    })) { /* unreachable */ }
  }, (error) => error.code === "assistant_budget_unavailable");
  assert.equal(calls, 0);
});

test("workers ai upstream error throws without detail echo", async () => {
  const ai = {
    async run() { throw new Error("secret upstream detail"); },
  };
  const budget = createMemoryAssistantBudget();
  const provider = createWorkersAiProvider({
    ai, model: ASSISTANT_DEFAULT_MODEL, budget,
  });
  await assert.rejects(async () => {
    for await (const _ of provider.stream({
      system: "s", messages: [{ role: "user", text: "hi" }], tools: [],
    })) { /* unreachable */ }
  }, (error) => {
    assert.ok(!error.message.includes("secret upstream"));
    return true;
  });
  assert.equal(budget.reservedNeurons, 0);
});

test("intent prefetch: account data, faq, ticket preview, none", () => {
  const plan = (text) => planAssistantPrefetch([{ role: "user", text }])
    .map((call) => call.name);
  assert.deepEqual(plan("我的订单到哪了"), ["get_my_orders"]);
  assert.deepEqual(plan("钱包余额还有多少"), ["get_my_wallet"]);
  assert.deepEqual(plan("看一下账变明细"), ["get_my_wallet_ledger"]);
  assert.deepEqual(plan("我的工单有回复吗"), ["get_my_tickets"]);
  assert.deepEqual(
    plan("工单 supt_abc123_x1y2z3 处理到哪了"),
    ["get_my_ticket_detail"],
  );
  assert.deepEqual(plan("如何下载安装客户端"), ["faq_search"]);
  assert.deepEqual(plan("你好"), []);
  const preview = planAssistantPrefetch([
    { role: "user", text: "帮我建工单：连接一直失败，换了线路也不行" },
  ]);
  assert.equal(preview.length, 1);
  assert.equal(preview[0].name, "prepare_ticket_preview");
  assert.equal(preview[0].args.category, "client_import");
  assert.ok(preview[0].args.message.includes("连接一直失败"));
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
