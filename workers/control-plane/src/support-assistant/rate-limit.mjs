// AI support assistant abuse / rate limiting (2026-12-14).
//
// Per-account and global sliding-window limits plus an hourly
// estimated-token budget, all fail-closed (429 assistant_rate_limited)
// before any model call. State is per-isolate memory: it bounds cost
// bursts on each Worker isolate and resets on isolate recycle; it is
// a cost guard, not a billing ledger. No conversation content is
// stored: only timestamps and token estimates per account id.

export const ASSISTANT_RATE_LIMITS = Object.freeze({
  // Sized to the free Workers AI allocation: one conversation
  // costs roughly 50-100 neurons, so the 9,000/day self-cap covers
  // about a hundred conversations; these windows stop one account
  // (or a burst) from draining the day's budget.
  perAccountPerMinute: 5,
  perAccountPerHour: 30,
  globalPerMinute: 30,
  globalPerHour: 300,
  // Estimated tokens: input chars (CJK ~1 token/char upper bound)
  // plus the provider output cap reserved per request.
  perAccountTokensPerHour: 60_000,
  globalTokensPerHour: 600_000,
});

const MINUTE = 60_000;
const HOUR = 3_600_000;

export function createAssistantRateLimiter(limits = ASSISTANT_RATE_LIMITS) {
  const accounts = new Map(); // accountId -> [{at, tokens}]
  let globalEntries = [];

  function prune(entries, now) {
    return entries.filter((entry) => now - entry.at < HOUR);
  }
  function check(entries, now, perMinute, perHour, tokensPerHour, tokens) {
    const inMinute = entries.filter((entry) => now - entry.at < MINUTE).length;
    if (inMinute >= perMinute) return false;
    if (entries.length >= perHour) return false;
    const usedTokens = entries.reduce((sum, entry) => sum + entry.tokens, 0);
    if (usedTokens + tokens > tokensPerHour) return false;
    return true;
  }

  return {
    // Returns true and records the request when within budget;
    // returns false (recording nothing) when any limit is hit.
    tryAcquire(accountId, estimatedTokens, now = Date.now()) {
      const tokens = Math.max(1, Math.floor(estimatedTokens) || 1);
      const mine = prune(accounts.get(accountId) ?? [], now);
      globalEntries = prune(globalEntries, now);
      const ok = check(
        mine, now,
        limits.perAccountPerMinute, limits.perAccountPerHour,
        limits.perAccountTokensPerHour, tokens,
      ) && check(
        globalEntries, now,
        limits.globalPerMinute, limits.globalPerHour,
        limits.globalTokensPerHour, tokens,
      );
      if (!ok) {
        accounts.set(accountId, mine);
        return false;
      }
      mine.push({ at: now, tokens });
      accounts.set(accountId, mine);
      globalEntries.push({ at: now, tokens });
      // Bound memory: drop accounts with no entries left in window.
      if (accounts.size > 10_000) {
        for (const [id, entries] of accounts) {
          if (prune(entries, now).length === 0) accounts.delete(id);
        }
      }
      return true;
    },
  };
}

// Shared per-isolate limiter for the production route. Tests inject
// their own limiter (or a fresh one) via options.rateLimiter.
export const sharedAssistantRateLimiter = createAssistantRateLimiter();
