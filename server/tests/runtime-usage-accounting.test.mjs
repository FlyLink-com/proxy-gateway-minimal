import assert from "node:assert/strict";
import test from "node:test";

import {
  createOrderUsageQuotaLifecycleGate
} from "../services/platform/order-usage-quota-lifecycle-gate.mjs";
import { createRuntimeUsageAccountingService } from "../services/platform/runtime-usage-accounting.mjs";

function observation(overrides = {}) {
  return {
    sourceRef: "runtime_source_1",
    channelRef: "channel-good",
    edgeCredentialRef: "edgecred_good",
    observedAt: "2026-06-15T00:00:00.000Z",
    intervalStartedAt: "2026-06-14T23:55:00.000Z",
    intervalEndedAt: "2026-06-15T00:00:00.000Z",
    uploadBytes: 1,
    downloadBytes: 2,
    ...overrides
  };
}

test("runtime usage accounting isolates collector failures and keeps later collectors writable", async () => {
  const recordedInputs = [];
  const service = createRuntimeUsageAccountingService({
    collectors: [
      {
        channelRef: "channel-bad",
        collect: async () => {
          throw new Error("secret runtime payload must not leak");
        }
      },
      {
        channelRef: "channel-good",
        collect: async () => ({
          ok: true,
          status: "collected",
          accountingMode: "cumulative",
          observations: [observation()],
          nextAction: "record_usage_observations_with_control_plane_accounting"
        })
      }
    ],
    accounting: {
      recordUsageObservation(input) {
        recordedInputs.push(input);
        return {
          ok: true,
          status: "within_quota",
          channelRef: input.channelRef,
          edgeCredentialRef: input.edgeCredentialRef,
          sampleInserted: true,
          nextAction: "continue_metering"
        };
      }
    }
  });

  const report = await service.collectAndRecord({ since: "2026-06-14T23:00:00.000Z" });

  assert.equal(report.ok, false);
  assert.equal(report.collectorCount, 2);
  assert.equal(report.observationCount, 1);
  assert.equal(report.recordedCount, 1);
  assert.equal(report.insertedCount, 1);
  assert.equal(report.unresolvedCount, 0);
  assert.equal(Object.hasOwn(report, "unresolvedReasonCounts"), false);
  assert.equal(recordedInputs.length, 1);
  assert.equal(recordedInputs[0].accountingMode, "cumulative");
  assert.equal(report.reports[0].collectorOk, false);
  assert.equal(report.reports[0].collectorStatus, "collector_error");
  assert.deepEqual(report.reports[0].blockers, ["collector_exception"]);
  assert.deepEqual(report.reports[0].collectorState, {
    type: "traffic_collector_state",
    health: "failed",
    condition: "runtime_down",
    sourceRef: "",
    channelRef: "channel-bad",
    lastCollectorSuccessAt: null,
    observationCount: 0,
    unresolvedCount: 0,
    errorType: "runtime_down",
    safety: {
      redacted: true
    }
  });
  assert.equal(report.reports[1].collectorOk, true);
  assert.equal(Object.hasOwn(report.reports[1], "unresolvedReasonCounts"), false);
  assert.deepEqual(report.reports[1].collectorState, {
    type: "traffic_collector_state",
    health: "healthy",
    condition: "ok",
    sourceRef: "runtime_source_1",
    channelRef: "channel-good",
    lastCollectorSuccessAt: "2026-06-15T00:00:00.000Z",
    observationCount: 1,
    unresolvedCount: 0,
    errorType: null,
    safety: {
      redacted: true
    }
  });
  assert.equal(report.execution.writerMode, "sequential");
  assert.equal(report.execution.retryMode, "operator_replay_idempotent_samples");
  assert.equal(report.execution.safeToRetry, true);
  assert.doesNotMatch(JSON.stringify(report), /secret runtime payload/i);
});

