#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runTrafficUsageRecoveryPreflight } from "./lib/traffic-usage-recovery-preflight.mjs";
import { loadTrafficVlessRecoveryScope, writeTrafficVlessRecoveryStatus } from "./lib/traffic-vless-recovery-scope.mjs";
import { createTrafficCollectorRuntimeState } from "./lib/traffic-collector-runtime.mjs";
import { sanitizeTrafficCollectorState } from "../server/services/platform/traffic-collector-state.mjs";
import {
  aggregateUnresolvedReasonCounts,
  normalizeUnresolvedReasonCounts
} from "../server/services/platform/unresolved-binding-provenance.mjs";

function reportCodeList(value) {
  return Array.isArray(value)
    ? value.map((item) => String(item?.code || item || "").trim()).filter(Boolean)
    : [];
}

function safeText(value) {
  return String(value || "").trim();
}

function safeObservability(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const summary = {};
  if (typeof value.statsApiReachable === "boolean") {
    summary.statsApiReachable = value.statsApiReachable;
  }
  if (typeof value.userTrafficCountersObserved === "boolean") {
    summary.userTrafficCountersObserved = value.userTrafficCountersObserved;
  }
  return Object.keys(summary).length > 0 ? summary : null;
}

function envFlag(value) {
  return ["1", "true", "yes", "on"].includes(String(value || "").trim().toLowerCase());
}

function collectorRuntimeEnvironment(env) {
  // This oneshot owns accounting, not storefront/payment workers. Keep the
  // caller's environment and the accounting/edge lifecycle configuration intact.
  return {
    ...env,
    COINS_WALLET_ENABLED: "false",
    COINS_COMMERCE_ENABLED: "false",
    COINS_COMMERCE_ACCOUNT_RESOURCE_AUTHORITY_ENABLED: "false",
    USER_PORTAL_REGISTRATION_WELCOME_COINS_ENABLED: "false",
    PLATFORM_COIN_RECHARGE_ENABLED: "false",
    PLATFORM_PAYPAL_SANDBOX_ENABLED: "false",
    PLATFORM_XSD_PAYMENT_ENABLED: "false",
    PLATFORM_CHAOJIPAY_PAYMENT_ENABLED: "false"
  };
}

function envPresent(env, key) {
  return safeText(env?.[key]).length > 0;
}

function adminStatusProbe(env = {}) {
  return {
    adminAuthRoutesEnabled: envFlag(env.ADMIN_AUTH_ROUTES_ENABLED || env.ADMIN_PROTECTED_ROUTE_AUTH_ENABLED),
    adminAuthPortalAccountIdPresent: envPresent(env, "ADMIN_AUTH_PORTAL_ACCOUNT_ID"),
    adminAuthSessionSecretPresent: envPresent(env, "ADMIN_AUTH_SESSION_SECRET")
  };
}

function startupFailureClass(error, adminStatus) {
  const message = String(error?.message || "");
  if (
    message.includes("ADMIN_AUTH_PORTAL_ACCOUNT_ID")
    || (adminStatus.adminAuthRoutesEnabled && !adminStatus.adminAuthPortalAccountIdPresent)
  ) {
    return "admin_auth_operator_ref_missing";
  }
  return "runtime_state_initialization_failed";
}

export function summarizeCollectorStartupFailure(error, {
  mode = "collect",
  env = {},
  failureStage = "runtime_state"
} = {}) {
  const adminStatus = adminStatusProbe(env);
  const failureClass = startupFailureClass(error, adminStatus);
  return {
    type: "traffic_usage_collect_status",
    ok: false,
    mode,
    status: "startup_failed",
    failureStage,
    failureClass,
    errorCode: error?.code || "collector_exception",
    adminStatus,
    nextAction: failureClass === "admin_auth_operator_ref_missing"
      ? "sync_usage_collector_admin_auth_environment"
      : "review_usage_collector_startup_failure",
    safety: {
      redacted: true,
      noRawEnvValues: true,
      noSecretMaterialReturned: true,
      adminStatusProbe: true
    }
  };
}

