// Metering takeover collector redirect (2026-12-09): BWH edge
// collectors keep observing cumulative counters locally, but the
// cumulative and delta observations are recorded ONLY by the Worker against D1
// (POST /v1/internal/metering/cumulative). There is no local sample
// write and no fallback: a failed Worker call throws, the caller
// reports the observation unrecorded, and the next collection
// re-observes the same cumulative counter, so no delta is lost or
// double-counted. Default-off: constructed only when both
// PLATFORM_METERING_WORKER_ORIGIN and
// PLATFORM_METERING_WORKER_WRITE_TOKEN are configured on BWH.
// The origin may carry a path prefix (the relay entry, e.g.
// https://agent-control.flinkvpn.com/api/write); when
// PLATFORM_METERING_WORKER_INGRESS_KEY is configured it is sent as
// x-flylink-ingress-key for the relay front door. The Worker write
// token stays the Authorization bearer either way.

function clientError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function createMeteringWorkerRecorder({
  origin,
  writeToken,
  ingressKey = "",
  fetchFn = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  let base;
  try {
    base = new URL(String(origin ?? ""));
  } catch {
    throw clientError("metering_worker_origin_invalid", "metering worker origin is invalid");
  }
  if (base.protocol !== "https:" && base.hostname !== "127.0.0.1"
      && base.hostname !== "localhost") {
    throw clientError("metering_worker_origin_invalid", "metering worker origin must be https");
  }
  if (typeof writeToken !== "string" || writeToken.length < 16) {
    throw clientError("metering_worker_token_required", "metering worker write token is required");
  }
  if (typeof fetchFn !== "function") {
    throw clientError("metering_worker_fetch_required", "fetch is required");
  }
  if (base.search || base.hash) {
    throw clientError("metering_worker_origin_invalid", "metering worker origin is invalid");
  }
  const prefix = base.pathname.replace(/\/+$/, "");
  const endpoint = new URL(`${prefix}/v1/internal/metering/cumulative`, base).toString();
  const deltaEndpoint = new URL(`${prefix}/v1/internal/metering/delta`, base).toString();

  // record: { sourceRef, channelRef, edgeCredentialRef, accountId,
  // entitlementId, requestId, observedAt, uploadBytes (cumulative),
  // downloadBytes (cumulative) } -> Worker metering result mapped to
  // the local usage shape { status, inserted, binding, sample, rollup,
  // quota }. accountId/entitlementId/requestId may be omitted when the
  // collector could not resolve the binding locally (credentials minted
  // in D1 after the C1 cutover have no local row): the Worker resolves
  // the binding from D1 and echoes it back, or rejects
  // metering_scope_denied, which the caller counts as unresolved.
  async function recordCumulativeOnWorker(record) {
    const idempotencyKey = [
      "metering", record.sourceRef, record.channelRef,
      record.edgeCredentialRef, record.observedAt,
      record.uploadBytes, record.downloadBytes,
    ].join(":").slice(0, 128);
    let response;
    try {
      response = await fetchFn(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${writeToken}`,
          "idempotency-key": idempotencyKey,
          ...(ingressKey ? { "x-flylink-ingress-key": ingressKey } : {}),
        },
        body: JSON.stringify({
          sourceRef: record.sourceRef,
          channelRef: record.channelRef,
          edgeCredentialRef: record.edgeCredentialRef,
          accountId: record.accountId,
          entitlementId: record.entitlementId,
          requestId: record.requestId,
          observedAt: record.observedAt,
          cumulativeUploadBytes: record.uploadBytes,
          cumulativeDownloadBytes: record.downloadBytes,
          ...(record.baseline === true ? { baseline: true } : {}),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw clientError("metering_worker_unavailable", "metering worker is unavailable");
    }
    const payload = await response.json().catch(() => null);
    const metering = payload?.metering;
    if (!response.ok || !metering || typeof metering.status !== "string") {
      const code = typeof payload?.error?.code === "string"
        ? payload.error.code : "metering_worker_rejected";
      throw clientError(code, "metering worker rejected the observation");
    }
    return {
      status: metering.status,
      inserted: metering.inserted === true,
      // Worker-resolved binding (present when the collector forwarded
      // an observation it could not resolve locally; echoed either way).
      binding: metering.accountId && metering.entitlementId && metering.requestId
        ? {
          accountId: metering.accountId,
          entitlementId: metering.entitlementId,
          requestId: metering.requestId,
          portalUserRef: metering.portalUserRef ?? null,
        }
        : null,
      sample: metering.sampleId ? { id: metering.sampleId } : null,
      rollup: metering.rollup ? {
        uploadBytes: metering.rollup.uploadBytes,
        downloadBytes: metering.rollup.downloadBytes,
        totalBytes: metering.rollup.totalBytes,
        lastObservedAt: metering.rollup.lastObservedAt,
      } : null,
      quota: {
        trafficLimitBytes: metering.quotaBytes,
        usedBytes: metering.usedBytes,
        remainingBytes: metering.remainingBytes,
        exhausted: metering.exhausted,
        quotaEnforcement: metering.quotaEnforcement,
      },
    };
  };
  // Delta (read-and-clear, e.g. hysteria2): same Worker/D1-only
  // recording, idempotent by sample digest on the Worker. A failed
  // call throws and nothing is written locally.
  recordCumulativeOnWorker.recordDelta = async function recordDeltaOnWorker(record) {
    const idempotencyKey = [
      "metering-delta", record.sourceRef, record.channelRef,
      record.edgeCredentialRef, record.observedAt,
      record.intervalStartedAt, record.intervalEndedAt,
      record.uploadBytes, record.downloadBytes,
    ].join(":").slice(0, 128);
    let response;
    try {
      response = await fetchFn(deltaEndpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${writeToken}`,
          "idempotency-key": idempotencyKey,
          ...(ingressKey ? { "x-flylink-ingress-key": ingressKey } : {}),
        },
        body: JSON.stringify({
          sourceRef: record.sourceRef,
          channelRef: record.channelRef,
          edgeCredentialRef: record.edgeCredentialRef,
          accountId: record.accountId,
          entitlementId: record.entitlementId,
          requestId: record.requestId,
          observedAt: record.observedAt,
          intervalStartedAt: record.intervalStartedAt,
          intervalEndedAt: record.intervalEndedAt,
          uploadBytes: record.uploadBytes,
          downloadBytes: record.downloadBytes,
          ...(record.baseline === true ? { baseline: true } : {}),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw clientError("metering_worker_unavailable", "metering worker is unavailable");
    }
    const payload = await response.json().catch(() => null);
    const metering = payload?.metering;
    if (!response.ok || !metering || typeof metering.status !== "string") {
      const code = typeof payload?.error?.code === "string"
        ? payload.error.code : "metering_worker_rejected";
      throw clientError(code, "metering worker rejected the observation");
    }
    return {
      status: metering.status,
      inserted: metering.inserted === true,
      // Worker-resolved binding (present when the collector forwarded
      // an observation it could not resolve locally; echoed either way).
      binding: metering.accountId && metering.entitlementId && metering.requestId
        ? {
          accountId: metering.accountId,
          entitlementId: metering.entitlementId,
          requestId: metering.requestId,
          portalUserRef: metering.portalUserRef ?? null,
        }
        : null,
      sample: metering.sampleId ? { id: metering.sampleId } : null,
      rollup: metering.rollup ? {
        uploadBytes: metering.rollup.uploadBytes,
        downloadBytes: metering.rollup.downloadBytes,
        totalBytes: metering.rollup.totalBytes,
        lastObservedAt: metering.rollup.lastObservedAt,
      } : null,
      quota: {
        trafficLimitBytes: metering.quotaBytes,
        usedBytes: metering.usedBytes,
        remainingBytes: metering.remainingBytes,
        exhausted: metering.exhausted,
        quotaEnforcement: metering.quotaEnforcement,
      },
    };
  };
  // Node-level counters + heartbeats (node-traffic skeleton):
  // cumulative NIC counters and per-collector heartbeats, reported
  // every run even at zero traffic so collector stalls are visible.
  recordCumulativeOnWorker.recordNodeCounters =
    async function recordNodeCountersOnWorker(payload) {
      const nodeEndpoint = new URL(
        `${prefix}/v1/internal/metering/node-counters`, base).toString();
      const idempotencyKey = [
        "node-counters", payload.nodeRef, payload.observedAt,
      ].join(":").slice(0, 128);
      let response;
      try {
        response = await fetchFn(nodeEndpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${writeToken}`,
            "idempotency-key": idempotencyKey,
            ...(ingressKey ? { "x-flylink-ingress-key": ingressKey } : {}),
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        throw clientError("metering_worker_unavailable",
          "metering worker is unavailable");
      }
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.nodeMetering) {
        const code = typeof body?.error?.code === "string"
          ? body.error.code : "metering_worker_rejected";
        throw clientError(code, "metering worker rejected node counters");
      }
      return body.nodeMetering;
    };
  return recordCumulativeOnWorker;
}

export function meteringWorkerRecorderFromEnv(env, fetchFn) {
  const origin = typeof env?.PLATFORM_METERING_WORKER_ORIGIN === "string"
    ? env.PLATFORM_METERING_WORKER_ORIGIN.trim() : "";
  const writeToken = typeof env?.PLATFORM_METERING_WORKER_WRITE_TOKEN === "string"
    ? env.PLATFORM_METERING_WORKER_WRITE_TOKEN.trim() : "";
  const ingressKey = typeof env?.PLATFORM_METERING_WORKER_INGRESS_KEY === "string"
    ? env.PLATFORM_METERING_WORKER_INGRESS_KEY.trim() : "";
  if (!origin && !writeToken && !ingressKey) return null;
  // Half-open configuration fails closed at startup, never silently
  // falls back to local metering writes.
  return createMeteringWorkerRecorder({ origin, writeToken, ingressKey, fetchFn });
}
