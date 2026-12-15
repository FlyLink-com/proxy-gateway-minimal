import { describe, expect, it, vi } from "vitest";
import { createHttpUserPortalClient } from "../features/user-portal/user-portal-http";
import { isPortalCognitoLoginEnabled } from "../features/user-portal/portal-cognito-auth";
import type { PortalSession } from "../features/user-portal/user-portal-types";

const humanVerification = { challengeId: "synthetic", challengeAnswer: "synthetic", honeypot: "" } as never;

function meResponse(status = 200) {
  return new Response(
    JSON.stringify({ account: { id: "acct-synth-1", status: "active" } }),
    { status, headers: { "content-type": "application/json" } },
  );
}

describe("portal cognito wiring (flag gated)", () => {
  it("flag defaults off and only explicit true enables", () => {
    expect(isPortalCognitoLoginEnabled({})).toBe(false);
    expect(isPortalCognitoLoginEnabled({ VITE_PORTAL_COGNITO_LOGIN_ENABLED: "false" })).toBe(false);
    expect(isPortalCognitoLoginEnabled({ VITE_PORTAL_COGNITO_LOGIN_ENABLED: "true" })).toBe(true);
  });

  it("flag on: password login goes Cognito -> BFF /me, no BWH session call", async () => {
    const fetchFn = vi.fn(async () => { throw new Error("bwh_must_not_be_called"); });
    const cognitoLogin = vi.fn(async () => ({ accessToken: "tok", expiresAtMs: 1_900_000_000_000 }));
    const cognitoReadFetch = vi.fn(async () => meResponse());
    const client = createHttpUserPortalClient({
      fetchFn: fetchFn as never,
      cognitoLoginEnabled: true,
      cognitoLogin,
      cognitoReadFetch,
    });
    const session = await client.authenticate({
      mode: "password",
      accountId: "a@example.com",
      password: "pw",
      humanVerification,
    });
    expect(cognitoLogin).toHaveBeenCalledWith("a@example.com", "pw");
    expect(cognitoReadFetch).toHaveBeenCalledWith("/api/read/v1/me", "tok");
    expect(fetchFn).not.toHaveBeenCalled();
    expect(session).toMatchObject({ userRef: "acct-synth-1", displayName: "a@example.com" });
  });

  it("flag on: unbound /me fails closed when provisioning fails", async () => {
    const client = createHttpUserPortalClient({
      cognitoLoginEnabled: true,
      cognitoLogin: async () => ({ accessToken: "tok", expiresAtMs: 1_900_000_000_000 }),
      cognitoReadFetch: async () => meResponse(403),
      cognitoWriteFetch: async () => new Response("{}", { status: 503 }),
    });
    await expect(client.authenticate({
      mode: "password", accountId: "a@example.com", password: "pw", humanVerification,
    })).rejects.toThrow();
  });

  it("flag on: registration sign-up, confirm, provision, session", async () => {
    const cognitoSignUp = vi.fn(async () => {});
    const cognitoConfirmSignUp = vi.fn(async () => {});
    const cognitoWriteFetch = vi.fn(async () => new Response(
      JSON.stringify({ registration: { status: "registered", replayed: false } }),
      { status: 201, headers: { "content-type": "application/json" } },
    ));
    const client = createHttpUserPortalClient({
      cognitoLoginEnabled: true,
      cognitoSignUp,
      cognitoConfirmSignUp,
      cognitoLogin: async () => ({ accessToken: "tok", expiresAtMs: 1_900_000_000_000 }),
      cognitoReadFetch: async () => meResponse(),
      cognitoWriteFetch,
    });
    const challenge = await client.requestRegistrationEmailVerification({
      email: "new@example.com", password: "Pw123456!",
    });
    expect(cognitoSignUp).toHaveBeenCalledWith("new@example.com", "Pw123456!");
    expect(challenge.status).toBe("requested");
    const result = await client.registerTrialAccount({
      email: "new@example.com",
      password: "Pw123456!",
      legalAgreement: {
        termsAccepted: true, privacyAccepted: true,
        termsVersion: "2026-07-02", privacyVersion: "2026-07-02",
      },
      emailVerification: { verificationRef: challenge.verificationRef, code: "123456" },
    });
    expect(cognitoConfirmSignUp).toHaveBeenCalledWith("new@example.com", "123456");
    expect(cognitoWriteFetch).toHaveBeenCalledWith(
      "/api/write/v1/me/registration/provision", "tok",
      expect.stringMatching(/^registration-provision-/),
      { email: "new@example.com" },
    );
    expect(result.status).toBe("registered");
    expect(result.session.userRef).toBe("acct-synth-1");
  });

  it("flag on: restore uses refresh + /me; logout clears without BWH", async () => {
    const fetchFn = vi.fn(async () => { throw new Error("bwh_must_not_be_called"); });
    const cognitoClearSession = vi.fn();
    const client = createHttpUserPortalClient({
      fetchFn: fetchFn as never,
      cognitoLoginEnabled: true,
      cognitoStoredEmail: () => "a@example.com",
      cognitoRefresh: async () => ({ accessToken: "tok2", expiresAtMs: 1_900_000_000_000 }),
      cognitoReadFetch: async () => meResponse(),
      cognitoClearSession,
    });
    const restored = await client.restoreSession?.();
    expect(restored?.userRef).toBe("acct-synth-1");
    await client.logout?.({ sessionRef: "unused" });
    expect(cognitoClearSession).toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("flag off: password login still uses BWH session endpoint", async () => {
    const calls: string[] = [];
    const fetchFn = vi.fn(async (input: string) => {
      calls.push(String(input));
      return new Response(JSON.stringify({
        session: {
          sessionRef: `portalctx_${"a".repeat(64)}`,
          transport: "cookie",
          expiresAt: "2027-01-01T00:00:00.000Z",
          issuedAt: "2026-12-08T00:00:00.000Z",
          userRef: "acct-synth-1",
          displayName: "a@example.com",
          authMethod: "password",
          status: "active",
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const cognitoLogin = vi.fn(async () => { throw new Error("cognito_must_not_be_called"); });
    const client = createHttpUserPortalClient({
      fetchFn: fetchFn as never,
      cognitoLoginEnabled: false,
      cognitoLogin,
    });
    const session = await client.authenticate({
      mode: "password", accountId: "a@example.com", password: "pw", humanVerification,
    });
    expect(cognitoLogin).not.toHaveBeenCalled();
    expect(calls.some((url) => url.includes("/api/portal/password/session"))).toBe(true);
    expect(session.userRef).toBe("acct-synth-1");
  });
});

describe("portal cognito business surface (flag on, no BWH)", () => {
  function flagOnClient(readBodies: Record<string, unknown>) {
    const fetchFn = vi.fn(async () => { throw new Error("bwh_must_not_be_called"); });
    const cognitoReadFetch = vi.fn(async (path: string) => {
      if (path === "/api/read/v1/me") return meResponse();
      const body = readBodies[path];
      return new Response(JSON.stringify(body ?? {}), {
        status: body === undefined ? 404 : 200,
        headers: { "content-type": "application/json" },
      });
    });
    const client = createHttpUserPortalClient({
      fetchFn: fetchFn as never,
      cognitoLoginEnabled: true,
      cognitoLogin: async () => ({ accessToken: "tok", expiresAtMs: 1_900_000_000_000 }),
      cognitoReadFetch,
    });
    return { client, fetchFn, cognitoReadFetch };
  }
  async function login(client: ReturnType<typeof flagOnClient>["client"]): Promise<PortalSession> {
    const result = await client.authenticate({
      mode: "password", accountId: "a@example.com", password: "pw", humanVerification,
    });
    if (result.status !== "authenticated_preview") {
      throw new Error(`expected authenticated session, got ${result.status}`);
    }
    return result;
  }

  it("reads go through BFF: entitlements, ads consent, wallet, referral", async () => {
    const { client, fetchFn, cognitoReadFetch } = flagOnClient({
      "/api/read/v1/me/entitlements": { entitlements: [{
        id: "ent-1", plan: "monthly_basic", status: "active",
        validFrom: "2026-12-01T00:00:00.000Z", validUntil: "2027-01-01T00:00:00.000Z",
        maxDevices: 3, trafficLimitBytes: 100 * 1024 ** 3,
        createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
      }, {
        id: "ent-2", plan: "monthly_plus", status: "active",
        validFrom: "2026-12-01T00:00:00.000Z", validUntil: "2027-01-01T00:00:00.000Z",
        maxDevices: 3, trafficLimitBytes: 0,
        createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
      }] },
      "/api/read/v1/me/usage": { usage: [{
        entitlementId: "ent-1", uploadBytes: 1024, downloadBytes: 2048,
        totalBytes: 3072, lastObservedAt: "2026-12-09T12:54:32.000Z",
      }, {
        entitlementId: "ent-2", uploadBytes: 4096, downloadBytes: 8192,
        totalBytes: 12288, lastObservedAt: "2026-12-09T12:54:32.000Z",
      }], quotas: [] },
      "/api/read/v1/me/ads-consent": { consent: null },
      "/api/read/v1/me/subscription/requests": { items: [{
        id: "req-1", portalUserRef: "acct-synth-1", plan: "monthly",
        clientTarget: "clash", durationDays: 30, quantity: 1,
        status: "delivered", nextAction: "user_can_use_access",
        submittedAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        expiresAt: "2027-01-01T00:00:00.000Z",
        validUntil: "2027-01-01T00:00:00.000Z",
        entitlementRef: "ent-1", accessGrantRef: "grant-1",
      }] },
      "/api/read/v1/me/wallet": {
        wallet: { ref: "w-1", status: "active", version: 2, createdAt: "x", updatedAt: "y" },
        balances: [
          { coinType: "paid_coins", availableUnits: 10, heldUnits: 1 },
          { coinType: "bonus_coins", availableUnits: 5, heldUnits: 0 },
        ],
      },
      "/api/read/v1/me/referral/performance": { performance: {
        registrations: 2, firstRechargeConversions: 1,
        creditedFirstRechargeCoins: 3, pendingRewardCoins: 0,
        availableRewardCoins: 3, reversedRewardCoins: 0,
        conversionRate: 0.5, reconciliationRequired: false,
      } },
    });
    const session = await login(client);
    expect(session.sessionRef).toBe("cognito_read_only");
    const state = await client.fetchCurrentState({ userRef: session.userRef, sessionRef: session.sessionRef });
    expect(state.accountEntitlements?.[0]).toMatchObject({ entitlementRef: "ent-1", usable: true });
    expect(state.subscriptionRequests!).toHaveLength(1);
    expect(state.subscriptionRequests![0]).toMatchObject({
      requestRef: "req-1", lifecycle: "active",
    });
    expect(state.subscriptionRequests![0].subscriptionUrl).toBeUndefined();
    expect(state.accountEntitlements?.[0]?.usage).toEqual({
      uploadBytes: 1024, downloadBytes: 2048, usedBytes: 3072,
      updatedAt: "2026-12-09T12:54:32.000Z",
    });
    // Limit 0 is unlimited, not unusable: its usage must surface too.
    expect(state.accountEntitlements?.[1]).toMatchObject({ entitlementRef: "ent-2", usable: true });
    expect(state.accountEntitlements?.[1]?.usage?.usedBytes).toBe(12288);
    const consent = await client.adsConsent!.getConsent({ sessionRef: session.sessionRef! });
    expect(consent.decision).toBe("unknown");
    const wallet = await client.wallet.getSummary({ sessionRef: session.sessionRef! });
    expect(wallet).toMatchObject({ status: "active", spendableUnits: 15, heldUnits: 1 });
    const performance = await client.referral.getPerformance({ sessionRef: session.sessionRef! });
    expect(performance.registrations).toBe(2);
    const model = await client.commerceModel.getCommerceModel({ sessionRef: session.sessionRef! });
    expect(model).toBe("legacy");
    expect(fetchFn).not.toHaveBeenCalled();
    expect(cognitoReadFetch.mock.calls.map((call) => call[0])).toContain("/api/read/v1/me/wallet");
  });

  it("recharge offers and wallet ledger load through BFF projections", async () => {
    const { client, fetchFn, cognitoReadFetch } = flagOnClient({
      "/api/read/v1/recharge/offers": { offers: [{
        offerRef: "recharge-10", coinUnits: 10, currency: "CNY", amountMinor: 1000,
        provider: "xsd", quoteVersion: 1, paidCoinUnits: 10, currencyExponent: 2,
        paymentMethods: ["alipay"],
      }] },
      "/api/read/v1/me/recharge/orders": { recharges: [{
        orderRef: "pay-1", offerRef: "recharge-10", quoteVersion: 1,
        expectedPaidCoinUnits: 10, amountMinor: 1000, currency: "CNY",
        currencyExponent: 2, adapterKey: "xsd_v1", paymentMethod: "alipay",
        status: "credited", providerOrderRef: null, nextAction: null,
        walletOperationRef: null, walletLotRef: null,
        expiresAt: "2026-12-09T00:15:00.000Z",
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:00:00.000Z",
      }] },
      "/api/read/v1/me/wallet/ledger?limit=25": {
        entries: [{
          entryRef: "led-1", operation: "credit", coinType: "paid_coins",
          amountUnits: 10, orderRef: "ord-1", sourceType: "recharge",
          resultingWalletVersion: 2, resultingWalletStatus: "active",
          occurredAt: "2026-12-09T00:00:00.000Z",
        }],
        nextCursor: null,
      },
    });
    const session = await login(client);
    const offers = await client.recharge.listOffers({ sessionRef: session.sessionRef! });
    expect(offers).toEqual([{
      offerRef: "recharge-10", quoteVersion: 1, paidCoinUnits: 10,
      amountMinor: 1000, currency: "CNY", currencyExponent: 2,
      paymentMethods: ["alipay"],
    }]);
    const orders = await client.recharge.listOrders({ sessionRef: session.sessionRef! });
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ orderRef: "pay-1", status: "credited" });
    const ledger = await client.wallet.listLedger({ sessionRef: session.sessionRef!, limit: 25 });
    expect(ledger.entries[0]).toMatchObject({
      entryRef: "led-1", category: "credit", coinType: "paid_coins",
      amountUnits: 10, totalDeltaUnits: 10, relatedOrderRef: "ord-1",
    });
    expect(ledger.nextCursor).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(cognitoReadFetch.mock.calls.map((call) => call[0])).toContain("/api/read/v1/recharge/offers");
  });

  it("writes and unmapped reads fail closed locally, no BWH call", async () => {
    const { client, fetchFn, cognitoReadFetch } = flagOnClient({});
    const session = await login(client);
    const ref = session.sessionRef!;
    await expect(client.createPaymentCheckout({
      userRef: session.userRef, sessionRef: ref, planId: "monthly_basic",
    } as never)).rejects.toThrow(/暂不可用/);
    await expect(client.fetchSecurityState!({ sessionRef: ref })).rejects.toThrow(/暂不可用/);
    await expect(client.fetchCurrentResource!({ sessionRef: ref })).rejects.toThrow(/暂不可用/);
    await expect(client.adsConsent!.setConsent({ sessionRef: ref, adUserData: true }))
      .rejects.toThrow(/暂不可用/);
    await expect(client.registerTrialAccount!({} as never)).rejects.toThrow();
    // Referral link is a mapped money write: it reaches the BFF write
    // proxy (mocked fetch rejects), never a BWH referral path.
    await expect(client.referral.createLink({ sessionRef: ref })).rejects.toThrow();
    await expect(client.commerce.createOrder({ sessionRef: ref } as never)).rejects.toThrow();
    expect((fetchFn.mock.calls as unknown[][]).map((call) => call[0])).toEqual(["/api/write/v1/me/referral/link"]);
    // Only the login /me read reached the BFF.
    expect(cognitoReadFetch.mock.calls.map((call) => call[0])).toEqual(["/api/read/v1/me"]);
  });

  it("subscription generate/reveal go through BFF write proxy, no BWH", async () => {
    const fetchFn = vi.fn(async () => { throw new Error("bwh_must_not_be_called"); });
    const cognitoWriteFetch = vi.fn(async (path: string) => new Response(
      JSON.stringify({ request: {
        id: "req-1", portalUserRef: "acct-synth-1", plan: "monthly",
        clientTarget: "clash", durationDays: 30, quantity: 1,
        status: "delivered", nextAction: "user_can_use_access",
        submittedAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        expiresAt: "2027-01-01T00:00:00.000Z",
        validUntil: "2027-01-01T00:00:00.000Z",
        entitlementRef: "ent-1", accessGrantRef: "grant-1",
        subscriptionUrl: "https://sub.example.test/sub/a/synthetic",
      } }),
      { status: 200, headers: { "content-type": "application/json" } }));
    const client = createHttpUserPortalClient({
      fetchFn: fetchFn as never,
      cognitoLoginEnabled: true,
      cognitoLogin: async () => ({ accessToken: "tok", expiresAtMs: 1_900_000_000_000 }),
      cognitoReadFetch: async () => meResponse(),
      cognitoWriteFetch,
    });
    const session = await login(client);
    const generated = await client.applyForSubscription({
      userRef: session.userRef, sessionRef: session.sessionRef,
      planId: "monthly_basic", clientTarget: "clash",
      durationDays: 30, quantity: 1,
    });
    expect(generated.lifecycle).toBe("active");
    expect(generated.subscriptionUrl).toContain("/sub/a/");
    const revealed = await client.revealSubscription({
      userRef: session.userRef, sessionRef: session.sessionRef,
      requestRef: "req-1",
    });
    expect(revealed.subscriptionUrl).toBe(generated.subscriptionUrl);
    expect(cognitoWriteFetch.mock.calls.map((call) => call[0])).toEqual([
      "/api/write/v1/me/subscription/generate",
      "/api/write/v1/me/subscription/reveal",
    ]);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("coins checkout: Worker 201 quote / replayed 200 confirm / domain error normalize", async () => {
    const offer = {
      offerRef: "offer_monthly_50gb", offerVersionRef: "offerversion_1",
      category: "plan", title: { zh: "月付", en: "Monthly" },
      summary: { zh: "每月", en: "Monthly" },
      importantNotices: { zh: ["须知"], en: ["Notice"] }, baseCoinUnits: 20,
      referencePrice: { currency: "CNY", amountMinor: 2000 },
      acceptedCoinTypes: ["paid_coins"],
      delivery: { kind: "subscription_plan", durationDays: 30,
        monthlyTrafficGb: 50, trafficGb: null, neverExpires: false,
        discountBasisPoints: 0 },
    };
    const balances = { bonusCoins: 0, paidCoins: 100, rewardCoins: 0, heldCoins: 0 };
    const quote = { quoteRef: "quote_1", offer, amountUnits: 20,
      appliedDiscountBasisPoints: 0, purchaseAvailability: "available",
      shortfallUnits: 0, allocation: [{ coinType: "paid_coins", amountUnits: 20 }],
      balances: { before: balances,
        after: { ...balances, paidCoins: 80, heldCoins: 20 } },
      expiresAt: "2026-12-09T00:01:00.000Z" };
    const order = { orderRef: "order_1", offer, amountUnits: 20,
      allocation: [{ coinType: "paid_coins", amountUnits: 20 }],
      paymentStatus: "held", cancelUntil: "2026-12-09T00:00:03.000Z",
      fulfillment: { status: "not_requested", safeCode: null },
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z" };
    let confirmCalls = 0;
    const cognitoWriteFetch = vi.fn(async (path: string) => {
      if (path.endsWith("/checkout/quote")) {
        return new Response(JSON.stringify({ quote }), { status: 201 });
      }
      confirmCalls += 1;
      if (confirmCalls === 1) {
        return new Response(JSON.stringify({ order }), { status: 200 });
      }
      return new Response(JSON.stringify(
        { error: { code: "insufficient_coins", message: "x" } }),
        { status: 409 });
    });
    const client = createHttpUserPortalClient({
      cognitoLoginEnabled: true,
      cognitoLogin: async () => ({ accessToken: "tok", expiresAtMs: 1_900_000_000_000 }),
      cognitoReadFetch: async () => meResponse(),
      cognitoWriteFetch,
    });
    const session = await login(client);
    const preview = await client.commerce.previewCheckout({
      sessionRef: session.sessionRef!, offerRef: "offer_monthly_50gb" });
    expect(preview.quoteRef).toBe("quote_1");
    const created = await client.commerce.createOrder({
      sessionRef: session.sessionRef!, quoteRef: "quote_1",
      idempotencyKey: "checkout-key-123456" });
    expect(created.orderRef).toBe("order_1");
    await expect(client.commerce.createOrder({
      sessionRef: session.sessionRef!, quoteRef: "quote_1",
      idempotencyKey: "checkout-key-123456" }))
      .rejects.toMatchObject({ code: "insufficient_coins", retryable: false });
  });

  it("human challenge is local in flag-on mode", async () => {
    const { client, fetchFn } = flagOnClient({});
    const challenge = await client.issueHumanChallenge();
    expect(challenge.challengeId).toMatch(/^local-math-v1:/);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