test("runtime usage accounting isolates per-observation accounting failures without leaking details", async () => {
  const service = createRuntimeUsageAccountingService({
    collectors: [
      {
        channelRef: "channel-good",
        collect: async () => ({
          ok: true,
          status: "collected",
          observations: [
            observation({ edgeCredentialRef: "edgecred_bad" }),
            observation({ edgeCredentialRef: "edgecred_good_2" })
          ],
          nextAction: "record_usage_observations_with_control_plane_accounting"
        })
      }
    ],
    accounting: {
      recordUsageObservation(input) {
        if (input.edgeCredentialRef === "edgecred_bad") {
          throw new Error("raw sqlite path C:/secret/control.db must not leak");
        }
        return {
          ok: true,
          status: "within_quota",
          channelRef: input.channelRef,
          edgeCredentialRef: input.edgeCredentialRef,
          sampleInserted: true,
          nextAction: "continue_metering"
        };
      }
    }
  });

  const report = await service.collectAndRecord({ since: "2026-06-14T23:00:00.000Z" });

  assert.equal(report.ok, false);
  assert.equal(report.observationCount, 2);
  assert.equal(report.recordedCount, 1);
  assert.equal(report.insertedCount, 1);
  assert.equal(report.unresolvedCount, 1);
  assert.equal(report.reports[0].recorded[0].ok, false);
  assert.equal(report.reports[0].recorded[0].status, "accounting_error");
  assert.deepEqual(report.reports[0].recorded[0].blockers, ["accounting_exception"]);
  assert.equal(report.reports[0].recorded[1].ok, true);
  assert.doesNotMatch(JSON.stringify(report), /raw sqlite path|C:\/secret|control\.db/i);
});

test("runtime usage accounting treats reachable empty Xray stats as observable idle", async () => {
  const service = createRuntimeUsageAccountingService({
    collectors: [
      {
        channelRef: "channel-sgp-a-vless-reality-tcp",
        collect: async () => ({
          ok: true,
          status: "idle_no_user_traffic",
          sourceRef: "xray_statsquery_user_traffic",
          observations: [],
          blockers: [],
          observability: {
            statsApiReachable: true,
            userTrafficCountersObserved: false
          },
          nextAction: "continue_usage_monitoring_until_user_counters_are_observed"
        })
      }
    ],
    accounting: {
      recordUsageObservation() {
        throw new Error("idle collector should not record samples");
      }
    }
  });

  const report = await service.collectAndRecord({ since: "2026-07-09T00:00:00.000Z" });

  assert.equal(report.ok, true);
  assert.equal(report.collectorCount, 1);
  assert.equal(report.observationCount, 0);
  assert.equal(report.idleCollectorCount, 1);
  assert.equal(report.reports[0].collectorOk, true);
  assert.equal(report.reports[0].collectorStatus, "idle_no_user_traffic");
  assert.equal(report.reports[0].idle, true);
  assert.deepEqual(report.reports[0].collectorState, {
    type: "traffic_collector_state",
    health: "healthy",
    condition: "idle_no_user_traffic",
    sourceRef: "xray_statsquery_user_traffic",
    channelRef: "channel-sgp-a-vless-reality-tcp",
    lastCollectorSuccessAt: null,
    observationCount: 0,
    unresolvedCount: 0,
    errorType: null,
    safety: {
      redacted: true
    }
  });
  assert.deepEqual(report.reports[0].observability, {
    statsApiReachable: true,
    userTrafficCountersObserved: false
  });
  assert.equal(report.nextAction, "continue_usage_monitoring");
});

test("runtime usage accounting projects canonical collector conditions", async (t) => {
  const cases = [
    {
      name: "missing per-credential stats",
      collected: {
        ok: false,
        status: "collector_not_supported",
        sourceRef: "mihomo_usage_snapshot",
        observations: [],
        blockers: [{ code: "per_credential_usage_entries_required" }]
      },
      expected: { health: "degraded", condition: "missing_stats" }
    },
    {
      name: "runtime authentication failure",
      collected: {
        ok: false,
        status: "collector_error",
        sourceRef: "mihomo_usage_snapshot",
        observations: [],
        blockers: [{ code: "controller_unauthorized" }]
      },
      expected: { health: "failed", condition: "auth_error" }
    },
    {
      name: "collector configuration failure",
      collected: {
        ok: false,
        status: "validation_error",
        sourceRef: "hysteria2_traffic_stats",
        observations: [],
        blockers: [{ code: "validation_error" }]
      },
      expected: { health: "failed", condition: "config_error" }
    },
    {
      name: "sidecar warmup window",
      collected: {
        ok: true,
        status: "collected",
        sourceRef: "mihomo_connection_delta",
        stateWarmup: true,
        observations: [],
        blockers: []
      },
      expected: { health: "degraded", condition: "sidecar_idle" }
    }
  ];

  for (const entry of cases) {
    await t.test(entry.name, async () => {
      const service = createRuntimeUsageAccountingService({
        collectors: [
          {
            channelRef: "channel-safe",
            collect: async () => entry.collected
          }
        ],
        accounting: {
          recordUsageObservation() {
            throw new Error("empty collector result must not record usage");
          }
        }
      });

      const report = await service.collectAndRecord();

      assert.equal(report.reports[0].collectorState.health, entry.expected.health);
      assert.equal(report.reports[0].collectorState.condition, entry.expected.condition);
      assert.equal(report.reports[0].collectorState.errorType, entry.expected.condition);
    });
  }
});

