import { createHash, randomUUID } from "node:crypto";
import { executeSubscriptionIssuance } from "./subscription-issuance.mjs";
import {
  TRIAL_DURATION_DAYS,
  TRIAL_TRAFFIC_LIMIT_BYTES
} from "./subscription-package-policy.mjs";
import {
  isQuotaRolloverManagedBinding,
  summarizeUsageSamples,
  usageCycleForBinding,
  usageCycleFiltersForBinding
} from "../../../shared/domain/billing/usage-billing-cycle.mjs";
import {
  WALLET_FIRST_COMMERCIAL_MODEL
} from "./coin-commerce-deferred-transition-policy.mjs";
import { assertWritable } from "./single-writer-authority.mjs";

const PLANS = {
  trial: { durationDays: TRIAL_DURATION_DAYS, label: "7-day trial" },
  monthly: { durationDays: 30, label: "monthly" },
  yearly: { durationDays: 365, label: "yearly" }
};
const CLIENT_TARGETS = new Set(["clash", "karing"]);
const SAFE_SUMMARY_EVENT_TYPES = new Set([
  "delivery_generation_reissued",
  "old_link_invalidated",
  "subscription_link_reset",
  "subscription_disabled",
  "subscription_expired",
  "traffic_supply_suspended",
  "traffic_supply_resumed"
]);
const SAFE_REASON_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,79}$/;
const UNSAFE_REASON_CODE_PATTERN = /https?:|token|secret|credential|password|private|customer|@|\//i;
const SAFE_LIFECYCLE_REVISION_REF_PATTERN = /^lifecycle_ref_[a-f0-9]{32}$/;
const LEGACY_COMMERCIAL_MODEL = "legacy";

function platformError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function text(value, field) {
  const normalized = String(value || "").trim();
  if (!normalized) {
    throw platformError("validation_error", `${field} is required`);
  }
  return normalized;
}

function optionalText(value) {
  const normalized = String(value || "").trim();
  return normalized || null;
}

function isoNow(nowFn) {
  const value = nowFn();
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw platformError("validation_error", "now must be a valid date");
  }
  return date.toISOString();
}

function isoText(value, field) {
  const normalized = text(value, field);
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) {
    throw platformError("validation_error", `${field} is invalid`);
  }
  return date.toISOString();
}

function expiresAtFromDuration(baseIso, durationDays) {
  const base = new Date(baseIso);
  if (Number.isNaN(base.getTime())) {
    throw platformError("validation_error", "base date is invalid");
  }
  return new Date(base.getTime() + durationDays * 24 * 60 * 60 * 1000).toISOString();
}

function limitNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : null;
}

function requireNonNegativeInteger(value, field) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw platformError("validation_error", `${field} must be an integer >= 0`);
  }
  return parsed;
}

function safeReasonCode(value, field) {
  const normalized = text(value, field);
  if (!SAFE_REASON_CODE_PATTERN.test(normalized) || UNSAFE_REASON_CODE_PATTERN.test(normalized)) {
    throw platformError("validation_error", `${field} must be a safe reason code`);
  }
  return normalized;
}

function auditIdForTrafficLimit({ requestRef, reviewedByRef, reasonCode, previousTrafficLimitBytes, trafficLimitBytes, now }) {
  const digest = createHash("sha256")
    .update([
      requestRef,
      reviewedByRef,
      reasonCode,
      String(previousTrafficLimitBytes),
      String(trafficLimitBytes),
      now
    ].join("|"))
    .digest("hex")
    .slice(0, 16);
  return `audit_${digest}`;
}

function safeIssuedRef(prefix, value) {
  return `${prefix}ref_${createHash("sha256")
    .update(String(value))
    .digest("hex")
    .slice(0, 16)}`;
}

function commerceProductRef(prefix, ...values) {
  return `${prefix}_${createHash("sha256")
    .update(values.map((value) => String(value)).join("\0"))
    .digest("hex")}`;
}

function commerceProductFulfillmentError(message) {
  const error = new Error(message);
  error.code = "commerce_product_fulfillment_drift";
  return error;
}

function newLifecycleRevisionRef() {
  return `lifecycle_ref_${createHash("sha256")
    .update(randomUUID())
    .digest("hex")
    .slice(0, 32)}`;
}

function lifecycleRevisionRefFor(event) {
  const candidate = String(event?.lifecycleRevisionRef || "").trim();
  return SAFE_LIFECYCLE_REVISION_REF_PATTERN.test(candidate)
    ? candidate
    : newLifecycleRevisionRef();
}

function normalizeChannelRefs(value) {
  const rawRefs = Array.isArray(value)
    ? value
    : String(value || "").split(",");
  const refs = [];
  const seen = new Set();
  for (const rawRef of rawRefs) {
    const ref = String(rawRef || "").trim();
    if (ref && !seen.has(ref)) {
      seen.add(ref);
      refs.push(ref);
    }
  }
  return refs;
}

function periodFor(iso) {
  return String(iso || "").slice(0, 7);
}

function normalizePlan(plan) {
  const normalized = text(plan, "plan");
  if (!Object.hasOwn(PLANS, normalized)) {
    throw platformError("validation_error", "plan is invalid");
  }
  return normalized;
}

function normalizeClientTarget(clientTarget) {
  const normalized = String(clientTarget || "clash").trim();
  if (!CLIENT_TARGETS.has(normalized)) {
    throw platformError("validation_error", "clientTarget is invalid");
  }
  return normalized;
}

function normalizeQuantity(quantity) {
  const normalized = Number(quantity ?? 1);
  if (!Number.isInteger(normalized) || normalized < 1 || normalized > 12) {
    throw platformError("validation_error", "quantity is invalid");
  }
  return normalized;
}

function nextRequestId(now, sequence) {
  return `pareq_${new Date(now).getTime().toString(36)}_${sequence.toString(36)}`;
}

function nonNegativeInteger(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : 0;
}

function usageRatio(usedBytes, totalBytes) {
  if (!totalBytes) return 0;
  return Number((usedBytes / totalBytes).toFixed(3));
}

function edgeCredentialRefsFor(record) {
  const refs = [];
  const seen = new Set();
  const pushRef = (value) => {
    const ref = String(value || "").trim();
    if (ref && !seen.has(ref)) {
      seen.add(ref);
      refs.push(ref);
    }
  };
  if (Array.isArray(record.edgeCredentials)) {
    for (const credential of record.edgeCredentials) {
      pushRef(credential?.edgeCredentialRef);
    }
  }
  pushRef(record.edgeCredentialRef);
  return refs;
}

function issuedChannelRefsFor(record, rollups = []) {
  const refs = [];
  const seen = new Set();
  const pushRef = (value) => {
    const ref = String(value || "").trim();
    if (ref && !seen.has(ref)) {
      seen.add(ref);
      refs.push(ref);
    }
  };
  const credentialCount = Array.isArray(record.edgeCredentials) ? record.edgeCredentials.length : 0;
  const hasRollupChannelRefs = rollups.some((rollup) => String(rollup?.channelRef || "").trim());
  if (credentialCount > 1 || (credentialCount === 1 && !hasRollupChannelRefs)) {
    for (const credential of record.edgeCredentials) {
      pushRef(credential?.edgeChannelRef);
    }
  } else if (credentialCount === 0 && !hasRollupChannelRefs) {
    pushRef(record.edgeChannelRef);
  }
  for (const rollup of rollups) {
    pushRef(rollup?.channelRef);
  }
  return refs;
}

function measuredChannelCountFor(rollups) {
  const channelRefs = new Set();
  for (const rollup of rollups) {
    const channelRef = String(rollup?.channelRef || "").trim();
    if (channelRef) {
      channelRefs.add(channelRef);
    }
  }
  return channelRefs.size > 0 ? channelRefs.size : rollups.length;
}

function usageSummaryFor(record, controlStore, now = null) {
  if (!controlStore || !record?.id) {
    return null;
  }
  const rollups = [];
  const seen = new Set();
  const pushRollup = (rollup) => {
    if (!rollup?.edgeCredentialRef || seen.has(rollup.edgeCredentialRef)) {
      return;
    }
    seen.add(rollup.edgeCredentialRef);
    rollups.push(rollup);
  };

  if (typeof controlStore.listUsageRollupsByRequestId === "function") {
    for (const rollup of controlStore.listUsageRollupsByRequestId(record.id) || []) {
      pushRollup(rollup);
    }
  }
  if (rollups.length === 0 && typeof controlStore.getUsageRollupByEdgeCredentialRef === "function") {
    for (const edgeCredentialRef of edgeCredentialRefsFor(record)) {
      pushRollup(controlStore.getUsageRollupByEdgeCredentialRef(edgeCredentialRef));
    }
  }
  if (rollups.length === 0) {
    return null;
  }

  let trafficLimitBytes = 0;
  let cycleBinding = null;
  if (typeof controlStore.findIssuedSubscriptionBindingByEdgeCredentialRef === "function") {
    const refs = rollups.map((rollup) => rollup.edgeCredentialRef);
    for (const edgeCredentialRef of refs) {
      const binding = controlStore.findIssuedSubscriptionBindingByEdgeCredentialRef(edgeCredentialRef);
      trafficLimitBytes = Math.max(trafficLimitBytes, nonNegativeInteger(binding?.trafficLimitBytes));
      cycleBinding ||= binding || null;
    }
  }

  const currentUsage = currentCycleUsageRowsFor({ record, controlStore, binding: cycleBinding, at: now, rollups });
  const uploadBytes = currentUsage.summary.uploadBytes;
  const downloadBytes = currentUsage.summary.downloadBytes;
  const usedBytes = currentUsage.summary.totalBytes;
  const measuredChannelCount = measuredChannelCountFor(currentUsage.rows);
  const channelCount = Math.max(issuedChannelRefsFor(record, currentUsage.rows).length, measuredChannelCount);
  const updatedAt = currentUsage.summary.updatedAt;

  return {
    uploadBytes,
    downloadBytes,
    usedBytes,
    totalBytes: trafficLimitBytes,
    usageRatio: usageRatio(usedBytes, trafficLimitBytes),
    status: trafficLimitBytes > 0 && usedBytes >= trafficLimitBytes ? "over_limit" : "within_limit",
    collectionStatus: usedBytes > 0 || uploadBytes > 0 || downloadBytes > 0 ? "measured" : "measured_zero",
    channelCount,
    measuredChannelCount,
    ...(updatedAt ? { updatedAt } : {})
  };
}

function trafficLimitBytesFor(record, controlStore, usage = null) {
  if (usage) {
    return nonNegativeInteger(usage.totalBytes);
  }
  if (!record?.entitlementRef || !controlStore || typeof controlStore.getEntitlement !== "function") {
    return null;
  }
  const entitlement = controlStore.getEntitlement(record.entitlementRef);
  if (!entitlement) {
    return null;
  }
  return nonNegativeInteger(entitlement.trafficLimitBytes);
}

function safeEventFor(event) {
  if (!event || typeof event !== "object") {
    return null;
  }
  const type = String(event.type || "").trim();
  const occurredAt = String(event.occurredAt || "").trim();
  const safeEvent = {};
  if (SAFE_SUMMARY_EVENT_TYPES.has(type)) {
    safeEvent.type = type;
  }
  if (occurredAt) {
    const date = new Date(occurredAt);
    if (!Number.isNaN(date.getTime())) {
      safeEvent.occurredAt = date.toISOString();
    }
  }
  return Object.keys(safeEvent).length > 0 ? safeEvent : null;
}

function deliveryStateFor(record) {
  const status = String(record?.status || "").trim();
  if (["delivered", "issued"].includes(status)) {
    return "current";
  }
  if (status === "approved_pending_delivery") {
    return "pending_delivery";
  }
  if (status === "disabled") {
    return "disabled";
  }
  if (status === "expired") {
    return "expired";
  }
  return "not_issued";
}

function safeDeliveryFor(record, event) {
  const artifactPresent = Boolean(String(record?.artifactId || "").trim());
  const runtimeMaterialPresent = Boolean(
    String(record?.edgeCredentialRef || "").trim()
    && String(record?.edgeMaterialDigest || "").trim()
  );
  return {
    model: "account_resource_delivery_generation",
    state: deliveryStateFor(record),
    artifactPresent,
    runtimeMaterialPresent,
    ...(event?.type ? { lastEventType: event.type } : {}),
    ...((event?.type === "old_link_invalidated" || event?.type === "delivery_generation_reissued") && event.occurredAt
      ? { lastReissuedAt: event.occurredAt }
      : {})
  };
}

