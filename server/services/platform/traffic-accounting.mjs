import { createHash } from "node:crypto";
import {
  summarizeUsageSamples,
  usageCycleFiltersForBinding
} from "../../../shared/domain/billing/usage-billing-cycle.mjs";

function trafficError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function text(value) {
  return String(value ?? "").trim();
}

function requiredText(value, field) {
  const normalized = text(value);
  if (!normalized) {
    throw trafficError("validation_error", `${field} is required`);
  }
  return normalized;
}

function integer(value, field, { min = 0 } = {}) {
  const normalized = Number(value);
  if (!Number.isInteger(normalized) || normalized < min) {
    throw trafficError("validation_error", `${field} must be an integer >= ${min}`);
  }
  return normalized;
}

function isoText(value, field) {
  const raw = requiredText(value, field);
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    throw trafficError("validation_error", `${field} must be a valid ISO timestamp`);
  }
  return date.toISOString();
}

function isoNow(nowFn) {
  const value = typeof nowFn === "function" ? nowFn() : new Date();
  return isoText(value instanceof Date ? value.toISOString() : value, "now");
}

// Drain-tracker hook (scheduler-quiescence wiring, 2026-11-23): brackets
// a synchronous unit of work with register/settle so the freeze-time
// drain tracker can observe it in flight (W-117 / W-118 sample writes,
// METERING business calls). A settle failure never masks the work's own
// error; a register failure fails closed before the work runs.
function runTracked(register, settle, work) {
  register();
  let result;
  let error;
  let failed = false;
  try {
    result = work();
  } catch (caught) {
    error = caught;
    failed = true;
  }
  try {
    settle();
  } catch (settleError) {
    if (!failed) throw settleError;
  }
  if (failed) throw error;
  return result;
}

// Process-wide service counter: tracker ids must stay unique even when
// several traffic-accounting services share one drain tracker.
let nextTrafficAccountingServiceId = 0;

function accountingMode(value) {
  const normalized = text(value || "delta").toLowerCase().replace(/[\s_]+/g, "-");
  if (normalized === "delta" || normalized === "read-clear" || normalized === "read-and-clear") {
    return "delta";
  }
  if (normalized === "cumulative" || normalized === "counter" || normalized === "snapshot") {
    return "cumulative";
  }
  throw trafficError("validation_error", "accountingMode must be delta or cumulative");
}

function defaultSampleDigest(record) {
  const digest = createHash("sha256")
    .update(record.sourceRef)
    .update("\0")
    .update(record.channelRef)
    .update("\0")
    .update(record.edgeCredentialRef)
    .update("\0")
    .update(record.observedAt)
    .update("\0")
    .update(record.intervalStartedAt)
    .update("\0")
    .update(record.intervalEndedAt)
    .update("\0")
    .update(String(record.uploadBytes))
    .update("\0")
    .update(String(record.downloadBytes))
    .digest("hex");
  return `sha256:${digest}`;
}

function defaultSampleRefFactory({ sampleDigest }) {
  return `usage_${sampleDigest.replace(/^sha256:/, "").slice(0, 24)}`;
}

function quotaDecision({ binding, usage }) {
  const trafficLimitBytes = Number(binding?.trafficLimitBytes ?? 0);
  const usedBytes = Number(usage?.totalBytes ?? 0);
  if (!trafficLimitBytes) {
    return {
      status: "unmetered_no_limit",
      nextAction: "continue_metering_without_quota_disable"
    };
  }
  if (usedBytes >= trafficLimitBytes) {
    return {
      status: "over_quota_disable_required",
      nextAction: "suspend_traffic_supply_through_controlled_gate",
      lifecycleAction: "traffic_supply_suspend_required",
      trafficSupply: {
        status: "suspend_required",
        scope: "order_resource",
        reason: "quota_exhausted",
        accountMutationRequired: false
      }
    };
  }
  return {
    status: "within_quota",
    nextAction: "continue_metering"
  };
}

