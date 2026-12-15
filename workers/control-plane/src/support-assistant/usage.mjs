// AI support assistant daily neuron budget (2026-12-14).
//
// Yi's rule: Workers AI free allocation only, never a paid call.
// Cloudflare gives every account 10,000 neurons/day free (resets
// 00:00 UTC); on a Workers Paid account usage above that would be
// billed, so this guard hard-stops BEFORE the free allocation is
// exhausted: the self-imposed cap is 9,000 neurons/day (90%),
// leaving a 1,000-neuron safety margin for estimation error and any
// other Workers AI use on the account. The cap is a configurable
// constant (env SUPPORT_ASSISTANT_DAILY_NEURON_CAP may only lower
// it; values above the hard ceiling are rejected fail-closed).
//
// Counting is reserve-then-settle in D1 (table
// platform_support_assistant_daily_usage, migration 0028), atomic
// per reserve so concurrent isolates cannot overshoot the cap:
// before each model round the worst-case neurons (estimated input
// tokens at the model's official input rate + the full output cap
// at the official output rate) are reserved; after the round the
// reservation is settled to the actual usage reported by Workers
// AI, or kept at the reserved worst case when no usage is reported
// (conservative). Any counting failure throws and the caller stops
// the AI and falls back to the ticket flow: fail-closed, never a
// free-running model call. Only day totals are stored, never
// conversation content or account ids.

export const ASSISTANT_FREE_NEURONS_PER_DAY = 10_000;
export const ASSISTANT_DAILY_NEURON_CAP = 9_000;
export const ASSISTANT_DAILY_NEURON_CAP_CEILING = 9_500;

// Official Workers AI pricing for @cf/zai-org/glm-4.7-flash
// (developers.cloudflare.com/workers-ai/platform/pricing, checked
// 2026-12-14): $0.0605 per M input tokens, $0.40 per M output
// tokens, billed in neurons at $0.011 per 1,000 neurons, i.e.
// 5,500 neurons per M input tokens and 36,400 neurons per M
// output tokens.
export const ASSISTANT_NEURONS_PER_M_INPUT_TOKENS = 5_500;
export const ASSISTANT_NEURONS_PER_M_OUTPUT_TOKENS = 36_400;

export class AssistantBudgetError extends Error {
  constructor(code = "assistant_budget_exhausted") {
    super(code);
    this.name = "AssistantBudgetError";
    this.code = code;
  }
}

export function estimateNeurons(inputTokens, outputTokens) {
  const input = Math.max(0, Math.ceil(Number(inputTokens) || 0));
  const output = Math.max(0, Math.ceil(Number(outputTokens) || 0));
  return Math.ceil(
    (input * ASSISTANT_NEURONS_PER_M_INPUT_TOKENS) / 1_000_000
    + (output * ASSISTANT_NEURONS_PER_M_OUTPUT_TOKENS) / 1_000_000,
  );
}

// Resolve the effective cap. Unset -> default. A set value must be
// an integer in [1, ceiling]; anything else returns null and the
// route fails closed (assistant_not_configured).
export function resolveDailyNeuronCap(env) {
  const raw = env?.SUPPORT_ASSISTANT_DAILY_NEURON_CAP;
  if (raw === undefined || raw === null || raw === "") {
    return ASSISTANT_DAILY_NEURON_CAP;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1
      || value > ASSISTANT_DAILY_NEURON_CAP_CEILING) {
    return null;
  }
  return value;
}

function utcDay(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

// D1-backed budget. reserve(neurons) -> true when the reservation
// was recorded within the cap, false when the cap would be
// exceeded; throws on any storage failure (fail-closed).
// settle(reserved, actual) moves the reservation into used.
export function createD1AssistantBudget({ db, capNeurons, nowMs } = {}) {
  const cap = capNeurons ?? ASSISTANT_DAILY_NEURON_CAP;
  return {
    capNeurons: cap,
    async reserve(neurons) {
      const amount = Math.max(1, Math.ceil(Number(neurons) || 0));
      if (amount > cap) return false;
      const now = nowMs ?? Date.now();
      const day = utcDay(now);
      const result = await db.prepare(
        `INSERT INTO platform_support_assistant_daily_usage
           (day, used_neurons, reserved_neurons, request_count, updated_at)
         VALUES (?, 0, ?, 1, ?)
         ON CONFLICT(day) DO UPDATE SET
           reserved_neurons = reserved_neurons + excluded.reserved_neurons,
           request_count = request_count + 1,
           updated_at = excluded.updated_at
         WHERE used_neurons + reserved_neurons
               + excluded.reserved_neurons <= ?`,
      ).bind(day, amount, new Date(now).toISOString(), cap).run();
      return (result?.meta?.changes ?? 0) === 1;
    },
    async settle(reserved, actual) {
      const reservedAmount = Math.max(0, Math.ceil(Number(reserved) || 0));
      const actualAmount = Math.max(0, Math.ceil(Number(actual) || 0));
      const now = nowMs ?? Date.now();
      await db.prepare(
        `UPDATE platform_support_assistant_daily_usage
            SET used_neurons = used_neurons + ?,
                reserved_neurons = MAX(reserved_neurons - ?, 0),
                updated_at = ?
          WHERE day = ?`,
      ).bind(
        actualAmount, reservedAmount,
        new Date(now).toISOString(), utcDay(now),
      ).run();
    },
  };
}

// In-memory budget with identical semantics, for tests only.
export function createMemoryAssistantBudget({ capNeurons } = {}) {
  const cap = capNeurons ?? ASSISTANT_DAILY_NEURON_CAP;
  let used = 0;
  let reserved = 0;
  return {
    capNeurons: cap,
    get usedNeurons() { return used; },
    get reservedNeurons() { return reserved; },
    async reserve(neurons) {
      const amount = Math.max(1, Math.ceil(Number(neurons) || 0));
      if (used + reserved + amount > cap) return false;
      reserved += amount;
      return true;
    },
    async settle(reservedAmount, actual) {
      reserved = Math.max(reserved - Math.ceil(Number(reservedAmount) || 0), 0);
      used += Math.max(0, Math.ceil(Number(actual) || 0));
    },
  };
}
