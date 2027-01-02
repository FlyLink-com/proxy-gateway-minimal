// Payment channel circuit breaker (batch 0, 2027-01-01).
//
// Detection existed on two independent signals -- the backend
// entry-creation probe (payment_probe) and real-order failures
// (payment_gateway) -- but nothing acted on the user side: with
// a channel broken at the provider, users kept creating orders
// and hitting the failure, and the failure only fed alert
// statistics. This module closes the loop.
//
// Agreed rules (Yi, 2027-01-01; evidence in the batch-0
// inventory/research under dashboard-gap-remediation):
//   * OPEN a channel when the probe verdict is firing (the
//     existing threshold: 2 consecutive distinct planned slots
//     failed) OR a payment_gateway alert covering the channel
//     is open. Either signal alone is enough; real orders fail
//     on the user's own path, the probe covers silent periods.
//   * CLOSE only on 2 consecutive NEW valid probe 'ok'
//     samples collected after the circuit opened (symmetric
//     with the 2-fail opening threshold; the one observed
//     production failure shape is a single-slot blip that
//     self-heals next slot, so a single ok must not reopen
//     user traffic into a half-recovered channel). Real-order
//     successes NEVER close a circuit: while it is open, new
//     orders stop, so that signal goes silent and could never
//     prove recovery. Closing leaves an event row (the trail).
//   * Probe evidence stale / missing NEVER opens a circuit
//     (fail-open, the same "no evidence is not a measured
//     failure" caliber as the rest of the alert system; a
//     stale-opened circuit could also never close, because
//     its only closing source is the same broken probe
//     chain). Stale + gateway firing still opens, on the
//     gateway's direct evidence.
//   * Probe cadence and thresholds are unchanged (30 min,
//     existing alert thresholds); no new debounce numbers.
//
// State lives in platform_payment_circuit_state (0052), one
// row per channel, transitioned with CAS updates inside the
// probe tick (same tick as the alert evaluation, idempotent:
// a steady state writes nothing). Every transition appends
// to platform_payment_circuit_events -- the audit trail.
// User-side read paths (catalog projection, order creation,
// Admin health) read the state table and FAIL OPEN on any
// storage problem: pre-0052 or a broken read means "no
// circuit enforced", never a blocked healthy channel.
//
// Alerts: kind payment_circuit goes through the existing
// reconcile engine (recovery notice included). Per the new
// kind discipline it starts in silent observe >= 7 days
// (DEFAULT_OBSERVE_KINDS): the breaker ACTION is live from
// deploy; only its Telegram delivery observes. Severity:
// dual-channel open = P1 (recharge fully down on the user
// side), single channel = P2 (the other channel still takes
// payments; the underlying fault itself already alerts at
// P1/P0 via payment_probe / payment_gateway).

import { reconcileOpsAlerts } from "./ops-alerts.mjs";
import {
  PROBE_CHANNELS, probeConsecutiveOksAfter,
} from "./payment-probe.mjs";
import { log } from "./structured-log.mjs";

export const CIRCUIT_CHANNELS = PROBE_CHANNELS;
export const CIRCUIT_CLOSE_OKS_REQUIRED = 2;
export const CIRCUIT_OPEN_ERROR_CODE =
  "payment_channel_temporarily_unavailable";
export const CIRCUIT_OPEN_ERROR_MESSAGE =
  "该支付渠道暂时不可用，请使用另一支付渠道。";
// Distinct refusal for the needs_entry replay kind: an order
// already exists under the caller's idempotency key (the first
// create committed, its provider entry failed, then the
// channel circuit opened). The refusal is just as definite as
// CIRCUIT_OPEN_ERROR_CODE, but the client must NOT clear its
// create intent on it -- the created order is recoverable with
// the same key once the channel closes, and clearing the key
// would let the next click create a second order. The plain
// CIRCUIT_OPEN_ERROR_CODE therefore stays reserved for the
// "none" kind, where no order exists and a fresh key is right.
export const CIRCUIT_OPEN_ORDER_PENDING_ERROR_CODE =
  "payment_channel_unavailable_order_pending";
export const CIRCUIT_OPEN_ORDER_PENDING_ERROR_MESSAGE =
  "该支付渠道暂时不可用，本次充值订单已创建，请稍后确认本次订单。";

// Pure per-channel transition decision. Inputs are the
// already-computed signals; this function is the whole state
// machine, so the tick and the tests share one definition.
//   state: 'open' | 'closed' (absent row reads as closed)
//   probeFiring: probe verdict firing, ALREADY stale-guarded
//     by the caller (a stale verdict's firing flag is raw
//     consecutive-failure math and must never reach this
//     function unguarded -- stale evidence opens nothing)
//   gatewayFiring: an open payment_gateway alert covers it
//   newProbeOks: consecutive valid probe oks after opened_at
export function decideCircuitTransition({
  state, probeFiring, gatewayFiring, newProbeOks,
}) {
  if (state === "open") {
    if (newProbeOks >= CIRCUIT_CLOSE_OKS_REQUIRED) {
      return { action: "close", sourceKind: "payment_probe" };
    }
    return { action: "none" };
  }
  if (probeFiring) {
    return { action: "open", sourceKind: "payment_probe" };
  }
  if (gatewayFiring) {
    return { action: "open", sourceKind: "payment_gateway" };
  }
  return { action: "none" };
}