test("runtime usage accounting projects unresolved bindings separately from collector health", async () => {
  const service = createRuntimeUsageAccountingService({
    collectors: [
      {
        channelRef: "channel-mapping",
        collect: async () => ({
          ok: true,
          status: "collected",
          sourceRef: "hysteria2_traffic_stats",
          observations: [observation({ channelRef: "channel-mapping" })],
          blockers: []
        })
      }
    ],
    accounting: {
      recordUsageObservation(input) {
        return {
          ok: false,
          status: "unresolved_binding",
          channelRef: input.channelRef,
          edgeCredentialRef: input.edgeCredentialRef,
          sampleInserted: false,
          blockers: [{ code: "edge_credential_binding_missing" }]
        };
      }
    }
  });

  const report = await service.collectAndRecord();

  assert.equal(report.reports[0].collectorOk, true);
  assert.equal(report.reports[0].unresolvedCount, 1);
  assert.equal(report.reports[0].collectorState.health, "degraded");
  assert.equal(report.reports[0].collectorState.condition, "mapping_unresolved");
  assert.equal(report.reports[0].collectorState.errorType, "mapping_unresolved");
});

test("runtime usage accounting aggregates redacted unresolved binding provenance", async () => {
  const reasons = ["binding_missing", "channel_mismatch"];
  const service = createRuntimeUsageAccountingService({
    collectors: [
      {
        channelRef: "channel-mapping",
        collect: async () => ({
          ok: true,
          status: "collected",
          sourceRef: "hysteria2_traffic_stats",
          observations: reasons.map((unresolvedReason, index) => observation({
            channelRef: "channel-mapping",
            edgeCredentialRef: `edgecred_private_${index}`,
            unresolvedReason
          })),
          blockers: []
        })
      }
    ],
    accounting: {
      recordUsageObservation(input) {
        return {
          ok: false,
          status: "unresolved_binding",
          unresolvedReason: input.unresolvedReason,
          channelRef: input.channelRef,
          edgeCredentialRef: input.edgeCredentialRef,
          sampleInserted: false
        };
      }
    }
  });

  const report = await service.collectAndRecord();

  assert.deepEqual(report.unresolvedReasonCounts, {
    bindingMissing: 1,
    channelMismatch: 1,
    unknown: 0
  });
  assert.deepEqual(report.reports[0].unresolvedReasonCounts, report.unresolvedReasonCounts);
  assert.deepEqual(report.reports[0].collectorState.unresolvedReasonCounts, report.unresolvedReasonCounts);
});

test("runtime usage accounting blocks over-quota traffic supply suspension when lifecycle gate is missing", async () => {
  const service = createRuntimeUsageAccountingService({
    collectors: [
      {
        channelRef: "channel-good",
        collect: async () => ({
          ok: true,
          status: "collected",
          observations: [observation()],
          nextAction: "record_usage_observations_with_control_plane_accounting"
        })
      }
    ],
    accounting: {
      recordUsageObservation(input) {
        return {
          ok: true,
          status: "over_quota_disable_required",
          lifecycleAction: "traffic_supply_suspend_required",
          trafficSupply: {
            status: "suspend_required",
            scope: "order_resource",
            reason: "quota_exhausted",
            accountMutationRequired: false
          },
          channelRef: input.channelRef,
          edgeCredentialRef: input.edgeCredentialRef,
          sampleInserted: true,
          nextAction: "suspend_traffic_supply_through_controlled_gate"
        };
      }
    }
  });

  const report = await service.collectAndRecord({ since: "2026-06-14T23:00:00.000Z" });

  assert.equal(report.ok, false);
  assert.equal(report.quotaDisableRequiredCount, 1);
  assert.equal(report.trafficSupplySuspendRequiredCount, 1);
  assert.equal(report.trafficSupplySuspendAttemptedCount, 0);
  assert.equal(report.trafficSupplySuspendExecutedCount, 0);
  assert.equal(report.trafficSupplySuspendFailedCount, 0);
  assert.equal(report.trafficSupplySuspendPendingCount, 1);
  assert.equal(report.execution.subscriptionMutationRequired, true);
  assert.equal(report.execution.trafficSupplyMutationRequired, true);
  assert.equal(report.execution.trafficSupplyMutationAttempted, false);
  assert.equal(report.execution.trafficSupplyMutationExecuted, false);
  assert.equal(report.execution.accountMutationRequired, false);
  assert.equal(
    report.reports[0].recorded[0].trafficSupplyLifecycle.status,
    "traffic_supply_suspend_gate_missing"
  );
  assert.equal(report.reports[0].recorded[0].lifecycleAction, "traffic_supply_suspend_required");
  assert.deepEqual(report.reports[0].recorded[0].trafficSupply, {
    status: "suspend_required",
    scope: "order_resource",
    reason: "quota_exhausted",
    accountMutationRequired: false
  });
  assert.doesNotMatch(JSON.stringify(report), /password|token|subscriptionUrl|rawConfig/i);
});

