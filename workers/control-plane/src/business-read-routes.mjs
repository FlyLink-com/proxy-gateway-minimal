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
import { AccountRepository } from "./repositories/account-repository.mjs";
import { IdentityBindingRepository } from "./repositories/identity-binding-repository.mjs";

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
  const account = await new AccountRepository(env.CONTROL_DB).findById(resolved.accountRef);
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
                SUM(held_units) AS held_units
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