function safeSummaryFor(record, usage = null, trafficLimitBytes = null) {
  const event = safeEventFor(record.event);
  const summary = {
    id: record.id,
    type: "portal_access_request_summary",
    portalUserRef: record.portalUserRef,
    plan: record.plan,
    planLabel: PLANS[record.plan].label,
    clientTarget: record.clientTarget,
    durationDays: record.durationDays,
    quantity: record.quantity,
    status: record.status,
    nextAction: record.status === "pending_admin_review" ? "admin_review_required" : record.nextAction,
    submittedAt: record.submittedAt,
    updatedAt: record.updatedAt,
    reviewedAt: record.reviewedAt,
    reviewedByRef: record.reviewedByRef,
    safeReasonCode: record.safeReasonCode,
    priorTrialState: record.priorTrialState,
    expiresAt: record.expiresAt,
    validUntil: record.validUntil,
    ...(trafficLimitBytes === null ? {} : { trafficLimitBytes }),
    entitlementRef: record.entitlementRef,
    accessGrantRef: record.accessGrantRef,
    event,
    delivery: safeDeliveryFor(record, event),
    safety: {
      noSubscriptionUrl: true,
      noRawCustomerData: true,
      noRawHandoffMaterial: true,
      noEntitlementCreated: !record.entitlementRef,
      noRuntimeMutation: record.edgeLifecycleMutation !== true,
      noProductionMutation: record.edgeLifecycleMutation !== true
    }
  };
  if (usage) {
    summary.usage = usage;
  }
  return summary;
}

function visibleOnceSummaryFor(record, usage = null, trafficLimitBytes = null) {
  const summary = safeSummaryFor(record, usage, trafficLimitBytes);
  if (record.status === "disabled" || !record.subscriptionUrl) {
    return summary;
  }
  return {
    ...summary,
    subscriptionUrl: record.subscriptionUrl,
    safety: {
      ...summary.safety,
      noSubscriptionUrl: false
    }
  };
}

function edgeOrderSummaryFor(record) {
  return {
    id: record.id,
    portalUserRef: record.portalUserRef,
    plan: record.plan,
    clientTarget: record.clientTarget,
    durationDays: record.durationDays,
    quantity: record.quantity,
    status: record.status,
    submittedAt: record.submittedAt,
    updatedAt: record.updatedAt,
    expiresAt: record.expiresAt,
    validUntil: record.validUntil,
    entitlementRef: record.entitlementRef,
    accessGrantRef: record.accessGrantRef,
    edgeChannelRef: record.edgeChannelRef,
    edgeCredentialRef: record.edgeCredentialRef,
    edgeMaterialDigest: record.edgeMaterialDigest
  };
}

function edgeNotificationOrderFor(record) {
  return {
    ...edgeOrderSummaryFor(record),
    edgeCredentials: Array.isArray(record.edgeCredentials)
      ? record.edgeCredentials.map((credential) => ({
        edgeChannelRef: credential.edgeChannelRef,
        edgeCredentialRef: credential.edgeCredentialRef,
        edgeMaterialDigest: credential.edgeMaterialDigest
      }))
      : []
  };
}

function edgeCredentialOrderSummariesFor(record) {
  const credentials = Array.isArray(record.edgeCredentials) && record.edgeCredentials.length > 0
    ? record.edgeCredentials
    : (
      record.edgeCredentialRef && record.edgeMaterialDigest
        ? [{
          edgeChannelRef: record.edgeChannelRef,
          edgeCredentialRef: record.edgeCredentialRef,
          edgeMaterialDigest: record.edgeMaterialDigest
        }]
        : []
    );
  return credentials.map((credential) => ({
    ...edgeOrderSummaryFor(record),
    edgeChannelRef: credential.edgeChannelRef,
    edgeCredentialRef: credential.edgeCredentialRef,
    edgeMaterialDigest: credential.edgeMaterialDigest
  }));
}

function cloneRecord(record) {
  if (!record) return null;
  return {
    ...record,
    edgeCredentials: Array.isArray(record.edgeCredentials)
      ? record.edgeCredentials.map((credential) => ({ ...credential }))
      : undefined,
    event: record.event ? { ...record.event } : null
  };
}

function currentCycleUsageRowsFor({ record, controlStore, binding, at, rollups }) {
  if (!binding || typeof controlStore?.listUsageSamples !== "function") {
    return {
      rows: rollups,
      summary: {
        uploadBytes: rollups.reduce((sum, rollup) => sum + nonNegativeInteger(rollup.uploadBytes), 0),
        downloadBytes: rollups.reduce((sum, rollup) => sum + nonNegativeInteger(rollup.downloadBytes), 0),
        totalBytes: rollups.reduce((sum, rollup) => sum + nonNegativeInteger(rollup.totalBytes), 0),
        updatedAt: rollups
          .map((rollup) => rollup.updatedAt || rollup.lastObservedAt)
          .filter(Boolean)
          .sort()
          .at(-1) || null
      }
    };
  }
  const samples = controlStore.listUsageSamples({
    requestId: record.id,
    ...usageCycleFiltersForBinding(binding, at || new Date().toISOString())
  });
  const summary = summarizeUsageSamples(samples);
  return {
    rows: samples.map((sample) => ({
      edgeCredentialRef: sample.edgeCredentialRef,
      channelRef: sample.channelRef,
      uploadBytes: sample.uploadBytes,
      downloadBytes: sample.downloadBytes,
      totalBytes: sample.totalBytes,
      lastObservedAt: sample.observedAt,
      updatedAt: sample.createdAt
    })),
    summary
  };
}

function createMemoryPortalAccessRequestStore() {
  const records = [];
  return {
    upsertPortalAccessRequest(record) {
      const cloned = cloneRecord(record);
      const index = records.findIndex((item) => item.id === cloned.id);
      if (index >= 0) {
        records[index] = cloned;
      } else {
        records.push(cloned);
      }
      return cloneRecord(cloned);
    },
    getPortalAccessRequest(id) {
      return cloneRecord(records.find((record) => record.id === id));
    },
    listPortalAccessRequests(filters = {}) {
      const status = String(filters.status || "").trim();
      const portalUserRef = String(filters.portalUserRef || "").trim();
      const plan = String(filters.plan || "").trim();
      return records
        .filter((record) => !status || record.status === status)
        .filter((record) => !portalUserRef || record.portalUserRef === portalUserRef)
        .filter((record) => !plan || record.plan === plan)
        .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt) || a.id.localeCompare(b.id))
        .map(cloneRecord);
    }
  };
}

function portalAccessRequestStoreFrom(options, controlStore) {
  const explicitStore = options.portalAccessRequestStore || options.requestStore;
  if (explicitStore) {
    return explicitStore;
  }
  if (
    controlStore
    && typeof controlStore.upsertPortalAccessRequest === "function"
    && typeof controlStore.getPortalAccessRequest === "function"
    && typeof controlStore.listPortalAccessRequests === "function"
  ) {
    return controlStore;
  }
  return createMemoryPortalAccessRequestStore();
}