export function hasOnlyUnresolvedBindingFailures(report) {
  const reports = Array.isArray(report?.reports) ? report.reports : [];
  if (report?.ok === true || Number(report?.unresolvedCount || 0) <= 0) {
    return false;
  }
  if (reports.length === 0 || reports.some((entry) => entry?.collectorOk !== true)) {
    return false;
  }
  const failedRecords = reports
    .flatMap((entry) => Array.isArray(entry?.recorded) ? entry.recorded : [])
    .filter((record) => record?.ok !== true);
  return failedRecords.length > 0
    && failedRecords.every((record) => safeText(record?.status) === "unresolved_binding");
}

export function summarizeUsageAccountingReport(report, {
  unresolvedPolicy = "fail_unresolved_bindings"
} = {}) {
  const reports = Array.isArray(report?.reports) ? report.reports : [];
  const unresolvedBindingTolerated = unresolvedPolicy === "tolerate_unresolved_bindings"
    && hasOnlyUnresolvedBindingFailures(report);
  const unresolvedCount = Number(report?.unresolvedCount || 0);
  const safeReports = reports.map((entry) => ({
    channelRef: String(entry?.channelRef || "").trim(),
    collectorOk: entry?.collectorOk === true,
    collectorStatus: String(entry?.collectorStatus || "").trim(),
    collectorState: sanitizeTrafficCollectorState(entry?.collectorState),
    idle: entry?.idle === true,
    observationCount: Number(entry?.observationCount || 0),
    recordedCount: Number(entry?.recordedCount || 0),
    unresolvedCount: Number(entry?.unresolvedCount || 0),
    ...(Number(entry?.unresolvedCount || 0) > 0
      ? {
          unresolvedReasonCounts: normalizeUnresolvedReasonCounts(
            entry?.unresolvedReasonCounts,
            Number(entry?.unresolvedCount || 0)
          )
        }
      : {}),
    blockers: reportCodeList(entry?.blockers),
    observability: safeObservability(entry?.observability),
    nextAction: String(entry?.nextAction || "").trim()
  }));
  return {
    type: "traffic_usage_collect_once",
    ok: report?.ok === true || unresolvedBindingTolerated,
    rawReportOk: report?.ok === true,
    collectorCount: Number(report?.collectorCount || 0),
    idleCollectorCount: Number(report?.idleCollectorCount || 0),
    observationCount: Number(report?.observationCount || 0),
    recordedCount: Number(report?.recordedCount || 0),
    insertedCount: Number(report?.insertedCount || 0),
    unresolvedCount,
    ...(unresolvedCount > 0
      ? { unresolvedReasonCounts: aggregateUnresolvedReasonCounts(safeReports, unresolvedCount) }
      : {}),
    quotaDisableRequiredCount: Number(report?.quotaDisableRequiredCount || 0),
    trafficSupplySuspendRequiredCount: Number(report?.trafficSupplySuspendRequiredCount || 0),
    trafficSupplySuspendAttemptedCount: Number(report?.trafficSupplySuspendAttemptedCount || 0),
    trafficSupplySuspendExecutedCount: Number(report?.trafficSupplySuspendExecutedCount || 0),
    trafficSupplySuspendFailedCount: Number(report?.trafficSupplySuspendFailedCount || 0),
    trafficSupplySuspendPendingCount: Number(report?.trafficSupplySuspendPendingCount || 0),
    ...(report?.collectionScope ? {
      collectionScope: { channelRefs: report.collectionScope.channelRefs, protocol: "vless", lifecycleMode: "record-only" },
      lifecycleDeferred: report.lifecycleDeferred === true,
      trafficSupplySuspendDeferredCount: Number(report.trafficSupplySuspendDeferredCount || 0),
      quotaCycleRolloverStatus: String(report.quotaCycleRollover?.status || "")
    } : {}),
    unresolvedPolicy,
    unresolvedBindingTolerated,
    mappingReviewRequired: unresolvedBindingTolerated,
    // Explicit alert surface: any unresolved observation this cycle,
    // regardless of the tolerate policy that keeps the exit code 0.
    unresolvedBindingAlert: unresolvedCount > 0,
    reports: safeReports,
    nextAction: unresolvedBindingTolerated
      ? "continue_usage_monitoring_review_unresolved_mapping"
      : String(report?.nextAction || "").trim(),
    safety: {
      noRawRuntimePayload: report?.safety?.noRawRuntimePayload === true,
      noSecretMaterialReturned: report?.safety?.noSecretMaterialReturned === true,
      redacted: report?.redacted === true
    }
  };
}

