// Worker business-takeover read skeleton: Cognito-authenticated
// self-service reads served directly by the Worker against D1.
//
// Architecture (Yi, 2026-12-08): AWS Cognito serves the Worker control
// plane directly — no BWH identity integration, no BWH session bridge.
// The caller presents a Cognito access token; the Worker verifies it
// (cognito-verifier.mjs), resolves the D1 identity binding
// (issuer_ref 'cognito-portal', subject = Cognito sub) to the internal
// account, and only then reads business projections for that account.
//
// Scope honesty: these are read-only projections. No business write path
// is mounted here, and mounting these routes does not mean business
// writes have taken over — writes remain wherever they are until their
// own batch switches. If a business table is absent from the bound D1
// (local slice schema), the route fails closed with 503 instead of
// fabricating an empty result.

import { verifyCognitoAccessToken } from "./cognito-verifier.mjs";
import { verifyIsoBearer } from "./desktop-iso-auth.mjs";
import { authenticateDesktopWebSession } from "./desktop-login-session.mjs";
import { AccountRepository } from "./repositories/account-repository.mjs";
import { IdentityBindingRepository } from "./repositories/identity-binding-repository.mjs";
import { projectOfferRow as projectCatalogOfferRow } from "./write-response-projection.mjs";
import {
  displayCycleUsageFromRollup, usageCycleForBinding,
} from "../../../shared/domain/billing/usage-billing-cycle.mjs";
import {
  currentControlMultiplier, enforcedExtraBytes,
  resolveSlopeBillingConfig, slopeBillingDisclosure,
} from "./slope-billing.mjs";
import { currentReferralPolicy } from "./referral-policy.mjs";
import { rechargeBonusEnabled } from "./recharge-bonus-policy.mjs";
import { findCreditedAggregateSibling } from "./aggregate-pay.mjs";

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function jsonError(status, code, message) {
  return jsonResponse(status, { error: { code, message } });
}

// Returns { account, actor, bindingId } on success or { response }.
// Shared by the read routes and the isolated business write routes so
// both enforce the identical Cognito + binding + active-account gate.
export async function authenticatePortalAccount(request, env, options) {
  if (!env || !env.CONTROL_DB) {
    return { response: jsonError(503, "source_unavailable", "control database binding is not configured") };
  }
  // Desktop web-login session (2026-12-22 contract): an fldt_
  // bearer is the Worker's own revocable desktop session, minted
  // after a portal-confirmed sign-in. Inert unless
  // DESKTOP_WEB_LOGIN_ENABLED=true; a malformed/unknown/expired/
  // revoked fldt_ token is a plain 401 and never falls back to
  // Cognito. Requests without an fldt_ bearer return null here
  // and continue down the iso/Cognito path byte-for-byte
  // unchanged.
  const desktopWeb = await authenticateDesktopWebSession(
    request, env,
    Number.isSafeInteger(options?.nowMs) ? options.nowMs : Date.now());
  if (desktopWeb) return desktopWeb;
  // Isolated-only test login (Yi 2026-12-20): inert unless
  // DESKTOP_GRANT_MODE=isolated with iso bindings present
  // (verifyIsoBearer fails closed otherwise, production path
  // below is unchanged). A valid iso token resolves straight to
  // the configured isolated-database account; no Cognito call,
  // no identity binding read or written.
  const iso = await verifyIsoBearer(
    request, env,
    Number.isSafeInteger(options?.nowMs) ? options.nowMs : Date.now());
  if (iso) {
    let isoAccount;
    try {
      isoAccount = await new AccountRepository(env.CONTROL_DB)
        .findById(iso.accountId);
    } catch {
      return { response: jsonError(503, "source_unavailable", "account source is unavailable") };
    }
    if (!isoAccount) {
      return { response: jsonError(403, "identity_not_bound", "identity is not bound to an account") };
    }
    if (isoAccount.status !== "active") {
      return { response: jsonError(403, "account_not_active", "account is not active") };
    }
    return {
      account: isoAccount,
      actor: { subject: `iso:${iso.username}`, iso: true },
      bindingId: null,
    };
  }
  let actor;
  try {
    actor = await verifyCognitoAccessToken(request, env, "portal", options);
  } catch {
    return { response: jsonError(401, "unauthorized", "a valid access token is required") };
  }
  let resolved;
  try {
    resolved = await new IdentityBindingRepository(env.CONTROL_DB).resolve({
      issuerRef: "cognito-portal",
      subjectRef: actor.subject,
    });
  } catch {
    return { response: jsonError(503, "source_unavailable", "identity binding source is unavailable") };
  }
  if (resolved.outcome !== "resolved") {
    // not_found / ambiguous / account_mismatch all fail closed; the
    // distinction is not exposed to the caller.
    return { response: jsonError(403, "identity_not_bound", "identity is not bound to an account") };
  }
  let account;
  try {
    account = await new AccountRepository(env.CONTROL_DB).findById(resolved.accountRef);
  } catch {
    return { response: jsonError(503, "source_unavailable", "account source is unavailable") };
  }
  if (!account) {
    return { response: jsonError(403, "identity_not_bound", "identity is not bound to an account") };
  }
  if (account.status !== "active") {
    return { response: jsonError(403, "account_not_active", "account is not active") };
  }
  return { account, actor, bindingId: resolved.bindingId };
}