export function createPortalAccessRequestService(options = {}) {
  const nowFn = options.nowFn || (() => new Date());
  const requestIdFactory = options.requestIdFactory;
  const runtimeCore = options.runtimeCore;
  const controlStore = options.controlStore;
  const walletFirstRegistrationEnabled = options.walletFirstRegistrationEnabled === true;
  const requestStore = portalAccessRequestStoreFrom(options, controlStore);
  const edgeLifecycleService = options.edgeLifecycleService;
  const edgeCredentialIssuer = options.edgeCredentialIssuer;
  const edgeDesiredStateNotifier = options.edgeDesiredStateNotifier;
  const refreshCooldownMs = limitNumber(options.refreshCooldownMs) || 0;
  const subscriptionLinkResetEnabled = options.subscriptionLinkResetEnabled === true;
  const subscriptionLinkResetCooldownMs = limitNumber(options.subscriptionLinkResetCooldownMs) || 300000;
  const autoIssuance = {
    enabled: options.autoIssuance?.enabled === true,
    nodeId: String(options.autoIssuance?.nodeId || "").trim(),
    channelRefs: normalizeChannelRefs(options.autoIssuance?.channelRefs),
    reviewedByRef: String(options.autoIssuance?.reviewedByRef || "portal_auto_issuer").trim(),
    monthlyLimits: {
      trial: limitNumber(options.autoIssuance?.monthlyLimits?.trial),
      monthly: limitNumber(options.autoIssuance?.monthlyLimits?.monthly)
    }
  };
  const deferEdgeLifecycle = options.deferEdgeLifecycle === true;
  const edgeLifecycleScheduler = typeof options.edgeLifecycleScheduler === "function"
    ? options.edgeLifecycleScheduler
    : (task) => setImmediate(task);
  let sequence = 0;
  let quotaRolloverCursorRef = "";

  function getRecord(id) {
    const request = requestStore.getPortalAccessRequest(text(id, "requestRef"));
    if (!request) {
      throw platformError("not_found", "portal access request not found");
    }
    return request;
  }

  function saveRecord(record) {
    return requestStore.upsertPortalAccessRequest(record);
  }

  function listRecords(filters = {}) {
    return requestStore.listPortalAccessRequests(filters);
  }

  function summarize(record) {
    const usage = usageSummaryFor(record, controlStore, isoNow(nowFn));
    return safeSummaryFor(record, usage, trafficLimitBytesFor(record, controlStore, usage));
  }

  function summarizeVisibleOnce(record) {
    const usage = usageSummaryFor(record, controlStore, isoNow(nowFn));
    return visibleOnceSummaryFor(record, usage, trafficLimitBytesFor(record, controlStore, usage));
  }

  function requireRuntimeMethod(method) {
    if (!runtimeCore || typeof runtimeCore[method] !== "function") {
      throw platformError("validation_error", "portal order lifecycle service is not configured");
    }
    return runtimeCore[method].bind(runtimeCore);
  }

  function reconcileEdgeLifecycle(reason, request) {
    if (!edgeLifecycleService) {
      return null;
    }
    if (typeof edgeLifecycleService.reconcileOrderLifecycle !== "function") {
      throw platformError("validation_error", "edge lifecycle service is not configured");
    }
    return edgeLifecycleService.reconcileOrderLifecycle({
      reason,
      order: edgeOrderSummaryFor(request),
      orders: edgeCredentialOrderSummariesFor(request)
    });
  }

  function runEdgeLifecycle(reason, request) {
    const result = reconcileEdgeLifecycle(reason, request);
    if (result?.ok === false) {
      throw platformError("edge_lifecycle_failed", "edge lifecycle reconciliation failed");
    }
    return result;
  }

  function notifyEdgeLifecycle(reason, request) {
    if (!deferEdgeLifecycle) {
      return runEdgeLifecycle(reason, request);
    }
    if (!edgeLifecycleService) {
      return null;
    }
    edgeLifecycleScheduler(() => {
      try {
        const latest = getRecord(request.id);
        const result = runEdgeLifecycle(reason, latest);
        recordEdgeLifecycleResult(latest, result);
        saveRecord(latest);
      } catch {
        // Lifecycle failures stay out of the user request path. Operator
        // validation and receipt checks remain the source of truth.
      }
    });
    return {
      ok: true,
      deferred: true,
      mutation: false,
      redacted: true,
      nextAction: "edge_lifecycle_deferred"
    };
  }

  function notifyEdgeDesiredState(reason, request) {
    if (!edgeDesiredStateNotifier) {
      return null;
    }
    if (typeof edgeDesiredStateNotifier.notifyOrderLifecycle !== "function") {
      throw platformError("validation_error", "edge desired-state notifier is not configured");
    }
    const result = edgeDesiredStateNotifier.notifyOrderLifecycle({
      reason,
      order: edgeNotificationOrderFor(request)
    });
    if (result?.ok === false) {
      throw platformError("edge_desired_state_notification_failed", "edge desired-state notification failed");
    }
    return result;
  }

  function recordEdgeLifecycleResult(request, result) {
    if (result?.mutation === true) {
      request.edgeLifecycleMutation = true;
    }
  }

  function edgeRuntimeEnforcementState(lifecycleResult, desiredStateResult) {
    const reports = Array.isArray(lifecycleResult?.reports) ? lifecycleResult.reports : [];
    const explicitStatuses = reports
      .map((report) => String(report?.runtimeStatus || "").trim())
      .filter(Boolean);
    const directStatus = String(lifecycleResult?.runtimeReceipt?.status || "").trim();
    if (lifecycleResult?.ok === false || explicitStatuses.includes("failed") || directStatus === "failed") {
      return "failed";
    }
    if (
      lifecycleResult?.mutation === true
      && (
        directStatus === "applied"
        || (
          reports.length > 0
          && explicitStatuses.length === reports.length
          && explicitStatuses.every((status) => status === "applied")
        )
      )
    ) {
      return "applied";
    }
    if (desiredStateResult?.notificationCount > 0) {
      return "pending";
    }
    if (lifecycleResult || desiredStateResult) {
      return "pending";
    }
    return "unavailable";
  }

  function refreshLifecycleDisposition(lifecycleResult) {
    const reports = Array.isArray(lifecycleResult?.reports) ? lifecycleResult.reports : [];
    const directStatus = String(lifecycleResult?.runtimeReceipt?.status || "").trim();
    const directChannelRef = String(lifecycleResult?.channelRef || "").trim();
    const runtimeMayHaveMutated = lifecycleResult?.mutation === true
      || reports.some((report) => report?.mutation === true);
    const classifiedReports = reports.map((report) => {
      const status = String(report?.runtimeStatus || "").trim();
      const channelRef = String(report?.channelRef || "").trim();
      if (report?.ok === false || status === "failed") return "failed";
      if (report?.ok === true && channelRef && status === "applied" && report?.mutation === true) {
        return "applied";
      }
      if (
        report?.ok === true
        && channelRef
        && status === "pending"
        && report?.mutation === false
        && report?.nextAction === "complete_data_plane_handoff"
      ) {
        return "remote_pending";
      }
      return "unavailable";
    });
    const directPendingChannelRefs = (
      directStatus === "pending"
      && lifecycleResult?.mutation === false
      && directChannelRef
      && lifecycleResult?.nextAction === "complete_data_plane_handoff"
    ) ? [directChannelRef] : [];
    const childPendingChannelRefs = reports
      .filter((_, index) => classifiedReports[index] === "remote_pending")
      .map((report) => String(report.channelRef).trim());
    const reportChannelRefs = reports.map((report) => String(report?.channelRef || "").trim());
    const reportMutation = reports.some((report) => report?.mutation === true);
    const reportEvidenceIsExact = (
      reports.length > 0
      && !directStatus
      && reportChannelRefs.every(Boolean)
      && new Set(reportChannelRefs).size === reportChannelRefs.length
      && typeof lifecycleResult?.mutation === "boolean"
      && lifecycleResult.mutation === reportMutation
    );
    const directAppliedChannelRefs = (
      reports.length === 0
      && lifecycleResult?.ok === true
      && lifecycleResult?.mutation === true
      && directStatus === "applied"
      && directChannelRef
    ) ? [directChannelRef] : [];
    const childAppliedChannelRefs = reportEvidenceIsExact
      ? reports
        .filter((_, index) => classifiedReports[index] === "applied")
        .map((report) => String(report.channelRef).trim())
      : [];
    const identifiedPendingChannelRefs = [...new Set([
      ...directPendingChannelRefs,
      ...childPendingChannelRefs
    ])].sort((left, right) => left.localeCompare(right));
    const identifiedAppliedChannelRefs = [...new Set([
      ...directAppliedChannelRefs,
      ...childAppliedChannelRefs
    ])].sort((left, right) => left.localeCompare(right));
    const evidence = (disposition) => ({
      disposition,
      pendingChannelRefs: identifiedPendingChannelRefs,
      appliedChannelRefs: identifiedAppliedChannelRefs,
      runtimeMayHaveMutated,
      compensationRequired: runtimeMayHaveMutated || identifiedPendingChannelRefs.length > 0
    });
    if (
      lifecycleResult?.ok === false
      || directStatus === "failed"
      || classifiedReports.includes("failed")
    ) {
      return evidence("failed");
    }
    if (
      lifecycleResult?.ok !== true
      || (reports.length > 0 && directStatus)
    ) {
      return evidence("unavailable");
    }
    if (
      reports.length === 0
      && lifecycleResult?.mutation === true
      && directStatus === "applied"
    ) {
      return evidence("applied");
    }
    if (
      reports.length === 0
      && directStatus === "pending"
      && lifecycleResult?.mutation === false
      && directChannelRef
      && lifecycleResult?.nextAction === "complete_data_plane_handoff"
    ) {
      return evidence("remote_pending");
    }
    if (reports.length > 0) {
      const reportChannelRefs = reports.map((report) => String(report?.channelRef || "").trim());
      if (
        reportChannelRefs.some((channelRef) => !channelRef)
        || new Set(reportChannelRefs).size !== reportChannelRefs.length
      ) {
        return evidence("unavailable");
      }
      const childMutation = reports.some((report) => report?.mutation === true);
      if (typeof lifecycleResult?.mutation !== "boolean" || lifecycleResult.mutation !== childMutation) {
        return evidence("unavailable");
      }
      if (classifiedReports.every((disposition) => disposition === "applied")) {
        return evidence("applied");
      }
      if (
        classifiedReports.includes("remote_pending")
        && classifiedReports.every((disposition) => ["applied", "remote_pending"].includes(disposition))
      ) {
        return evidence("remote_pending");
      }
    }
    return evidence("unavailable");
  }

  function hasRemotePendingNotificationCoverage(desiredStateResult, pendingChannelRefs) {
    const expectedChannelRefs = [...new Set(pendingChannelRefs)];
    const notifications = Array.isArray(desiredStateResult?.notifications)
      ? desiredStateResult.notifications
      : [];
    const notifiedChannelRefs = notifications
      .map((notification) => String(notification?.channelRef || "").trim());
    const coverageMatches = (
      desiredStateResult?.ok === true
      && expectedChannelRefs.length > 0
      && Number.isInteger(desiredStateResult?.notificationCount)
      && desiredStateResult.notificationCount === notifications.length
      && notifications.length === expectedChannelRefs.length
      && notifiedChannelRefs.every(Boolean)
      && new Set(notifiedChannelRefs).size === notifiedChannelRefs.length
      && notifications.every((notification) => notification?.status === "pending")
      && expectedChannelRefs.every((channelRef) => notifiedChannelRefs.includes(channelRef))
    );
    if (
      !coverageMatches
      || !controlStore
      || typeof controlStore.getLatestEdgeDesiredStateForChannel !== "function"
    ) {
      return false;
    }
    try {
      return notifications.every((notification) => {
        const channelRef = notification?.channelRef;
        const nodeRef = notification?.nodeRef;
        const desiredStateRef = notification?.desiredStateRef;
        const generation = notification?.generation;
        if ([channelRef, nodeRef, desiredStateRef, generation].some((value) => (
          typeof value !== "string" || !value || value.trim() !== value
        ))) {
          return false;
        }
        const authoritative = controlStore.getLatestEdgeDesiredStateForChannel(channelRef, {
          nodeRef,
          channelRefs: [channelRef]
        });
        return (
          authoritative?.nodeRef === nodeRef
          && Array.isArray(authoritative?.channelRefs)
          && authoritative.channelRefs.length === 1
          && authoritative.channelRefs[0] === channelRef
          && authoritative.desiredStateRef === desiredStateRef
          && authoritative.generation === generation
        );
      });
    } catch {
      return false;
    }
  }

  function exactDesiredStateApplyDisposition(
    reason,
    desiredStateResult,
    expectedChannelRefs,
    { requireLifecycleRevisionSafe = false } = {}
  ) {
    const expected = [...new Set(expectedChannelRefs)].sort((left, right) =>
      left.localeCompare(right)
    );
    const notifications = Array.isArray(desiredStateResult?.notifications)
      ? desiredStateResult.notifications
      : [];
    const notificationChannelRefs = notifications
      .map((notification) => String(notification?.channelRef || "").trim())
      .sort((left, right) => left.localeCompare(right));
    if (
      desiredStateResult?.ok !== true
      || expected.length === 0
      || desiredStateResult?.notificationCount !== notifications.length
      || notifications.length !== expected.length
      || notificationChannelRefs.some((channelRef) => !channelRef)
      || new Set(notificationChannelRefs).size !== notificationChannelRefs.length
      || expected.some((channelRef, index) => channelRef !== notificationChannelRefs[index])
      || !controlStore
      || typeof controlStore.getLatestEdgeDesiredStateForChannel !== "function"
      || typeof controlStore.getEdgeDesiredStateNotification !== "function"
      || typeof controlStore.listEdgeApplyReceipts !== "function"
    ) {
      return "unavailable";
    }
    const dispositions = [];
    try {
      for (const notification of notifications) {
        const {
          id,
          nodeRef,
          channelRef,
          desiredStateRef,
          generation
        } = notification;
        if ([id, nodeRef, channelRef, desiredStateRef, generation].some((value) => (
          typeof value !== "string"
          || !value
          || value.trim() !== value
        ))) {
          return "unavailable";
        }
        const authoritative = controlStore.getLatestEdgeDesiredStateForChannel(channelRef, {
          nodeRef,
          channelRefs: [channelRef]
        });
        const persisted = controlStore.getEdgeDesiredStateNotification(id);
        if (
          authoritative?.nodeRef !== nodeRef
          || !Array.isArray(authoritative?.channelRefs)
          || authoritative.channelRefs.length !== 1
          || authoritative.channelRefs[0] !== channelRef
          || authoritative.desiredStateRef !== desiredStateRef
          || authoritative.generation !== generation
          || (
            requireLifecycleRevisionSafe
            && authoritative.lifecycleRevisionSafe !== true
          )
          || persisted?.id !== id
          || persisted.nodeRef !== nodeRef
          || persisted.channelRef !== channelRef
          || persisted.desiredStateRef !== desiredStateRef
          || persisted.generation !== generation
          || persisted.reason !== reason
        ) {
          return "unavailable";
        }
        const matchingReceipts = controlStore.listEdgeApplyReceipts({ channelRef })
          .filter((receipt) => (
            receipt?.channelRef === channelRef
            && receipt?.desiredStateRef === desiredStateRef
          ))
          .sort((left, right) => (
            String(left.createdAt || "").localeCompare(String(right.createdAt || ""))
            || String(left.id || "").localeCompare(String(right.id || ""))
          ));
        const latestReceipt = matchingReceipts.at(-1);
        if (persisted.status === "failed" || latestReceipt?.status === "failed") {
          dispositions.push("failed");
        } else if (
          persisted.status === "applied"
          && latestReceipt?.status === "applied"
          && latestReceipt.configTestOk === true
          && latestReceipt.serviceActive === true
          && latestReceipt.listenerUdp443 === true
        ) {
          dispositions.push("applied");
        } else {
          dispositions.push("pending");
        }
      }
    } catch {
      return "unavailable";
    }
    if (dispositions.includes("failed")) return "failed";
    return dispositions.every((disposition) => disposition === "applied")
      ? "applied"
      : "pending";
  }

  function quotaResumeEdgeEnforcementState(reason, lifecycleResult, desiredStateResult) {
    const lifecycle = refreshLifecycleDisposition(lifecycleResult);
    if (lifecycle.disposition === "applied") {
      const notifications = Array.isArray(desiredStateResult?.notifications)
        ? desiredStateResult.notifications
        : [];
      if (
        desiredStateResult?.notificationCount > 0
        || notifications.length > 0
      ) {
        return exactDesiredStateApplyDisposition(
          reason,
          desiredStateResult,
          notifications.map((notification) =>
            String(notification?.channelRef || "").trim()
          )
        );
      }
      return "applied";
    }
    if (lifecycle.disposition === "failed") {
      return "failed";
    }
    if (lifecycle.disposition !== "remote_pending") {
      return "unavailable";
    }
    return exactDesiredStateApplyDisposition(
      reason,
      desiredStateResult,
      lifecycle.pendingChannelRefs
    );
  }

  function withRuntimeEnforcement(summary, lifecycleResult, desiredStateResult) {
    return {
      ...summary,
      runtimeEnforcement: {
        state: edgeRuntimeEnforcementState(lifecycleResult, desiredStateResult),
        redacted: true
      }
    };
  }

  function assertRefreshCooldown(request, now) {
    if (refreshCooldownMs <= 0) {
      return;
    }
    if (!["delivery_generation_reissued", "old_link_invalidated", "subscription_link_reset"].includes(request.event?.type)) {
      return;
    }
    const lastReissuedAt = new Date(request.event.occurredAt || 0).getTime();
    const requestedAt = new Date(now).getTime();
    if (
      Number.isFinite(lastReissuedAt)
      && Number.isFinite(requestedAt)
      && requestedAt - lastReissuedAt < refreshCooldownMs
    ) {
      throw platformError("subscription_refresh_rate_limited", "subscription refresh is rate limited");
    }
  }

  function normalizeAndAttachEdgeCredentials(request, credentials = []) {
    const normalized = credentials.map((credential) => ({
      edgeChannelRef: text(credential.edgeChannelRef, "edgeChannelRef"),
      edgeCredentialRef: text(credential.edgeCredentialRef, "edgeCredentialRef"),
      edgeMaterialDigest: text(credential.edgeMaterialDigest, "edgeMaterialDigest"),
      edgeCredentialMaterial: credential.edgeCredentialMaterial
    }));
    const [primary] = normalized;
    if (primary) {
      request.edgeChannelRef = primary.edgeChannelRef;
      request.edgeCredentialRef = primary.edgeCredentialRef;
      request.edgeMaterialDigest = primary.edgeMaterialDigest;
      request.edgeCredentials = normalized.map((credential) => ({
        edgeChannelRef: credential.edgeChannelRef,
        edgeCredentialRef: credential.edgeCredentialRef,
        edgeMaterialDigest: credential.edgeMaterialDigest
      }));
    }
    return normalized;
  }

  function attachEdgeCredentials(request, { forceRotateCredential = false } = {}) {
    if (!edgeCredentialIssuer) {
      return [];
    }
    if (
      typeof edgeCredentialIssuer.ensureCredentialsForOrder !== "function" &&
      typeof edgeCredentialIssuer.ensureCredentialForOrder !== "function"
    ) {
      throw platformError("validation_error", "edge credential issuer is not configured");
    }
    const order = edgeOrderSummaryFor(request);
    const credentials = typeof edgeCredentialIssuer.ensureCredentialsForOrder === "function"
      ? edgeCredentialIssuer.ensureCredentialsForOrder({
        ...order,
        channelRefs: autoIssuance.channelRefs,
        forceRotateCredential
      })
      : [edgeCredentialIssuer.ensureCredentialForOrder({
        ...order,
        forceRotateCredential
      })];
    return normalizeAndAttachEdgeCredentials(request, credentials);
  }

  function beginEdgeCredentialRotation(request) {
    if (!edgeCredentialIssuer || typeof edgeCredentialIssuer.beginCredentialRotationForOrder !== "function") {
      throw platformError(
        "subscription_refresh_runtime_credential_unavailable",
        "transactional runtime credential rotation is unavailable"
      );
    }
    const rotation = edgeCredentialIssuer.beginCredentialRotationForOrder({
      ...edgeOrderSummaryFor(request),
      channelRefs: autoIssuance.channelRefs
    });
    if (
      !rotation
      || !Array.isArray(rotation.credentials)
      || typeof rotation.commit !== "function"
      || typeof rotation.rollback !== "function"
      || typeof rotation.restore !== "function"
    ) {
      throw platformError("validation_error", "credential rotation transaction is invalid");
    }
    return {
      ...rotation,
      credentials: normalizeAndAttachEdgeCredentials(request, rotation.credentials)
    };
  }

  function bindTenantCredentialMaterial(request, credential) {
    if (
      !credential?.edgeCredentialMaterial ||
      !request.tenantId ||
      !runtimeCore ||
      typeof runtimeCore.bindTenantCredentialMaterial !== "function"
    ) {
      return null;
    }
    return runtimeCore.bindTenantCredentialMaterial({
      tenantId: request.tenantId,
      nodeId: credential.edgeChannelRef,
      credentialRef: credential.edgeCredentialRef,
      material: credential.edgeCredentialMaterial
    });
  }

  function getOwnedDeliveredRecord(input = {}) {
    const request = getRecord(input.requestRef);
    const portalUserRef = text(input.portalUserRef, "portalUserRef");
    if (request.portalUserRef !== portalUserRef) {
      throw platformError("not_found", "portal access request not found");
    }
    assertLegacyAccessRequestModel(portalUserRef);
    if (!["delivered", "issued"].includes(request.status)) {
      throw platformError("validation_error", "subscription order is not active");
    }
    return request;
  }

  function revokeDeliveredTrafficSupply(input = {}, {
    nextAction,
    eventType,
    edgeReason,
    revokeArtifact = true,
    clearSubscriptionUrl = true,
    allowQuotaSuspended = false
  } = {}) {
    // Fence precheck before any local mutation: post-C1 (D1_ACTIVE)
    // the artifact revoke / tenant disable below would otherwise
    // half-apply locally before saveRecord is fence-rejected.
    // Enforcement in that phase is the Worker material set.
    if (controlStore?.database
        && typeof controlStore.database.prepare === "function") {
      assertWritable(controlStore.database);
    }
    const now = isoNow(nowFn);
    const request = allowQuotaSuspended
      ? getRecord(input.requestRef)
      : getOwnedDeliveredRecord(input);
    if (allowQuotaSuspended) {
      const portalUserRef = text(input.portalUserRef, "portalUserRef");
      const isQuotaSuspended = (
        request.status === "disabled"
        && [
          "traffic_supply_suspended_quota",
          "traffic_supply_resume_pending",
          "traffic_supply_resume_rollback_pending",
          "traffic_supply_expiry_cleanup_pending"
        ].includes(request.nextAction)
        && request.event?.type === "traffic_supply_suspended"
      );
      if (request.portalUserRef !== portalUserRef) {
        throw platformError("not_found", "portal access request not found");
      }
      assertLegacyAccessRequestModel(portalUserRef);
      if (
        !["delivered", "issued"].includes(request.status)
        && !isQuotaSuspended
      ) {
        throw platformError("validation_error", "subscription order is not active");
      }
    }
    // Re-suspending an already quota-suspended supply (the usage
    // gate retries every over-quota cycle) must preserve the original
    // suspension event: quota resume eligibility keys off
    // event.previousStatus and the cycle containing event.occurredAt,
    // so overwriting them with "disabled" / the retry time would
    // permanently block the rollover resume. Enforcement itself
    // (artifact revoke, tenant disable, edge notify) still re-runs.
    const alreadyQuotaSuspended = eventType === "traffic_supply_suspended"
      && request.status === "disabled"
      && request.event?.type === "traffic_supply_suspended";
    const previousStatus = alreadyQuotaSuspended
      ? request.event.previousStatus
      : request.status;
    const lifecycleRevisionRef = eventType === "traffic_supply_suspended"
      ? (alreadyQuotaSuspended && request.event.lifecycleRevisionRef
        ? request.event.lifecycleRevisionRef
        : newLifecycleRevisionRef())
      : null;

    if (revokeArtifact && request.artifactId) {
      requireRuntimeMethod("revokeSubscriptionArtifact")(request.artifactId);
    }
    if (request.tenantId) {
      requireRuntimeMethod("disableTenant")(request.tenantId);
    }

    request.status = "disabled";
    request.nextAction = nextAction;
    if (clearSubscriptionUrl) {
      request.subscriptionUrl = null;
    }
    request.event = {
      type: eventType,
      occurredAt: alreadyQuotaSuspended && request.event.occurredAt
        ? request.event.occurredAt
        : now,
      previousStatus,
      ...(lifecycleRevisionRef ? { lifecycleRevisionRef } : {})
    };
    request.updatedAt = now;
    saveRecord(request);
    const lifecycleResult = notifyEdgeLifecycle(edgeReason, request);
    recordEdgeLifecycleResult(request, lifecycleResult);
    const desiredStateResult = notifyEdgeDesiredState(edgeReason, request);
    return withRuntimeEnforcement(
      summarize(saveRecord(request)),
      lifecycleResult,
      desiredStateResult
    );
  }

  function quotaResumeResult(status, request, {
    ok = true,
    mutation = false,
    runtimeEnforcementState = null,
    blocker = null
  } = {}) {
    return {
      ok,
      type: "portal_quota_traffic_supply_resume",
      status,
      mutation,
      request: summarize(request),
      ...(runtimeEnforcementState ? {
        runtimeEnforcement: {
          state: runtimeEnforcementState,
          redacted: true
        }
      } : {}),
      ...(blocker ? { blockers: [{ code: blocker }] } : {}),
      safety: {
        noSubscriptionUrl: true,
        noRuntimeSecretMaterial: true,
        noRawRuntimePayload: true
      },
      redacted: true
    };
  }

  function quotaResumeEligibility(request, now) {
    if (
      request.status !== "disabled"
      || ![
        "traffic_supply_suspended_quota",
        "traffic_supply_resume_pending"
      ].includes(request.nextAction)
      || request.event?.type !== "traffic_supply_suspended"
      || !["delivered", "issued"].includes(request.event?.previousStatus)
    ) {
      return { eligible: false, reason: "not_quota_suspended" };
    }
    if (
      !controlStore
      || typeof controlStore.getEntitlement !== "function"
      || typeof controlStore.listUsageSamples !== "function"
    ) {
      return { eligible: false, reason: "quota_state_unavailable" };
    }
    const entitlement = controlStore.getEntitlement(request.entitlementRef);
    if (!isQuotaRolloverManagedBinding(entitlement)) {
      return { eligible: false, reason: "plan_not_rollover_managed" };
    }
    const nowMs = Date.parse(now);
    const validFromMs = Date.parse(entitlement?.validFrom || "");
    const validUntilMs = Date.parse(entitlement?.validUntil || "");
    if (
      !entitlement
      || entitlement.status !== "active"
      || !Number.isFinite(validFromMs)
      || !Number.isFinite(validUntilMs)
      || nowMs < validFromMs
      || nowMs >= validUntilMs
    ) {
      return { eligible: false, reason: "entitlement_inactive" };
    }
    if (
      typeof controlStore.getAccount !== "function"
      || typeof controlStore.getIssuanceRequest !== "function"
      || typeof controlStore.listIssuedSubscriptionBindings !== "function"
      || typeof controlStore.getIssuedLink !== "function"
    ) {
      return { eligible: false, reason: "quota_binding_unavailable" };
    }
    try {
      const account = controlStore.getAccount(request.portalUserRef);
      const issuance = controlStore.getIssuanceRequest(request.id);
      const expectedTenantRef = safeIssuedRef("tenant", request.tenantId);
      const expectedArtifactRef = safeIssuedRef("artifact", request.artifactId);
      if (
        !account
        || account.id !== request.portalUserRef
        || account.ownerRef !== request.portalUserRef
        || account.status !== "active"
        || !issuance
        || issuance.id !== request.id
        || issuance.status !== "issued"
        || issuance.accountId !== account.id
        || issuance.entitlementId !== entitlement.id
        || entitlement.accountId !== account.id
        || request.entitlementRef !== entitlement.id
        || request.expiresAt !== entitlement.validUntil
        || request.validUntil !== entitlement.validUntil
      ) {
        return { eligible: false, reason: "quota_binding_not_resumable" };
      }
      const exactBindings = controlStore
        .listIssuedSubscriptionBindings({ tenantRef: expectedTenantRef })
        .filter((binding) => (
          binding?.requestId === request.id
          && binding?.accountId === account.id
          && binding?.entitlementId === entitlement.id
          && binding?.tenantRef === expectedTenantRef
          && binding?.artifactRef === expectedArtifactRef
          && binding?.status === "active"
          && binding?.requestStatus === "issued"
          && binding?.entitlementStatus === "active"
        ));
      if (exactBindings.length !== 1) {
        return { eligible: false, reason: "quota_binding_not_resumable" };
      }
      const binding = exactBindings[0];
      const issuedLink = controlStore.getIssuedLink(binding.id);
      if (
        !issuedLink
        || issuedLink.id !== binding.id
        || issuedLink.status !== "active"
        || issuedLink.requestId !== request.id
        || issuedLink.tenantRef !== expectedTenantRef
        || issuedLink.artifactRef !== expectedArtifactRef
      ) {
        return { eligible: false, reason: "quota_binding_not_resumable" };
      }
    } catch {
      return { eligible: false, reason: "quota_binding_not_resumable" };
    }
    const suspendedCycle = usageCycleForBinding(entitlement, request.event.occurredAt);
    const currentCycle = usageCycleForBinding(entitlement, now);
    if (
      !suspendedCycle
      || !currentCycle
      || currentCycle.startedAt <= suspendedCycle.startedAt
    ) {
      return { eligible: false, reason: "new_quota_cycle_not_started" };
    }
    const trafficLimitBytes = nonNegativeInteger(entitlement.trafficLimitBytes);
    if (trafficLimitBytes <= 0) {
      return { eligible: false, reason: "quota_limit_unavailable" };
    }
    const currentUsage = summarizeUsageSamples(controlStore.listUsageSamples({
      requestId: request.id,
      observedFrom: currentCycle.startedAt,
      observedTo: currentCycle.endedAt
    }));
    if (currentUsage.totalBytes >= trafficLimitBytes) {
      return { eligible: false, reason: "current_cycle_quota_exhausted" };
    }
    if (
      !request.tenantId
      || !request.artifactId
      || !request.subscriptionUrl
      || !runtimeCore
      || typeof runtimeCore.getTenant !== "function"
      || typeof runtimeCore.listSubscriptionArtifacts !== "function"
      || typeof runtimeCore.enableTenant !== "function"
      || typeof runtimeCore.disableTenant !== "function"
    ) {
      return { eligible: false, reason: "stable_subscription_unavailable" };
    }
    let eligibleTenant;
    try {
      const tenant = runtimeCore.getTenant(request.tenantId);
      const artifacts = runtimeCore.listSubscriptionArtifacts(request.tenantId);
      const artifact = artifacts.find((item) => item?.id === request.artifactId);
      const tenantStatusIsResumable = (
        tenant?.status === "disabled"
        || (
          request.nextAction === "traffic_supply_resume_pending"
          && tenant?.status === "active"
        )
      );
      if (
        tenant?.id !== request.tenantId
        || !tenantStatusIsResumable
        || tenant?.expiresAt !== entitlement.validUntil
        || artifact?.tenantId !== request.tenantId
        || artifact?.status !== "active"
      ) {
        return { eligible: false, reason: "stable_subscription_not_resumable" };
      }
      eligibleTenant = tenant;
    } catch {
      return { eligible: false, reason: "stable_subscription_unavailable" };
    }
    return {
      eligible: true,
      entitlement,
      tenantStatus: eligibleTenant.status
    };
  }

  function isQuotaExpiryCleanupPending(request) {
    return (
      request.status === "disabled"
      && request.nextAction === "traffic_supply_expiry_cleanup_pending"
      && request.event?.type === "traffic_supply_suspended"
      && ["delivered", "issued"].includes(request.event?.previousStatus)
    );
  }

  function quotaExpiryCleanupEligibility(request, now) {
    const isSuspendedIntent = (
      [
        "traffic_supply_suspended_quota",
        "traffic_supply_resume_pending",
        "traffic_supply_resume_rollback_pending",
        "traffic_supply_expiry_cleanup_pending"
      ].includes(request.nextAction)
      && request.event?.type === "traffic_supply_suspended"
    );
    if (
      request.status !== "disabled"
      || !isSuspendedIntent
      || !["delivered", "issued"].includes(request.event?.previousStatus)
    ) {
      return { eligible: false, reason: "not_quota_expiry_cleanup" };
    }
    if (
      !controlStore
      || typeof controlStore.getEntitlement !== "function"
      || typeof controlStore.getAccount !== "function"
      || typeof controlStore.getIssuanceRequest !== "function"
      || typeof controlStore.listIssuedSubscriptionBindings !== "function"
      || typeof controlStore.getIssuedLink !== "function"
    ) {
      return { eligible: false, reason: "quota_binding_unavailable" };
    }
    const entitlement = controlStore.getEntitlement(request.entitlementRef);
    const nowMs = Date.parse(now);
    const validUntilMs = Date.parse(entitlement?.validUntil || "");
    if (
      !isQuotaRolloverManagedBinding(entitlement)
      || !Number.isFinite(nowMs)
      || !Number.isFinite(validUntilMs)
      || nowMs < validUntilMs
    ) {
      return { eligible: false, reason: "entitlement_not_at_final_boundary" };
    }
    try {
      const account = controlStore.getAccount(request.portalUserRef);
      const issuance = controlStore.getIssuanceRequest(request.id);
      const expectedTenantRef = safeIssuedRef("tenant", request.tenantId);
      const expectedArtifactRef = safeIssuedRef("artifact", request.artifactId);
      if (
        !account
        || account.id !== request.portalUserRef
        || account.ownerRef !== request.portalUserRef
        || !["active", "suspended", "disabled"].includes(account.status)
        || !issuance
        || issuance.id !== request.id
        || issuance.status !== "issued"
        || issuance.accountId !== account.id
        || issuance.entitlementId !== entitlement.id
        || entitlement.accountId !== account.id
        || !["active", "expired"].includes(entitlement.status)
        || request.entitlementRef !== entitlement.id
        || request.expiresAt !== entitlement.validUntil
        || request.validUntil !== entitlement.validUntil
        || !request.tenantId
        || !request.artifactId
      ) {
        return { eligible: false, reason: "quota_binding_not_cleanup_safe" };
      }
      const exactBindings = controlStore
        .listIssuedSubscriptionBindings({ tenantRef: expectedTenantRef })
        .filter((binding) => (
          binding?.requestId === request.id
          && binding?.accountId === account.id
          && binding?.entitlementId === entitlement.id
          && binding?.tenantRef === expectedTenantRef
          && binding?.artifactRef === expectedArtifactRef
          && binding?.status === "active"
          && binding?.requestStatus === "issued"
          && ["active", "expired"].includes(binding?.entitlementStatus)
        ));
      if (exactBindings.length !== 1) {
        return { eligible: false, reason: "quota_binding_not_cleanup_safe" };
      }
      const binding = exactBindings[0];
      const issuedLink = controlStore.getIssuedLink(binding.id);
      if (
        !issuedLink
        || issuedLink.id !== binding.id
        || issuedLink.status !== "active"
        || issuedLink.requestId !== request.id
        || issuedLink.tenantRef !== expectedTenantRef
        || issuedLink.artifactRef !== expectedArtifactRef
      ) {
        return { eligible: false, reason: "quota_binding_not_cleanup_safe" };
      }
    } catch {
      return { eligible: false, reason: "quota_binding_not_cleanup_safe" };
    }
    if (
      !runtimeCore
      || typeof runtimeCore.getTenant !== "function"
      || typeof runtimeCore.disableTenant !== "function"
      || typeof runtimeCore.listSubscriptionArtifacts !== "function"
      || typeof runtimeCore.revokeSubscriptionArtifact !== "function"
    ) {
      return { eligible: false, reason: "stable_subscription_unavailable" };
    }
    return { eligible: true, entitlement };
  }

  function cleanupExpiredQuotaTrafficSupply(request, now) {
    const intentRevision = request.nextAction === "traffic_supply_expiry_cleanup_pending"
      ? request.updatedAt
      : now;
    const previousStatus = request.event.previousStatus;
    const pendingRequest = cloneRecord(request);
    pendingRequest.status = "disabled";
    pendingRequest.nextAction = "traffic_supply_expiry_cleanup_pending";
    pendingRequest.subscriptionUrl = null;
    pendingRequest.event = {
      type: "traffic_supply_suspended",
      occurredAt: request.event.occurredAt,
      previousStatus,
      lifecycleRevisionRef: lifecycleRevisionRefFor(request.event)
    };
    pendingRequest.updatedAt = intentRevision;
    saveRecord(pendingRequest);

    try {
      const tenant = runtimeCore.getTenant(pendingRequest.tenantId);
      if (
        tenant?.id !== pendingRequest.tenantId
        || !["active", "disabled"].includes(tenant?.status)
        || String(tenant?.expiresAt || "") !== String(pendingRequest.validUntil || "")
      ) {
        throw platformError("edge_lifecycle_failed", "tenant expiry cleanup state is not exact");
      }
      const disabledTenant = tenant.status === "active"
        ? runtimeCore.disableTenant(pendingRequest.tenantId)
        : tenant;
      const disabledTenantReadback = runtimeCore.getTenant(pendingRequest.tenantId);
      if (
        disabledTenant?.id !== pendingRequest.tenantId
        || disabledTenant?.status !== "disabled"
        || String(disabledTenant?.expiresAt || "") !== String(pendingRequest.validUntil || "")
        || disabledTenantReadback?.id !== pendingRequest.tenantId
        || disabledTenantReadback?.status !== "disabled"
        || String(disabledTenantReadback?.expiresAt || "") !== String(pendingRequest.validUntil || "")
      ) {
        throw platformError("edge_lifecycle_failed", "tenant expiry cleanup did not converge");
      }

      const artifacts = runtimeCore.listSubscriptionArtifacts(pendingRequest.tenantId);
      const artifact = artifacts.find((item) => item?.id === pendingRequest.artifactId);
      if (
        artifact?.tenantId !== pendingRequest.tenantId
        || !["active", "revoked"].includes(artifact?.status)
      ) {
        throw platformError("edge_lifecycle_failed", "artifact expiry cleanup state is not exact");
      }
      if (artifact.status === "active") {
        const revokedArtifact = runtimeCore.revokeSubscriptionArtifact(pendingRequest.artifactId);
        if (
          revokedArtifact?.id !== pendingRequest.artifactId
          || revokedArtifact?.status !== "revoked"
        ) {
          throw platformError("edge_lifecycle_failed", "artifact expiry cleanup did not converge");
        }
      }
      const artifactReadback = runtimeCore
        .listSubscriptionArtifacts(pendingRequest.tenantId)
        .find((item) => item?.id === pendingRequest.artifactId);
      if (
        artifactReadback?.tenantId !== pendingRequest.tenantId
        || artifactReadback?.status !== "revoked"
      ) {
        throw platformError("edge_lifecycle_failed", "artifact expiry cleanup readback is not exact");
      }

      const lifecycleResult = reconcileEdgeLifecycle(
        "traffic_supply_expired",
        pendingRequest
      );
      const desiredStateResult = notifyEdgeDesiredState(
        "traffic_supply_expired",
        pendingRequest
      );
      const runtimeEnforcementState = quotaResumeEdgeEnforcementState(
        "traffic_supply_expired",
        lifecycleResult,
        desiredStateResult
      );
      if (runtimeEnforcementState === "pending") {
        return quotaResumeResult(
          "quota_traffic_supply_expiry_cleanup_pending",
          pendingRequest,
          { runtimeEnforcementState }
        );
      }
      if (runtimeEnforcementState !== "applied") {
        return quotaResumeResult(
          "quota_traffic_supply_expiry_cleanup_failed",
          pendingRequest,
          {
            ok: false,
            runtimeEnforcementState: "failed",
            blocker: "edge_runtime_enforcement_failed"
          }
        );
      }

      const completedRequest = cloneRecord(pendingRequest);
      completedRequest.nextAction = "subscription_expired";
      completedRequest.event = {
        type: "subscription_expired",
        occurredAt: now,
        previousStatus,
        lifecycleRevisionRef: pendingRequest.event.lifecycleRevisionRef
      };
      completedRequest.updatedAt = intentRevision;
      recordEdgeLifecycleResult(completedRequest, lifecycleResult);
      saveRecord(completedRequest);
      return quotaResumeResult(
        "quota_traffic_supply_expiry_cleanup_completed",
        completedRequest,
        {
          mutation: true,
          runtimeEnforcementState
        }
      );
    } catch {
      return quotaResumeResult(
        "quota_traffic_supply_expiry_cleanup_failed",
        pendingRequest,
        {
          ok: false,
          runtimeEnforcementState: "failed",
          blocker: "edge_runtime_enforcement_failed"
        }
      );
    }
  }

  function isRolloverManagedQuotaRequest(input = {}) {
    if (!controlStore || typeof controlStore.getEntitlement !== "function") {
      return false;
    }
    try {
      const request = getRecord(input.requestRef);
      return isQuotaRolloverManagedBinding(
        controlStore.getEntitlement(request.entitlementRef)
      );
    } catch {
      return false;
    }
  }

  function hasPriorTrial(portalUserRef) {
    return listRecords({ portalUserRef, plan: "trial" }).length > 0;
  }

  function assertLegacyAccessRequestModel(accountId) {
    if (!controlStore || typeof controlStore.getAccount !== "function") {
      if (!walletFirstRegistrationEnabled) return;
      throw platformError(
        "wallet_first_access_request_unavailable",
        "wallet-first access-request model source is not configured"
      );
    }
    let account;
    try {
      account = controlStore.getAccount(accountId);
    } catch {
      // Before wallet-first registration is enabled, historical Portal records
      // can outlive their platform-account lookup. They retain the legacy path;
      // a resolved explicit model below always takes precedence.
      if (!walletFirstRegistrationEnabled) return;
      throw platformError(
        "wallet_first_access_request_unavailable",
        "wallet-first access-request model source is unavailable"
      );
    }
    if (!account || account.id !== accountId) {
      // This is a narrow compatibility fallback for pre-wallet-first records.
      // New registrations write their commercial marker atomically, and an
      // existing wallet-first marker is never allowed to fall through here.
      if (!walletFirstRegistrationEnabled) return;
      throw platformError(
        "wallet_first_access_request_unavailable",
        "wallet-first access-request account is unavailable"
      );
    }
    const metadata = account.metadata;
    if (metadata === undefined || metadata === null) return;
    if (
      typeof metadata !== "object"
      || Array.isArray(metadata)
      || Object.getPrototypeOf(metadata) !== Object.prototype
    ) {
      throw platformError(
        "wallet_first_access_request_unavailable",
        "wallet-first access-request account metadata is unavailable"
      );
    }
    if (!Object.hasOwn(metadata, "commercialModel")) return;
    if (metadata.commercialModel === LEGACY_COMMERCIAL_MODEL) return;
    if (metadata.commercialModel === WALLET_FIRST_COMMERCIAL_MODEL) {
      throw platformError(
        "wallet_first_deferred_required",
        "wallet-first accounts require the deferred Commerce path"
      );
    }
    throw platformError(
      "wallet_first_access_request_unavailable",
      "wallet-first access-request commercial model is unavailable"
    );
  }

  function assertAutoIssuanceReady() {
    if (!runtimeCore) {
      throw platformError("validation_error", "portal auto issuance runtime is not configured");
    }
    if (!controlStore) {
      throw platformError("validation_error", "portal auto issuance control store is not configured");
    }
    if (!autoIssuance.nodeId) {
      throw platformError("validation_error", "portal auto issuance node is not configured");
    }
  }

  function isCommerceProductFulfillmentReady() {
    return (
      autoIssuance.enabled
      && Boolean(autoIssuance.nodeId)
      && Boolean(runtimeCore)
      && Boolean(controlStore)
      && typeof controlStore.getAccount === "function"
      && typeof controlStore.getEntitlement === "function"
      && typeof controlStore.getIssuanceRequest === "function"
      && typeof controlStore.listIssuedSubscriptionBindings === "function"
      && typeof controlStore.getIssuedLink === "function"
      && typeof controlStore.resolveAccountServiceEntitlement === "function"
    );
  }

  function normalizeCommerceProductInput(input = {}) {
    const commandRef = text(input.commandRef, "commandRef");
    const orderRef = text(input.orderRef, "orderRef");
    const accountId = text(input.accountId, "accountId");
    const offerVersionRef = text(input.offerVersionRef, "offerVersionRef");
    const portalPlan = normalizePlan(input.portalPlan);
    const durationDays = Number(input.durationDays);
    const trafficLimitBytes = Number(input.trafficLimitBytes);
    // Internal handoff from the fulfillment operation; standalone callers
    // retain the service clock. Never normalize a malformed supplied timestamp.
    const issuedAt = input.issuedAt;
    if (
      issuedAt !== undefined
      && (typeof issuedAt !== "string" || Number.isNaN(Date.parse(issuedAt))
        || new Date(issuedAt).toISOString() !== issuedAt)
    ) {
      throw commerceProductFulfillmentError("commerce product issuance time is invalid");
    }
    if (
      !Number.isSafeInteger(durationDays)
      || durationDays <= 0
      || PLANS[portalPlan].durationDays !== durationDays
      || !Number.isSafeInteger(trafficLimitBytes)
      || trafficLimitBytes <= 0
    ) {
      throw commerceProductFulfillmentError("commerce product delivery is invalid");
    }
    return {
      commandRef,
      orderRef,
      accountId,
      offerVersionRef,
      portalPlan,
      durationDays,
      trafficLimitBytes,
      issuedAt,
      requestRef: commerceProductRef("pareq_commerce", commandRef),
      entitlementRef: commerceProductRef("ent_commerce", commandRef),
      accessGrantRef: commerceProductRef("grant_commerce", commandRef),
      approvalRef: commerceProductRef("approval_commerce", commandRef, orderRef)
    };
  }

  function commerceProductReplay(input) {
    const request = requestStore.getPortalAccessRequest(input.requestRef);
    if (!request) return null;
    const entitlement = controlStore.getEntitlement(input.entitlementRef);
    const issuance = controlStore.getIssuanceRequest(input.requestRef);
    const bindings = controlStore
      .listIssuedSubscriptionBindings()
      .filter((binding) => binding.requestId === input.requestRef);
    const [binding] = bindings;
    const issuedLink = binding ? controlStore.getIssuedLink(binding.id) : null;
    const exact = (
      ["delivered", "issued"].includes(request.status)
      && request.portalUserRef === input.accountId
      && request.plan === input.portalPlan
      && request.durationDays === input.durationDays
      && request.entitlementRef === input.entitlementRef
      && request.accessGrantRef === input.accessGrantRef
      && request.expiresAt === entitlement?.validUntil
      && request.validUntil === entitlement?.validUntil
      && Boolean(request.tenantId)
      && Boolean(request.artifactId)
      && entitlement?.id === input.entitlementRef
      && entitlement.accountId === input.accountId
      && entitlement.plan === input.offerVersionRef
      && entitlement.status === "active"
      && entitlement.trafficLimitBytes === input.trafficLimitBytes
      && issuance?.id === input.requestRef
      && issuance.accountId === input.accountId
      && issuance.entitlementId === input.entitlementRef
      && issuance.approvalRef === input.approvalRef
      && issuance.status === "issued"
      && bindings.length === 1
      && binding.accountId === input.accountId
      && binding.entitlementId === input.entitlementRef
      && binding.tenantRef === safeIssuedRef("tenant", request.tenantId)
      && binding.artifactRef === safeIssuedRef("artifact", request.artifactId)
      && issuedLink?.id === binding.id
      && issuedLink.status === "active"
    );
    if (!exact) {
      throw commerceProductFulfillmentError("commerce product fulfillment state drifted");
    }
    return Object.freeze({
      status: "delivered",
      requestRef: request.id,
      redacted: true
    });
  }

  function assertAutoIssuanceLimit({ id, portalUserRef, plan, submittedAt }) {
    const limit = autoIssuance.monthlyLimits[plan];
    if (!limit) return;
    const period = periodFor(submittedAt);
    const used = listRecords({ portalUserRef, plan }).filter((request) =>
      request.id !== id
      && request.portalUserRef === portalUserRef
      && request.plan === plan
      && periodFor(request.submittedAt) === period
    ).length;
    if (used >= limit) {
      throw platformError("validation_error", "portal auto issuance monthly limit exceeded");
    }
  }

  function autoDeliver(record) {
    assertAutoIssuanceReady();
    assertAutoIssuanceLimit(record);
    const expiresAt = expiresAtFromDuration(record.submittedAt, record.durationDays);
    const entitlementRef = `ent_${record.id}`;
    const accessGrantRef = `grant_${record.id}`;
    const approvalRef = `auto_${record.id}`;
    const issued = executeSubscriptionIssuance({
      controlStore,
      runtimeCore,
      approvalRef,
      now: record.submittedAt,
      input: {
        displayName: record.portalUserRef,
        expiresInDays: record.durationDays,
        expiresAt,
        validUntil: expiresAt,
        plan: record.plan,
        nodeId: autoIssuance.nodeId,
        note: `portal-auto-issuance:${record.id}`,
        artifact: { create: true },
        control: {
          accountId: record.portalUserRef,
          ownerRef: record.portalUserRef,
          entitlementId: entitlementRef,
          requestId: record.id,
          requestedByRef: autoIssuance.reviewedByRef,
          purpose: "portal_auto_issuance",
          plan: record.plan,
          ...(record.plan === "trial"
            ? { trafficLimitBytes: TRIAL_TRAFFIC_LIMIT_BYTES }
            : {})
        }
      }
    });
    return this.markDelivered(record.id, {
      reviewedByRef: autoIssuance.reviewedByRef,
      entitlementRef,
      accessGrantRef,
      tenantId: issued.handoffMaterial.tenantId,
      artifactId: issued.handoffMaterial.artifactId,
      subscriptionUrl: issued.handoffMaterial.subscriptionUrl,
      expiresAt
    });
  }

  return {
    isCommerceProductFulfillmentReady,

    fulfillCommerceProduct(input = {}) {
      if (!isCommerceProductFulfillmentReady()) {
        throw commerceProductFulfillmentError("commerce product fulfillment is not configured");
      }
      const product = normalizeCommerceProductInput(input);
      assertLegacyAccessRequestModel(product.accountId);
      const replay = commerceProductReplay(product);
      if (replay) return replay;

      const account = controlStore.getAccount(product.accountId);
      const now = product.issuedAt ?? isoNow(nowFn);
      if (
        !account
        || account.id !== product.accountId
        || account.status !== "active"
        || controlStore.resolveAccountServiceEntitlement({
          accountId: product.accountId,
          now
        }) !== null
        || controlStore.getEntitlement(product.entitlementRef)
        || controlStore.getIssuanceRequest(product.requestRef)
      ) {
        throw commerceProductFulfillmentError("commerce product account resource is not eligible");
      }

      const expiresAt = expiresAtFromDuration(now, product.durationDays);
      const record = {
        id: product.requestRef,
        portalUserRef: product.accountId,
        plan: product.portalPlan,
        clientTarget: "clash",
        durationDays: product.durationDays,
        quantity: 1,
        status: "pending_admin_review",
        nextAction: "admin_review_required",
        noteProvided: false,
        priorTrialState: "not_applicable",
        submittedAt: now,
        updatedAt: now,
        reviewedAt: null,
        reviewedByRef: null,
        safeReasonCode: null,
        expiresAt: null,
        validUntil: null,
        entitlementRef: null,
        accessGrantRef: null,
        tenantId: null,
        artifactId: null,
        subscriptionUrl: null,
        event: null
      };
      saveRecord(record);
      const issued = executeSubscriptionIssuance({
        controlStore,
        runtimeCore,
        approvalRef: product.approvalRef,
        now,
        input: {
          displayName: product.accountId,
          expiresInDays: product.durationDays,
          expiresAt,
          validUntil: expiresAt,
          plan: product.offerVersionRef,
          nodeId: autoIssuance.nodeId,
          note: "commerce-product-issuance",
          artifact: { create: true },
          control: {
            accountId: product.accountId,
            ownerRef: product.accountId,
            entitlementId: product.entitlementRef,
            requestId: product.requestRef,
            requestedByRef: autoIssuance.reviewedByRef,
            purpose: "coin_commerce_product_fulfillment",
            plan: product.offerVersionRef,
            trafficLimitBytes: product.trafficLimitBytes
          }
        }
      });
      this.markDelivered(product.requestRef, {
        reviewedByRef: autoIssuance.reviewedByRef,
        entitlementRef: product.entitlementRef,
        accessGrantRef: product.accessGrantRef,
        tenantId: issued.handoffMaterial.tenantId,
        artifactId: issued.handoffMaterial.artifactId,
        subscriptionUrl: issued.handoffMaterial.subscriptionUrl,
        expiresAt
      });
      return commerceProductReplay(product);
    },

    submitRequest(input = {}) {
      const now = isoNow(nowFn);
      const plan = normalizePlan(input.plan);
      const portalUserRef = text(input.portalUserRef, "portalUserRef");
      assertLegacyAccessRequestModel(portalUserRef);
      if (plan === "trial" && hasPriorTrial(portalUserRef)) {
        throw platformError("validation_error", "trial request already exists for this account");
      }
      sequence += 1;
      const record = {
        id: text(input.requestRef || requestIdFactory?.() || nextRequestId(now, sequence), "requestRef"),
        portalUserRef,
        plan,
        clientTarget: normalizeClientTarget(input.clientTarget),
        durationDays: PLANS[plan].durationDays,
        quantity: normalizeQuantity(input.quantity),
        status: "pending_admin_review",
        nextAction: "admin_review_required",
        noteProvided: Boolean(String(input.note || "").trim()),
        priorTrialState: plan === "trial" ? "none" : "not_applicable",
        submittedAt: now,
        updatedAt: now,
        reviewedAt: null,
        reviewedByRef: null,
        safeReasonCode: null,
        expiresAt: null,
        validUntil: null,
        entitlementRef: null,
        accessGrantRef: null,
        tenantId: null,
        artifactId: null,
        subscriptionUrl: null,
        event: null
      };
      saveRecord(record);
      if (autoIssuance.enabled) {
        return autoDeliver.call(this, record);
      }
      return summarize(record);
    },

    listRequests(filters = {}) {
      const status = String(filters.status || "").trim();
      const portalUserRef = String(filters.portalUserRef || "").trim();
      if (portalUserRef) {
        assertLegacyAccessRequestModel(portalUserRef);
      }
      return listRecords({ ...filters, status, portalUserRef })
        .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt) || a.id.localeCompare(b.id))
        .map(summarize);
    },

    listQuotaSuspendedTrafficSupplies({ limit: requestedLimit = 100 } = {}) {
      const numericLimit = Number(requestedLimit);
      const limit = Number.isInteger(numericLimit)
        ? Math.min(Math.max(numericLimit, 1), 100)
        : 100;
      const now = isoNow(nowFn);
      const cheapCandidates = listRecords({ status: "disabled" })
        .filter((request) => (
          request.status === "disabled"
          && [
            "traffic_supply_suspended_quota",
            "traffic_supply_resume_pending",
            "traffic_supply_resume_rollback_pending",
            "traffic_supply_expiry_cleanup_pending"
          ].includes(request.nextAction)
          && request.event?.type === "traffic_supply_suspended"
          && ["delivered", "issued"].includes(request.event?.previousStatus)
        ))
        .sort((left, right) => (
          String(left.submittedAt || "").localeCompare(String(right.submittedAt || ""))
          || String(left.id || "").localeCompare(String(right.id || ""))
        ));
      if (cheapCandidates.length === 0) {
        quotaRolloverCursorRef = "";
        return [];
      }
      const cursorIndex = cheapCandidates.findIndex(
        (request) => request.id === quotaRolloverCursorRef
      );
      const startIndex = cursorIndex >= 0
        ? (cursorIndex + 1) % cheapCandidates.length
        : 0;
      const pageSize = Math.min(limit, cheapCandidates.length);
      const page = Array.from({ length: pageSize }, (_, index) => (
        cheapCandidates[(startIndex + index) % cheapCandidates.length]
      ));
      quotaRolloverCursorRef = page.at(-1)?.id || "";
      return page
        .filter((request) => (
          isQuotaExpiryCleanupPending(request)
          || quotaExpiryCleanupEligibility(request, now).eligible
          || quotaResumeEligibility(request, now).eligible
        ))
        .map((request) => ({
          requestRef: request.id,
          portalUserRef: request.portalUserRef
        }));
    },

    listEdgeCredentialOrders(filters = {}) {
      const status = String(filters.status || "").trim();
      return listRecords({ ...filters, status })
        .flatMap(edgeCredentialOrderSummariesFor)
        .sort((a, b) =>
          a.submittedAt.localeCompare(b.submittedAt) ||
          a.id.localeCompare(b.id)
        );
    },

    getRequest(id) {
      return summarize(getRecord(id));
    },

    rejectRequest(id, input = {}) {
      const now = isoNow(nowFn);
      const request = getRecord(id);
      request.status = "rejected";
      request.nextAction = "request_closed";
      request.reviewedAt = now;
      request.reviewedByRef = text(input.reviewedByRef, "reviewedByRef");
      request.safeReasonCode = text(input.reasonCode, "reasonCode");
      request.updatedAt = now;
      return summarize(saveRecord(request));
    },

    previewApproval(id, input = {}) {
      const request = getRecord(id);
      const reviewedByRef = text(input.reviewedByRef, "reviewedByRef");
      const approvalRef = text(input.approvalRef, "approvalRef");
      const nodeId = text(input.nodeId, "nodeId");
      const reviewedAt = isoNow(nowFn);
      const expiresAt = expiresAtFromDuration(reviewedAt, request.durationDays);
      return {
        ok: true,
        mode: "portal-access-request-approval-preview",
        status: "approved_pending_delivery",
        request: summarize({
          ...request,
          status: "approved_pending_delivery",
          nextAction: "admin_delivery_required",
          reviewedAt,
          reviewedByRef,
          expiresAt,
          validUntil: expiresAt
        }),
        issuanceInput: {
          displayName: request.portalUserRef,
          expiresInDays: request.durationDays,
          expiresAt,
          validUntil: expiresAt,
          plan: request.plan,
          nodeId,
          note: `portal-access-request:${request.id}`,
          artifact: { create: true },
          control: {
            accountId: request.portalUserRef,
            ownerRef: request.portalUserRef,
            entitlementId: `ent_${request.id}`,
            requestId: request.id,
            requestedByRef: reviewedByRef,
            purpose: "portal_access_request",
            plan: request.plan,
            ...(request.plan === "trial"
              ? { trafficLimitBytes: TRIAL_TRAFFIC_LIMIT_BYTES }
              : {})
          }
        },
        approvalRef,
        safety: {
          previewOnly: true,
          noSubscriptionUrl: true,
          noRawHandoffMaterial: true,
          noRuntimeMutation: true,
          noProductionMutation: true,
          requiresSeparateIssuanceExecution: true
        }
      };
    },

    markDelivered(id, input = {}) {
      const now = isoNow(nowFn);
      const request = getRecord(id);
      const expiresAt = input.expiresAt || input.validUntil
        ? isoText(input.expiresAt || input.validUntil, "expiresAt")
        : expiresAtFromDuration(now, request.durationDays);
      request.status = "delivered";
      request.nextAction = "user_can_use_access";
      request.reviewedByRef = request.reviewedByRef || text(input.reviewedByRef, "reviewedByRef");
      request.reviewedAt = request.reviewedAt || now;
      request.expiresAt = expiresAt;
      request.validUntil = expiresAt;
      request.entitlementRef = text(input.entitlementRef, "entitlementRef");
      request.accessGrantRef = text(input.accessGrantRef, "accessGrantRef");
      request.tenantId = optionalText(input.tenantId);
      request.artifactId = optionalText(input.artifactId);
      request.subscriptionUrl = optionalText(input.subscriptionUrl);
      request.event = null;
      request.updatedAt = now;
      const credentials = attachEdgeCredentials(request);
      if (credentials.length > 0) {
        for (const credential of credentials) {
          bindTenantCredentialMaterial(request, credential);
        }
        saveRecord(request);
        recordEdgeLifecycleResult(request, notifyEdgeLifecycle("order_delivered", request));
        notifyEdgeDesiredState("order_delivered", request);
      }
      return summarizeVisibleOnce(saveRecord(request));
    },

    updateTrafficLimit(id, input = {}) {
      const now = isoNow(nowFn);
      const request = getRecord(id);
      if (request.status !== "delivered") {
        throw platformError("validation_error", "traffic limit can only be edited after delivery");
      }
      if (!request.entitlementRef) {
        throw platformError("validation_error", "order entitlement is not available");
      }
      if (
        !controlStore
        || typeof controlStore.getEntitlement !== "function"
        || typeof controlStore.updateEntitlementTrafficLimit !== "function"
        || typeof controlStore.recordAuditEvent !== "function"
      ) {
        throw platformError("validation_error", "traffic limit editing is not configured");
      }

      const trafficLimitBytes = requireNonNegativeInteger(input.trafficLimitBytes, "trafficLimitBytes");
      const reviewedByRef = text(input.reviewedByRef || input.actorRef, "reviewedByRef");
      const reasonCode = safeReasonCode(input.reasonCode, "reasonCode");
      const currentEntitlement = controlStore.getEntitlement(request.entitlementRef);
      if (!currentEntitlement) {
        throw platformError("not_found", "order entitlement not found");
      }
      const previousTrafficLimitBytes = requireNonNegativeInteger(
        currentEntitlement.trafficLimitBytes ?? 0,
        "previousTrafficLimitBytes"
      );

      const write = () => {
        const entitlement = controlStore.updateEntitlementTrafficLimit(request.entitlementRef, {
          trafficLimitBytes,
          updatedAt: now
        });
        const audit = controlStore.recordAuditEvent({
          id: auditIdForTrafficLimit({
            requestRef: request.id,
            reviewedByRef,
            reasonCode,
            previousTrafficLimitBytes,
            trafficLimitBytes,
            now
          }),
          entityType: "entitlement",
          entityRef: request.entitlementRef,
          action: "traffic_limit_updated",
          actorRef: reviewedByRef,
          createdAt: now,
          metadata: {
            requestRef: request.id,
            reasonCode,
            previousTrafficLimitBytes,
            trafficLimitBytes
          }
        });
        return { entitlement, audit };
      };
      const { entitlement, audit } = typeof controlStore.runInTransaction === "function"
        ? controlStore.runInTransaction(write)
        : write();
      const requestSummary = summarize(request);
      delete requestSummary.subscriptionUrl;
      requestSummary.safety = {
        ...requestSummary.safety,
        noSubscriptionUrl: true
      };

      return {
        ok: true,
        type: "portal_access_request_traffic_limit_update",
        request: requestSummary,
        quota: {
          entitlementRef: "recorded",
          previousTrafficLimitBytes,
          trafficLimitBytes: entitlement.trafficLimitBytes,
          updatedAt: entitlement.updatedAt
        },
        audit: {
          action: audit.action,
          recordedAt: audit.createdAt
        },
        safety: {
          noSubscriptionUrl: true,
          noRawCustomerData: true,
          noRawHandoffMaterial: true,
          noRuntimeMutation: true,
          noProductionMutation: true
        }
      };
    },

    resetSubscriptionLink(input = {}) {
      // This operation rotates only the download artifact, never tenant tokens,
      // edge material, usage bindings or commercial resources.
      if (input.confirmed !== true || typeof input.idempotencyKey !== "string"
        || input.idempotencyKey !== input.idempotencyKey.trim()
        || !/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/.test(input.idempotencyKey)
        || typeof input.requestRef !== "string"
        || input.requestRef !== input.requestRef.trim()
        || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(input.requestRef)) {
        throw platformError("validation_error", "Invalid subscription link reset request");
      }
      const request = getOwnedDeliveredRecord(input);
      if (!subscriptionLinkResetEnabled || typeof controlStore?.getPortalSubscriptionLinkResetStore !== "function"
        || typeof runtimeCore?.prepareSubscriptionArtifactRotation !== "function"
        || typeof runtimeCore?.commitPreparedSubscriptionArtifactRotation !== "function") {
        throw platformError("subscription_link_reset_unavailable", "Subscription link reset is unavailable");
      }
      let store;
      try { store = controlStore.getPortalSubscriptionLinkResetStore({ nowFn }); }
      catch { throw platformError("subscription_link_reset_unavailable", "Subscription link reset is unavailable"); }
      // N-1 fence (PR-1): BWH writes require phase BWH_ACTIVE. The
      // availability gate above stays first, so a disabled feature still
      // reports subscription_link_reset_unavailable. This check runs
      // before store.get(key) and before any write (store.prepare,
      // store.complete, runtime artifact rotation). The reset store
      // also checks the phase inside each write transaction. The control store
      // exposes its raw SQLite handle as `database` (the same handle the
      // freeze coordinator reuses); without a usable handle the operation
      // fails closed as unavailable instead of guessing at the phase.
      // assertWritable throws writer_authority_not_bwh outside the
      // try/catch below, so the phase refusal is not remapped.
      const writerDatabase = controlStore?.database;
      if (!writerDatabase || typeof writerDatabase.prepare !== "function") {
        throw platformError("subscription_link_reset_unavailable", "Subscription link reset is unavailable");
      }
      assertWritable(writerDatabase);
      const scope = { requestRef: request.id, ownerRef: request.portalUserRef };
      const operationKeyDigest = createHash("sha256").update(JSON.stringify([
        "portal-subscription-link-reset-v1", scope.ownerRef, scope.requestRef, input.idempotencyKey
      ])).digest("hex");
      const key = { ...scope, operationKeyDigest };
      let completionAttempted = false;
      try {
        let operation = store.get(key);
        if (!operation) {
          if (store.getPending(scope)) {
            throw platformError("subscription_link_reset_conflict", "A subscription link reset is pending");
          }
          const completedAt = store.getLatestCompletedAt(scope);
          const remainingMs = Date.parse(completedAt) + subscriptionLinkResetCooldownMs - Date.parse(isoNow(nowFn));
          if (Number.isFinite(remainingMs) && remainingMs > 0) {
            const error = platformError("subscription_link_reset_rate_limited", "Subscription link reset is rate limited");
            error.retryAfterSeconds = Math.ceil(remainingMs / 1000);
            throw error;
          }
          const plan = runtimeCore.prepareSubscriptionArtifactRotation(request.artifactId, { tenantId: request.tenantId });
          // The fixed new URL is durable before the old artifact can be revoked.
          // prepare also rechecks cooldown and ownership under its write lock.
          operation = store.prepare({ ...key, plan, cooldownMs: subscriptionLinkResetCooldownMs });
        }
        completionAttempted = true;
        store.complete({ ...key, commitRuntime: plan => runtimeCore.commitPreparedSubscriptionArtifactRotation(plan) });
        return summarizeVisibleOnce(getRecord(request.id));
      } catch (error) {
        if (["not_found", "validation_error", "subscription_link_reset_conflict", "subscription_link_reset_state_changed",
          "subscription_link_reset_rate_limited", "subscription_link_reset_unavailable",
          "writer_authority_not_bwh"].includes(error.code)) throw error;
        // No raw storage error or new URL is allowed into a public error.
        throw platformError(completionAttempted ? "subscription_link_reset_reconciliation_required" : "subscription_link_reset_unavailable",
          "Subscription link reset could not be confirmed");
      }
    },

    refreshSubscription(input = {}) {
      const now = isoNow(nowFn);
      const request = getOwnedDeliveredRecord(input);
      const previousRequest = cloneRecord(request);
      if (!request.artifactId) {
        throw platformError("validation_error", "subscription artifact is not available");
      }
      assertRefreshCooldown(request, now);

      const previousDigests = new Map(
        edgeCredentialOrderSummariesFor(request)
          .map((credential) => [credential.edgeCredentialRef, credential.edgeMaterialDigest])
      );
      request.clientTarget = normalizeClientTarget(input.clientTarget || request.clientTarget);
      request.event = {
        type: "delivery_generation_reissued",
        occurredAt: now
      };
      request.updatedAt = now;
      const rotation = beginEdgeCredentialRotation(request);
      let committed = false;
      let runtimeCompensationRequired = false;
      let tenantBindingMayHaveChanged = false;
      let orderMayHaveChanged = false;
      let desiredStateMayHaveChanged = false;
      let forwardPendingChannelRefs = [];
      try {
        const { credentials } = rotation;
        if (credentials.length === 0) {
          throw platformError(
            "subscription_refresh_runtime_credential_unavailable",
            "runtime credential rotation is unavailable"
          );
        }
        const rotationApplied = credentials.every((credential) => (
          previousDigests.get(credential.edgeCredentialRef) !== credential.edgeMaterialDigest
        ));
        if (!rotationApplied) {
          throw platformError(
            "subscription_refresh_runtime_credential_unchanged",
            "runtime credential rotation did not change material"
          );
        }

        runtimeCompensationRequired = true;
        const lifecycleResult = reconcileEdgeLifecycle("order_refreshed", request);
        const lifecycleEvidence = refreshLifecycleDisposition(lifecycleResult);
        forwardPendingChannelRefs = lifecycleEvidence.pendingChannelRefs;
        const lifecycleDisposition = lifecycleEvidence.disposition;
        runtimeCompensationRequired = lifecycleEvidence.compensationRequired;
        if (lifecycleDisposition === "failed") {
          throw platformError("edge_lifecycle_failed", "edge lifecycle reconciliation failed");
        }
        if (lifecycleDisposition === "unavailable") {
          throw platformError(
            "subscription_refresh_runtime_enforcement_pending",
            "runtime credential rotation is pending an applied receipt"
          );
        }

        rotation.commit();
        committed = true;
        tenantBindingMayHaveChanged = true;
        for (const credential of credentials) {
          bindTenantCredentialMaterial(request, credential);
        }
        recordEdgeLifecycleResult(request, lifecycleResult);
        orderMayHaveChanged = true;
        saveRecord(request);
        desiredStateMayHaveChanged = true;
        const desiredStateResult = notifyEdgeDesiredState("order_refreshed", request);
        if (
          lifecycleDisposition === "remote_pending"
          && !hasRemotePendingNotificationCoverage(
            desiredStateResult,
            lifecycleEvidence.pendingChannelRefs
          )
        ) {
          throw platformError(
            "subscription_refresh_runtime_enforcement_pending",
            "runtime credential rotation is pending an applied receipt"
          );
        }
        return withRuntimeEnforcement(
          summarizeVisibleOnce(saveRecord(request)),
          lifecycleResult,
          desiredStateResult
        );
      } catch (error) {
        try {
          if (committed) {
            rotation.restore();
          } else {
            rotation.rollback();
          }
          let tenantBindingRestoreError = null;
          if (tenantBindingMayHaveChanged) {
            try {
              for (const credential of rotation.previousCredentials || []) {
                bindTenantCredentialMaterial(previousRequest, credential);
              }
            } catch (bindingError) {
              tenantBindingRestoreError = bindingError;
            }
          }
          if (orderMayHaveChanged) {
            saveRecord(previousRequest);
          }
          let rollbackLifecycleEvidence = null;
          let rollbackLifecycleError = null;
          let rollbackPendingChannelRefs = [];
          if (runtimeCompensationRequired) {
            try {
              const rollbackResult = reconcileEdgeLifecycle("order_refresh_rolled_back", previousRequest);
              rollbackLifecycleEvidence = refreshLifecycleDisposition(rollbackResult);
              rollbackPendingChannelRefs = rollbackLifecycleEvidence.pendingChannelRefs;
            } catch (lifecycleError) {
              rollbackLifecycleError = lifecycleError;
            }
          }
          const rollbackAppliedChannelRefs = new Set(
            rollbackLifecycleEvidence?.appliedChannelRefs || []
          );
          const unresolvedForwardPendingChannelRefs = forwardPendingChannelRefs.filter(
            (channelRef) => !rollbackAppliedChannelRefs.has(channelRef)
          );
          const rollbackNotificationChannelRefs = [...new Set([
            ...unresolvedForwardPendingChannelRefs,
            ...rollbackPendingChannelRefs
          ])].sort((left, right) => left.localeCompare(right));
          const rollbackDesiredStateResult = (
            desiredStateMayHaveChanged
            || rollbackNotificationChannelRefs.length > 0
            || rollbackLifecycleError
          )
            ? notifyEdgeDesiredState("order_refresh_rolled_back", previousRequest)
            : null;
          if (
            rollbackNotificationChannelRefs.length > 0
            && !hasRemotePendingNotificationCoverage(
              rollbackDesiredStateResult,
              rollbackNotificationChannelRefs
            )
          ) {
            throw platformError("subscription_refresh_rollback_failed", "runtime credential rollback notification is incomplete");
          }
          if (rollbackLifecycleError) {
            throw platformError("subscription_refresh_rollback_failed", "runtime credential rollback was not confirmed");
          }
          if (
            rollbackLifecycleEvidence
            && !["applied", "remote_pending"].includes(rollbackLifecycleEvidence.disposition)
          ) {
            throw platformError("subscription_refresh_rollback_failed", "runtime credential rollback was not applied");
          }
          if (tenantBindingRestoreError) {
            throw platformError("subscription_refresh_rollback_failed", "tenant credential binding restore failed");
          }
        } catch (rollbackError) {
          throw platformError("subscription_refresh_rollback_failed", "runtime credential rollback failed");
        }
        throw error;
      }
    },

    revealSubscription(input = {}) {
      return summarizeVisibleOnce(getOwnedDeliveredRecord(input));
    },

    suspendTrafficSupply(input = {}) {
      const rolloverManaged = isRolloverManagedQuotaRequest(input);
      return revokeDeliveredTrafficSupply(input, {
        nextAction: "traffic_supply_suspended_quota",
        eventType: "traffic_supply_suspended",
        edgeReason: "traffic_supply_suspended",
        revokeArtifact: !rolloverManaged,
        clearSubscriptionUrl: !rolloverManaged,
        // Idempotent retry: an already quota-suspended supply
        // re-runs enforcement instead of throwing "not active", so a
        // failed first suspend is retried on later over-quota cycles.
        allowQuotaSuspended: true
      });
    },

    resumeTrafficSupply(input = {}) {
      const now = isoNow(nowFn);
      const request = getRecord(input.requestRef);
      const portalUserRef = text(input.portalUserRef, "portalUserRef");
      if (request.portalUserRef !== portalUserRef) {
        throw platformError("not_found", "portal access request not found");
      }
      assertLegacyAccessRequestModel(portalUserRef);
      if (
        ["delivered", "issued"].includes(request.status)
        && request.event?.type === "traffic_supply_resumed"
      ) {
        return quotaResumeResult("quota_traffic_supply_already_resumed", request);
      }
      if (isQuotaExpiryCleanupPending(request)) {
        return cleanupExpiredQuotaTrafficSupply(request, now);
      }
      const cleanupEligibility = quotaExpiryCleanupEligibility(request, now);
      if (cleanupEligibility.eligible) {
        return cleanupExpiredQuotaTrafficSupply(request, now);
      }
      const eligibility = quotaResumeEligibility(request, now);
      if (!eligibility.eligible) {
        return quotaResumeResult("quota_traffic_supply_resume_not_eligible", request, {
          blocker: eligibility.reason
        });
      }

      const lifecycleRevisionRef = lifecycleRevisionRefFor(request.event);
      const previousRequest = cloneRecord(request);
      previousRequest.event = {
        ...previousRequest.event,
        lifecycleRevisionRef
      };
      const pendingRequest = cloneRecord(request);
      const resumeIntentRevision = request.nextAction === "traffic_supply_resume_pending"
        ? request.updatedAt
        : now;
      pendingRequest.nextAction = "traffic_supply_resume_pending";
      pendingRequest.event = {
        ...pendingRequest.event,
        lifecycleRevisionRef
      };
      pendingRequest.updatedAt = resumeIntentRevision;
      const resumedRequest = cloneRecord(request);
      resumedRequest.status = request.event.previousStatus;
      resumedRequest.nextAction = "user_can_use_access";
      resumedRequest.event = {
        type: "traffic_supply_resumed",
        occurredAt: now,
        lifecycleRevisionRef
      };
      resumedRequest.updatedAt = resumeIntentRevision;
      let tenantEnableAttempted = false;
      let tenantRequiresDisable = eligibility.tenantStatus === "active";
      let tenantExpiresAtBeforeEnable = tenantRequiresDisable
        ? String(eligibility.entitlement?.validUntil || "")
        : "";
      let runtimeMayHaveMutated = false;
      let desiredStateAttempted = false;
      let forwardIntentPersisted = false;
      try {
        saveRecord(pendingRequest);
        forwardIntentPersisted = true;
        const lifecycleResult = reconcileEdgeLifecycle("traffic_supply_resumed", resumedRequest);
        const lifecycleDisposition = refreshLifecycleDisposition(lifecycleResult);
        runtimeMayHaveMutated = lifecycleDisposition.runtimeMayHaveMutated;
        if (
          lifecycleDisposition.disposition === "failed"
          || lifecycleDisposition.disposition === "unavailable"
        ) {
          throw platformError("edge_lifecycle_failed", "edge lifecycle reconciliation failed");
        }
        desiredStateAttempted = Boolean(edgeDesiredStateNotifier);
        const desiredStateResult = notifyEdgeDesiredState(
          "traffic_supply_resumed",
          resumedRequest
        );
        const runtimeEnforcementState = quotaResumeEdgeEnforcementState(
          "traffic_supply_resumed",
          lifecycleResult,
          desiredStateResult
        );
        const finalNow = isoNow(nowFn);
        const finalEligibility = quotaResumeEligibility(pendingRequest, finalNow);
        if (!finalEligibility.eligible) {
          throw platformError("edge_lifecycle_failed", "quota resume binding changed");
        }
        tenantRequiresDisable = finalEligibility.tenantStatus === "active";
        tenantExpiresAtBeforeEnable = tenantRequiresDisable
          ? String(finalEligibility.entitlement?.validUntil || "")
          : tenantExpiresAtBeforeEnable;
        if (runtimeEnforcementState === "pending") {
          if (tenantRequiresDisable) {
            throw platformError("edge_lifecycle_failed", "active tenant lacks applied edge evidence");
          }
          return quotaResumeResult(
            "quota_traffic_supply_resume_pending",
            pendingRequest,
            {
              runtimeEnforcementState
            }
          );
        }
        if (runtimeEnforcementState !== "applied") {
          throw platformError("edge_lifecycle_failed", "edge lifecycle reconciliation failed");
        }
        if (finalEligibility.tenantStatus === "active") {
          const activeNotifications = Array.isArray(desiredStateResult?.notifications)
            ? desiredStateResult.notifications
            : [];
          const activeDesiredState = activeNotifications.length > 0
            ? exactDesiredStateApplyDisposition(
              "traffic_supply_resumed",
              desiredStateResult,
              activeNotifications.map((notification) =>
                String(notification?.channelRef || "").trim()
              ),
              { requireLifecycleRevisionSafe: true }
            )
            : "unavailable";
          if (activeDesiredState !== "applied") {
            throw platformError(
              "edge_lifecycle_failed",
              "active tenant lacks exact desired-state evidence"
            );
          }
        }
        resumedRequest.event.occurredAt = finalNow;
        const tenantBeforeEnable = runtimeCore.getTenant(resumedRequest.tenantId);
        const expectedTenantId = resumedRequest.tenantId;
        const expectedExpiresAt = String(finalEligibility.entitlement?.validUntil || "");
        tenantExpiresAtBeforeEnable = expectedExpiresAt;
        if (
          tenantBeforeEnable?.id !== expectedTenantId
          || !["active", "disabled"].includes(tenantBeforeEnable?.status)
          || (
            tenantBeforeEnable?.status === "active"
            && pendingRequest.nextAction !== "traffic_supply_resume_pending"
          )
          || String(tenantBeforeEnable?.expiresAt || "") !== expectedExpiresAt
          || String(pendingRequest.validUntil || "") !== expectedExpiresAt
          || String(pendingRequest.expiresAt || "") !== expectedExpiresAt
        ) {
          throw platformError("edge_lifecycle_failed", "tenant pre-enable state is not exact");
        }
        tenantRequiresDisable = tenantBeforeEnable.status === "active";
        const enabledTenant = tenantBeforeEnable.status === "active"
          ? tenantBeforeEnable
          : (() => {
            tenantEnableAttempted = true;
            tenantRequiresDisable = true;
            return runtimeCore.enableTenant(expectedTenantId);
          })();
        if (
          enabledTenant?.id !== expectedTenantId
          || enabledTenant?.status !== "active"
          || String(enabledTenant?.expiresAt || "") !== expectedExpiresAt
        ) {
          throw platformError("edge_lifecycle_failed", "tenant enable result is not exact");
        }
        const enabledTenantReadback = runtimeCore.getTenant(expectedTenantId);
        if (
          enabledTenantReadback?.id !== expectedTenantId
          || enabledTenantReadback?.status !== "active"
          || String(enabledTenantReadback?.expiresAt || "") !== expectedExpiresAt
        ) {
          throw platformError("edge_lifecycle_failed", "tenant enable readback is not exact");
        }
        recordEdgeLifecycleResult(resumedRequest, lifecycleResult);
        saveRecord(resumedRequest);
        return quotaResumeResult(
          "quota_traffic_supply_resumed",
          resumedRequest,
          {
            mutation: true,
            runtimeEnforcementState
          }
        );
      } catch {
        let rollbackFailed = false;
        let failureRequest = cloneRecord(previousRequest);
        const rollbackIntent = cloneRecord(previousRequest);
        rollbackIntent.status = "disabled";
        rollbackIntent.nextAction = "traffic_supply_resume_rollback_pending";
        rollbackIntent.updatedAt = now;
        let rollbackIntentPersisted = false;
        try {
          saveRecord(rollbackIntent);
          rollbackIntentPersisted = true;
          failureRequest = rollbackIntent;
        } catch {
          rollbackFailed = true;
        }
        if (tenantEnableAttempted || tenantRequiresDisable) {
          try {
            const disabledTenant = runtimeCore.disableTenant(resumedRequest.tenantId);
            const disabledTenantReadback = runtimeCore.getTenant(resumedRequest.tenantId);
            if (
              disabledTenant?.id !== resumedRequest.tenantId
              || disabledTenant?.status !== "disabled"
              || String(disabledTenant?.expiresAt || "") !== tenantExpiresAtBeforeEnable
              || disabledTenantReadback?.id !== resumedRequest.tenantId
              || disabledTenantReadback?.status !== "disabled"
              || String(disabledTenantReadback?.expiresAt || "") !== tenantExpiresAtBeforeEnable
            ) {
              rollbackFailed = true;
            }
          } catch {
            rollbackFailed = true;
          }
        }
        if (
          rollbackIntentPersisted
          && (
            forwardIntentPersisted
            || runtimeMayHaveMutated
            || desiredStateAttempted
          )
        ) {
          try {
            const rollbackLifecycle = reconcileEdgeLifecycle(
              "traffic_supply_resume_rolled_back",
              rollbackIntent
            );
            let rollbackDesiredState = null;
            if (edgeDesiredStateNotifier) {
              rollbackDesiredState = notifyEdgeDesiredState(
                "traffic_supply_resume_rolled_back",
                rollbackIntent
              );
            }
            const rollbackState = quotaResumeEdgeEnforcementState(
              "traffic_supply_resume_rolled_back",
              rollbackLifecycle,
              rollbackDesiredState
            );
            if (rollbackState !== "applied") {
              rollbackFailed = true;
            } else {
              const completedRollback = cloneRecord(rollbackIntent);
              completedRollback.nextAction = "traffic_supply_suspended_quota";
              completedRollback.updatedAt = now;
              failureRequest = saveRecord(completedRollback);
            }
          } catch {
            rollbackFailed = true;
          }
        } else if (!rollbackIntentPersisted) {
          rollbackFailed = true;
        }
        return quotaResumeResult("quota_traffic_supply_resume_failed", failureRequest, {
          ok: false,
          runtimeEnforcementState: "failed",
          blocker: rollbackFailed ? "quota_resume_rollback_failed" : "edge_runtime_enforcement_failed"
        });
      }
    },

    disableSubscription(input = {}) {
      return revokeDeliveredTrafficSupply(input, {
        nextAction: "subscription_disabled",
        eventType: "subscription_disabled",
        edgeReason: "order_disabled",
        allowQuotaSuspended: true
      });
    }
  };
}
