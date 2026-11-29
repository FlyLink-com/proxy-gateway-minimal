import { randomInt } from "node:crypto";

// Wrap a shadow hook, not the serving function. No writes, responses or retries.
export function createAccountShadowSampler({
  submit, endsAtMs, now = Date.now, selected = () => randomInt(100) === 0, intervalMs = 10_000,
}) {
  const start=now();
  if (typeof submit !== "function" || !Number.isSafeInteger(endsAtMs) ||
      endsAtMs<=start || endsAtMs-start>15*60_000 ||
      !Number.isSafeInteger(intervalMs) || intervalMs<10_000) throw new TypeError("invalid shadow sampling window");
  let next=start;
  return (query, page) => {
    const time=now();
    if (time<next || time>=endsAtMs || query?.cursor!==undefined || query?.accountId!==undefined ||
        (query?.limit!==undefined && !["20","100"].includes(String(query.limit))) ||
        !selected()) return;
    next=time+intervalMs;
    return submit(query,page);
  };
}