export async function handleMe(request, env, options) {
  if (request.method !== "GET") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const auth = await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth.response;
  return jsonResponse(200, { account: auth.account });
}

export async function handleMyWallet(request, env, options) {
  if (request.method !== "GET") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const auth = await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth.response;
  try {
    const wallet = await env.CONTROL_DB
      .prepare(
        `SELECT wallet_ref, status, version, created_at, updated_at
           FROM platform_coin_wallets
          WHERE account_id = ?`,
      )
      .bind(auth.account.id)
      .first();
    if (!wallet) {
      return jsonResponse(200, { wallet: null, balances: [] });
    }
    const { results } = await env.CONTROL_DB
      .prepare(
        `SELECT coin_type,
                SUM(available_units) AS available_units,
                SUM(held_units) AS held_units,
                SUM(pending_units) AS pending_units
           FROM platform_coin_lots
          WHERE wallet_ref = ?
          GROUP BY coin_type
          ORDER BY coin_type`,
      )
      .bind(wallet.wallet_ref)
      .all();
    return jsonResponse(200, {
      wallet: {
        ref: wallet.wallet_ref,
        status: wallet.status,
        version: Number(wallet.version),
        createdAt: wallet.created_at,
        updatedAt: wallet.updated_at,
      },
      balances: results.map((row) => ({
        coinType: row.coin_type,
        availableUnits: Number(row.available_units ?? 0),
        heldUnits: Number(row.held_units ?? 0),
        // Exposed as-is so clients never synthesize pending=0.
        pendingUnits: Number(row.pending_units ?? 0),
      })),
    });
  } catch {
    return jsonError(503, "business_source_unavailable", "wallet source is unavailable");
  }
}