test("runtime usage accounting automatically suspends traffic supply at quota limit", async () => {
  const lifecycleCalls = [];
  const service = createRuntimeUsageAccountingService({
    collectors: [
      {
        channelRef: "channel-good",
        collect: async () => ({
          ok: true,
          status: "collected",
          observations: [observation()],
          nextAction: "record_usage_observations_with_control_plane_accounting"
        })
      }
    ],
    accounting: {
      recordUsageObservation(input) {
        return {
          ok: true,
          status: "over_quota_disable_required",
          lifecycleAction: "traffic_supply_suspend_required",
          trafficSupply: {
            status: "suspend_required",
            scope: "order_resource",
            reason: "quota_exhausted",
            accountMutationRequired: false
          },
          requestId: "pareq_good",
          portalUserRef: "portal_user_good",
          channelRef: input.channelRef,
          edgeCredentialRef: input.edgeCredentialRef,
          sampleInserted: true,
          nextAction: "suspend_traffic_supply_through_controlled_gate"
        };
      }
    },
    trafficSupplyLifecycleGate: {
      handleUsageDecision(decision, options) {
        lifecycleCalls.push({ decision, options });
        return {
          ok: true,
          status: "controlled_traffic_supply_suspend_completed",
          mutation: true,
          nextAction: "traffic_supply_suspended_review_edge_lifecycle",
          execution: {
            trafficSupplySuspendRequired: true,
            trafficSupplySuspendExecuted: true,
            accountMutationRequired: false
          }
        };
      }
    }
  });

  const report = await service.collectAndRecord({ since: "2026-06-14T23:00:00.000Z" });

  assert.equal(report.ok, true);
  assert.equal(report.trafficSupplySuspendRequiredCount, 1);
  assert.equal(report.trafficSupplySuspendAttemptedCount, 1);
  assert.equal(report.trafficSupplySuspendExecutedCount, 1);
  assert.equal(report.trafficSupplySuspendFailedCount, 0);
  assert.equal(report.trafficSupplySuspendPendingCount, 0);
  assert.equal(report.execution.trafficSupplyMutationAttempted, true);
  assert.equal(report.execution.trafficSupplyMutationExecuted, true);
  assert.equal(report.execution.accountMutationRequired, false);
  assert.equal(lifecycleCalls.length, 1);
  assert.equal(lifecycleCalls[0].options.executeControlledTrafficSupplySuspend, true);
  assert.equal(lifecycleCalls[0].options.reviewedByRef, "usage_quota_auto_gate");
  assert.equal(
    report.reports[0].recorded[0].trafficSupplyLifecycle.status,
    "controlled_traffic_supply_suspend_completed"
  );
  assert.equal(report.reports[0].recorded[0].trafficSupplyLifecycle.mutation, true);
  assert.equal(report.reports[0].recorded[0].trafficSupplyLifecycle.execution.accountMutationRequired, false);
  assert.doesNotMatch(JSON.stringify(report), /password|token|subscriptionUrl|rawConfig/i);
});