export function summarizeCollectorCheck(state) {
  const collectors = Array.isArray(state?.platform?.edgeUsageCollectors)
    ? state.platform.edgeUsageCollectors
    : [];
  return {
    type: "traffic_usage_collect_check",
    ok: Boolean(state?.platform?.edgeUsageAccounting?.collectAndRecord),
    collectorCount: collectors.length,
    channelRefs: collectors.map((collector) => String(collector?.channelRef || "").trim()).filter(Boolean),
    nextAction: collectors.length > 0
      ? "enable_timer_after_operator_approval"
      : "configure_usage_collector_before_timer"
  };
}

export async function runTrafficUsageCollectOnce({
  argv = process.argv.slice(2),
  cwd = process.cwd(),
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
  runtimeStateFactory = createTrafficCollectorRuntimeState,
  nowFn = () => new Date(),
  recoveryScopeLoader = loadTrafficVlessRecoveryScope,
  recoveryStatusWriter = writeTrafficVlessRecoveryStatus
} = {}) {
  if (argv.includes("--recovery-preflight")) {
    const summary = argv.length === 1
      ? runTrafficUsageRecoveryPreflight({ env, nowFn })
      : {
          type: "traffic_usage_recovery_preflight",
          ok: false,
          status: "requires_review",
          productionCollectionAuthorized: false,
          errorCode: "recovery_arguments_invalid"
        };
    stdout.write(`${JSON.stringify(summary)}\n`);
    // This mode produces evidence, never collection admission, even if all
    // reads succeeded. It must end before constructing any business runtime.
    return 2;
  }
  let recoveryScope = null;
  let recoveryScopePath;
  if (argv.some((arg) => arg.startsWith("--recovery-"))) {
    try {
      const index = argv.indexOf("--recovery-scope-file");
      if (argv.length !== 3 || index < 0 || index === 2 || !argv[index + 1]
        || argv.filter((arg) => arg === "--check" || arg === "--collect").length !== 1
        || argv.some((arg, i) => i !== index && i !== index + 1 && arg !== "--check" && arg !== "--collect")) throw new Error("invalid_scope_arguments");
      recoveryScopePath = argv[index + 1];
      recoveryScope = recoveryScopeLoader({ path: recoveryScopePath, env, nowFn });
    } catch {
      stderr.write(`${JSON.stringify({ type: "traffic_vless_recovery_scope", ok: false, errorCode: "recovery_scope_admission_rejected" })}\n`);
      return 2;
    }
  }
  const mode = argv.includes("--collect") ? "collect" : "check";
  let retainedObservationCount = 0;
  let state;
  try {
    state = runtimeStateFactory({
      rootDir: cwd,
      env: collectorRuntimeEnvironment(env),
      ...(recoveryScope ? {
        trafficUsageCollectionScope: recoveryScope.collectionScope,
        trafficUsageCollectionAdmission: (batch) => {
          const fresh = recoveryScopeLoader({ path: recoveryScopePath, env, nowFn, batch });
          if (fresh.packetSha256 !== recoveryScope.packetSha256) throw new Error("recovery_scope_changed");
          // Only project after validating the entire source batch and rechecking
          // the pinned packet. Retained counters never reach the accounting API.
          if (fresh.retentionPolicy === "preserve-ineligible") {
            const retained = new Set(fresh.retainedObservationKeys);
            for (const entry of batch) {
              entry.collected = { ...entry.collected, observations: entry.collected.observations.filter((observation) =>
                !retained.has(`${observation.sourceRef}\0${observation.channelRef}\0${observation.edgeCredentialRef}`)) };
            }
            retainedObservationCount = retained.size;
          }
          return true;
        }
      } : {})
    });
  } catch (error) {
    stderr.write(`${JSON.stringify(summarizeCollectorStartupFailure(error, {
      mode,
      env,
      failureStage: "runtime_state"
    }))}\n`);
    return 1;
  }

  if (mode === "check") {
    stdout.write(`${JSON.stringify({ ...summarizeCollectorCheck(state), ...(recoveryScope ? {
      collectionScope: recoveryScope.collectionScope, lifecycleDeferred: true,
      productionRecoveryComplete: false, nextAction: "review_temporary_vless_recovery_activation"
    } : {}) })}\n`);
    return summarizeCollectorCheck(state).ok ? 0 : 2;
  }

  const accounting = state.platform?.edgeUsageAccounting;
  if (!accounting || typeof accounting.collectAndRecord !== "function") {
    stderr.write(`${JSON.stringify({
      type: "traffic_usage_collect_once",
      ok: false,
      error: "usage_accounting_not_configured"
    })}\n`);
    return 2;
  }

  const report = await accounting.collectAndRecord({});
  const summary = summarizeUsageAccountingReport(report, {
    unresolvedPolicy: recoveryScope ? "fail_unresolved_bindings" : "tolerate_unresolved_bindings"
  });
  if (recoveryScope) {
    if (recoveryScope.retentionPolicy === "preserve-ineligible") {
      summary.retentionPolicy = recoveryScope.retentionPolicy;
      summary.retainedBindingCount = recoveryScope.retainedBindingCount;
      summary.retainedObservationCount = retainedObservationCount;
      if (recoveryScope.initializationPolicy) {
        summary.initializationPolicy = recoveryScope.initializationPolicy;
        summary.retainedHistoryCount = recoveryScope.retainedHistoryCount;
      }
    }
    try {
      recoveryStatusWriter(recoveryScope.statusFile, {
        type: "traffic_vless_recovery_status", observedAt: nowFn().toISOString(),
        baselinePlanDigest: recoveryScope.baselinePlanDigest, summary,
        coverage: recoveryScope.retentionPolicy === "preserve-ineligible" ? "eligible_bindings_only" : "selected_channels_only", productionRecoveryComplete: false
      });
    } catch {
      stderr.write(`${JSON.stringify({ type: "traffic_vless_recovery_status", ok: false, errorCode: "recovery_status_write_failed" })}\n`);
      return 1;
    }
    stdout.write(`${JSON.stringify(summary)}\n`);
    return summary.ok && summary.rawReportOk ? 0 : 1;
  }
  const statusStore = state.platform?.trafficCollectorStatusStore;
  let statusProjection = null;
  if (statusStore && typeof statusStore.write === "function") {
    try {
      const now = nowFn();
      const observedAt = (now instanceof Date ? now : new Date(now)).toISOString();
      statusProjection = statusStore.write({ summary, observedAt });
    } catch {
      stderr.write(`${JSON.stringify({
        type: "traffic_collector_status_snapshot",
        ok: false,
        error: "status_snapshot_write_failed",
        safety: {
          redacted: true,
          pathReturned: false,
          rawErrorReturned: false
        }
      })}\n`);
    }
  }
  const observationStore = state.platform?.japanTuicRepairObservationStore;
  const observationEnabled = observationStore && typeof observationStore.write === "function";
  if (
    summary.ok === true
    && summary.rawReportOk === true
    && observationEnabled
    && !statusProjection
  ) {
    stderr.write(`${JSON.stringify({
      type: "japan_tuic_repair_observation_snapshot",
      ok: false,
      error: "observation_snapshot_write_failed",
      safety: {
        redacted: true,
        pathReturned: false,
        rawErrorReturned: false
      }
    })}\n`);
    return 1;
  }
  if (
    summary.ok === true
    && summary.rawReportOk === true
    && statusProjection
    && observationEnabled
  ) {
    try {
      observationStore.write({ projection: statusProjection });
    } catch {
      stderr.write(`${JSON.stringify({
        type: "japan_tuic_repair_observation_snapshot",
        ok: false,
        error: "observation_snapshot_write_failed",
        safety: {
          redacted: true,
          pathReturned: false,
          rawErrorReturned: false
        }
      })}\n`);
      return 1;
    }
  }
  stdout.write(`${JSON.stringify(summary)}\n`);
  return summary.ok ? 0 : 1;
}

function isDirectInvocation() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  runTrafficUsageCollectOnce()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      const mode = process.argv.slice(2).includes("--collect") ? "collect" : "check";
      process.stderr.write(`${JSON.stringify(summarizeCollectorStartupFailure(error, {
        mode,
        env: process.env,
        failureStage: "unhandled_exception"
      }))}\n`);
      process.exitCode = 1;
    });
}
