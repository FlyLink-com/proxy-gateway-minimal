// Admin user coin grant (2027-01-02, Yi: 用户详情抽屉直接赠送
// Coins -- 可输入数量、可选类型、可选过期时间).
//
//   POST /api/admin/platform/user-monitor/accounts/:id/grant-coins
//   { amountUnits, coinType, reason, expiresInDays?, expiresAt?,
//     idempotencyKey? }
//
// The financial fact lands in the coin ledger through the one
// sanctioned credit path (WalletRepository.buildCreditStatements,
// the same builder recharge / giftcard credits use): a new lot of
// source_type 'admin_grant', an operation receipt, a credit origin
// and a ledger entry, in one atomic batch. The operator audit the
// ledger has no columns for (remark, chosen expiry, idempotency
// digest) lands in platform_account_coin_grants (migration 0057)
// in the SAME batch, guarded on the lot having landed, so the audit
// can never claim a grant that did not happen.
//
// Coin types are the wallet's own buckets: 'paid_coins' (never
// expires -- the lots table CHECK forces expires_at NULL) and
// 'bonus_coins' (per-lot expires_at; the generic bonus expiry
// sweep books it expired when due). 'reward_coins' is NOT offered:
// it requires a policy row by schema, it is not an ad-hoc grant.
//
// Bonus expiry input: expiresInDays (one of 30/90/180/365) or an
// explicit expiresAt (ISO, future, at most ~5 years out); with
// neither, the default mirrors the recharge-bonus validity
// constant (90 days). paid_coins rejects any expiry input with
// 400 grant_expiry_not_applicable instead of silently dropping it.
//
// Authorization mirrors the user disable/enable writes exactly
// (shared helpers from admin-user-account-routes.mjs): admin /
// super_admin role or the wallet.write scope, support_agent never,
// fresh MFA within 15 minutes, the ADMIN write gate (default
// closed) and the writer-authority fence inside the credit guard.
// Mounting enables nothing by itself.
//
// Idempotency: the caller sends idempotencyKey (the Admin form
// mints one per dialog open). The receipt UNIQUE on
// (actor_scope, operation_type, idempotency_key_digest) is the
// enforcement; a replay with the same key and the same request
// digest returns the original grant (replayed: true), the same key
// with a different digest is 409 grant_idempotency_conflict.
// Without a key each call is an independent grant (digest derived
// from the grant ref).
//
// Amount guardrail: 1..300 Coins per grant -- 300 is the largest
// tier of the recharge offer catalog, so a single fat-fingered
// grant can never exceed the biggest amount a user can buy in one
// order. Larger grants are split by the operator on purpose.

import { createHash } from "node:crypto";
import {
  AdminRouteError, bareError, exactKeys, fail, jsonResponse, nowIso,
  readJsonBody,
} from "./admin-backend-shared.mjs";
import { markerGuardSql } from "./business-write-gate.mjs";
import { classifyAuthorityBatchFailure } from "./writer-authority.mjs";
import { WalletRepository } from "./repositories/wallet-repository.mjs";
import { RECHARGE_BONUS_VALIDITY_DAYS } from "./recharge-bonus-policy.mjs";
import {
  requireWriteAuth, writeGate,
} from "./admin-user-account-routes.mjs";

const PATH =
  /^\/api\/admin\/platform\/user-monitor\/accounts\/([^/]+)\/grant-coins$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
