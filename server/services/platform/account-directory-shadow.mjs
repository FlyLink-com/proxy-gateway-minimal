// Optional, observation-only account directory adapter. The HTTP route keeps
// serving SQLite. No production reader is enabled by this module.
function projection(row) {
  return [row.id, row.status, row.createdAt];
}

function samePage(primary, shadow) {
  return shadow.items.length === primary.items.length &&
    shadow.items.every((row, i) => projection(row).every((value, j) => value === primary.items[i][j])) &&
    shadow.nextCursor === primary.nextCursor;
}

function validPage(page) {
  return page && Array.isArray(page.items) && page.items.length <= 100 &&
    page.items.every((row) => row && ["id", "status", "createdAt"].every((k) => typeof row[k] === "string")) &&
    (page.nextCursor === null || (typeof page.nextCursor === "string" && page.nextCursor.length <= 512));
}

// readEvidence must be a trusted local reader of a receipt, not HTTP headers
// from the request or timestamps inferred from rows. It binds the returned
// page's checkpoint (an opaque version of the data, not an account identifier).
export function createAccountDirectoryShadow({
  readPage, readEvidence, observe, source, target, maxAgeMs = 60_000, timeoutMs = 500,
  now = Date.now,
}) {
  if (typeof readPage !== "function" || typeof readEvidence !== "function" ||
      typeof observe !== "function" || !source || !target || source === target ||
      !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) {
    throw new TypeError("invalid account shadow configuration");
  }
  let busy = false;
  const report = (outcome) => {
    try { Promise.resolve(observe(outcome)).catch(() => {}); } catch {}
  };

  return function submit(query, primary) {
    // accountId is a BWH-only filter; never reinterpret it as an unfiltered list.
    if (!query || query.accountId !== undefined) return report("unsupported_query");
    if (busy) return report("busy");
    if (!validPage(primary)) return report("invalid_primary");
    const args = Object.fromEntries(["status", "cursor", "limit"]
      .filter((key) => query[key] !== undefined).map((key) => [key, query[key]]));
    const baseline = { items: primary.items.map(projection), nextCursor: primary.nextCursor };
    const started = now();
    busy = true;
    const control = new AbortController();
    const timer = setTimeout(() => {
      control.abort();
      report("timeout");
    }, timeoutMs);
    timer.unref?.();
    const fresh = (receipt, time) => receipt?.source === source && receipt.target === target &&
      typeof receipt.sourceCheckpoint === "string" && receipt.sourceCheckpoint.length > 0 &&
      receipt.sourceCheckpoint === receipt.targetCheckpoint &&
      Number.isSafeInteger(receipt.sourceAsOfMs) &&
      receipt.sourceAsOfMs <= started && time - receipt.sourceAsOfMs <= maxAgeMs;

    return Promise.resolve().then(async () => {
      try {
        const receipt = await readEvidence({ signal: control.signal, query: args, primary: baseline });
        if (control.signal.aborted) return;
        if (!fresh(receipt, now())) return report("unverified_freshness");
        const checkpoint = receipt.targetCheckpoint;
        const result = await readPage(args, { signal: control.signal, checkpoint, receipt });
        if (control.signal.aborted) return;
        if (!fresh(receipt, now()) || result?.checkpoint !== checkpoint) return report("unverified_freshness");
        if (!validPage(result.page)) return report("invalid_shadow");
        report(samePage(baseline, result.page) ? "match" : "mismatch");
      } catch {
        if (!control.signal.aborted) report("unavailable");
      } finally {
        clearTimeout(timer);
        // If an injected reader ignores cancellation, retain the slot until
        // it settles. No buildup of reads behind a stuck backend.
        busy = false;
      }
    });
  };
}
