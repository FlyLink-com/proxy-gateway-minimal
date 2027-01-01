// Backend payment probe (2026-12-31): scheduled XSD entry-creation
// probe for WeChat / Alipay -- create-entry only, never pay.
//
// Why: the only active "can users still recharge" signal used to
// be a browser inspection that logged into the portal as Yi and
// generated real QR codes (session-fragile, pollutes the ledger
// with unpaid orders, cannot run unattended forever). The
// payment_gateway alert only sees failures when real users try.
// This probe asks XSD for an entry at the minimum denomination
// on a restrained cadence and discards the code_url unread.
//
// Isolation (see migration 0049): probe attempts write ONLY
// platform_payment_probes. No platform_payment_orders row, no
// account, no Coins, no revenue, no referral, no Ads signal.
// Real-order health (paymentChannelHealth / payment_gateway)
// and probe health (this module / payment_probe) stay separate
// calibers, reported side by side.
//
// Cadence / detection bound (stated, not overstated): default
// every 30 min per channel (PAYMENT_PROBE_INTERVAL_MINUTES,
// clamped 15..360), alert after 2 consecutive distinct planned
// slots fail. Worst case at the default cadence: a channel that
// breaks just after a successful probe is detected after the
// next two slots, i.e. up to ~60 min later (plus tick offset up
// to the 5-minute scheduled slot). That is the bound; this probe
// does NOT prove faster detection, and it only proves XSD can
// issue an entry -- not that users can pay or that callbacks
// credit (callback latency below is the separate real-order
// caliber). Real-order failures still alert in 15 min via
// payment_gateway whenever users are actually trying.
//
// Concurrency (review remediation): each planned slot
// (channel + interval bucket) is atomically claimed by INSERTing
// a 'claimed' row under the UNIQUE(channel, slot_key) index
// BEFORE calling XSD. Only the claim winner calls the provider;
// duplicates skip as throttled/claimed_by_other. The same slot
// can never count twice toward consecutive failures, and
// consecutive failures are counted over distinct valid slots.
// Notification sending is likewise atomically claimed in
// ops-alerts (notify_claim), so concurrent reconciles cannot
// double-send, including the dual-channel P0.
//
// Freshness / no fake recovery: plan (planned_at), attempt
// (attempted_at), successful collection (completed_at on an
// ok/fail row) and skip_reason are recorded separately. Health
// states: ok / degraded / firing / stale / unknown /
// not_configured. No valid sample for 48h is stale, never ok.
// Loss of contact, switch off, XSD unconfigured, storage errors
// and pruning old rows NEVER resolve an open alert; only a new
// valid 'ok' collected after the alert fired resolves it.
// While evidence is indeterminate the open alert is held
// (desired again with holdReason), not resolved.
//
// Unknown results: if XSD was called but recording the outcome
// fails (or the claim row vanished), the result is 'unknown'
// (a stale 'claimed' row reads the same way). Unknown counts as
// neither success nor a consecutive-failure round, and never
// resolves an alert.
//
// Amounts are the minimum each channel accepts: Alipay ¥10
// (1000 minor, smallest recharge tier), WeChat ¥30 (3000 minor,
// smallest amount channel 1923 accepts -- wechat-amount-policy).
// Nobody pays; unpaid provider orders expire on XSD's side.

import { reconcileOpsAlerts } from "./ops-alerts.mjs";
import { paymentFailureShapeText } from "./ops-alert-evaluators.mjs";
import { log } from "./structured-log.mjs";

export const PROBE_CHANNELS = Object.freeze(["wechat_pay", "alipay"]);
export const PROBE_AMOUNT_MINOR = Object.freeze({
  wechat_pay: 3000,
  alipay: 1000,
});
export const PROBE_DEFAULT_INTERVAL_MINUTES = 30;
export const PROBE_MIN_INTERVAL_MINUTES = 15;
export const PROBE_MAX_INTERVAL_MINUTES = 360;
export const PROBE_RETENTION_DAYS = 30;
export const PROBE_CONSECUTIVE_FAILURES_TO_FIRE = 2;
// No valid sample within this window => stale, never ok.
export const PROBE_STALE_AFTER_MS = 48 * 3600_000;
// A 'claimed' row older than this with no completion is a lost
// result: read as unknown, not as in-flight forever.
export const PROBE_CLAIM_TIMEOUT_MS = 15 * 60_000;

