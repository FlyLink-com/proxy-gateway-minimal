import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../app.mjs";
import { createPlatformAccountEntitlementShell } from "../services/platform/account-entitlement-shell.mjs";
import { createPlatformLeadReviewQueue } from "../services/platform/lead-review-queue.mjs";
import { createPlatformSubscriptionAccessShell } from "../services/platform/subscription-access-shell.mjs";
import { listen } from "./helpers/listen.mjs";

const ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));

function fakeState({ leadQueue, accountShell, accessShell, proxyConfig }) {
  return {
    rootDir: ROOT,
    host: "127.0.0.1",
    ports: { console: 3456, socks: 1080, httpProxy: 18180 },
    consoleToken: "secret",
    proxyConfig: proxyConfig || { servers: [], pingHosts: [], nginx: { host: "127.0.0.1", ports: [] } },
    platform: { leadQueue, accountShell, accessShell },
    services: {
      ssLocal: {
        start: async () => ({ ok: true }),
        stop: async () => ({ ok: true }),
        status: () => ({ running: false, starting: false })
      },
      httpProxy: {
        start: async () => ({ ok: true }),
        stop: async () => ({ ok: true }),
        status: () => ({ running: false, starting: false })
      }
    },
    isPortListening: async () => false
  };
}

function authHeaders() {
  return { Authorization: "Bearer secret" };
}

function sampleLead() {
  return {
    organization: "Acme Research",
    email: "ops@example.com",
    direction: "API Sandbox",
    stage: "pilot budget approved",
    message: "Need API sandbox access."
  };
}

function createPlatformState() {
  const leadQueue = createPlatformLeadReviewQueue({
    nowFn: () => "2026-05-26T10:00:00.000Z",
    idFactory: () => "lead_1"
  });
  const accountShell = createPlatformAccountEntitlementShell({
    nowFn: () => "2026-05-26T10:05:00.000Z",
    accountIdFactory: () => "acct_1",
    entitlementIdFactory: () => "ent_1"
  });
  const accessShell = createPlatformSubscriptionAccessShell({
    accountShell,
    nowFn: () => "2026-05-26T10:10:00.000Z",
    accessIdFactory: () => "access_1"
  });
  const lead = leadQueue.getLead(leadQueue.enqueueLead(sampleLead()).id);
  accountShell.createAccountFromLead(lead);
  accountShell.createEntitlement("acct_1", {
    plan: "pilot",
    status: "active",
    validUntil: "2026-06-26T00:00:00.000Z"
  });
  return { leadQueue, accountShell, accessShell };
}

test("admin platform access routes issue and list redacted dynamic entry summaries", async () => {
  const { leadQueue, accountShell, accessShell } = createPlatformState();
  const { server, baseUrl } = await listen(createApp(fakeState({ leadQueue, accountShell, accessShell })));
  try {
    const unauthenticated = await fetch(`${baseUrl}/api/admin/platform/access-grants`);
    assert.equal(unauthenticated.status, 401);

    const created = await fetch(`${baseUrl}/api/admin/platform/accounts/acct_1/entitlements/ent_1/dynamic-entry`, {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        entryRef: "entry_ref_1",
        artifactRef: "artifact_ref_1",
        rawEntryUrl: "https://dynamic-entry.example/use?token=top-secret",
        subscriptionUrl: "https://sub.example/import?token=hidden",
        artifactSecret: "opaque_secret_value"
      })
    });
    assert.equal(created.status, 201);
    const createdBody = await created.json();
    assert.deepEqual(createdBody, {
      access: {
        id: "access_1",
        type: "subscription_access_grant_summary",
        accountId: "acct_1",
        entitlementId: "ent_1",
        status: "issued",
        delivery: "operator_issued",
        hasDynamicEntry: true,
        hasArtifact: true,
        visibleOnce: true,
        issuedAt: "2026-05-26T10:10:00.000Z",
        updatedAt: "2026-05-26T10:10:00.000Z"
      }
    });

    const listed = await fetch(`${baseUrl}/api/admin/platform/access-grants?accountId=acct_1`, {
      headers: authHeaders()
    });
    assert.equal(listed.status, 200);
    const serialized = JSON.stringify(await listed.json());
    assert.equal(serialized.includes("dynamic-entry.example"), false);
    assert.equal(serialized.includes("sub.example"), false);
    assert.equal(serialized.includes("top-secret"), false);
    assert.equal(serialized.includes("opaque_secret_value"), false);
    assert.equal(serialized.includes("token="), false);
    assert.equal(serialized.includes("entry_ref_1"), false);
    assert.equal(serialized.includes("artifact_ref_1"), false);
  } finally {
    server.close();
  }
});

