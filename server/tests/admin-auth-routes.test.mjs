import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";
import { createApp } from "../app.mjs";
import { requireAdminCapability } from "../middleware/admin-authorization.mjs";
import { createPortalAccountAdminAuthService } from "../services/platform/admin-auth.mjs";
import { createPortalPasswordCredentialService } from "../services/platform/portal-password-credentials.mjs";
import { createSqliteSubscriptionControlStore } from "../services/platform/subscription-control-db.mjs";
import { listen } from "./helpers/listen.mjs";

const ROOT_DIR = new URL("../../", import.meta.url).pathname;
const ADMIN_ACCOUNT_ID = "portal_user_20260604_001";

function baseState(overrides = {}) {
  return {
    rootDir: ROOT_DIR,
    host: "127.0.0.1",
    ports: { console: 3456, socks: 1080, httpProxy: 18180 },
    consoleToken: "console-secret",
    proxyConfig: { servers: [], pingHosts: [], nginx: {} },
    services: {
      ssLocal: { status: () => ({ running: false }) },
      httpProxy: { status: () => ({ running: false }) }
    },
    subscriptions: {
      service: {
        listTenants: () => [{ id: "tenant_1" }]
      }
    },
    security: {
      adminAllowedCidrs: ["127.0.0.1/32"],
      subRateLimit: { windowMs: 60000, max: 30 }
    },
    platform: {},
    isPortListening: async () => false,
    runCommand: async () => ({ ok: true, stdout: "", stderr: "", code: 0, timedOut: false }),
    ...overrides
  };
}

function rejectingAdminAuth() {
  return {
    login() {
      const error = new Error("invalid admin login");
      error.code = "invalid_admin_login";
      throw error;
    },
    verifyTotp() {
      const error = new Error("invalid TOTP");
      error.code = "invalid_totp";
      throw error;
    }
  };
}

test("admin-auth session omits the configured portal admin and gates admin APIs by session cookie", async () => {
  const state = baseState({
    platform: {
      adminAuthRoutesEnabled: true,
      adminAuth: {
        sessionStatus: () => ({
          authenticated: false,
          mode: "portalAccount",
          setupRequired: false
        }),
        authenticateCookie: ({ cookieHeader }) => (
          String(cookieHeader || "").includes("gcc_admin_session=valid")
            ? {
              sessionRef: "admin_session_1",
              operatorRef: ADMIN_ACCOUNT_ID,
              authMethod: "totp"
            }
            : null
        )
      }
    }
  });
  const app = createApp(state);
  const { server, baseUrl } = await listen(app);
  try {
    const status = await fetch(`${baseUrl}/api/admin-auth/session`);
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), {
      authenticated: false,
      mode: "cognito"
    });

    const bearerOnly = await fetch(`${baseUrl}/api/admin/subscriptions`, {
      headers: { Authorization: "Bearer console-secret" }
    });
    assert.equal(bearerOnly.status, 401);

    const protectedApi = await fetch(`${baseUrl}/api/admin/subscriptions`, {
      headers: { Cookie: "gcc_admin_session=valid" }
    });
    assert.equal(protectedApi.status, 200);
    assert.deepEqual(await protectedApi.json(), { items: [{ id: "tenant_1" }] });
  } finally {
    server.close();
  }
});

test("legacy BWH admin login endpoints are closed; Admin login is Cognito", async () => {
  const state = baseState({
    platform: {
      adminAuthRoutesEnabled: true,
      adminAuth: rejectingAdminAuth()
    }
  });
  const { server, baseUrl } = await listen(createApp(state));
  try {
    for (const path of ["/api/admin-auth/login", "/api/admin-auth/totp/verify"]) {
      const response = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bootstrapToken: "invalid", code: "000000" })
      });
      assert.equal(response.status, 404, path);
      assert.deepEqual(await response.json(), { error: "not_found" });
    }
    const status = await fetch(`${baseUrl}/api/admin-auth/session`);
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { authenticated: false, mode: "cognito" });
  } finally {
    server.close();
  }
});

test("Admin session principal with operations.read reaches the protected overview", async () => {
  const overviewPayload = {
    ok: true,
    total: 1,
    active: 1
  };
  const state = baseState({
    subscriptions: {
      service: {
        overview: () => overviewPayload
      }
    },
    platform: {
      adminAuthRoutesEnabled: true,
      adminAuthorizationEnabled: true,
      adminAuth: {
        sessionStatus: () => ({ authenticated: false }),
        authenticateCookie: ({ cookieHeader }) => (
          String(cookieHeader || "").includes("gcc_admin_session=valid")
            ? {
              sessionRef: "admin_session_operations_1",
              operatorRef: ADMIN_ACCOUNT_ID,
              authMethod: "totp",
              status: "active",
              issuedAt: "2026-07-30T00:00:00.000Z",
              expiresAt: "2026-07-30T01:00:00.000Z"
            }
            : null
        )
      }
    }
  });
  const { server, baseUrl } = await listen(createApp(state));
  try {
    const response = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Cookie: "gcc_admin_session=valid" }
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), overviewPayload);
  } finally {
    server.close();
  }
});