test("runtime usage accounting runs one bounded rollover sweep even without observations", async () => {
  let sweepCount = 0;
  const service = createRuntimeUsageAccountingService({
    collectors: [{
      channelRef: "channel-idle",
      collect: async () => ({
        ok: true,
        status: "idle_no_user_traffic",
        observations: [],
        nextAction: "continue_usage_monitoring"
      })
    }],
    accounting: {
      recordUsageObservation() {
        throw new Error("idle collector must not record usage");
      }
    },
    trafficSupplyLifecycleGate: {
      handleUsageDecision() {
        throw new Error("idle collector must not suspend traffic supply");
      },
      sweepQuotaCycleRollovers({ limit, reviewedByRef }) {
        sweepCount += 1;
        assert.equal(limit, 100);
        assert.equal(reviewedByRef, "usage_quota_rollover_gate");
        return {
          ok: true,
          status: "quota_cycle_rollover_sweep_completed",
          scannedCount: 1,
          appliedCount: 1,
          pendingCount: 0,
          failedCount: 0,
          skippedCount: 0,
          mutation: true,
          requestRef: "must_not_escape_aggregate_report",
          portalUserRef: "must_not_escape_aggregate_report"
        };
      }
    }
  });

  const report = await service.collectAndRecord();

  assert.equal(sweepCount, 1);
  assert.equal(report.ok, true);
  assert.deepEqual(report.quotaCycleRollover, {
    ok: true,
    status: "quota_cycle_rollover_sweep_completed",
    scannedCount: 1,
    appliedCount: 1,
    pendingCount: 0,
    failedCount: 0,
    skippedCount: 0,
    mutation: true,
    blockers: [],
    nextAction: ""
  });
  assert.doesNotMatch(
    JSON.stringify(report),
    /must_not_escape_aggregate_report|requestRef|portalUserRef/i
  );
});

test("runtime usage accounting preserves the legacy idle path when rollover methods are absent", async () => {
  const legacyGate = createOrderUsageQuotaLifecycleGate({
    orderLifecycleService: {
      suspendTrafficSupply() {
        throw new Error("idle legacy path must not suspend traffic supply");
      }
    }
  });
  const service = createRuntimeUsageAccountingService({
    collectors: [{
      channelRef: "channel-legacy-idle",
      collect: async () => ({
        ok: true,
        status: "idle_no_user_traffic",
        accountingMode: "cumulative",
        observations: []
      })
    }],
    accounting: {
      recordUsageObservation() {
        throw new Error("idle legacy path must not record usage");
      }
    },
    trafficSupplyLifecycleGate: legacyGate
  });

  const report = await service.collectAndRecord();

  assert.equal(report.ok, true);
  assert.equal(report.idleCollectorCount, 1);
  assert.equal(report.observationCount, 0);
  assert.equal(Object.hasOwn(report, "quotaCycleRollover"), false);
});

test("runtime usage accounting reports rollover sweep failures without a hot loop or leaked details", async () => {
  let sweepCount = 0;
  const service = createRuntimeUsageAccountingService({
    collectors: [],
    accounting: {
      recordUsageObservation() {
        throw new Error("no observation is expected");
      }
    },
    trafficSupplyLifecycleGate: {
      handleUsageDecision() {
        throw new Error("no usage decision is expected");
      },
      sweepQuotaCycleRollovers() {
        sweepCount += 1;
        throw new Error("sensitive requestRef pareq_secret must not leak");
      }
    }
  });

  const report = await service.collectAndRecord();

  assert.equal(sweepCount, 1);
  assert.equal(report.ok, false);
  assert.equal(report.quotaCycleRollover.ok, false);
  assert.equal(report.quotaCycleRollover.status, "quota_cycle_rollover_sweep_failed");
  assert.equal(report.quotaCycleRollover.failedCount, 1);
  assert.deepEqual(report.quotaCycleRollover.blockers, ["quota_cycle_rollover_exception"]);
  assert.doesNotMatch(JSON.stringify(report), /pareq_secret|sensitive requestRef/i);
});

test("interval cycle alerts unresolved counts instead of discarding the report", async (t) => {
  const alerts = [];
  const service = createRuntimeUsageAccountingService({
    collectors: [{
      channelRef: "channel-good",
      collect: async () => ({
        ok: true,
        status: "collected",
        accountingMode: "cumulative",
        observations: [observation()],
        nextAction: "record_usage_observations_with_control_plane_accounting"
      })
    }],
    accounting: {
      recordUsageObservation(input) {
        return {
          ok: false,
          status: "unresolved_binding",
          unresolvedReason: "binding_missing",
          channelRef: input.channelRef,
          edgeCredentialRef: input.edgeCredentialRef,
          sampleInserted: false,
          blockers: [{ code: "metering_scope_denied" }],
          nextAction: "review_collector_mapping_before_quota_decision"
        };
      }
    },
    unresolvedAlertLog: (line) => alerts.push(line)
  });
  t.mock.timers.enable({ apis: ["setInterval"] });
  assert.equal(service.start({ intervalMs: 5000 }), true);
  t.mock.timers.tick(5000);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  service.stop();
  assert.equal(alerts.length, 1);
  const alert = JSON.parse(alerts[0]);
  assert.equal(alert.type, "traffic_usage_collect_unresolved");
  assert.equal(alert.unresolvedCount, 1);
  assert.equal(alert.unresolvedReasonCounts.bindingMissing, 1);
  assert.equal(alerts[0].includes("edgecred_good"), false);
  const status = service.schedulerStatus();
  assert.equal(status.lastUnresolvedCount, 1);
  assert.equal(status.lastUnresolvedReasonCounts.bindingMissing, 1);
  assert.equal(status.lastError, null);
});