export const MAX_GRANT_UNITS = 300;
const EXPIRY_DAY_CHOICES = new Set([30, 90, 180, 365]);
const MAX_EXPIRY_MS = 5 * 366 * 86_400_000;
const DAY_MS = 86_400_000;
const ACTOR_SCOPE = "admin_user_grant";
const OPERATION_TYPE = "credit_coins";
const SOURCE_TYPE = "admin_grant";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const digestRef = (prefix, value) => `${prefix}_${sha256(value).slice(0, 24)}`;
const randomRef = (prefix) =>
  `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;

// The global writer-authority guard every wallet credit carries
// (same fragment as giftcardGuard in giftcard-fulfillment.mjs):
// isolation marker for the gate mode + the D1 authority fence at
// the gate epoch, re-checked inside the batch.
function creditGuard(gate) {
  return {
    guardSql: `${markerGuardSql(gate.mode)} AND EXISTS(SELECT 1 FROM platform_writer_authority_global
      WHERE singleton=1 AND authority='D1' AND phase='D1_ACTIVE' AND epoch=?)`,
    guardArgs: [gate.epoch],
  };
}

async function readBody(request) {
  const raw = await request.clone().text();
  if (raw.trim() === "") return {};
  const body = await readJsonBody(request);
  if (!body) fail(400, "invalid_body");
  return body;
}

function parseReason(body) {
  if (typeof body.reason !== "string") fail(400, "invalid_body");
  const reason = body.reason.trim();
  if (reason.length < 1 || reason.length > 200
      || /[\u0000-\u001f\u007f]/.test(reason)) {
    fail(400, "invalid_body");
  }
  return reason;
}

// Resolve the lot expiry for this grant, or fail. Returns an ISO
// string for bonus_coins, null for paid_coins.
function resolveExpiresAt(body, coinType, nowMs) {
  const hasDays = body.expiresInDays !== undefined;
  const hasAt = body.expiresAt !== undefined;
  if (coinType === "paid_coins") {
    if (hasDays || hasAt) fail(400, "grant_expiry_not_applicable");
    return null;
  }
  if (hasDays && hasAt) fail(400, "invalid_body");
  if (hasDays) {
    if (!EXPIRY_DAY_CHOICES.has(body.expiresInDays)) {
      fail(400, "invalid_body");
    }
    return new Date(nowMs + body.expiresInDays * DAY_MS).toISOString();
  }
  if (hasAt) {
    if (typeof body.expiresAt !== "string") fail(400, "invalid_body");
    const ms = Date.parse(body.expiresAt);
    if (!Number.isFinite(ms) || ms <= nowMs || ms - nowMs > MAX_EXPIRY_MS) {
      fail(400, "invalid_body");
    }
    return new Date(ms).toISOString();
  }
  return new Date(nowMs + RECHARGE_BONUS_VALIDITY_DAYS * DAY_MS).toISOString();
}

// Wallet creation mirrors giftcard ensureWallet: a guarded insert
// (authority fence + active account + not-exists) then a re-read;
// a racing creator converges on the account UNIQUE.
async function ensureWallet(db, gate, accountId, at) {
  const repo = new WalletRepository(db);
  const existing = await repo.findWalletByAccount(accountId);
  if (existing) return existing;
  const { guardSql, guardArgs } = creditGuard(gate);
  const walletRef = digestRef("wallet", `admin_grant\0${accountId}`);
  await db.batch([
    db.prepare(
      `INSERT INTO platform_coin_wallets(wallet_ref,account_id,status,version,created_at,updated_at)
        SELECT ?,?,'active',0,?,?
        WHERE (${guardSql})
          AND EXISTS(SELECT 1 FROM platform_accounts WHERE id=? AND status='active')
          AND NOT EXISTS(SELECT 1 FROM platform_coin_wallets WHERE account_id=?)`,
    ).bind(walletRef, accountId, at, at, ...guardArgs, accountId, accountId),
  ]);
  return repo.findWalletByAccount(accountId);
}

async function findReceipt(db, idempotencyDigest) {
  return db.prepare(
    `SELECT operation_ref, request_digest, status, result_ref
       FROM platform_coin_operation_receipts
      WHERE actor_scope=? AND operation_type=?
        AND idempotency_key_digest=?`,
  ).bind(ACTOR_SCOPE, OPERATION_TYPE, idempotencyDigest).first();
}

async function replayResult(db, receipt) {
  const grant = await db.prepare(
    `SELECT grant_ref, account_id, coin_type, amount_units, expires_at
       FROM platform_account_coin_grants WHERE operation_ref=?`,
  ).bind(receipt.operation_ref).first();
  if (!grant) fail(503, "grant_unavailable");
  return jsonResponse(200, {
    accountId: grant.account_id,
    grantRef: grant.grant_ref,
    lotRef: receipt.result_ref,
    operationRef: receipt.operation_ref,
    coinType: grant.coin_type,
    amountUnits: grant.amount_units,
    expiresAt: grant.expires_at,
    replayed: true,
  });
}

async function handleGrant(request, env, options, actor, accountId) {
  if (!REF.test(accountId)) fail(400, "invalid_query");
  const body = await readBody(request);
  if (!exactKeys(body,
    ["amountUnits", "coinType", "reason"],
    ["expiresInDays", "expiresAt", "idempotencyKey"])) {
    fail(400, "invalid_body");
  }
  const amountUnits = body.amountUnits;
  if (typeof amountUnits !== "number" || !Number.isSafeInteger(amountUnits)
      || amountUnits < 1 || amountUnits > MAX_GRANT_UNITS) {
    fail(400, "invalid_body");
  }
  const coinType = body.coinType;
  if (coinType !== "paid_coins" && coinType !== "bonus_coins") {
    fail(400, "invalid_body");
  }
  const reason = parseReason(body);
  const hasKey = body.idempotencyKey !== undefined;
  if (hasKey && (typeof body.idempotencyKey !== "string"
      || !IDEMPOTENCY_KEY.test(body.idempotencyKey))) {
    fail(400, "invalid_body");
  }
  const at = nowIso(options);
  const nowMs = Date.parse(at);
  const expiresAt = resolveExpiresAt(body, coinType, nowMs);

  requireWriteAuth(options, actor);
  const gateResult = await writeGate(env);
  if (gateResult.response) return gateResult.response;
  const gate = gateResult.gate;
  const db = env.CONTROL_DB;

  const account = await db.prepare(
    "SELECT id, status FROM platform_accounts WHERE id = ?",
  ).bind(accountId).first();
  if (!account) fail(404, "account_not_found");

  const grantRef = randomRef("grant");
  const idempotencyDigest = hasKey
    ? sha256(`admin_grant\0${actor.accountRef}\0${body.idempotencyKey}`)
    : sha256(`admin_grant\0${grantRef}`);
  const requestDigest = sha256(JSON.stringify({
    accountId, amountUnits, coinType, expiresAt, reason,
  }));
  if (hasKey) {
    const prior = await findReceipt(db, idempotencyDigest);
    if (prior) {
      if (prior.request_digest !== requestDigest) {
        fail(409, "grant_idempotency_conflict");
      }
      if (prior.status === "succeeded") return replayResult(db, prior);
      fail(409, "grant_in_progress");
    }
  }

  const wallet = await ensureWallet(db, gate, accountId, at);
  if (!wallet) fail(503, "grant_unavailable");
  if (wallet.status !== "active") fail(409, "wallet_unavailable");

  const { guardSql, guardArgs } = creditGuard(gate);
  const credit = new WalletRepository(db).buildCreditStatements({
    wallet: { wallet_ref: wallet.walletRef, version: wallet.version },
    coinType,
    amountUnits,
    availability: "available",
    sourceType: SOURCE_TYPE,
    sourceRef: grantRef,
    sourceDigest: sha256(`credit_origin\0${grantRef}`),
    expiresAt,
    actorScope: ACTOR_SCOPE,
    operationType: OPERATION_TYPE,
    idempotencyDigest,
    requestDigest,
    actorType: "admin",
    actorRef: actor.accountRef,
    guardSql,
    guardArgs,
    at,
  });
  const auditStatement = {
    sql: `INSERT INTO platform_account_coin_grants
        (grant_ref, account_id, wallet_ref, actor_account_ref, coin_type,
         amount_units, expires_at, reason, idempotency_key_digest,
         operation_ref, lot_ref, created_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?
       WHERE (${guardSql})
         AND EXISTS(SELECT 1 FROM platform_coin_lots WHERE lot_ref=?)`,
    args: [
      grantRef, accountId, wallet.walletRef, actor.accountRef, coinType,
      amountUnits, expiresAt, reason, idempotencyDigest,
      credit.operationRef, credit.lotRef, at, ...guardArgs, credit.lotRef,
    ],
  };
  try {
    await db.batch([
      ...credit.statements.map(({ sql, args }) => db.prepare(sql).bind(...args)),
      db.prepare(auditStatement.sql).bind(...auditStatement.args),
    ]);
  } catch (error) {
    const denied = classifyAuthorityBatchFailure(error);
    if (denied) fail(409, denied.code);
    fail(503, "grant_unavailable");
  }
  const receipt = await new WalletRepository(db)
    .findOperationReceiptByRef(credit.operationRef);
  if (!receipt || receipt.status !== "succeeded") {
    fail(503, "grant_unavailable");
  }
  return jsonResponse(200, {
    accountId,
    grantRef,
    lotRef: credit.lotRef,
    operationRef: credit.operationRef,
    coinType,
    amountUnits,
    expiresAt,
    walletVersion: wallet.version + 1,
    replayed: false,
  });
}

// Returns a Response for the grant path, or null when the path is
// not this surface. Mounted from handleAdminBackend after the
// actor is authenticated, next to handleAdminUserAccounts.
export async function handleAdminUserGrants(request, env, options, actor) {
  const { pathname } = new URL(request.url);
  const match = PATH.exec(pathname);
  if (!match) return null;
  try {
    if (request.method !== "POST") return bareError(405, "method_not_allowed");
    let accountId;
    try {
      accountId = decodeURIComponent(match[1]);
    } catch {
      return bareError(400, "invalid_query");
    }
    return await handleGrant(request, env, options, actor, accountId);
  } catch (error) {
    if (error instanceof AdminRouteError) return bareError(error.status, error.code);
    return bareError(503, "grant_unavailable");
  }
}