test("createApp returns the Admin-specific 401 for unauthenticated protected Overview paths", async () => {
  let overviewCallCount = 0;
  const state = baseState({
    subscriptions: {
      service: {
        overview: () => {
          overviewCallCount += 1;
          return {
            counts: {
              total: 4,
              active: 2,
              expiring: 1,
              disabledOrExpired: 1
            }
          };
        }
      }
    },
    platform: {
      adminAuthRoutesEnabled: true,
      adminAuthorizationEnabled: true,
      adminAuth: {
        sessionStatus: () => ({ authenticated: false }),
        authenticateCookie: () => null
      }
    }
  });
  const { server, baseUrl } = await listen(createApp(state));
  try {
    for (const pathname of [
      "/api/admin/overview",
      "/api/admin/operations/overview",
      "/api/admin/operations/dashboard-summary"
    ]) {
      const response = await fetch(`${baseUrl}${pathname}`);
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), {
        error: "admin_authentication_required"
      });
      assert.equal(overviewCallCount, 0);
    }
  } finally {
    server.close();
  }
});

test("valid Admin session reaches the Operations Overview exact Envelope through createApp", async () => {
  let overviewCallCount = 0;
  const state = baseState({
    subscriptions: {
      service: {
        overview: () => {
          overviewCallCount += 1;
          return {
            counts: {
              total: 8,
              active: 5,
              expiring: 2,
              disabledOrExpired: 1,
              internalOnly: 99
            },
            internalOnly: "must-not-leak"
          };
        }
      }
    },
    platform: {
      adminAuthRoutesEnabled: true,
      adminAuthorizationEnabled: true,
      adminAuth: {
        sessionStatus: () => ({ authenticated: false }),
        authenticateCookie: ({ cookieHeader }) => (
          String(cookieHeader || "").includes("gcc_admin_session=valid")
            ? {
              sessionRef: "admin_session_operations_envelope_1",
              operatorRef: ADMIN_ACCOUNT_ID,
              authMethod: "totp",
              status: "active",
              issuedAt: "2026-07-30T00:00:00.000Z",
              expiresAt: "2026-07-30T01:00:00.000Z"
            }
            : null
        )
      }
    }
  });
  const { server, baseUrl } = await listen(createApp(state));
  try {
    const response = await fetch(`${baseUrl}/api/admin/operations/overview`, {
      headers: { Cookie: "gcc_admin_session=valid" }
    });
    assert.equal(response.status, 200);
    const envelope = await response.json();
    assert.match(
      envelope.generatedAt,
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
    );
    assert.deepEqual(envelope, {
      schemaVersion: "operations-overview-read-envelope/v1",
      generatedAt: envelope.generatedAt,
      freshness: "fresh",
      sourceState: "implemented_source",
      data: {
        total: 8,
        active: 5,
        expiring: 2,
        disabledOrExpired: 1
      },
      warnings: [],
      access: {
        allowed: true,
        capability: "operations.read",
        reasonCode: "allowed"
      }
    });
    assert.equal(overviewCallCount, 1);
  } finally {
    server.close();
  }
});

test("unrelated protected Admin paths retain global auth behavior through createApp", async () => {
  let listTenantsCallCount = 0;
  const state = baseState({
    subscriptions: {
      service: {
        listTenants: () => {
          listTenantsCallCount += 1;
          return [];
        }
      }
    },
    platform: {
      adminAuthRoutesEnabled: true,
      adminAuthorizationEnabled: true,
      adminAuth: {
        sessionStatus: () => ({ authenticated: false }),
        authenticateCookie: () => null
      }
    }
  });
  const { server, baseUrl } = await listen(createApp(state));
  try {
    const response = await fetch(`${baseUrl}/api/admin/subscriptions`);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "Unauthorized" });
    assert.equal(listTenantsCallCount, 0);
  } finally {
    server.close();
  }
});

test("requireAdminCapability rejects a request without an Admin principal", async () => {
  const app = express();
  app.get(
    "/protected",
    requireAdminCapability("operations.read"),
    (_req, res) => res.json({ ok: true })
  );

  const { server, baseUrl } = await listen(app);
  try {
    const response = await fetch(`${baseUrl}/protected`);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), {
      error: "admin_authentication_required"
    });
  } finally {
    server.close();
  }
});