test("admin platform clean-start route returns protected redacted private rendering summary", async () => {
  const { leadQueue, accountShell, accessShell } = createPlatformState();
  accessShell.issueDynamicEntry("acct_1", "ent_1", {
    entryRef: "entry_ref_secret",
    artifactRef: "artifact_ref_secret",
    rawEntryUrl: "https://portal-secret.example/use?token=dynamic-secret"
  });
  const proxyConfig = {
    servers: [
      {
        name: "clean-edge-a",
        host: "edge-secret.example",
        port: 443,
        type: "ss",
        cipher: "aes-256-gcm",
        password: "node-password-secret",
        qualityClass: "stable"
      }
    ],
    pingHosts: [],
    nginx: { host: "127.0.0.1", ports: [] }
  };
  const { server, baseUrl } = await listen(createApp(fakeState({ leadQueue, accountShell, accessShell, proxyConfig })));
  try {
    const unauthenticated = await fetch(`${baseUrl}/api/admin/platform/clean-start`);
    assert.equal(unauthenticated.status, 401);

    const response = await fetch(`${baseUrl}/api/admin/platform/clean-start`, {
      headers: authHeaders()
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.cleanStart.type, "aliyun_clean_start_control_plane_package");
    assert.equal(body.cleanStart.status, "ready_for_private_validation");
    assert.equal(body.cleanStart.privateRenderingDryRun.status, "ready");
    assert.equal(body.cleanStart.privateRenderingDryRun.nodeCount, 1);
    assert.deepEqual(body.cleanStart.counts, {
      accounts: 1,
      entitlements: 1,
      usableEntitlements: 1,
      accessGrants: 1,
      dynamicEntries: 1,
      artifacts: 1,
      renderableNodes: 1
    });

    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes("edge-secret.example"), false);
    assert.equal(serialized.includes("node-password-secret"), false);
    assert.equal(serialized.includes("portal-secret.example"), false);
    assert.equal(serialized.includes("dynamic-secret"), false);
    assert.equal(serialized.includes("entry_ref_secret"), false);
    assert.equal(serialized.includes("artifact_ref_secret"), false);
    assert.equal(serialized.includes("ops@example.com"), false);
    assert.equal(serialized.includes("Acme Research"), false);
  } finally {
    server.close();
  }
});

test("retired Aliyun admin gate routes are not exposed on the current platform surface", async () => {
  const { leadQueue, accountShell, accessShell } = createPlatformState();
  const { server, baseUrl } = await listen(createApp(fakeState({
    leadQueue,
    accountShell,
    accessShell
  })));
  try {
    const routes = [
      "/api/admin/platform/aliyun-gates",
      "/api/admin/platform/provider-gates",
      "/api/admin/platform/aliyun-gate-evidence",
      "/api/admin/platform/provider-gate-evidence",
      "/api/admin/platform/aliyun-gate-evidence/provider-firewall",
      "/api/admin/platform/provider-gate-evidence/provider-firewall",
      "/api/admin/platform/aliyun-gate-evidence/access-migration",
      "/api/admin/platform/provider-gate-evidence/access-migration"
    ];

    for (const route of routes) {
      const method = route.includes("provider-firewall") || route.includes("access-migration") ? "POST" : "GET";
      const response = await fetch(`${baseUrl}${route}`, {
        method,
        headers: {
          ...authHeaders(),
          ...(method === "POST" ? { "Content-Type": "application/json" } : {})
        },
        ...(method === "POST" ? { body: JSON.stringify({ hasRollbackSnapshot: true }) } : {})
      });
      assert.equal(response.status, 404, route);
    }
  } finally {
    server.close();
  }
});