export function probeIntervalMs(env = {}) {
  const raw = Number(env.PAYMENT_PROBE_INTERVAL_MINUTES);
  const minutes = Number.isFinite(raw) && raw > 0
    ? Math.min(PROBE_MAX_INTERVAL_MINUTES,
      Math.max(PROBE_MIN_INTERVAL_MINUTES, Math.round(raw)))
    : PROBE_DEFAULT_INTERVAL_MINUTES;
  return minutes * 60_000;
}

// Planned slot for a tick: interval bucket containing `at`.
// force runs get a unique slot so manual/test probes never
// collide with (or masquerade as) a planned round.
export function probeSlotKey(channel, at, env = {}, forceRef = null) {
  if (forceRef) return `force:${forceRef}`;
  const bucket = Math.floor(at.getTime() / probeIntervalMs(env));
  return `${channel}:${bucket}`;
}

function probeRef(channel, at) {
  const stamp = at.toISOString().replace(/[-:T]/g, "").slice(0, 12);
  const rand = [...crypto.getRandomValues(new Uint8Array(4))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  return `probe_${channel}_${stamp}_${rand}`;
}

const PROBE_COLUMNS = `probe_ref, channel, amount_minor, outcome,
  diag_shape, latency_ms, slot_key, planned_at, attempted_at,
  completed_at, skip_reason, created_at`;

async function latestProbes(db, channel, limit) {
  const { results } = await db.prepare(
    `SELECT ${PROBE_COLUMNS}
       FROM platform_payment_probes
      WHERE channel = ?
      ORDER BY created_at DESC, probe_ref DESC
      LIMIT ?`,
  ).bind(channel, limit).all();
  return results ?? [];
}

function changesOf(result) {
  return result?.meta?.changes ?? result?.changes ?? null;
}

// One probe attempt for one channel. Returns the recorded row
// shape, or { skipped } when the slot was already claimed /
// unconfigured / storage unavailable. The entry URL returned by
// createEntry is deliberately dropped here -- never stored,
// logged, or returned to any caller. Without a successful
// atomic claim the provider is NEVER called.
export async function runPaymentProbeOnce({
  db, env = {}, now = new Date(), channel, createEntry,
  force = false,
}) {
  const at = now instanceof Date ? now : new Date(now);
  if (!PROBE_CHANNELS.includes(channel)) {
    return { channel, skipped: "unknown_channel" };
  }
  const ref = probeRef(channel, at);
  const slotKey = probeSlotKey(channel, at, env, force ? ref : null);
  const plannedAt = new Date(
    Math.floor(at.getTime() / probeIntervalMs(env))
      * probeIntervalMs(env)).toISOString();
  const configured = typeof createEntry === "function";
  // Atomic claim (or atomic skip record when unconfigured: the
  // planned slot is accounted for with its skip reason, and a
  // config gap never masquerades as a provider outage).
  let claim;
  try {
    claim = await db.prepare(
      `INSERT INTO platform_payment_probes
         (probe_ref, channel, amount_minor, outcome, slot_key,
          planned_at, attempted_at, skip_reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(channel, slot_key) WHERE slot_key IS NOT NULL
       DO NOTHING`,
    ).bind(ref, channel, PROBE_AMOUNT_MINOR[channel],
      configured ? "claimed" : "skipped", slotKey, plannedAt,
      configured ? at.toISOString() : null,
      configured ? null : "xsd_not_configured",
      at.toISOString()).run();
  } catch (error) {
    // No claim, no provider call: a storage fault must not turn
    // into unrecorded provider orders or a fake outage/success.
    log("warn", "payment_probe_claim_failed", {
      subjectRef: `payment_probe:${channel}`,
      errorCode: typeof error?.code === "string" ? error.code : "storage_error",
    });
    return { channel, skipped: "storage_error", slotKey };
  }
  if (changesOf(claim) === 0) {
    let existing = null;
    try {
      existing = await db.prepare(
        `SELECT ${PROBE_COLUMNS} FROM platform_payment_probes
          WHERE channel = ? AND slot_key = ?`,
      ).bind(channel, slotKey).first();
    } catch { /* claim verdict already known: someone else owns it */ }
    return {
      channel,
      skipped: existing?.outcome === "claimed"
        ? "claimed_by_other" : "throttled",
      slotKey,
      lastProbeAt: existing?.created_at ?? null,
      existingOutcome: existing?.outcome ?? null,
    };
  }
  if (!configured) {
    return { channel, skipped: "xsd_not_configured", slotKey, probeRef: ref };
  }
  const started = Date.now();
  let outcome = "ok";
  let diagShape = null;
  try {
    await createEntry({
      paymentOrderRef: ref,
      amountMinor: PROBE_AMOUNT_MINOR[channel],
      paymentMethod: channel,
    });
    // Entry created == channel can issue payment entries. The
    // URL itself is a payment credential: discarded unread.
  } catch (error) {
    outcome = "fail";
    diagShape = typeof error?.diagShape === "string"
      && error.diagShape.startsWith("diag-")
      ? error.diagShape.slice(0, 200)
      : `diag-probe-${String(error?.code ?? "unknown")
        .replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 40)}`;
  }
  const latencyMs = Math.max(0, Date.now() - started);
  // Completion is stamped on the tick clock (+ measured
  // latency), never wall-clock now: freshness math and tests
  // inject `now`, and a future completed_at would read fresh
  // forever.
  const completedAt = new Date(at.getTime() + latencyMs).toISOString();
  try {
    const recorded = await db.prepare(
      `UPDATE platform_payment_probes
          SET outcome = ?, diag_shape = ?, latency_ms = ?,
              completed_at = ?
        WHERE probe_ref = ? AND outcome = 'claimed'`,
    ).bind(outcome, diagShape, latencyMs, completedAt, ref).run();
    if (changesOf(recorded) === 0) {
      throw Object.assign(new Error("probe_claim_row_missing"),
        { code: "probe_claim_row_missing" });
    }
  } catch (error) {
    // Provider was called but the result could not be recorded:
    // result unknown. It counts as neither success nor a
    // failure round; the stale 'claimed' row reads as unknown.
    // Best effort: stamp it unknown if the row is still there.
    try {
      await db.prepare(
        `UPDATE platform_payment_probes
            SET outcome = 'unknown', completed_at = ?
          WHERE probe_ref = ? AND outcome = 'claimed'`,
      ).bind(completedAt, ref).run();
    } catch { /* stale-claimed reading covers this */ }
    log("warn", "payment_probe_result_unknown", {
      subjectRef: `payment_probe:${channel}`,
      providerOutcome: outcome,
      errorCode: typeof error?.code === "string" ? error.code : "storage_error",
    });
    return {
      channel, probeRef: ref, slotKey, outcome: "unknown",
      providerOutcome: outcome, diagShape, latencyMs,
      createdAt: at.toISOString(),
    };
  }
  log(outcome === "ok" ? "info" : "warn", "payment_probe", {
    subjectRef: `payment_probe:${channel}`,
    outcome, latencyMs,
    ...(diagShape ? { failureShapeText: paymentFailureShapeText(diagShape) } : {}),
  });
  return {
    channel, probeRef: ref, slotKey, outcome, diagShape, latencyMs,
    createdAt: at.toISOString(),
  };
}

// Newest-first rows with duplicate slot_keys collapsed
// (newest wins), shared by the verdict and the circuit
// breaker's recovery counter so both read one caliber.
export function dedupeProbeRows(rows) {
  const seenSlots = new Set();
  const deduped = [];
  for (const row of rows ?? []) {
    const slot = row.slot_key ?? row.probe_ref ?? null;
    if (slot) {
      if (seenSlots.has(slot)) continue;
      seenSlots.add(slot);
    }
    deduped.push(row);
  }
  return deduped;
}

// Consecutive valid 'ok' samples collected strictly after
// `sinceMs`, newest first, stopping at the first 'fail'.
// This is the circuit breaker's ONLY closing evidence: real
// orders stop while a circuit is open, so only fresh probe
// successes can prove recovery. Samples at or before the
// opening never count; a fail after opening resets the run.
export function probeConsecutiveOksAfter(rows, sinceMs) {
  const since = Number(sinceMs);
  if (!Number.isFinite(since)) return 0;
  let count = 0;
  for (const row of dedupeProbeRows(rows)) {
    if (row.outcome !== "ok" && row.outcome !== "fail") continue;
    const sampleAt = Date.parse(row.completed_at ?? row.created_at);
    if (!Number.isFinite(sampleAt) || sampleAt <= since) continue;
    if (row.outcome !== "ok") break;
    count += 1;
  }
  return count;
}

// Pure per-channel verdict from newest-first probe rows.
// Only ok/fail are valid samples; claimed (fresh = in flight,
// stale = unknown), unknown and skipped neither count toward
// consecutive failures nor reset them, and never prove
// recovery. Duplicate slot_keys count once (newest wins) even
// if legacy/manual rows somehow share a slot.
export function probeChannelVerdict(rows, now = new Date()) {
  const at = now instanceof Date ? now : new Date(now);
  const deduped = dedupeProbeRows(rows);
  const valid = deduped.filter(
    (r) => r.outcome === "ok" || r.outcome === "fail");
  let consecutiveFailures = 0;
  for (const row of valid) {
    if (row.outcome !== "fail") break;
    consecutiveFailures += 1;
  }
  const latest = deduped[0] ?? null;
  const latestValid = valid[0] ?? null;
  const claimedStale = latest?.outcome === "claimed"
    && at.getTime() - Date.parse(latest.created_at)
      >= PROBE_CLAIM_TIMEOUT_MS;
  const lastSampleAt = latestValid
    ? (latestValid.completed_at ?? latestValid.created_at) : null;
  const sampleAgeMs = lastSampleAt
    ? at.getTime() - Date.parse(lastSampleAt) : null;
  return {
    firing: consecutiveFailures >= PROBE_CONSECUTIVE_FAILURES_TO_FIRE,
    consecutiveFailures,
    lastProbeAt: latest?.created_at ?? null,
    lastPlannedAt: latest?.planned_at ?? latest?.created_at ?? null,
    lastAttemptAt: deduped.find((r) => r.attempted_at)?.attempted_at
      ?? latestValid?.created_at ?? null,
    // Successful collection = a recorded ok/fail sample.
    lastCollectedAt: lastSampleAt,
    lastOutcome: latestValid?.outcome ?? null,
    latestRowOutcome: claimedStale ? "unknown" : (latest?.outcome ?? null),
    lastSkipReason: latest?.outcome === "skipped"
      ? (latest.skip_reason ?? "skipped") : null,
    lastOkAt: valid.find((r) => r.outcome === "ok")
      ? (valid.find((r) => r.outcome === "ok").completed_at
        ?? valid.find((r) => r.outcome === "ok").created_at)
      : null,
    lastFailureAt: valid.find((r) => r.outcome === "fail")
      ? (valid.find((r) => r.outcome === "fail").completed_at
        ?? valid.find((r) => r.outcome === "fail").created_at)
      : null,
    failureShapeText: paymentFailureShapeText(
      valid.find((r) => r.outcome === "fail")?.diag_shape),
    lastFailureShape: valid.find((r) => r.outcome === "fail")
      ?.diag_shape ?? null,
    sampleAgeMs,
    stale: sampleAgeMs === null || sampleAgeMs > PROBE_STALE_AFTER_MS,
  };
}

// Evaluate probe alerts through the existing ops reconcile
// engine (dedupe / ack / re-notify / recovery notice / Telegram
// delivery all inherited, incl. atomic notify claim and ack
// escalation). Owned kind: payment_probe only -- this never
// touches payment_gateway (real orders) rows.
//
// No fake recovery: a channel with an open alert is only
// released by a valid 'ok' collected after that alert fired.
// Stale / unknown / skipped / unconfigured / pruned evidence
// holds the alert open (holdReason in payload) instead of
// resolving it. A storage read failure evaluates nothing and
// resolves nothing.
export async function evaluatePaymentProbeAlerts({
  db, env = {}, now = new Date(), fetchFn,
}) {
  const at = now instanceof Date ? now : new Date(now);
  let verdicts;
  let open;
  try {
    verdicts = {};
    for (const channel of PROBE_CHANNELS) {
      verdicts[channel] = probeChannelVerdict(
        await latestProbes(db, channel, 10), at);
    }
    open = (await db.prepare(
      `SELECT alert_key, severity, state, acked_by, acked_at,
              first_fired_at, payload_json
         FROM platform_ops_alerts
        WHERE kind = 'payment_probe'
          AND state IN ('firing', 'acked')`).all()
      .then((r) => r.results)) ?? [];
  } catch (error) {
    log("warn", "payment_probe_evaluate_storage_error", {
      subjectRef: "payment_probe",
      errorCode: typeof error?.code === "string" ? error.code : "storage_error",
    });
    return {
      fired: [], resolved: [], notified: 0, open: [],
      storageError: true,
      verdicts: Object.fromEntries(PROBE_CHANNELS.map((c) => [c, {
        firing: false, consecutiveFailures: 0, stale: true,
        lastOutcome: null, lastCollectedAt: null,
      }])),
    };
  }
  const openByKey = new Map(open.map((row) => [row.alert_key, row]));
  const coveringRow = (channel) => openByKey.get(`payment_probe:${channel}`)
    ?? openByKey.get("payment_probe:both") ?? null;
  const active = PROBE_CHANNELS.filter((c) => verdicts[c].firing);
  // Held: open alert, not currently firing, and no valid ok
  // collected after the alert fired (indeterminate evidence:
  // stale, unknown, skipped, pruned, single post-recovery fail
  // without an intervening ok, ...). Held alerts stay desired.
  const held = PROBE_CHANNELS.filter((channel) => {
    if (verdicts[channel].firing) return false;
    const row = coveringRow(channel);
    if (!row) return false;
    const lastOk = verdicts[channel].lastOkAt;
    return !(lastOk && Date.parse(lastOk) > Date.parse(row.first_fired_at));
  });
  const desired = [];
  const silentResolveKeys = new Set();
  // Ack inheritance carries what the confirmation covered
  // (severity + channels). Reconcile only honours it when it
  // covers the new alert; an acked single P1 expanding to the
  // dual P0 is an escalation and re-notifies, while a dual P0
  // splitting back to a single keeps the confirmation.
  const ackInheritFrom = (...keys) => {
    for (const key of keys) {
      const row = openByKey.get(key);
      if (row?.state === "acked" && row.acked_by) {
        let payload = {};
        try { payload = JSON.parse(row.payload_json ?? "{}"); } catch { /* legacy */ }
        const channels = Array.isArray(payload.ack?.channels)
          ? payload.ack.channels
          : Array.isArray(payload.channels) ? payload.channels
            : key === "payment_probe:both" ? [...PROBE_CHANNELS]
              : [key.replace("payment_probe:", "")];
        return {
          ackedBy: row.acked_by,
          ackedAt: row.acked_at,
          coveredSeverity: payload.ack?.severity ?? row.severity,
          coveredChannels: channels,
          history: Array.isArray(payload.ackHistory)
            ? payload.ackHistory : [],
          inheritedFrom: key,
        };
      }
    }
    return null;
  };
  const payloadFor = (channels, extra = {}) => ({
    channels,
    probe: true,
    intervalMinutes: probeIntervalMs(env) / 60_000,
    detectionBoundMinutes:
      (probeIntervalMs(env) / 60_000)
        * PROBE_CONSECUTIVE_FAILURES_TO_FIRE,
    failureShapeText: verdicts[channels[0]].failureShapeText,
    perChannel: Object.fromEntries(channels.map((c) => [c, {
      consecutiveFailures: verdicts[c].consecutiveFailures,
      lastProbeAt: verdicts[c].lastProbeAt,
      lastCollectedAt: verdicts[c].lastCollectedAt,
      lastOkAt: verdicts[c].lastOkAt,
      lastFailureShape: verdicts[c].lastFailureShape,
      stale: verdicts[c].stale,
      latestRowOutcome: verdicts[c].latestRowOutcome,
      lastSkipReason: verdicts[c].lastSkipReason,
    }])),
    ...extra,
  });
  const holdExtra = (channels) => ({
    holdReason: channels.some((c) => verdicts[c].lastSkipReason)
      ? "probe_not_configured_or_skipped"
      : channels.some((c) => verdicts[c].stale)
        ? "probe_stale_no_new_valid_success"
        : "probe_no_new_valid_success",
    heldChannels: channels.filter((c) => held.includes(c)),
  });
  const wantBoth = (extra = {}) => ({
    alertKey: "payment_probe:both",
    kind: "payment_probe",
    subjectRef: "payment_probe:both",
    severity: "P0",
    ackInherit: ackInheritFrom(
      "payment_probe:both", "payment_probe:wechat_pay",
      "payment_probe:alipay"),
    payload: payloadFor([...PROBE_CHANNELS], extra),
  });
  const wantSingle = (channel, extra = {}) => {
    const existing = openByKey.get(`payment_probe:${channel}`);
    return {
      alertKey: `payment_probe:${channel}`,
      kind: "payment_probe",
      subjectRef: `payment_probe:${channel}`,
      // A held single keeps its existing severity; a fresh or
      // split single is P1.
      severity: held.includes(channel) && existing
        ? existing.severity : "P1",
      ackInherit: ackInheritFrom(
        `payment_probe:${channel}`, "payment_probe:both"),
      payload: payloadFor([channel], extra),
    };
  };
  if (active.length === 2) {
    silentResolveKeys.add("payment_probe:wechat_pay");
    silentResolveKeys.add("payment_probe:alipay");
    desired.push(wantBoth());
  } else if (active.length === 1 && held.length === 1
      && openByKey.has("payment_probe:both")) {
    // One channel recovered-or-firing, the other indeterminate
    // under an open dual P0: cannot downgrade on missing
    // evidence, hold the dual alert.
    silentResolveKeys.add("payment_probe:wechat_pay");
    silentResolveKeys.add("payment_probe:alipay");
    desired.push(wantBoth(holdExtra([...PROBE_CHANNELS])));
  } else if (active.length === 0 && held.length === 2
      && openByKey.has("payment_probe:both")) {
    silentResolveKeys.add("payment_probe:wechat_pay");
    silentResolveKeys.add("payment_probe:alipay");
    desired.push(wantBoth(holdExtra([...PROBE_CHANNELS])));
  } else {
    // Singles: active and/or held channels each keep their own
    // alert (a held channel with only its own single open does
    // not escalate the other channel into a dual P0).
    if (desired.length === 0
        && (active.length + held.length) > 0) {
      silentResolveKeys.add("payment_probe:both");
    }
    for (const channel of PROBE_CHANNELS) {
      if (active.includes(channel)) {
        desired.push(wantSingle(channel));
      } else if (held.includes(channel)) {
        desired.push(wantSingle(channel, holdExtra([channel])));
      }
    }
  }
  const result = await reconcileOpsAlerts({
    db, env, desired, ownedKinds: ["payment_probe"], now: at,
    fetchFn, silentResolveKeys,
  });
  return { ...result, verdicts, held };
}

// Scheduled entry: probe both channels (atomically claimed per
// slot), prune old rows, then evaluate alerts. Try-isolated per
// channel; a probe failure is data (recorded + alerted), never
// a thrown tick. Pruning keeps the newest ok and newest fail
// per channel and, with the hold rule, can never manufacture a
// recovery.
export async function runPaymentProbeTick({
  db, env = {}, now = new Date(), createEntry, fetchFn,
}) {
  const at = now instanceof Date ? now : new Date(now);
  const attempts = [];
  for (const channel of PROBE_CHANNELS) {
    try {
      attempts.push(await runPaymentProbeOnce({
        db, env, now: at, channel, createEntry,
      }));
    } catch (error) {
      attempts.push({
        channel, skipped: "probe_error",
        errorCode: typeof error?.code === "string" ? error.code : "unknown",
      });
    }
  }
  try {
    await db.prepare(
      `DELETE FROM platform_payment_probes
        WHERE created_at < ?
          AND EXISTS (
            SELECT 1 FROM platform_payment_probes newer
             WHERE newer.channel = platform_payment_probes.channel
               AND newer.outcome IN ('ok', 'fail')
               AND newer.created_at > platform_payment_probes.created_at)
          AND (outcome <> 'ok' OR EXISTS (
            SELECT 1 FROM platform_payment_probes newer_ok
             WHERE newer_ok.channel = platform_payment_probes.channel
               AND newer_ok.outcome = 'ok'
               AND newer_ok.created_at > platform_payment_probes.created_at))`,
    ).bind(new Date(
      at.getTime() - PROBE_RETENTION_DAYS * 24 * 3600_000,
    ).toISOString()).run();
  } catch { /* prune is housekeeping; never blocks alerting */ }
  const alerts = await evaluatePaymentProbeAlerts({
    db, env, now: at, fetchFn,
  });
  // Circuit breaker maintenance rides this tick (batch 0):
  // same fresh verdicts, plus the open payment_gateway alerts
  // as the second opening signal. Try-isolated: a circuit
  // storage problem must never break probing or alerting.
  let circuits = null;
  try {
    const { updatePaymentCircuits } = await import(
      "./payment-circuit.mjs");
    circuits = await updatePaymentCircuits({
      db, env, now: at, probeVerdicts: alerts.verdicts, fetchFn,
    });
  } catch (error) {
    log("warn", "payment_circuit_tick_failed", {
      subjectRef: "payment_circuit",
      errorCode: typeof error?.code === "string"
        ? error.code : "unknown",
    });
  }
  return { attempts, alerts, circuits };
}

// Probe health block for the payment-health API. Separate
// caliber from real orders: counts probe attempts only.
// States: firing / degraded (latest valid sample failed, below
// fire threshold, fresh) / ok (latest valid sample ok AND
// fresh) / stale (no valid sample within 48h -- never ok) /
// unknown (no valid sample yet) / not_configured (switch off
// or XSD unconfigured, when the caller reports it or the
// latest planned slot was skipped for that reason).
// Pre-0049 (table absent) reports not_collected, never zeros
// dressed as health; other storage faults report storage_error.
export async function paymentProbeHealth(db, now = new Date(), options = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const env = options.env ?? {};
  const channels = {};
  try {
    for (const channel of PROBE_CHANNELS) {
      const rows = await latestProbes(db, channel, 100);
      const verdict = probeChannelVerdict(rows, at);
      const since24h = at.getTime() - 24 * 3600_000;
      const day = rows.filter(
        (r) => Date.parse(r.created_at) >= since24h);
      const ok = day.filter((r) => r.outcome === "ok").length;
      const fail = day.filter((r) => r.outcome === "fail").length;
      const notConfigured = options.configured === false
        || verdict.lastSkipReason === "xsd_not_configured";
      const state = verdict.firing ? "firing"
        : notConfigured ? "not_configured"
          : !verdict.lastCollectedAt ? "unknown"
            : verdict.stale ? "stale"
              : verdict.lastOutcome === "fail" ? "degraded" : "ok";
      channels[channel] = {
        channel,
        state,
        freshness: !verdict.lastCollectedAt ? "unknown"
          : verdict.stale ? "stale" : "fresh",
        lastProbeAt: verdict.lastProbeAt,
        lastPlannedAt: verdict.lastPlannedAt,
        lastAttemptAt: verdict.lastAttemptAt,
        lastCollectedAt: verdict.lastCollectedAt,
        lastOkAt: verdict.lastOkAt,
        lastFailureAt: verdict.lastFailureAt,
        lastSkipReason: verdict.lastSkipReason,
        latestRowOutcome: verdict.latestRowOutcome,
        sampleAgeMs: verdict.sampleAgeMs,
        intervalMinutes: probeIntervalMs(env) / 60_000,
        consecutiveFailures: verdict.consecutiveFailures,
        failureShapeText: verdict.failureShapeText,
        last24h: {
          attempts: ok + fail,
          ok,
          fail,
          unknown: day.filter(
            (r) => r.outcome === "unknown"
              || r.outcome === "claimed").length,
          skipped: day.filter((r) => r.outcome === "skipped").length,
          successRate: ok + fail ? ok / (ok + fail) : null,
        },
      };
    }
    return { collected: true, channels };
  } catch (error) {
    const missing = /no such table/i.test(String(error?.message ?? ""));
    return {
      collected: false,
      reason: missing ? "not_collected" : "storage_error",
      channels: {},
    };
  }
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1,
    Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

// Callback latency for REAL orders only (probes never pay, so
// they have no callback and cannot enter this caliber):
// entry_ready create-receipt accepted_at -> callback receipt
// accepted_at, per channel, trailing 7 days. This measures
// user-pay-to-credit delay as the platform observes it
// (includes the user's own payment time -- labelled as such;
// it is a trend signal, not provider SLA proof).
export async function callbackLatencyStats(db, now = new Date()) {
  const at = now instanceof Date ? now : new Date(now);
  try {
    const { results } = await db.prepare(
      `SELECT o.payment_method AS channel,
              MIN(c.accepted_at) AS entry_at,
              cb.accepted_at AS callback_at
         FROM platform_payment_receipts cb
         JOIN platform_payment_orders o
           ON o.payment_order_ref = cb.payment_order_ref
         JOIN platform_payment_receipts c
           ON c.payment_order_ref = cb.payment_order_ref
          AND c.receipt_type = 'create'
          AND c.canonical_state = 'entry_ready'
        WHERE cb.receipt_type = 'callback'
          AND cb.canonical_state = 'payment_succeeded'
          AND cb.accepted_at >= ?
          AND o.payment_method IN ('wechat_pay', 'alipay')
        GROUP BY cb.receipt_ref, o.payment_method, cb.accepted_at
        ORDER BY cb.accepted_at DESC
        LIMIT 2000`,
    ).bind(new Date(at.getTime() - 7 * 24 * 3600_000).toISOString())
      .all();
    const byChannel = { wechat_pay: [], alipay: [] };
    for (const row of results ?? []) {
      const ms = Date.parse(row.callback_at) - Date.parse(row.entry_at);
      if (Number.isFinite(ms) && ms >= 0 && byChannel[row.channel]) {
        byChannel[row.channel].push(ms);
      }
    }
    const summarize = (values) => {
      const sorted = [...values].sort((a, b) => a - b);
      return {
        samples: sorted.length,
        medianMs: percentile(sorted, 50),
        p95Ms: percentile(sorted, 95),
        maxMs: sorted.at(-1) ?? null,
      };
    };
    return {
      collected: true,
      windowDays: 7,
      includesUserPaymentTime: true,
      channels: Object.fromEntries(PROBE_CHANNELS.map((c) => [
        c, summarize(byChannel[c]),
      ])),
    };
  } catch {
    return {
      collected: false, reason: "not_collected", windowDays: 7,
      includesUserPaymentTime: true, channels: {},
    };
  }
}