test("runtime usage accounting retries over-quota suspend on duplicate samples", async () => {
  // First cycle inserts the sample but the suspend fails; the next
  // cycle's duplicate sample inserts nothing, yet the suspend must be
  // attempted again instead of waiting for a fresh sample forever.
  let cycle = 0;
  const gateCalls = [];
  const service = createRuntimeUsageAccountingService({
    collectors: [{
      channelRef: "channel-good",
      collect: async () => ({
        ok: true,
        status: "collected",
        observations: [observation()],
        nextAction: "record_usage_observations_with_control_plane_accounting"
      })
    }],
    accounting: {
      recordUsageObservation(input) {
        cycle += 1;
        return {
          ok: true,
          status: "over_quota_disable_required",
          lifecycleAction: "traffic_supply_suspend_required",
          trafficSupply: {
            status: "suspend_required",
            scope: "order_resource",
            reason: "quota_exhausted",
            accountMutationRequired: false
          },
          requestId: "pareq_good",
          portalUserRef: "portal_user_good",
          channelRef: input.channelRef,
          edgeCredentialRef: input.edgeCredentialRef,
          sampleInserted: cycle === 1,
          nextAction: "suspend_traffic_supply_through_controlled_gate"
        };
      }
    },
    trafficSupplyLifecycleGate: {
      handleUsageDecision(decision, options) {
        gateCalls.push({ sampleInserted: decision.sampleInserted, options });
        if (gateCalls.length === 1) throw new Error("synthetic suspend failure");
        return {
          ok: true,
          status: "controlled_traffic_supply_suspend_completed",
          mutation: true,
          nextAction: "traffic_supply_suspended_review_edge_lifecycle",
          execution: {
            trafficSupplySuspendRequired: true,
            trafficSupplySuspendExecuted: true,
            accountMutationRequired: false
          }
        };
      }
    }
  });

  const first = await service.collectAndRecord();
  assert.equal(first.trafficSupplySuspendAttemptedCount, 1);
  assert.equal(first.trafficSupplySuspendFailedCount, 1);
  assert.equal(first.ok, false);

  const second = await service.collectAndRecord();
  assert.equal(second.insertedCount, 0, "duplicate sample inserts nothing");
  assert.equal(second.trafficSupplySuspendAttemptedCount, 1, "suspend retried without a fresh sample");
  assert.equal(second.trafficSupplySuspendExecutedCount, 1);
  assert.equal(second.ok, true);
  assert.deepEqual(gateCalls.map((call) => call.sampleInserted), [true, false]);
});

test("runtime usage accounting reports missing suspend gate on duplicate samples too", async () => {
  const service = createRuntimeUsageAccountingService({
    collectors: [{
      channelRef: "channel-good",
      collect: async () => ({
        ok: true,
        status: "collected",
        observations: [observation()],
        nextAction: "record_usage_observations_with_control_plane_accounting"
      })
    }],
    accounting: {
      recordUsageObservation(input) {
        return {
          ok: true,
          status: "over_quota_disable_required",
          lifecycleAction: "traffic_supply_suspend_required",
          trafficSupply: { status: "suspend_required", scope: "order_resource",
            reason: "quota_exhausted", accountMutationRequired: false },
          channelRef: input.channelRef,
          edgeCredentialRef: input.edgeCredentialRef,
          sampleInserted: false,
          nextAction: "suspend_traffic_supply_through_controlled_gate"
        };
      }
    }
  });

  const report = await service.collectAndRecord();
  assert.equal(report.ok, false);
  assert.equal(report.trafficSupplySuspendPendingCount, 1);
  assert.equal(report.reports[0].recorded[0].trafficSupplyLifecycle.status,
    "traffic_supply_suspend_gate_missing");
});