function changesOf(result) {
  return result?.meta?.changes ?? result?.changes ?? null;
}

const STATE_COLUMNS = `channel, state, opened_at,
  opened_source_kind, closed_at, close_source, updated_at`;

// Current state per channel. Returns null on any storage
// problem (missing table pre-0052 included) so callers fail
// open instead of guessing.
export async function readCircuitStates(db) {
  try {
    const { results } = await db.prepare(
      `SELECT ${STATE_COLUMNS} FROM platform_payment_circuit_state`,
    ).all();
    const states = {};
    for (const channel of CIRCUIT_CHANNELS) {
      states[channel] = { channel, state: "closed" };
    }
    for (const row of results ?? []) {
      if (CIRCUIT_CHANNELS.includes(row.channel)) {
        states[row.channel] = row;
      }
    }
    return states;
  } catch {
    return null;
  }
}

// The set of channels currently circuit-open. This is THE
// user-side enforcement read: any storage problem returns an
// empty set (fail-open -- no evidence, no blocking).
export async function circuitOpenChannels(db) {
  const states = await readCircuitStates(db);
  if (!states) return new Set();
  return new Set(CIRCUIT_CHANNELS.filter(
    (channel) => states[channel]?.state === "open"));
}

// Admin payment-health block: circuit state per channel,
// kept separate from the probe / real-order calibers.
// Pre-0052 reports not_collected, never a fabricated closed.
export async function paymentCircuitHealth(db) {
  const states = await readCircuitStates(db);
  if (!states) {
    return { collected: false, reason: "not_collected", channels: {} };
  }
  return {
    collected: true,
    channels: Object.fromEntries(CIRCUIT_CHANNELS.map((channel) => {
      const row = states[channel];
      return [channel, {
        channel,
        state: row.state,
        circuitOpen: row.state === "open",
        openedAt: row.opened_at ?? null,
        openedSourceKind: row.opened_source_kind ?? null,
        closedAt: row.closed_at ?? null,
        closeSource: row.close_source ?? null,
        updatedAt: row.updated_at ?? null,
      }];
    })),
  };
}

async function latestProbeRows(db, channel, limit = 30) {
  const { results } = await db.prepare(
    `SELECT outcome, slot_key, probe_ref, completed_at, created_at
       FROM platform_payment_probes
      WHERE channel = ?
      ORDER BY created_at DESC, probe_ref DESC
      LIMIT ?`,
  ).bind(channel, limit).all();
  return results ?? [];
}

async function gatewayFiringChannels(db) {
  const { results } = await db.prepare(
    `SELECT alert_key FROM platform_ops_alerts
      WHERE kind = 'payment_gateway'
        AND state IN ('firing', 'acked')`,
  ).all();
  const firing = new Set();
  for (const row of results ?? []) {
    if (row.alert_key === "payment_gateway:both") {
      for (const channel of CIRCUIT_CHANNELS) firing.add(channel);
    } else if (row.alert_key?.startsWith("payment_gateway:")) {
      const channel = row.alert_key.slice("payment_gateway:".length);
      if (CIRCUIT_CHANNELS.includes(channel)) firing.add(channel);
    }
  }
  return firing;
}