export async function handleMyEntitlements(request, env, options) {
  if (request.method !== "GET") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const auth = await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth.response;
  try {
    const { results } = await env.CONTROL_DB
      .prepare(
        `SELECT id, plan, status, valid_from, valid_until,
                max_devices, traffic_limit_bytes, created_at, updated_at
           FROM platform_entitlements
          WHERE account_id = ?
          ORDER BY valid_until DESC, id DESC
          LIMIT 50`,
      )
      .bind(auth.account.id)
      .all();
    return jsonResponse(200, {
      entitlements: results.map((row) => ({
        id: row.id,
        plan: row.plan,
        status: row.status,
        validFrom: row.valid_from,
        validUntil: row.valid_until,
        maxDevices: Number(row.max_devices),
        trafficLimitBytes: Number(row.traffic_limit_bytes),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
    });
  } catch {
    return jsonError(503, "business_source_unavailable", "entitlement source is unavailable");
  }
}

// ---------------------------------------------------------------------------
// Identity-sync user read surface (2026-12-08, Yi: register A + sync switch,
// stop before formal switch/deploy). Read-only projections mirroring the
// BWH Portal GET surface that can be served from D1 tables already present
// in the migrated schema. Every handler: GET only, same Cognito -> binding
// -> active internal account gate as /v1/me, account-scoped SQL (catalog
// offers are the only non-account rows and only published versions are
// exposed), safe-column projections only (no digests, idempotency keys,
// provider refs, lease tokens, snapshots, credential/subscription material),
// and missing table/column fails closed 503 -- never fabricated empties.
// Business writes, credential delivery (access-requests/resources/
// subscription links), security/TOTP state, and config-derived offers
// (recharge offers, commerce model) are deliberately NOT mounted here.
// ---------------------------------------------------------------------------

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function parseListQuery(request) {
  const url = new URL(request.url);
  for (const key of url.searchParams.keys()) {
    if (key !== "limit") return null;
  }
  const raw = url.searchParams.get("limit");
  if (raw === null) return 50;
  if (!/^[1-9]\d{0,2}$/.test(raw)) return null;
  const limit = Number(raw);
  return limit <= 100 ? limit : null;
}

function hasNoQuery(request) {
  return [...new URL(request.url).searchParams.keys()].length === 0;
}

// Shared GET + auth + error shell. `run(auth)` returns a Response; any
// thrown D1 error (missing table/column, unavailable source) is 503.
async function readRoute(request, env, options, run) {
  if (request.method !== "GET") {
    return jsonError(405, "method_not_allowed", "method not allowed");
  }
  const auth = await authenticatePortalAccount(request, env, options);
  if (auth.response) return auth.response;
  try {
    return await run(auth);
  } catch {
    return jsonError(503, "business_source_unavailable", "business source is unavailable");
  }
}

const num = (v) => (v === null || v === undefined ? null : Number(v));

export async function handleMyWalletLedger(request, env, options) {
  return readRoute(request, env, options, async (auth) => {
    const url = new URL(request.url);
    const keys = [...url.searchParams.keys()];
    if (keys.some((k) => !["limit", "afterOccurredAt", "afterEntryRef"].includes(k))) {
      return jsonError(400, "invalid_query", "query is invalid");
    }
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? 50
      : /^[1-9]\d{0,2}$/.test(rawLimit) && Number(rawLimit) <= 100
        ? Number(rawLimit) : null;
    const afterOccurredAt = url.searchParams.get("afterOccurredAt");
    const afterEntryRef = url.searchParams.get("afterEntryRef");
    if (limit === null || (afterOccurredAt === null) !== (afterEntryRef === null)
        || (afterOccurredAt !== null
          && (Number.isNaN(Date.parse(afterOccurredAt))
            || new Date(afterOccurredAt).toISOString() !== afterOccurredAt
            || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(afterEntryRef)))) {
      return jsonError(400, "invalid_query", "query is invalid");
    }
    const wallet = await env.CONTROL_DB
      .prepare(`SELECT wallet_ref FROM platform_coin_wallets WHERE account_id = ?`)
      .bind(auth.account.id).first();
    if (!wallet) return jsonResponse(200, { entries: [], nextCursor: null });
    const cursorClause = afterOccurredAt === null ? ""
      : `AND (ledger.occurred_at < ? OR (ledger.occurred_at = ? AND ledger.entry_ref < ?))`;
    const binds = afterOccurredAt === null
      ? [wallet.wallet_ref, limit + 1]
      : [wallet.wallet_ref, afterOccurredAt, afterOccurredAt, afterEntryRef, limit + 1];
    const { results } = await env.CONTROL_DB
      .prepare(
        `SELECT ledger.entry_ref, ledger.operation, ledger.amount_units,
                ledger.order_ref, ledger.source_type,
                ledger.resulting_wallet_version, ledger.resulting_wallet_status,
                ledger.occurred_at, lot.coin_type
           FROM platform_coin_ledger_entries ledger
           JOIN platform_coin_lots lot ON lot.lot_ref = ledger.lot_ref
          WHERE ledger.wallet_ref = ? ${cursorClause}
          ORDER BY ledger.occurred_at DESC, ledger.entry_ref DESC LIMIT ?`,
      ).bind(...binds).all();
    const page = results.slice(0, limit);
    const last = page[page.length - 1];
    return jsonResponse(200, {
      entries: page.map((r) => ({
        entryRef: r.entry_ref, operation: r.operation,
        coinType: r.coin_type,
        amountUnits: num(r.amount_units), orderRef: r.order_ref,
        sourceType: r.source_type,
        resultingWalletVersion: num(r.resulting_wallet_version),
        resultingWalletStatus: r.resulting_wallet_status,
        occurredAt: r.occurred_at,
      })),
      nextCursor: results.length > limit && last
        ? { afterOccurredAt: last.occurred_at, afterEntryRef: last.entry_ref }
        : null,
    });
  });
}

// Catalog reads carry the full Portal offer contract (the strict client
// parser shares the checkout quote/order offer projection); a flat
// titleZh/deliveryKind shape fails closed in the client and the whole
// marketplace (month/year plans included) disappears.
const OFFER_COLUMNS = `offer_ref, offer_version_ref, version, category,
  title_zh, title_en, summary_zh, summary_en,
  important_notices_zh_json, important_notices_en_json, base_coin_units,
  reference_currency, reference_amount_minor, accepted_coin_types_json,
  delivery_kind, duration_days, monthly_traffic_gb, traffic_gb,
  never_expires, discount_basis_points`;
function projectOfferRow(r) {
  const offer = projectCatalogOfferRow(r);
  if (!offer) throw new Error("offer projection unavailable");
  return offer;
}

export async function handleCatalogOffers(request, env, options) {
  return readRoute(request, env, options, async () => {
    if (!hasNoQuery(request)) return jsonError(400, "invalid_query", "query is invalid");
    const { results } = await env.CONTROL_DB
      .prepare(
        `SELECT ${OFFER_COLUMNS} FROM platform_coin_commerce_offer_versions
          WHERE status = 'published'
            AND version = (SELECT MAX(version)
                             FROM platform_coin_commerce_offer_versions v2
                            WHERE v2.offer_ref = platform_coin_commerce_offer_versions.offer_ref
                              AND v2.status = 'published')
          ORDER BY offer_ref LIMIT 100`,
      ).bind().all();
    // The Portal offer-list parser is exact-shape: the top level must
    // be exactly { offers }. Any additive top-level field fails the
    // whole catalog closed in the client (commerce_request_failed) —
    // the marketplace and the gift-card mall both read through
    // listOffers. #1236's slopeBilling disclosure rode here and took
    // both shops down (2026-12-31 hotfix); slope disclosure must
    // never ride this response again.
    return jsonResponse(200, { offers: results.map(projectOfferRow) });
  });
}

export async function handleCatalogOffer(request, env, options, offerRef) {
  return readRoute(request, env, options, async () => {
    if (!hasNoQuery(request) || !REF_RE.test(offerRef ?? "")) {
      return jsonError(400, "invalid_query", "query is invalid");
    }
    const row = await env.CONTROL_DB
      .prepare(
        `SELECT ${OFFER_COLUMNS} FROM platform_coin_commerce_offer_versions
          WHERE offer_ref = ? AND status = 'published'
          ORDER BY version DESC LIMIT 1`,
      ).bind(offerRef).first();
    if (!row) return jsonError(404, "offer_not_found", "offer not found");
    return jsonResponse(200, { offer: projectOfferRow(row) });
  });
}

// Commerce order reads carry the full Portal order contract (nested
// offer snapshot without the internal version field, allocation,
// fulfillment from the command row, nextCursor page shape); the flat
// orderRef/offerVersionRef shape fails closed in the strict client
// parser, which also breaks the owned-data-packs list.
const ORDER_COLUMNS = `o.order_ref, o.amount_units, o.offer_snapshot_json,
  o.allocation_snapshot_json, o.payment_status, o.cancel_until,
  o.created_at, o.updated_at,
  c.status AS fulfillment_status, c.safe_failure_code AS fulfillment_safe_code,
  ps.kind AS plan_switch_kind, ps.credit_units AS plan_switch_credit_units,
  ps.charge_units AS plan_switch_charge_units,
  ps.effective_at AS plan_switch_effective_at,
  ps.cancels_switch_ref AS plan_switch_cancels_switch_ref`;
const ORDER_FROM = `FROM platform_coin_commerce_orders o
  LEFT JOIN platform_coin_commerce_fulfillment_commands c
    ON c.order_ref = o.order_ref AND c.account_id = o.account_id
  LEFT JOIN platform_coin_commerce_plan_switch_quotes ps
    ON ps.quote_ref = o.quote_ref AND ps.account_id = o.account_id`;
function projectOrderRow(r) {
  const snapshot = JSON.parse(r.offer_snapshot_json);
  const allocation = JSON.parse(r.allocation_snapshot_json);
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)
      || !Array.isArray(allocation)) {
    throw new Error("order projection unavailable");
  }
  const { version: _version, ...offer } = snapshot;
  return {
    orderRef: r.order_ref, offer,
    amountUnits: num(r.amount_units), allocation,
    paymentStatus: r.payment_status, cancelUntil: r.cancel_until,
    // Mirror the write projection: a captured order whose delivery
    // command row does not exist yet is pending delivery, never
    // not_requested (the strict client rejects captured + not_requested,
    // which froze the purchase popup on "settling" after delivery).
    fulfillment: r.fulfillment_status
      ? { status: r.fulfillment_status, safeCode: r.fulfillment_safe_code ?? null }
      : r.payment_status === "captured"
        ? { status: "pending", safeCode: null }
        : { status: "not_requested", safeCode: null },
    createdAt: r.created_at, updatedAt: r.updated_at,
    // Plan-switch orders legitimately charge more than the target
    // offer's base price (prorated upgrade); the strict client only
    // accepts amountUnits > baseCoinUnits when planSwitch is present.
    // Omitting it made one real upgrade order unparseable client-side.
    ...(r.plan_switch_kind ? {
      planSwitch: {
        kind: r.plan_switch_kind,
        creditUnits: num(r.plan_switch_credit_units),
        chargeUnits: num(r.plan_switch_charge_units),
        effectiveAt: r.plan_switch_effective_at ?? null,
        cancelsPendingDowngrade: r.plan_switch_cancels_switch_ref != null,
      },
    } : {}),
  };
}

export async function handleMyCommerceOrders(request, env, options) {
  return readRoute(request, env, options, async (auth) => {
    const url = new URL(request.url);
    const keys = [...url.searchParams.keys()];
    if (keys.some((k) => !["limit", "afterCreatedAt", "afterOrderRef"].includes(k))) {
      return jsonError(400, "invalid_query", "query is invalid");
    }
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? 50
      : /^[1-9]\d{0,2}$/.test(rawLimit) && Number(rawLimit) <= 100
        ? Number(rawLimit) : null;
    const afterCreatedAt = url.searchParams.get("afterCreatedAt");
    const afterOrderRef = url.searchParams.get("afterOrderRef");
    if (limit === null || (afterCreatedAt === null) !== (afterOrderRef === null)
        || (afterCreatedAt !== null
          && (Number.isNaN(Date.parse(afterCreatedAt))
            || new Date(afterCreatedAt).toISOString() !== afterCreatedAt
            || !REF_RE.test(afterOrderRef)))) {
      return jsonError(400, "invalid_query", "query is invalid");
    }
    const cursorClause = afterCreatedAt === null ? ""
      : `AND (o.created_at < ? OR (o.created_at = ? AND o.order_ref < ?))`;
    const binds = afterCreatedAt === null
      ? [auth.account.id, limit + 1]
      : [auth.account.id, afterCreatedAt, afterCreatedAt, afterOrderRef, limit + 1];
    const { results } = await env.CONTROL_DB
      .prepare(
        `SELECT ${ORDER_COLUMNS} ${ORDER_FROM}
          WHERE o.account_id = ? ${cursorClause}
          ORDER BY o.created_at DESC, o.order_ref DESC LIMIT ?`,
      ).bind(...binds).all();
    const page = results.slice(0, limit);
    const last = page[page.length - 1];
    // Per-row tolerance: one legacy order whose snapshot shape no
    // longer parses must not 503 the whole list (it froze both the
    // owned-data-packs list and the order history). Bad rows are
    // skipped and counted in the log only; the log carries only the
    // failure class, never snapshot contents or account identifiers.
    // The count must NOT ride the response: the top-level key set is
    // contractual — the mobile client's orderPageProjection accepts
    // exactly {orders, nextCursor} and rejects the whole page on any
    // extra key (#1221's additive `skipped` field broke the mobile
    // order history for every signed-in user from 2026-12-31 until
    // this fix; the desktop Portal accepts both shapes, so dropping
    // the field is safe there). Keep the keys exactly these two.
    const orders = [];
    let skipped = 0;
    for (const row of page) {
      try {
        orders.push(projectOrderRow(row));
      } catch (error) {
        skipped += 1;
        console.warn("commerce_order_projection_skipped", JSON.stringify({
          reason: error instanceof SyntaxError ? "snapshot_parse_failed"
            : "snapshot_shape_invalid",
        }));
      }
    }
    if (skipped > 0) {
      console.warn("commerce_order_projection_skipped_summary", JSON.stringify({
        skipped,
        returned: orders.length,
      }));
    }
    return jsonResponse(200, {
      orders,
      nextCursor: results.length > limit && last
        ? { afterCreatedAt: last.created_at, afterOrderRef: last.order_ref }
        : null,
    });
  });
}

export async function handleMyCommerceOrder(request, env, options, orderRef) {
  return readRoute(request, env, options, async (auth) => {
    if (!hasNoQuery(request) || !REF_RE.test(orderRef ?? "")) {
      return jsonError(400, "invalid_query", "query is invalid");
    }
    // Account-scoped: another account's order is indistinguishable from absent.
    const row = await env.CONTROL_DB
      .prepare(
        `SELECT ${ORDER_COLUMNS} ${ORDER_FROM}
          WHERE o.account_id = ? AND o.order_ref = ?`,
      ).bind(auth.account.id, orderRef).first();
    if (!row) return jsonError(404, "order_not_found", "order not found");
    return jsonResponse(200, { order: projectOrderRow(row) });
  });
}

const RECHARGE_COLUMNS = `payment_order_ref, offer_ref, quote_version,
  expected_paid_coin_units, expected_bonus_coin_units, amount_minor, currency, currency_exponent,
  adapter_key, payment_method, status, provider_order_ref,
  wallet_operation_ref, wallet_lot_ref, expires_at, created_at, updated_at`;
// Full Portal recharge order contract: the client parses list/detail
// orders with the same strict projection as create/capture responses.
// nextAction stays null on reads (entry URLs are transient, never stored).
// Historical unpaid orders past expires_at read as expired (BWH
// coordinator publicOrder semantics); without this a loaded
// entry_ready/pending row stays non-terminal forever and blocks a
// fresh recharge in the Portal dialog.
function projectRechargeRow(r, bonusEnabled = false) {
  const expired = ["created", "entry_ready", "pending"].includes(r.status)
    && Date.parse(r.expires_at) <= Date.now();
  return {
    orderRef: r.payment_order_ref, offerRef: r.offer_ref,
    quoteVersion: num(r.quote_version),
    expectedPaidCoinUnits: num(r.expected_paid_coin_units),
    // 0055: the pinned bonus snapshot rides the projection ONLY
    // while RECHARGE_BONUS_ENABLED is on. With the switch off the
    // order must stay byte-equivalent to the pre-0055 17-field
    // contract: the mobile/Android clients parse orders with an
    // exact key set, so a present-but-zero 18th key fails every
    // recharge read on those clients (v234 regression). The
    // snapshot itself stays pinned in the stored row either way.
    ...(bonusEnabled ? {
      expectedBonusCoinUnits: r.expected_bonus_coin_units == null
        ? 0 : num(r.expected_bonus_coin_units),
    } : {}),
    amountMinor: num(r.amount_minor), currency: r.currency,
    currencyExponent: num(r.currency_exponent),
    adapterKey: r.adapter_key, paymentMethod: r.payment_method,
    status: expired ? "expired" : r.status,
    // diag-* is failure diagnostics, not a provider identity (#1171 P1).
    providerOrderRef: typeof r.provider_order_ref === "string"
      && r.provider_order_ref.startsWith("diag-")
      ? null : r.provider_order_ref ?? null,
    nextAction: null, walletOperationRef: r.wallet_operation_ref ?? null,
    walletLotRef: r.wallet_lot_ref ?? null,
    expiresAt: r.expires_at, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

export async function handleMyRechargeOrders(request, env, options) {
  return readRoute(request, env, options, async (auth) => {
    const limit = parseListQuery(request);
    if (limit === null) return jsonError(400, "invalid_query", "query is invalid");
    const { results } = await env.CONTROL_DB
      .prepare(
        `SELECT ${RECHARGE_COLUMNS} FROM platform_payment_orders
          WHERE account_id = ? ORDER BY created_at DESC, payment_order_ref DESC LIMIT ?`,
      ).bind(auth.account.id, limit).all();
    const bonusEnabled = rechargeBonusEnabled(env);
    return jsonResponse(200, {
      recharges: results.map((row) => projectRechargeRow(row, bonusEnabled)),
    });
  });
}

export async function handleMyRechargeOrder(request, env, options, orderRef) {
  return readRoute(request, env, options, async (auth) => {
    if (!hasNoQuery(request) || !REF_RE.test(orderRef ?? "")) {
      return jsonError(400, "invalid_query", "query is invalid");
    }
    const row = await env.CONTROL_DB
      .prepare(
        `SELECT ${RECHARGE_COLUMNS} FROM platform_payment_orders
          WHERE account_id = ? AND payment_order_ref = ?`,
      ).bind(auth.account.id, orderRef).first();
    if (!row) return jsonError(404, "order_not_found", "order not found");
    // Aggregate QR scans pay a sibling order, not this one; the
    // Portal polls this detail read for credited. Report a
    // credited exact-chain sibling under the tracked orderRef
    // (sibling payment method / wallet refs, same offer) so
    // settlement feedback completes (#1182 P1). No sibling or
    // none credited: the original row, unchanged.
    if (row.status !== "credited") {
      const sibling = await findCreditedAggregateSibling(
        env, auth.account.id, orderRef);
      if (sibling) {
        return jsonResponse(200, { recharge: { order: projectRechargeRow(
          { ...sibling, payment_order_ref: orderRef },
          rechargeBonusEnabled(env)) } });
      }
    }
    return jsonResponse(200, { recharge: { order: projectRechargeRow(
      row, rechargeBonusEnabled(env)) } });
  });
}

export async function handleMyReferralProfile(request, env, options) {
  return readRoute(request, env, options, async (auth) => {
    if (!hasNoQuery(request)) return jsonError(400, "invalid_query", "query is invalid");
    const row = await env.CONTROL_DB
      .prepare(`SELECT code, status FROM platform_referral_profiles WHERE account_id = ?`)
      .bind(auth.account.id).first();
    // Mirrors BWH profile(): no profile yet is eligible with no link;
    // creating the link stays a business write and is not mounted here.
    // The strict client contract requires policy/attributionDays on
    // every profile read (same current-policy truth as POST link);
    // no current policy projects as null/null, never omitted fields.
    const policy = await currentReferralPolicy(
      env.CONTROL_DB, new Date().toISOString());
    return jsonResponse(200, {
      profile: {
        eligible: row?.status !== "disabled",
        linkPath: row?.status === "active" ? `/r/${row.code}` : null,
        policy,
        attributionDays: policy?.attributionDays ?? null,
      },
    });
  });
}

export async function handleMyReferralPerformance(request, env, options) {
  return readRoute(request, env, options, async (auth) => {
    if (!hasNoQuery(request)) return jsonError(400, "invalid_query", "query is invalid");
    const reg = await env.CONTROL_DB
      .prepare(`SELECT COUNT(*) AS n FROM platform_referral_bindings WHERE referrer_id = ?`)
      .bind(auth.account.id).first();
    const agg = await env.CONTROL_DB
      .prepare(
        `SELECT COUNT(*) AS conversions,
                COALESCE(SUM(o.paid_units), 0) AS credited,
                COALESCE(SUM(l.pending_units), 0) AS pending,
                COALESCE(SUM(l.available_units), 0) AS available,
                COALESCE(SUM(a.reversed_units), 0) AS reversed,
                COALESCE(SUM(CASE WHEN a.status IN
                  ('reconciliation_required', 'policy_missing') THEN 1 ELSE 0 END), 0)
                  AS reconciliation
           FROM platform_referral_origins o
           JOIN platform_referral_accruals a ON a.account_id = o.account_id
           LEFT JOIN platform_coin_lots l ON l.lot_ref = a.reward_lot_ref
          WHERE o.referrer_id = ?`,
      ).bind(auth.account.id).first();
    const registrations = num(reg?.n) ?? 0;
    const conversions = num(agg?.conversions) ?? 0;
    return jsonResponse(200, {
      performance: {
        registrations,
        firstRechargeConversions: conversions,
        creditedFirstRechargeCoins: num(agg?.credited) ?? 0,
        pendingRewardCoins: num(agg?.pending) ?? 0,
        availableRewardCoins: num(agg?.available) ?? 0,
        reversedRewardCoins: num(agg?.reversed) ?? 0,
        conversionRate: registrations ? conversions / registrations : 0,
        reconciliationRequired: (num(agg?.reconciliation) ?? 0) > 0,
      },
    });
  });
}

export async function handleMyAdsConsent(request, env, options) {
  return readRoute(request, env, options, async (auth) => {
    if (!hasNoQuery(request)) return jsonError(400, "invalid_query", "query is invalid");
    const row = await env.CONTROL_DB
      .prepare(
        `SELECT decision, ad_user_data, ad_personalization, updated_at
           FROM platform_ads_consent_decisions WHERE account_ref = ?`,
      ).bind(auth.account.id).first();
    return jsonResponse(200, {
      consent: row ? {
        decision: row.decision,
        adUserData: row.ad_user_data === null ? null : Boolean(row.ad_user_data),
        adPersonalization: row.ad_personalization === null
          ? null : Boolean(row.ad_personalization),
        updatedAt: row.updated_at,
      } : null,
    });
  });
}

export async function handleMyPlanSwitches(request, env, options) {
  return readRoute(request, env, options, async (auth) => {
    const limit = parseListQuery(request);
    if (limit === null) return jsonError(400, "invalid_query", "query is invalid");
    const { results } = await env.CONTROL_DB
      .prepare(
        `SELECT switch_ref, entitlement_id, from_offer_version_ref,
                to_offer_version_ref, effective_at, paid_units, status,
                created_at, resolved_at
           FROM platform_scheduled_plan_switches
          WHERE account_id = ? ORDER BY created_at DESC, switch_ref DESC LIMIT ?`,
      ).bind(auth.account.id, limit).all();
    return jsonResponse(200, {
      planSwitches: results.map((r) => ({
        switchRef: r.switch_ref, entitlementId: r.entitlement_id,
        fromOfferVersionRef: r.from_offer_version_ref,
        toOfferVersionRef: r.to_offer_version_ref,
        effectiveAt: r.effective_at, paidUnits: num(r.paid_units),
        status: r.status, createdAt: r.created_at, resolvedAt: r.resolved_at,
      })),
    });
  });
}

// Plan-switch state for the purchase page (legacy commerce contract
// {current, pendingSwitch, offers}). Worker checkout quotes ordinary
// purchases only -- it does not price upgrade/downgrade switches -- so
// non-current tiers report action "unavailable" with null charges and
// no reason code (the client reads that as ordinary purchase, label
// 购买), and the current tier reports current_renew at the published
// catalog price, which is what the quote charges. Returning the real
// current/pending facts replaces the old fail-closed 503 that made the
// purchase page show 套餐切换状态暂时无法确认 on every load.
const PLAN_SWITCH_TIERS = [
  { offerRef: "offer_plan_30d_50gb_monthly", offerVersionRef: "offerv_plan_30d_50gb_monthly_v1" },
  { offerRef: "offer_plan_30d_100gb_monthly", offerVersionRef: "offerv_plan_30d_100gb_monthly_v1" },
  { offerRef: "offer_plan_365d_200gb_monthly", offerVersionRef: "offerv_plan_365d_200gb_monthly_v1" },
];
export async function handleMyPlanSwitchState(request, env, options) {
  return readRoute(request, env, options, async (auth) => {
    if (!hasNoQuery(request)) return jsonError(400, "invalid_query", "query is invalid");
    const nowIso = new Date().toISOString();
    const entitlement = await env.CONTROL_DB
      .prepare(
        `SELECT plan, valid_until FROM platform_entitlements
          WHERE account_id = ? AND status = 'active'
            AND valid_from <= ? AND valid_until > ?
          ORDER BY valid_until DESC, id DESC LIMIT 1`,
      ).bind(auth.account.id, nowIso, nowIso).first();
    const currentTier = entitlement
      ? PLAN_SWITCH_TIERS.find((t) => t.offerVersionRef === entitlement.plan) ?? null
      : null;
    const scheduled = await env.CONTROL_DB
      .prepare(
        `SELECT to_offer_version_ref, effective_at
           FROM platform_scheduled_plan_switches
          WHERE account_id = ? AND status IN ('scheduled', 'applying')
          ORDER BY switch_ref ASC LIMIT 1`,
      ).bind(auth.account.id).first();
    const pendingTier = scheduled
      ? PLAN_SWITCH_TIERS.find((t) => t.offerVersionRef === scheduled.to_offer_version_ref) ?? null
      : null;
    const { results: published } = await env.CONTROL_DB
      .prepare(
        `SELECT offer_ref, base_coin_units
           FROM platform_coin_commerce_offer_versions
          WHERE status = 'published'
            AND offer_ref IN (${PLAN_SWITCH_TIERS.map(() => "?").join(", ")})
            AND version = (SELECT MAX(version)
                             FROM platform_coin_commerce_offer_versions v2
                            WHERE v2.offer_ref = platform_coin_commerce_offer_versions.offer_ref
                              AND v2.status = 'published')`,
      ).bind(...PLAN_SWITCH_TIERS.map((t) => t.offerRef)).all();
    const priceByRef = new Map(published.map((r) => [r.offer_ref, num(r.base_coin_units)]));
    return jsonResponse(200, {
      current: currentTier
        ? { offerRef: currentTier.offerRef, validUntil: entitlement.valid_until }
        : null,
      pendingSwitch: pendingTier
        ? { toOfferRef: pendingTier.offerRef, effectiveAt: scheduled.effective_at }
        : null,
      offers: PLAN_SWITCH_TIERS.map((tier) => {
        const price = priceByRef.get(tier.offerRef);
        if (currentTier && tier.offerRef === currentTier.offerRef
            && Number.isSafeInteger(price) && price > 0) {
          return {
            offerRef: tier.offerRef, action: "current_renew",
            chargeUnits: price, creditUnits: 0,
            effectiveAt: null, reasonCode: null,
          };
        }
        return {
          offerRef: tier.offerRef, action: "unavailable",
          chargeUnits: null, creditUnits: null,
          effectiveAt: null, reasonCode: null,
        };
      }),
    });
  });
}

const TRANSITION_COLUMNS = `transition_ref, order_ref, offer_version_ref,
  commercial_model, flow_kind, amount_units, scheduled_for,
  expected_valid_until, state, safe_code, settled_at, created_at, updated_at`;
function projectTransitionRow(r) {
  return {
    transitionRef: r.transition_ref, orderRef: r.order_ref,
    offerVersionRef: r.offer_version_ref, commercialModel: r.commercial_model,
    flowKind: r.flow_kind, amountUnits: num(r.amount_units),
    scheduledFor: r.scheduled_for, expectedValidUntil: r.expected_valid_until,
    state: r.state, safeCode: r.safe_code, settledAt: r.settled_at,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

export async function handleMyDeferredTransitions(request, env, options) {
  return readRoute(request, env, options, async (auth) => {
    const limit = parseListQuery(request);
    if (limit === null) return jsonError(400, "invalid_query", "query is invalid");
    const { results } = await env.CONTROL_DB
      .prepare(
        `SELECT ${TRANSITION_COLUMNS} FROM platform_deferred_resource_transitions
          WHERE account_id = ? ORDER BY created_at DESC, transition_ref DESC LIMIT ?`,
      ).bind(auth.account.id, limit).all();
    return jsonResponse(200, { transitions: results.map(projectTransitionRow) });
  });
}

export async function handleMyDeferredTransition(request, env, options, transitionRef) {
  return readRoute(request, env, options, async (auth) => {
    if (!hasNoQuery(request) || !REF_RE.test(transitionRef ?? "")) {
      return jsonError(400, "invalid_query", "query is invalid");
    }
    const row = await env.CONTROL_DB
      .prepare(
        `SELECT ${TRANSITION_COLUMNS} FROM platform_deferred_resource_transitions
          WHERE account_id = ? AND transition_ref = ?`,
      ).bind(auth.account.id, transitionRef).first();
    if (!row) return jsonError(404, "transition_not_found", "transition not found");
    return jsonResponse(200, { transition: projectTransitionRow(row) });
  });
}

export async function handleMyUsage(request, env, options) {
  return readRoute(request, env, options, async (auth) => {
    if (!hasNoQuery(request)) return jsonError(400, "invalid_query", "query is invalid");
    // Aggregated per entitlement only: credential/channel/request refs in
    // the rollup rows are delivery material and never leave the Worker.
    // Current-cycle usage per entitlement: rollups are cumulative, so
    // subtract each row's cycle baseline (monthly quota refresh).
    // Legacy rows without a baseline have unknown cycle usage: they
    // contribute no known bytes and are flagged (cycleUnknown +
    // legacyHistoryBytes) instead of reading as TB-scale current
    // usage. Display isolation only; stored data is untouched.
    const { results: rollupRows } = await env.CONTROL_DB
      .prepare(
        `SELECT r.entitlement_id, r.upload_bytes, r.download_bytes,
                r.total_bytes, r.last_observed_at, r.cycle_started_at,
                r.cycle_baseline_upload_bytes, r.cycle_baseline_download_bytes,
                r.cycle_baseline_total_bytes,
                e.plan, e.valid_from, e.valid_until
           FROM platform_usage_rollups r
           LEFT JOIN platform_entitlements e ON e.id = r.entitlement_id
          WHERE r.account_id = ?
          ORDER BY r.entitlement_id LIMIT 500`,
      ).bind(auth.account.id).all();
    const usageByEntitlement = new Map();
    const nowIso = new Date().toISOString();
    for (const r of rollupRows) {
      const cycle = displayCycleUsageFromRollup(r, {
        plan: r.plan, validFrom: r.valid_from, validUntil: r.valid_until,
      }, nowIso);
      const agg = usageByEntitlement.get(r.entitlement_id) ?? {
        entitlementId: r.entitlement_id, uploadBytes: 0, downloadBytes: 0,
        totalBytes: 0, lastObservedAt: null,
        cycleUnknown: false, legacyHistoryBytes: 0,
        binding: {
          plan: r.plan, validFrom: r.valid_from, validUntil: r.valid_until,
        },
      };
      agg.uploadBytes += cycle.uploadBytes;
      agg.downloadBytes += cycle.downloadBytes;
      agg.totalBytes += cycle.totalBytes;
      agg.cycleUnknown ||= cycle.cycleUnknown;
      agg.legacyHistoryBytes += cycle.legacyHistoryBytes;
      if (!agg.lastObservedAt || r.last_observed_at > agg.lastObservedAt) {
        agg.lastObservedAt = r.last_observed_at;
      }
      usageByEntitlement.set(r.entitlement_id, agg);
    }
    const usage = [...usageByEntitlement.values()].slice(0, 100);
    // Slope billing: totalBytes is the billed caliber (raw +
    // enforced extra, same as quotaView); rawTotalBytes and
    // slopeExtraBytes keep the split visible on the usage page.
    // Shadow rows never add. Pre-0047/fault -> extra 0, raw only.
    const slopeConfig = resolveSlopeBillingConfig(env);
    for (const agg of usage) {
      const extra = await enforcedExtraBytes(env.CONTROL_DB, {
        entitlementId: agg.entitlementId,
        cycleStartedAt: usageCycleForBinding(agg.binding, nowIso)
          ?.startedAt ?? null,
      });
      // Default-off stays byte-identical to the pre-slope shape;
      // the split fields appear once slope billing is on or an
      // enforced extra from a gray period still counts.
      if (extra !== 0 || slopeConfig.mode !== "off") {
        agg.rawTotalBytes = agg.totalBytes;
        agg.slopeExtraBytes = extra;
      }
      agg.totalBytes += extra;
      delete agg.binding;
    }
    const { results: quotas } = await env.CONTROL_DB
      .prepare(
        `SELECT entitlement_id, metric, period, amount, updated_at
           FROM platform_quota_counters
          WHERE account_id = ? ORDER BY entitlement_id, metric, period LIMIT 100`,
      ).bind(auth.account.id).all();
    const slopeControl = await currentControlMultiplier(env.CONTROL_DB);
    return jsonResponse(200, {
      usage,
      slopeBilling: slopeBillingDisclosure({
        config: slopeConfig,
        multiplier: slopeControl?.multiplier ?? null,
        multiplierEnforceable: slopeControl?.enforceable ?? false,
        controlStatus: slopeControl?.status ?? null,
        accountId: auth.account.id,
      }),
      quotas: quotas.map((r) => ({
        entitlementId: r.entitlement_id, metric: r.metric, period: r.period,
        amount: num(r.amount), updatedAt: r.updated_at,
      })),
    });
  });
}
