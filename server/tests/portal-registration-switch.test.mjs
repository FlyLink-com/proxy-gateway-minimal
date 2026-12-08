import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildSourceValidationTestEnvironment } from "../../scripts/source-validation-test-runner.mjs";
import { createApp } from "../app.mjs";
import { createPortalRegistrationService } from "../services/platform/portal-registration.mjs";
import { createRuntimeState } from "../state.mjs";
import { listen } from "./helpers/listen.mjs";

// Registration A: USER_PORTAL_REGISTRATION_DISABLED pauses Portal
// self-service registration during the identity cutover. Default (unset)
// behavior must be unchanged; when on, both registration endpoints refuse
// before any account/session/referral/welcome-coin write can happen.

const REPOSITORY_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));

function baseState(platform = {}) {
  return {
    rootDir: REPOSITORY_ROOT,
    host: "127.0.0.1",
    ports: { console: 3456, socks: 1080, httpProxy: 18180 },
    consoleToken: "secret",
    proxyConfig: { servers: [], pingHosts: [], nginx: { host: "127.0.0.1", ports: [] } },
    platform,
    services: {
      ssLocal: { start: async () => ({ ok: true }), stop: async () => ({ ok: true }), status: () => ({ running: false, starting: false }) },
      httpProxy: { start: async () => ({ ok: true }), stop: async () => ({ ok: true }), status: () => ({ running: false, starting: false }) }
    },
    isPortListening: async () => false
  };
}

function spyPlatform(extra = {}) {
  const calls = { issueVerification: 0, verifyVerification: 0, submitRegistration: 0 };
  return {
    calls,
    platform: {
      userPortalRoutesEnabled: true,
      portalRegistrationEmailVerifications: {
        issueVerification: async () => { calls.issueVerification += 1; return { verification: { status: "requested" } }; },
        verifyVerification: () => { calls.verifyVerification += 1; }
      },
      portalRegistrations: {
        submitRegistration: () => { calls.submitRegistration += 1; return { registration: { status: "registered" } }; }
      },
      ...extra
    }
  };
}

async function post(baseUrl, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

test("registration switch on: both endpoints refuse with zero downstream calls", async () => {
  const { calls, platform } = spyPlatform({ portalRegistrationDisabled: true });
  const { server, baseUrl } = await listen(createApp(baseState(platform)));
  try {
    const issued = await post(baseUrl, "/api/portal/registration/email-verification", { email: "new@example.test" });
    assert.equal(issued.status, 403);
    assert.deepEqual(issued.body, { error: "registration_disabled" });

    const registered = await post(baseUrl, "/api/portal/registration", {
      email: "new@example.test",
      password: "synthetic-registration-password",
      legalAgreement: { termsAccepted: true, privacyAccepted: true },
      emailVerification: { verificationRef: "reg_email_1", code: "246810" }
    });
    assert.equal(registered.status, 403);
    assert.deepEqual(registered.body, { error: "registration_disabled" });

    // No verification issued/consumed and submitRegistration never ran, so
    // no account, session, referral binding or welcome-coin grant is written.
    assert.deepEqual(calls, { issueVerification: 0, verifyVerification: 0, submitRegistration: 0 });
  } finally {
    server.close();
  }
});

test("registration switch default off: endpoints behave as before", async () => {
  const { calls, platform } = spyPlatform();
  const { server, baseUrl } = await listen(createApp(baseState(platform)));
  try {
    const issued = await post(baseUrl, "/api/portal/registration/email-verification", { email: "new@example.test" });
    assert.equal(issued.status, 201);

    const registered = await post(baseUrl, "/api/portal/registration", {
      email: "new@example.test",
      password: "synthetic-registration-password",
      legalAgreement: { termsAccepted: true, privacyAccepted: true },
      emailVerification: { verificationRef: "reg_email_1", code: "246810" }
    });
    assert.equal(registered.status, 201);
    assert.deepEqual(calls, { issueVerification: 1, verifyVerification: 1, submitRegistration: 1 });
  } finally {
    server.close();
  }
});

test("registration service refuses before any store write when disabled", () => {
  let createAccountCalls = 0;
  const service = createPortalRegistrationService({
    registrationDisabled: true,
    controlStore: { createAccount: () => { createAccountCalls += 1; }, listAccounts: () => [] },
    userPortalAuth: { createPasswordSetupSession: () => ({}) },
    passwordCredentialService: { issueInitialPasswordCredential: () => ({}) },
    portalAccessRequests: { submitRequest: () => ({}) }
  });
  assert.throws(
    () => service.submitRegistration({ email: "new@example.test" }),
    (error) => error.code === "registration_disabled"
  );
  assert.equal(createAccountCalls, 0);
});

test("USER_PORTAL_REGISTRATION_DISABLED env wiring defaults off and turns on", () => {
  for (const [value, expected] of [[undefined, false], ["true", true]]) {
    const dir = mkdtempSync(join(tmpdir(), "portal-registration-switch-"));
    let state;
    try {
      state = createRuntimeState({
        rootDir: new URL("../../", import.meta.url),
        env: {
          ...buildSourceValidationTestEnvironment({}, { repositoryRoot: REPOSITORY_ROOT }),
          CONSOLE_TOKEN: "secret",
          USER_PORTAL_ROUTES_ENABLED: "true",
          ...(value === undefined ? {} : { USER_PORTAL_REGISTRATION_DISABLED: value })
        },
        subscriptionDbPath: join(dir, "subscriptions.sqlite"),
        controlDbPath: join(dir, "control.sqlite"),
        autoStartHttpProxy: false
      });
      assert.equal(state.platform.portalRegistrationDisabled, expected);
    } finally {
      state?.subscriptions?.repository?.close?.();
      state?.platform?.controlStore?.close?.();
      state?.subscriptions?.close?.();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});