function eventRef(channel, action, at) {
  const stamp = at.toISOString().replace(/[-:T]/g, "").slice(0, 12);
  const rand = [...crypto.getRandomValues(new Uint8Array(4))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  return `circuit_${channel}_${action}_${stamp}_${rand}`;
}

// Apply one transition with a CAS on the state row; only the
// CAS winner appends the audit event. Returns true when this
// call actually transitioned.
async function applyTransition(db, {
  channel, action, sourceKind, at, detail,
}) {
  const atIso = at.toISOString();
  let result;
  if (action === "open") {
    result = await db.prepare(
      `INSERT INTO platform_payment_circuit_state
         (channel, state, opened_at, opened_source_kind,
          closed_at, close_source, updated_at)
       VALUES (?, 'open', ?, ?, NULL, NULL, ?)
       ON CONFLICT(channel) DO UPDATE SET
         state = 'open', opened_at = excluded.opened_at,
         opened_source_kind = excluded.opened_source_kind,
         closed_at = NULL, close_source = NULL,
         updated_at = excluded.updated_at
       WHERE platform_payment_circuit_state.state <> 'open'`,
    ).bind(channel, atIso, sourceKind, atIso).run();
  } else {
    result = await db.prepare(
      `UPDATE platform_payment_circuit_state
          SET state = 'closed', closed_at = ?,
              close_source = ?, updated_at = ?
        WHERE channel = ? AND state = 'open'`,
    ).bind(atIso, sourceKind, atIso, channel).run();
  }
  if (changesOf(result) !== 1) return false;
  await db.prepare(
    `INSERT INTO platform_payment_circuit_events
       (event_ref, channel, action, source_kind, detail_json,
        created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(eventRef(channel, action, at), channel,
    action === "open" ? "opened" : "closed", sourceKind,
    JSON.stringify(detail ?? {}), atIso).run();
  log(action === "open" ? "warn" : "info", "payment_circuit", {
    subjectRef: `payment_circuit:${channel}`,
    action, sourceKind,
  });
  return true;
}

// Maintenance + alerting, called from the probe tick AFTER
// probe alert evaluation (so verdicts are fresh). Reads the
// open payment_gateway alerts as the second opening signal.
// Storage problems evaluate nothing and change nothing: the
// existing states (or fail-open absence) stand.
export async function updatePaymentCircuits({
  db, env = {}, now = new Date(), probeVerdicts = {}, fetchFn,
}) {
  const at = now instanceof Date ? now : new Date(now);
  let states;
  let gatewayFiring;
  const probeRows = {};
  try {
    states = await readCircuitStates(db);
    if (!states) throw new Error("circuit_state_unavailable");
    gatewayFiring = await gatewayFiringChannels(db);
    for (const channel of CIRCUIT_CHANNELS) {
      if (states[channel]?.state === "open") {
        probeRows[channel] = await latestProbeRows(db, channel);
      }
    }
  } catch (error) {
    log("warn", "payment_circuit_evaluate_storage_error", {
      subjectRef: "payment_circuit",
      errorCode: typeof error?.code === "string"
        ? error.code : "storage_error",
    });
    return { transitions: [], open: [], storageError: true };
  }
  const transitions = [];
  for (const channel of CIRCUIT_CHANNELS) {
    const current = states[channel];
    const openedAtMs = current?.opened_at
      ? Date.parse(current.opened_at) : NaN;
    // Stale guard (review P1): probeChannelVerdict.firing is
    // pure consecutive-failure math and stays true on old
    // evidence; a verdict whose newest valid sample is stale
    // (>48h) is NOT a measured failure and must never open a
    // circuit -- its closing source is the same broken probe
    // chain, so a stale-opened circuit could never close.
    // Gateway firing is a separate direct signal and is not
    // stale-guarded.
    const probeFiring = probeVerdicts[channel]?.firing === true
      && probeVerdicts[channel]?.stale !== true;
    const decision = decideCircuitTransition({
      state: current?.state ?? "closed",
      probeFiring,
      gatewayFiring: gatewayFiring.has(channel),
      newProbeOks: current?.state === "open"
        ? probeConsecutiveOksAfter(probeRows[channel] ?? [], openedAtMs)
        : 0,
    });
    if (decision.action === "none") continue;
    const applied = await applyTransition(db, {
      channel,
      action: decision.action,
      sourceKind: decision.sourceKind,
      at,
      detail: {
        probeFiring,
        probeStale: probeVerdicts[channel]?.stale === true,
        gatewayFiring: gatewayFiring.has(channel),
        ...(decision.action === "close" ? {
          openedAt: current.opened_at,
          openedSourceKind: current.opened_source_kind,
          newProbeOks: probeConsecutiveOksAfter(
            probeRows[channel] ?? [], openedAtMs),
        } : {}),
      },
    });
    if (applied) {
      transitions.push({
        channel, action: decision.action,
        sourceKind: decision.sourceKind,
      });
      if (decision.action === "open") {
        states[channel] = {
          channel, state: "open", opened_at: at.toISOString(),
          opened_source_kind: decision.sourceKind,
        };
      } else {
        states[channel] = { channel, state: "closed" };
      }
    }
  }
  // Alert reconcile over the post-transition state: open
  // channels stay desired (held), closed channels drop out
  // and resolve with the engine's recovery notice.
  const openChannels = CIRCUIT_CHANNELS.filter(
    (channel) => states[channel]?.state === "open");
  const desired = [];
  const silentResolveKeys = new Set();
  const payloadFor = (channels) => ({
    channels,
    circuit: true,
    perChannel: Object.fromEntries(channels.map((c) => [c, {
      openedAt: states[c]?.opened_at ?? null,
      openedSourceKind: states[c]?.opened_source_kind ?? null,
    }])),
  });
  if (openChannels.length === 2) {
    silentResolveKeys.add("payment_circuit:wechat_pay");
    silentResolveKeys.add("payment_circuit:alipay");
    desired.push({
      alertKey: "payment_circuit:both",
      kind: "payment_circuit",
      subjectRef: "payment_circuit:both",
      severity: "P1",
      payload: payloadFor([...CIRCUIT_CHANNELS]),
    });
  } else {
    if (openChannels.length === 1) {
      silentResolveKeys.add("payment_circuit:both");
    }
    for (const channel of openChannels) {
      desired.push({
        alertKey: `payment_circuit:${channel}`,
        kind: "payment_circuit",
        subjectRef: `payment_circuit:${channel}`,
        severity: "P2",
        payload: payloadFor([channel]),
      });
    }
  }
  const alerts = await reconcileOpsAlerts({
    db, env, desired, ownedKinds: ["payment_circuit"], now: at,
    fetchFn, silentResolveKeys,
  });
  return { transitions, open: openChannels, alerts };
}