test("admin platform clean edge readiness route is protected and redacts unsafe input", async () => {
  const { leadQueue, accountShell, accessShell } = createPlatformState();
  const { server, baseUrl } = await listen(createApp(fakeState({
    leadQueue,
    accountShell,
    accessShell
  })));
  const safeInput = {
    generatedAt: "2026-05-27T21:40:00.000Z",
    repoState: {
      branchSynced: true,
      openPrRefs: [],
      blockingPrRefs: [],
      projectStateCheckPassed: true
    },
    subscriptionBoundary: {
      subOnAliyun: true,
      healthOk: true,
      adminBlocked: true,
      rootBlocked: true,
      noTokenRejected: true
    },
    edgeDns: {
      ssSgUnchangedOnOldAws: true
    },
    stoppedNodes: {
      prodEdgeAStopped: true,
      prodEdgeANoPublicIp: true,
      prodEdgeBStopped: true,
      prodEdgeBNoPublicIp: true
    },
    cleanTarget: {
      noTargetSelected: true,
      noTargetProvisioned: true
    },
    approval: {
      exactApprovalReceived: false
    },
    notes: ["summary only"]
  };

  try {
    const unauthenticated = await fetch(`${baseUrl}/api/admin/platform/clean-edge-readiness-summary`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(safeInput)
    });
    assert.equal(unauthenticated.status, 401);

    const response = await fetch(`${baseUrl}/api/admin/platform/clean-edge-readiness-summary`, {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify(safeInput)
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.cleanEdgeReadiness.mode, "clean-edge-readiness-summary");
    assert.equal(body.cleanEdgeReadiness.readiness.preconditionsReady, true);
    assert.equal(body.cleanEdgeReadiness.readiness.approvalRequired, true);
    assert.equal(body.cleanEdgeReadiness.readiness.executionAllowed, false);
    assert.equal(body.cleanEdgeReadiness.safety.noCloudMutation, true);
    assert.equal(body.cleanEdgeReadiness.safety.noSecretHandling, true);

    const unsafe = await fetch(`${baseUrl}/api/admin/platform/clean-edge-readiness-summary`, {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        ...safeInput,
        rawHost: "edge-secret.example",
        rawSubscriptionUrl: "https://sub.example/sub/clash.yaml?token=secret"
      })
    });
    assert.equal(unsafe.status, 400);
    const serialized = JSON.stringify(await unsafe.json());
    assert.equal(serialized.includes("edge-secret.example"), false);
    assert.equal(serialized.includes("sub.example"), false);
    assert.equal(serialized.includes("token=secret"), false);
  } finally {
    server.close();
  }
});

test("admin platform provisioning form preview route is protected and returns safe issuance preview", async () => {
  const { leadQueue, accountShell, accessShell } = createPlatformState();
  const { server, baseUrl } = await listen(createApp(fakeState({
    leadQueue,
    accountShell,
    accessShell
  })));
  const formInput = {
    approvalRef: "PR-265",
    customerLabel: "Customer Alpha",
    customerEmail: "owner@sensitive.example",
    customerChannel: "manual-intake",
    subscriptionLabel: "customer-alpha-preproduction",
    plan: "pilot",
    expiresAt: "2026-06-04",
    nodeId: "channel-lab-b-tuic",
    note: "preproduction-canary",
    quantity: 99,
    artifact: {
      create: false
    },
    handoff: {
      delivery: "public"
    }
  };

  try {
    const unauthenticated = await fetch(`${baseUrl}/api/admin/platform/provisioning-form/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(formInput)
    });
    assert.equal(unauthenticated.status, 401);

    const response = await fetch(`${baseUrl}/api/admin/platform/provisioning-form/preview`, {
      method: "POST",
      headers: {
        ...authHeaders(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify(formInput)
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.provisioningForm.status, "ready_for_cli_dry_run");
    assert.equal(body.provisioningForm.issuanceInput.nodeId, "channel-lab-b-tuic");
    assert.equal(body.provisioningForm.issuanceInput.expiresAt, "2026-06-04T00:00:00.000Z");
    assert.equal(body.provisioningForm.issuanceInput.artifact.create, true);
    assert.equal(body.provisioningForm.form.handoffDelivery, "operator_visible_once");
    assert.equal(body.provisioningForm.execution.dbMutationAuthorized, false);
    assert.equal(body.provisioningForm.safety.noProductionMutation, true);

    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes("Customer Alpha"), false);
    assert.equal(serialized.includes("owner@sensitive.example"), false);
    assert.equal(serialized.includes("manual-intake"), false);
    assert.equal(serialized.includes("token="), false);
  } finally {
    server.close();
  }
});