export function createTrafficAccountingService({
  controlStore,
  nowFn = () => new Date(),
  usageSampleRefFactory = defaultSampleRefFactory,
  sampleDigestFactory = defaultSampleDigest,
  // Optional drain tracker (createDrainTracker). When present, every
  // business call registers a callback for its duration (METERING) and
  // every sample write registers a write for its duration (W-117/W-118),
  // so the freeze-time drain tracker can observe work in flight. When
  // absent, behaviour is exactly as before: no tracking, no overhead.
  drainTracker = null,
  // Metering takeover: when set, cumulative AND delta observations
  // are recorded ONLY on the Worker/D1 (async); no local sample
  // write and no fallback on failure.
  remoteCumulativeRecorder = null,
  remoteDeltaRecorder = null
} = {}) {
  if (
    !controlStore
    || typeof controlStore.findIssuedSubscriptionBindingByEdgeCredentialRef !== "function"
    || typeof controlStore.recordUsageSample !== "function"
  ) {
    throw trafficError("validation_error", "controlStore with usage methods is required");
  }
  if (remoteCumulativeRecorder !== null
      && typeof remoteCumulativeRecorder !== "function") {
    throw trafficError("validation_error", "remoteCumulativeRecorder must be a function");
  }
  const deltaRecorder = remoteDeltaRecorder
    ?? (typeof remoteCumulativeRecorder?.recordDelta === "function"
      ? remoteCumulativeRecorder.recordDelta : null);
  if (deltaRecorder !== null && typeof deltaRecorder !== "function") {
    throw trafficError("validation_error", "remoteDeltaRecorder must be a function");
  }
  if (
    drainTracker !== null
    && (
      !drainTracker
      || typeof drainTracker.registerWrite !== "function"
      || typeof drainTracker.settleWrite !== "function"
      || typeof drainTracker.registerCallback !== "function"
      || typeof drainTracker.settleCallback !== "function"
    )
  ) {
    throw trafficError("validation_error", "drainTracker with register/settle methods is required");
  }
  const serviceInstanceId = ++nextTrafficAccountingServiceId;
  let observationSeq = 0;
  let sampleSeq = 0;

  // Independent in-flight counters (scheduler-quiescence wiring,
  // 2026-11-24): W-116 usage collection (business calls), W-117 delta
  // sample writes, W-118 cumulative sample writes. These count work in
  // THIS service instance whether or not a drain tracker is supplied;
  // the drain tracker (P-2) remains the freeze-time bracketing
  // mechanism. The writes are synchronous today, so a counter reads 1
  // only while a call is executing on the stack (observable
  // re-entrantly from the store) and 0 outside a call; it does not by
  // itself prove no write will start after the read — that needs the
  // freeze fence plus the drain tracker's assertDrained.
  // getInFlightStatus() is read-only and returns a frozen snapshot.
  let inFlightObservations = 0;
  let inFlightDeltaSampleWrites = 0;
  let inFlightCumulativeSampleWrites = 0;

  function getInFlightStatus() {
    return Object.freeze({
      inFlightObservations,
      inFlightDeltaSampleWrites,
      inFlightCumulativeSampleWrites,
      quiesced: inFlightObservations === 0
        && inFlightDeltaSampleWrites === 0
        && inFlightCumulativeSampleWrites === 0,
    });
  }

  function recordUsageObservation(input = {}) {
    inFlightObservations += 1;
    try {
      if (!drainTracker) return recordUsageObservationInner(input);
      const callbackId = `traffic-usage-${serviceInstanceId}-observation-${++observationSeq}`;
      return runTracked(
        () => drainTracker.registerCallback(callbackId),
        () => drainTracker.settleCallback(callbackId),
        () => recordUsageObservationInner(input)
      );
    } finally {
      inFlightObservations -= 1;
    }
  }

  function finishObservation({ normalized, binding, usage, currentCycleUsage }) {
    const decision = quotaDecision({
      binding,
      usage: currentCycleUsage
    });

    return {
      ok: true,
      status: decision.status,
      accountingMode: normalized.accountingMode,
      accountingStatus: usage.status || (usage.inserted ? "calculated" : "already_recorded"),
      sourceRef: normalized.sourceRef,
      channelRef: normalized.channelRef,
      edgeCredentialRef: normalized.edgeCredentialRef,
      requestId: binding.requestId,
      accountId: binding.accountId,
      portalUserRef: binding.portalUserRef,
      entitlementId: binding.entitlementId,
      sampleInserted: usage.inserted,
      sample: usage.sample,
      rollup: usage.rollup,
      quota: {
        trafficLimitBytes: binding.trafficLimitBytes,
        usedBytes: currentCycleUsage.totalBytes
      },
      nextAction: decision.nextAction,
      execution: {
        directRuntimeMutationAllowed: false,
        subscriptionMutationRequired: decision.status === "over_quota_disable_required",
        trafficSupplyMutationRequired: decision.status === "over_quota_disable_required",
        accountMutationRequired: false
      },
      lifecycleAction: decision.lifecycleAction,
      trafficSupply: decision.trafficSupply,
      safety: {
        noRawRuntimePayload: true,
        noSecretMaterialReturned: true
      }
    };
  }

  function recordUsageObservationInner(input = {}) {
    const normalized = {
      accountingMode: accountingMode(input.accountingMode),
      sourceRef: requiredText(input.sourceRef, "sourceRef"),
      channelRef: requiredText(input.channelRef, "channelRef"),
      edgeCredentialRef: requiredText(input.edgeCredentialRef, "edgeCredentialRef"),
      observedAt: isoText(input.observedAt, "observedAt"),
      intervalStartedAt: isoText(input.intervalStartedAt, "intervalStartedAt"),
      intervalEndedAt: isoText(input.intervalEndedAt, "intervalEndedAt"),
      uploadBytes: integer(input.uploadBytes ?? 0, "uploadBytes", { min: 0 }),
      downloadBytes: integer(input.downloadBytes ?? 0, "downloadBytes", { min: 0 })
    };
    const binding = controlStore.findIssuedSubscriptionBindingByEdgeCredentialRef(normalized.edgeCredentialRef);
    const localBindingUsable = Boolean(binding)
      && binding.nodeId === normalized.channelRef;
    const unresolvedReason = binding ? "channel_mismatch" : "binding_missing";
    const unresolvedResult = (blockerCode) => ({
      ok: false,
      status: "unresolved_binding",
      unresolvedReason,
      sourceRef: normalized.sourceRef,
      channelRef: normalized.channelRef,
      edgeCredentialRef: normalized.edgeCredentialRef,
      sampleInserted: false,
      sample: null,
      rollup: null,
      quota: null,
      blockers: [{ code: blockerCode }],
      nextAction: "review_collector_mapping_before_quota_decision",
      execution: {
        directRuntimeMutationAllowed: false,
        subscriptionMutationRequired: false
      },
      safety: {
        noRawRuntimePayload: true,
        noSecretMaterialReturned: true
      }
    });
    const remoteRecorder = normalized.accountingMode === "cumulative"
      ? remoteCumulativeRecorder : deltaRecorder;
    if (!localBindingUsable && !remoteRecorder) {
      return unresolvedResult(unresolvedReason === "channel_mismatch"
        ? "channel_binding_mismatch"
        : "credential_binding_missing");
    }

    // Local binding missing/mismatched but a Worker recorder is
    // configured: forward the observation without caller ids and let
    // the Worker resolve the binding from D1. Credentials minted
    // after the C1 cutover (admin links, giftcards, commerce, portal
    // purchases) exist only in D1, so the local lookup above can
    // never find them; dropping here silently zeroed their metering.
    // A Worker metering_scope_denied comes back as a counted
    // unresolved result (unresolvedReasonCounts / status snapshot),
    // never a silent drop; transport failures still throw so the
    // next collection re-observes the cumulative counter.
    const record = {
      ...normalized,
      ...(localBindingUsable ? {
        accountId: binding.accountId,
        entitlementId: binding.entitlementId,
        requestId: binding.requestId
      } : {}),
      createdAt: isoNow(nowFn)
    };
    if (remoteRecorder) {
      if (normalized.accountingMode === "cumulative") {
        inFlightCumulativeSampleWrites += 1;
      } else {
        inFlightDeltaSampleWrites += 1;
      }
      return Promise.resolve()
        .then(() => remoteRecorder(record))
        .then((usage) => finishObservation({
          normalized,
          binding: {
            requestId: usage.binding?.requestId ?? binding?.requestId ?? null,
            accountId: usage.binding?.accountId ?? binding?.accountId ?? null,
            entitlementId: usage.binding?.entitlementId
              ?? binding?.entitlementId ?? null,
            // Worker-resolved owner first: D1-minted credentials
            // have no local binding (gate would block suspend with
            // order_owner_resolution_required), and on channel
            // mismatch the local binding is stale.
            portalUserRef: usage.binding?.portalUserRef
              ?? binding?.portalUserRef ?? null,
            trafficLimitBytes: Number(
              usage.quota?.trafficLimitBytes
              ?? binding?.trafficLimitBytes ?? 0)
          },
          usage,
          currentCycleUsage: {
            uploadBytes: Number(usage.rollup?.uploadBytes ?? 0),
            downloadBytes: Number(usage.rollup?.downloadBytes ?? 0),
            totalBytes: Number(usage.quota?.usedBytes ?? usage.rollup?.totalBytes ?? 0)
          }
        }))
        .catch((error) => {
          if (error?.code === "metering_scope_denied") {
            return unresolvedResult("metering_scope_denied");
          }
          throw error;
        })
        .finally(() => {
          if (normalized.accountingMode === "cumulative") {
            inFlightCumulativeSampleWrites -= 1;
          } else {
            inFlightDeltaSampleWrites -= 1;
          }
        });
    }
    const recordSample = () => {
      if (normalized.accountingMode === "cumulative") {
        if (typeof controlStore.recordCumulativeUsageSample !== "function") {
          throw trafficError("cumulative_cursor_store_required", "cumulative usage cursor store is required");
        }
        return controlStore.recordCumulativeUsageSample(record);
      }
      const sampleDigest = requiredText(sampleDigestFactory(normalized), "sampleDigest");
      const sampleId = requiredText(usageSampleRefFactory({
        ...normalized,
        binding,
        sampleDigest
      }), "usageSampleRef");
      return controlStore.recordUsageSample({
        id: sampleId,
        ...record,
        sampleDigest
      });
    };
    // W-117 (recordUsageSample) / W-118 (recordCumulativeUsageSample):
    // the sample write is bracketed with registerWrite/settleWrite so
    // the drain tracker sees it in flight. Without a tracker this is a
    // plain direct call, exactly as before. The independent in-flight
    // counter below counts the same write by kind, with or without a
    // tracker, so getInFlightStatus() can read it.
    const isCumulative = normalized.accountingMode === "cumulative";
    if (isCumulative) {
      inFlightCumulativeSampleWrites += 1;
    } else {
      inFlightDeltaSampleWrites += 1;
    }
    let usage;
    try {
      if (!drainTracker) {
        usage = recordSample();
      } else {
        const writeId = `traffic-usage-${serviceInstanceId}-sample-${++sampleSeq}`;
        usage = runTracked(
          () => drainTracker.registerWrite(writeId, "usage-sample"),
          () => drainTracker.settleWrite(writeId),
          recordSample
        );
      }
    } finally {
      if (isCumulative) {
        inFlightCumulativeSampleWrites -= 1;
      } else {
        inFlightDeltaSampleWrites -= 1;
      }
    }
    return finishObservation({
      normalized, binding, usage,
      currentCycleUsage: currentCycleUsageFor({
        controlStore, binding,
        observedAt: normalized.observedAt,
        fallbackRollup: usage.rollup
      })
    });
  }

  return {
    recordUsageObservation,
    getInFlightStatus
  };
}

function currentCycleUsageFor({ controlStore, binding, observedAt, fallbackRollup }) {
  if (typeof controlStore?.listUsageSamples !== "function") {
    return {
      uploadBytes: Number(fallbackRollup?.uploadBytes ?? 0),
      downloadBytes: Number(fallbackRollup?.downloadBytes ?? 0),
      totalBytes: Number(fallbackRollup?.totalBytes ?? 0)
    };
  }
  const samples = controlStore.listUsageSamples({
    accountId: binding.accountId,
    entitlementId: binding.entitlementId,
    requestId: binding.requestId,
    ...usageCycleFiltersForBinding(binding, observedAt)
  });
  const summary = summarizeUsageSamples(samples);
  return {
    uploadBytes: summary.uploadBytes,
    downloadBytes: summary.downloadBytes,
    totalBytes: summary.totalBytes
  };
}
