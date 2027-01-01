// Admin giftcard fulfillment executor + expiry tick (batch 2).
//
// A claimed redemption (status='processing' under a lease) is
// fulfilled in ONE atomic D1 batch together with its credited
// transition, so the grant and the state change land together or
// not at all:
// - coins: WalletRepository.buildCreditStatements (bonus_coins,
//   available, lot expires_at = claim time + 7 days) + complete.
// - subscription: entitlement (queued behind the latest-ending
//   other active entitlement, Yi 2026-12-10 / C1; plan =
//   offerVersionRef) + issuance request (approval_ref =
//   redemption_ref, purpose giftcard_subscription_grant, explicit
//   node_id from the batch, C2) + issued link + portal vehicle
//   (reuse the account's delivered request/tenant and extend its
//   expiry to cover the queued window, or create tenant + portal
//   request when the account has none, so the existing mint flow
//   can issue a link) + complete.
//
// Every write carries the caller's guard (isolation marker in
// synthetic mode, neutral in production) AND the global writer
// authority fence (D1/D1_ACTIVE at the gate epoch) AND the lease
// CAS, re-checked inside the batch. Deterministic refs derived
// from the redemption make a replay converge instead of granting
// twice; the wallet credit origin UNIQUE and the redemption
// one-per-account index are the second line.
//
// Failure classification (welcome-coins coordinator semantics):
// transient failures (wallet version race, node temporarily
// inactive, source unavailable) -> failed with a retry time;
// terminal conflicts (credit origin already exists for another
// lot, entitlement shape mismatch, attempts exhausted) ->
// reconciliation_required. last_error is a safe code only.

import { createHash } from "node:crypto";
import { markerGuardSql } from "./business-write-gate.mjs";
import { notificationWritesEnabled } from "./notification-write-gate.mjs";
import { buildNotificationInsert } from "./repositories/notification-repository.mjs";
import { giftcardCreditedNotification } from "./notification-events.mjs";
import { GiftcardRepository, GIFTCARD_LIMITS } from "./repositories/giftcard-repository.mjs";
import { WalletRepository } from "./repositories/wallet-repository.mjs";
import { SubscriptionRepository } from "./repositories/subscription-repository.mjs";
import { createPortalTotpSecretProtector } from
  "../../../shared/domain/security/portal-totp-verifier.mjs";
import { edgeCredentialRefForOrderChannel } from
  "../../../shared/domain/credential/order-credential-issuer.mjs";

export const GIFTCARD_WRITE_PRODUCTION_FLAG = "GIFT_CARD_WRITE_PRODUCTION_ENABLED";

const DAY_MS = 86_400_000;
const GIB = 1024 ** 3;
const LEASE_MS = 30_000;
const RETRY_MS = 5 * 60_000;
const MAX_ATTEMPTS = 8;

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const digestRef = (prefix, value) => prefix + "_" + sha256(value).slice(0, 24);
const randomRef = (prefix) => prefix + "_" + crypto.randomUUID().replaceAll("-", "");

function reject(code) {
  throw Object.assign(new Error(code), { code });
}

// Guard fragment every giftcard write carries: isolation marker
// (synthetic) + global authority fence at the gate epoch. The
// epoch comes from resolveMoneyWriteGate (global row), never from
// a caller header.
export function giftcardGuard(gate) {
  return {
    guardSql: `${markerGuardSql(gate.mode)} AND EXISTS(SELECT 1 FROM platform_writer_authority_global
      WHERE singleton=1 AND authority='D1' AND phase='D1_ACTIVE' AND epoch=?)`,
    guardArgs: [gate.epoch],
  };
}

function leaseGuard(redemption) {
  return {
    sql: `EXISTS(SELECT 1 FROM platform_giftcard_redemptions
      WHERE redemption_ref=? AND status='processing' AND lease_token=?)`,
    args: [redemption.redemptionRef, redemption.leaseToken],
  };
}

// Giftcard-credited notification descriptor, or null when the
// notification write gate is closed (env absent counts as closed,
// so direct test/rehearsal calls without env keep the exact
// pre-notification batch). Guarded on the redemption having
// reached 'credited' earlier in the same batch, so a lease-lost
// or queue-changed fulfillment never notifies.
function giftcardNotificationStatement(db, env, redemption, giftcardKind, at) {
  if (!notificationWritesEnabled(env)) return null;
  const insert = buildNotificationInsert(
    giftcardCreditedNotification({
      accountId: redemption.accountId,
      redemptionRef: redemption.redemptionRef,
      giftcardKind,
      nowMs: Date.parse(at),
    }),
    {
      guardSql: `EXISTS(SELECT 1 FROM platform_giftcard_redemptions
        WHERE redemption_ref=? AND status='credited')`,
      guardArgs: [redemption.redemptionRef],
    });
  return db.prepare(insert.sql).bind(...insert.args);
}

async function loadBatch(db, redemption) {
  const giftcard = await new GiftcardRepository(db).findGiftcardByRef(redemption.giftcardRef);
  if (!giftcard) reject("giftcard_batch_missing");
  return giftcard;
}

async function ensureWallet(db, gate, accountId, at) {
  const repo = new WalletRepository(db);
  let wallet = await repo.findWalletByAccount(accountId);
  if (wallet) return wallet;
  const { guardSql, guardArgs } = giftcardGuard(gate);
  const walletRef = digestRef("wallet", "giftcard\0" + accountId);
  await db.batch([
    db.prepare(
      `INSERT INTO platform_coin_wallets(wallet_ref,account_id,status,version,created_at,updated_at)
        SELECT ?,?,'active',0,?,?
        WHERE (${guardSql})
          AND EXISTS(SELECT 1 FROM platform_accounts WHERE id=? AND status='active')
          AND NOT EXISTS(SELECT 1 FROM platform_coin_wallets WHERE account_id=?)`,
    ).bind(walletRef, accountId, at, at, ...guardArgs, accountId, accountId),
  ]);
  wallet = await repo.findWalletByAccount(accountId);
  if (!wallet) reject("wallet_unavailable");
  return wallet;
}

async function fulfillCoins(db, gate, redemption, giftcard, at, env) {
  const wallet = await ensureWallet(db, gate, redemption.accountId, at);
  if (wallet.status !== "active") reject("wallet_unavailable");
  // Replay convergence: a prior atomic batch either landed the lot
  // AND the credited transition together, or neither. A credit
  // origin for this redemption with the redemption still processing
  // therefore means a conflicting writer; never credit twice.
  const origin = await db.prepare(
    `SELECT lot_ref FROM platform_coin_credit_origins
      WHERE wallet_ref=? AND coin_type='bonus_coins'
        AND source_type='giftcard_coins_grant' AND source_ref=?`,
  ).bind(wallet.walletRef, redemption.sourceRef).first();
  if (origin) reject("credit_origin_conflict");
  const lotExpiresAt = new Date(
    Date.parse(redemption.createdAt) + GIFTCARD_LIMITS.coinsExpiryDays * DAY_MS,
  ).toISOString();
  const { guardSql, guardArgs } = giftcardGuard(gate);
  const lease = leaseGuard(redemption);
  const credit = new WalletRepository(db).buildCreditStatements({
    wallet: { wallet_ref: wallet.walletRef, version: wallet.version },
    coinType: "bonus_coins",
    amountUnits: giftcard.spec.amountUnits,
    availability: "available",
    sourceType: "giftcard_coins_grant",
    sourceRef: redemption.sourceRef,
    sourceDigest: sha256("credit_origin\0" + redemption.sourceRef),
    expiresAt: lotExpiresAt,
    actorScope: "giftcard_redemption",
    operationType: "credit_coins",
    idempotencyDigest: sha256("giftcard_credit\0" + redemption.redemptionRef),
    requestDigest: sha256("giftcard_credit_request\0" + redemption.redemptionRef),
    actorType: "admin",
    actorRef: giftcard.createdByRef,
    guardSql: `${guardSql} AND ${lease.sql}`,
    guardArgs: [...guardArgs, ...lease.args],
    at,
  });
  const complete = new GiftcardRepository(db).buildCompleteRedemptionStatements({
    redemptionRef: redemption.redemptionRef,
    leaseToken: redemption.leaseToken,
    lotRef: credit.lotRef,
    at,
    // Credited only when the lot actually landed in this batch.
    guardSql: `${guardSql} AND EXISTS(SELECT 1 FROM platform_coin_lots WHERE lot_ref=?)`,
    guardArgs: [...guardArgs, credit.lotRef],
  });
  const notification = giftcardNotificationStatement(
    db, env, redemption, "coins", at);
  const results = await db.batch([
    ...credit.statements.map(({ sql, args }) => db.prepare(sql).bind(...args)),
    ...complete.map(({ sql, args }) => db.prepare(sql).bind(...args)),
    ...(notification ? [notification] : []),
  ]);
  const credited = Number(results?.[credit.statements.length]?.meta?.changes ?? 0) === 1;
  if (!credited) reject("fulfillment_lease_lost");
  return { lotRef: credit.lotRef, amountUnits: giftcard.spec.amountUnits, lotExpiresAt };
}

// Per-order edge material provisioning (new-user fix): owned nodes
// render only with tenant material (subscription-runtime-routes
// drops per-order servers without it), and the normal purchase path
// issues one credential per auto-issuance channel at delivery
// (portal-access-requests attachEdgeCredentials). Giftcard
// fulfillment previously created the tenant/portal vehicle with
// edge_* NULL and no material rows, so a brand-new user's
// subscription rendered without the owned nodes. Provision the
// same shape here, in the same atomic batch as the grant: one
// credential per active registered channel (the registry is the
// issuance authority; retired channels get nothing), material
// protector-encrypted into subscription_credential_materials and
// bound via platform_portal_edge_credentials, exactly the rows the
// renderer and the credential-material sync read. Deterministic
// credential refs (order-credential-issuer naming) plus
// insert-or-ignore make replays converge without rotating live
// material; a vehicle that already carries complete material for a
// channel is left untouched.
const MAX_EDGE_CHANNELS = 16;

function randomMaterialPassword() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function materialDigest(material) {
  return `sha256:${createHash("sha256").update(material.uuid)
    .update("\0").update(material.password).digest("hex")}`;
}

function parseChannelRefs(value) {
  try {
    const parsed = JSON.parse(value || "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((ref) => typeof ref === "string" && ref.length > 0);
  } catch { return []; }
}

async function planEdgeProvisioning(db, { env, requestId, nodeId }) {
  // node_ref is the registry identity; the runtime channels a node
  // serves live in channel_refs_json (P1-1: never write node_ref as
  // edge_channel_ref -- they coincide only for the current vultr
  // registrations, and an异名 node would silently get material on a
  // channel no runtime reads). Selected node's channels first
  // (primary = its first channel), then every other active node's
  // channels, deduped (two nodes may list the same channel).
  const { results } = await db.prepare(
    `SELECT node_ref, channel_refs_json FROM platform_edge_registered_nodes
      WHERE status='active' ORDER BY node_ref ASC LIMIT ?`,
  ).bind(MAX_EDGE_CHANNELS + 1).all();
  const active = (results || []).filter((row) => row.node_ref);
  const selected = active.find((row) => row.node_ref === nodeId);
  if (!selected) reject("node_unavailable");
  const selectedChannels = parseChannelRefs(selected.channel_refs_json);
  if (!selectedChannels.length) reject("node_unavailable");
  const channels = [...new Set([
    ...selectedChannels,
    ...active.filter((row) => row.node_ref !== nodeId)
      .flatMap((row) => parseChannelRefs(row.channel_refs_json)),
  ])];
  if (channels.length > MAX_EDGE_CHANNELS) reject("edge_material_unavailable");
  const existing = new Map();
  const { results: rows } = await db.prepare(
    `SELECT c.edge_channel_ref AS channel, c.edge_credential_ref AS ref,
            m.credential_ref AS material_ref
       FROM platform_portal_edge_credentials c
       LEFT JOIN subscription_credential_materials m
         ON m.credential_ref = c.edge_credential_ref
      WHERE c.request_id = ?`,
  ).bind(requestId).all();
  for (const row of rows || []) {
    existing.set(row.channel, { ref: row.ref, hasMaterial: Boolean(row.material_ref) });
  }
  const missing = channels.filter((channel) => !existing.get(channel)?.hasMaterial);
  let protector = null;
  if (missing.length) {
    try {
      protector = createPortalTotpSecretProtector({
        key: env?.THIRD_PARTY_SUBSCRIPTION_SECRET_KEY,
      });
    } catch { reject("edge_material_unavailable"); }
  }
  return { channels, existing, protector };
}

function edgeProvisioningStatements(db, plan, { requestId, entitlementRef, at }) {
  const statements = [];
  let primary = null;
  plan.channels.forEach((channel, ordinal) => {
    const prior = plan.existing.get(channel);
    if (prior?.hasMaterial) {
      if (ordinal === 0) primary = { channel, ref: prior.ref, digest: null };
      return;
    }
    const ref = prior?.ref
      ?? edgeCredentialRefForOrderChannel(requestId, channel);
    const material = { uuid: crypto.randomUUID(), password: randomMaterialPassword() };
    const digest = materialDigest(material);
    if (ordinal === 0) primary = { channel, ref, digest };
    statements.push(db.prepare(
      `INSERT INTO subscription_credential_materials
         (credential_ref, material_digest, protected_material, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?
        WHERE EXISTS(SELECT 1 FROM platform_entitlements WHERE id=?)
       ON CONFLICT(credential_ref) DO NOTHING`,
    ).bind(ref, digest, plan.protector.protect(JSON.stringify(material)),
      at, at, entitlementRef));
    if (prior) {
      // Edge row exists but its material row was missing: bind the
      // freshly provisioned material, guarded on the digest that
      // actually landed (a racing writer's material wins untouched).
      statements.push(db.prepare(
        `UPDATE platform_portal_edge_credentials
            SET edge_material_digest = ?
          WHERE request_id = ? AND edge_channel_ref = ?
            AND EXISTS(SELECT 1 FROM subscription_credential_materials
                        WHERE credential_ref = ? AND material_digest = ?)`,
      ).bind(digest, requestId, channel, ref, digest));
    } else {
      statements.push(db.prepare(
        `INSERT INTO platform_portal_edge_credentials
           (request_id, edge_channel_ref, edge_credential_ref,
            edge_material_digest, ordinal)
         SELECT ?, ?, ?, ?, ?
          WHERE EXISTS(SELECT 1 FROM platform_portal_access_requests WHERE id=?)
            AND EXISTS(SELECT 1 FROM subscription_credential_materials
                        WHERE credential_ref = ? AND material_digest = ?)
            AND NOT EXISTS(SELECT 1 FROM platform_portal_edge_credentials
                            WHERE request_id = ? AND edge_channel_ref = ?)`,
      ).bind(requestId, channel, ref, digest, ordinal,
        requestId, ref, digest, requestId, channel));
    }
  });
  return { statements, primary };
}

const PORTAL_PLAN = Object.freeze({
  offerv_plan_30d_50gb_monthly_v1: "monthly",
  offerv_plan_30d_100gb_monthly_v1: "monthly",
  offerv_plan_365d_200gb_monthly_v1: "yearly",
});

async function fulfillSubscription(db, gate, redemption, giftcard, at, env) {
  const nodeId = giftcard.nodeId;
  if (!nodeId) reject("giftcard_node_missing");
  const node = await db.prepare(
    "SELECT node_ref, status FROM platform_edge_registered_nodes WHERE node_ref=?",
  ).bind(nodeId).first().catch(() => null);
  if (!node || node.status !== "active") reject("node_unavailable");
  const spec = giftcard.spec;
  const entitlementRef = digestRef("ent", "giftcard\0" + redemption.redemptionRef);
  const requestId = digestRef("issreq", "giftcard\0" + redemption.redemptionRef);
  const linkId = digestRef("link", "giftcard\0" + redemption.redemptionRef);
  const existingEntitlement = await new SubscriptionRepository(db)
    .findEntitlementById(entitlementRef);
  if (existingEntitlement
      && (existingEntitlement.accountId !== redemption.accountId
        || existingEntitlement.plan !== spec.plan
        || existingEntitlement.status !== "active")) {
    reject("entitlement_mismatch");
  }
  // C1 queue semantics (Yi 2026-12-10): start when the latest other
  // active entitlement ends; never parallel-tick against it.
  let validFrom = existingEntitlement?.validFrom ?? at;
  if (!existingEntitlement) {
    const queuedUntil = await new SubscriptionRepository(db)
      .findLatestActiveEntitlementEnd({
        accountId: redemption.accountId, excludeId: entitlementRef, now: at,
      }).catch(() => null);
    if (queuedUntil && queuedUntil > validFrom) validFrom = queuedUntil;
  }
  const validUntil = existingEntitlement?.validUntil
    ?? new Date(Date.parse(validFrom) + spec.durationDays * DAY_MS).toISOString();
  const trafficLimitBytes = spec.monthlyTrafficGb * GIB;

  // Portal vehicle: reuse the account's delivered/issued request +
  // tenant only when it stays live until validFrom (extending an
  // already-expired tenant would resurrect it before the queued
  // window starts); extend-only expiry covers the queued
  // window; promotion rebinds when the queued plan starts), else
  // create tenant + portal request so mint has its prerequisites.
  const vehicle = await db.prepare(
    `SELECT p.id AS request_id, p.tenant_id
       FROM platform_portal_access_requests p
       JOIN subscription_tenants t ON t.id = p.tenant_id
      WHERE p.portal_user_ref=? AND p.status IN ('delivered','issued')
        AND p.tenant_id IS NOT NULL AND t.status='active' AND t.node_id=?
        AND t.expires_at>=?
      ORDER BY p.valid_until DESC, p.updated_at DESC, p.id DESC
      LIMIT 1`,
  ).bind(redemption.accountId, nodeId, validFrom).first().catch(() => null);
  const tenantId = vehicle?.tenant_id
    ?? digestRef("tenant", "giftcard\0" + redemption.redemptionRef);
  const vehicleRequestId = vehicle?.request_id ?? requestId;
  const edgePlan = await planEdgeProvisioning(db, {
    env, requestId: vehicleRequestId, nodeId,
  });
  const edgeProvisioning = edgeProvisioningStatements(db, edgePlan, {
    requestId: vehicleRequestId, entitlementRef, at,
  });

  const { guardSql, guardArgs } = giftcardGuard(gate);
  const lease = leaseGuard(redemption);
  const guard = `${guardSql} AND ${lease.sql}`;
  const guardBinds = [...guardArgs, ...lease.args];
  const statements = [];
  const s = (sql, ...args) => statements.push(db.prepare(sql).bind(...args));

  s(`INSERT INTO platform_entitlements(id,account_id,plan,status,valid_from,valid_until,
        max_artifacts,max_devices,traffic_limit_bytes,created_at,updated_at)
      SELECT ?,?,?,'active',?,?,1,1,?,?,?
      WHERE (${guard})
        AND EXISTS(SELECT 1 FROM platform_accounts WHERE id=? AND status='active')
        AND EXISTS(SELECT 1 FROM platform_edge_registered_nodes
          WHERE node_ref=? AND status='active')
        AND NOT EXISTS(SELECT 1 FROM platform_entitlements WHERE id=?)
        AND NOT EXISTS(SELECT 1 FROM platform_entitlements
          WHERE account_id=? AND status='active' AND id<>?
            AND valid_until>? AND valid_until<'9000'
            AND plan NOT LIKE 'offerv_pack_%')`,
    entitlementRef, redemption.accountId, spec.plan, validFrom, validUntil,
    trafficLimitBytes, at, at, ...guardBinds,
    redemption.accountId, nodeId, entitlementRef,
    redemption.accountId, entitlementRef, validFrom);
  s(`INSERT INTO platform_issuance_requests(id,account_id,entitlement_id,
        approval_ref,status,quantity,node_id,purpose,requested_by_ref,
        created_at,updated_at,metadata_json)
      SELECT ?,?,?,?,?,1,?,'giftcard_subscription_grant',?,?,?,?
      WHERE EXISTS(SELECT 1 FROM platform_entitlements WHERE id=?)
        AND NOT EXISTS(SELECT 1 FROM platform_issuance_requests WHERE id=?)`,
    requestId, redemption.accountId, entitlementRef, redemption.redemptionRef,
    "issued", nodeId, giftcard.createdByRef, at, at,
    JSON.stringify({
      giftcardRef: giftcard.giftcardRef, activation: "queued", linkId, tenantId,
    }),
    entitlementRef, requestId);
  // Issued link only once the entitlement window has started: a
  // queued link would become the tenant's latest link and break
  // runtime plan resolution for the currently running plan
  // (thirdPartyPlanForTenant). The tick activates it at valid_from.
  if (validFrom <= at) {
    s(`INSERT INTO platform_issued_subscription_links(id,request_id,tenant_ref,
          artifact_ref,status,created_at,updated_at)
        SELECT ?,?,?,?,'active',?,?
        WHERE EXISTS(SELECT 1 FROM platform_issuance_requests WHERE id=?)
          AND NOT EXISTS(SELECT 1 FROM platform_issued_subscription_links WHERE id=?)`,
      linkId, requestId, tenantId,
      digestRef("artifact", "giftcard\0" + redemption.redemptionRef), at, at,
      requestId, linkId);
  }
  if (!vehicle) {
    // Tenant token material is a random secret whose plaintext is
    // discarded; only its hash lands, and the mint flow rotates it
    // on first link generation (portal-subscription-routes).
    const tenantSecret = randomRef("giftcard_tenant_secret");
    s(`INSERT INTO subscription_tenants(id,display_name,status,expires_at,note,
          node_id,credential_mode,token_hash,token_prefix,last_used_at,
          created_at,updated_at)
        SELECT ?,?,'active',?,'giftcard',?,'shared-node',?,?,NULL,?,?
        WHERE EXISTS(SELECT 1 FROM platform_entitlements WHERE id=?)
          AND NOT EXISTS(SELECT 1 FROM subscription_tenants WHERE id=?)`,
      tenantId, redemption.accountId, validUntil, nodeId,
      sha256(tenantSecret), tenantSecret.slice(0, 12), at, at,
      entitlementRef, tenantId);
    s(`INSERT INTO platform_portal_access_requests(id,portal_user_ref,plan,
          client_target,duration_days,quantity,status,next_action,
          note_provided,prior_trial_state,submitted_at,updated_at,
          reviewed_at,reviewed_by_ref,safe_reason_code,expires_at,
          valid_until,entitlement_ref,access_grant_ref,tenant_id,
          artifact_id,subscription_url,edge_channel_ref,
          edge_credential_ref,edge_material_digest,
          edge_lifecycle_mutation,event_json)
        SELECT ?,?,?,'clash',?,1,'issued','subscription_active',0,
          'giftcard_no_trial',?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?,0,?
        WHERE EXISTS(SELECT 1 FROM subscription_tenants WHERE id=?)
          AND NOT EXISTS(SELECT 1 FROM platform_portal_access_requests WHERE id=?)`,
      requestId, redemption.accountId, PORTAL_PLAN[spec.plan],
      spec.durationDays, at, at, at, giftcard.createdByRef,
      "giftcard_subscription_grant", validUntil, validUntil,
      entitlementRef, redemption.redemptionRef, tenantId,
      edgeProvisioning.primary?.channel ?? null,
      edgeProvisioning.primary?.ref ?? null,
      edgeProvisioning.primary?.digest ?? null,
      JSON.stringify({ type: "giftcard_subscription_grant", redemptionRef: redemption.redemptionRef }),
      tenantId, requestId);
  } else {
    // Extend-only: never shorten the existing vehicle's coverage.
    s(`UPDATE subscription_tenants SET expires_at=?, updated_at=?
        WHERE id=? AND expires_at<?
          AND EXISTS(SELECT 1 FROM platform_entitlements WHERE id=?)`,
      validUntil, at, tenantId, validUntil, entitlementRef);
    s(`UPDATE platform_portal_access_requests
          SET valid_until=CASE WHEN valid_until<? THEN ? ELSE valid_until END,
              expires_at=CASE WHEN expires_at<? THEN ? ELSE expires_at END,
              updated_at=?
        WHERE id=?
          AND EXISTS(SELECT 1 FROM platform_entitlements WHERE id=?)`,
      validUntil, validUntil, validUntil, validUntil, at, vehicle.request_id,
      entitlementRef);
  }
  for (const statement of edgeProvisioning.statements) statements.push(statement);
  const complete = new GiftcardRepository(db).buildCompleteRedemptionStatements({
    redemptionRef: redemption.redemptionRef,
    leaseToken: redemption.leaseToken,
    entitlementRef,
    at,
    // Credited only when the entitlement AND the selected node's
    // edge material actually landed in this batch (node/account
    // deactivated mid-flight, a concurrent claim moving the queue,
    // or missing material must not mark the card delivered).
    guardSql: `${guardSql} AND EXISTS(SELECT 1 FROM platform_entitlements WHERE id=?)
      AND EXISTS(SELECT 1 FROM platform_portal_edge_credentials c
        JOIN subscription_credential_materials m
          ON m.credential_ref = c.edge_credential_ref
        WHERE c.request_id=? AND c.edge_channel_ref=?)`,
    guardArgs: [...guardArgs, entitlementRef, vehicleRequestId, edgePlan.channels[0]],
  });
  for (const { sql, args } of complete) s(sql, ...args);
  // Credited check reads the first complete statement; capture its
  // index before the optional notification statement is appended.
  const completeIndex = statements.length - complete.length;
  const notification = giftcardNotificationStatement(
    db, env, redemption, "subscription", at);
  if (notification) statements.push(notification);
  const results = await db.batch(statements);
  const credited = Number(results?.[completeIndex]?.meta?.changes ?? 0) === 1;
  if (!credited) {
    const landed = await new SubscriptionRepository(db)
      .findEntitlementById(entitlementRef).catch(() => null);
    reject(landed ? "fulfillment_lease_lost" : "subscription_queue_changed");
  }
  return { entitlementRef, validFrom, validUntil, nodeId, queued: validFrom > at,
    edgeChannels: edgePlan.channels.length };
}

const TERMINAL_CODES = new Set([
  "credit_origin_conflict",
  "entitlement_mismatch",
  "giftcard_batch_missing",
  "giftcard_node_missing",
]);

// Fulfill one claimed redemption. Returns { status, ... } and
// records failed/reconciliation_required under the lease on error;
// never throws for a domain failure (only for a broken handle).
export async function processGiftcardRedemption({ db, gate, redemption, nowMs, env }) {
  const at = new Date(nowMs ?? Date.now()).toISOString();
  try {
    const giftcard = await loadBatch(db, redemption);
    const result = giftcard.kind === "coins"
      ? await fulfillCoins(db, gate, redemption, giftcard, at, env)
      : await fulfillSubscription(db, gate, redemption, giftcard, at, env);
    return { status: "credited", redemptionRef: redemption.redemptionRef, ...result };
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "fulfillment_failed";
    if (code === "fulfillment_lease_lost") {
      // Another claimer owns it now; its outcome decides.
      return { status: "processing", redemptionRef: redemption.redemptionRef, code };
    }
    const terminal = TERMINAL_CODES.has(code) || redemption.attemptCount >= MAX_ATTEMPTS;
    const { guardSql, guardArgs } = giftcardGuard(gate);
    try {
      await new GiftcardRepository(db).failRedemption({
        redemptionRef: redemption.redemptionRef,
        leaseToken: redemption.leaseToken,
        outcome: terminal ? "reconciliation_required" : "failed",
        lastError: code,
        nextAttemptAt: new Date(Date.parse(at) + RETRY_MS).toISOString(),
        at,
        guardSql,
        guardArgs,
      });
    } catch { /* lease may have lapsed; expiry sweep classifies it */ }
    return {
      status: terminal ? "reconciliation_required" : "failed",
      redemptionRef: redemption.redemptionRef,
      code,
    };
  }
}

// Claim (by ref when given, else next due) and fulfill one
// redemption. Returns null when nothing was claimable.
export async function claimAndProcessGiftcardRedemption({
  db, gate, redemptionRef = null, nowMs, env,
}) {
  const now = nowMs ?? Date.now();
  const at = new Date(now).toISOString();
  const leaseToken = randomRef("gfl");
  const leaseUntil = new Date(now + LEASE_MS).toISOString();
  const { guardSql, guardArgs } = giftcardGuard(gate);
  const repo = new GiftcardRepository(db);
  const claimed = redemptionRef
    ? await repo.claimRedemptionByRef({
        redemptionRef, at, leaseToken, leaseUntil, guardSql, guardArgs,
      })
    : await repo.claimNextRedemption({ at, leaseToken, leaseUntil, guardSql, guardArgs });
  if (!claimed) return null;
  return processGiftcardRedemption({ db, gate, redemption: claimed, nowMs: now, env });
}

// Expire bonus lots past expires_at: available -> expired with
// a ledger entry and wallet version bump, one atomic batch per
// lot under wallet-version + lot-snapshot CAS. Held units are
// untouched (the checkout release path expires held bonus
// itself). Bounded per tick.
//
// Scope (0053): originally giftcard_coins_grant only. The sweep
// is now generic over bonus_coins lots of EVERY source -- the
// recharge bonus (recharge_bonus_grant, 90-day lots) would
// otherwise never be booked expired while the wallet balance
// read kept showing it as available ("visible but unspendable":
// lot selection filters expired lots, the balance SUM does
// not). The ledger entry carries the lot's own source_type, so
// per-source accounting is unchanged for giftcard lots.
export async function expireGiftcardBonusLots({ db, gate, nowMs, limit = 16 }) {
  const at = new Date(nowMs ?? Date.now()).toISOString();
  const { results } = await db.prepare(
    `SELECT l.lot_ref, l.wallet_ref, l.available_units, w.version AS wallet_version
       FROM platform_coin_lots l
       JOIN platform_coin_wallets w ON w.wallet_ref = l.wallet_ref
      WHERE l.coin_type='bonus_coins'
        AND l.expires_at IS NOT NULL AND l.expires_at<=?
        AND l.available_units>0 AND w.status='active'
      ORDER BY l.expires_at ASC, l.lot_ref ASC LIMIT ?`,
  ).bind(at, limit).all();
  const { guardSql, guardArgs } = giftcardGuard(gate);
  let expiredLots = 0;
  let expiredUnits = 0;
  for (const snapshot of results) {
    // Re-read per lot: expiring one lot bumps the wallet version,
    // so a snapshot taken before the loop would CAS-fail every
    // subsequent lot of the same wallet in this tick.
    const lot = await db.prepare(
      `SELECT l.lot_ref, l.wallet_ref, l.available_units,
              w.version AS wallet_version
         FROM platform_coin_lots l
         JOIN platform_coin_wallets w ON w.wallet_ref = l.wallet_ref
        WHERE l.lot_ref=? AND l.available_units>0 AND w.status='active'`,
    ).bind(snapshot.lot_ref).first();
    if (!lot) continue;
    const operationRef = digestRef("walletop", "giftcard_expire\0" + lot.lot_ref);
    try {
      const batch = await db.batch([
        db.prepare(
          `INSERT INTO platform_coin_operation_receipts(operation_ref,wallet_ref,
              actor_scope,operation_type,idempotency_key_digest,request_digest,
              status,created_at)
            SELECT ?,?,'giftcard_expiry','expire_bonus_lot',?,
              CASE WHEN (${guardSql})
                AND EXISTS(SELECT 1 FROM platform_coin_wallets
                  WHERE wallet_ref=? AND status='active' AND version=?)
                AND EXISTS(SELECT 1 FROM platform_coin_lots
                  WHERE lot_ref=? AND available_units=? AND expires_at<=?)
              THEN ? ELSE NULL END,'started',?`,
        ).bind(
          operationRef, lot.wallet_ref,
          sha256("giftcard_expire\0" + lot.lot_ref),
          ...guardArgs, lot.wallet_ref, lot.wallet_version,
          lot.lot_ref, lot.available_units, at,
          sha256("giftcard_expire_request\0" + lot.lot_ref), at,
        ),
        db.prepare(
          `UPDATE platform_coin_lots
              SET available_units=0, expired_units=expired_units+?, updated_at=?
            WHERE lot_ref=? AND available_units=?`,
        ).bind(lot.available_units, at, lot.lot_ref, lot.available_units),
        db.prepare(
          `INSERT INTO platform_coin_ledger_entries(entry_ref,operation_ref,
              wallet_ref,lot_ref,operation,amount_units,hold_ref,order_ref,
              source_type,source_ref,actor_type,actor_ref,
              previous_wallet_version,resulting_wallet_version,
              resulting_wallet_status,occurred_at)
            SELECT ?,?,?,?,'available_to_expired',?,NULL,NULL,
              source_type,source_ref,'system',
              CASE WHEN source_type='giftcard_coins_grant'
                THEN 'giftcard_expiry' ELSE 'bonus_expiry' END,
              ?,?,'active',?
              FROM platform_coin_lots WHERE lot_ref=?`,
        ).bind(
          randomRef("ledger"), operationRef, lot.wallet_ref, lot.lot_ref,
          lot.available_units, lot.wallet_version, lot.wallet_version + 1, at,
          lot.lot_ref,
        ),
        db.prepare(
          "UPDATE platform_coin_wallets SET version=?,updated_at=? WHERE wallet_ref=? AND version=?",
        ).bind(lot.wallet_version + 1, at, lot.wallet_ref, lot.wallet_version),
        db.prepare(
          `UPDATE platform_coin_operation_receipts SET status='succeeded',
              previous_wallet_version=?,resulting_wallet_version=?,
              resulting_wallet_status='active',result_ref=?,
              safe_result_code='expired',completed_at=? WHERE operation_ref=?`,
        ).bind(lot.wallet_version, lot.wallet_version + 1, lot.lot_ref, at, operationRef),
      ]);
      if (Number(batch?.[1]?.meta?.changes ?? 0) === 1) {
        expiredLots += 1;
        expiredUnits += lot.available_units;
      }
    } catch {
      // Version race or already-expired replay: next tick retries;
      // the operation receipt UNIQUE keeps it exactly-once.
    }
  }
  return { expiredLots, expiredUnits };
}

// Activate deferred issued links for giftcard entitlements whose
// window has started (queued at fulfillment time). Deterministic
// link id + tenant ride in the issuance metadata.
export async function activateGiftcardLinks({ db, gate, nowMs, limit = 16 }) {
  const at = new Date(nowMs ?? Date.now()).toISOString();
  const { results } = await db.prepare(
    `SELECT r.id AS request_id, r.metadata_json
       FROM platform_issuance_requests r
       JOIN platform_entitlements e ON e.id = r.entitlement_id
      WHERE r.purpose='giftcard_subscription_grant' AND r.status='issued'
        AND NOT EXISTS (SELECT 1 FROM platform_issued_subscription_links l WHERE l.request_id=r.id)
        AND e.status='active' AND e.valid_from<=? AND e.valid_until>?
      ORDER BY e.valid_from ASC, r.id ASC LIMIT ?`,
  ).bind(at, at, limit).all().catch(() => ({ results: [] }));
  const { guardSql, guardArgs } = giftcardGuard(gate);
  let activated = 0;
  for (const row of results) {
    let meta;
    try { meta = JSON.parse(row.metadata_json || "{}"); } catch { continue; }
    if (!meta.linkId || !meta.tenantId) continue;
    const batch = await db.batch([
      db.prepare(
        `INSERT INTO platform_issued_subscription_links(id,request_id,tenant_ref,
            artifact_ref,status,created_at,updated_at)
          SELECT ?,?,?,?,'active',?,?
          WHERE (${guardSql})
            AND EXISTS(SELECT 1 FROM platform_issuance_requests WHERE id=?)
            AND NOT EXISTS(SELECT 1 FROM platform_issued_subscription_links WHERE id=?)`,
      ).bind(
        meta.linkId, row.request_id, meta.tenantId,
        digestRef("artifact", "giftcard-link\0" + row.request_id), at, at,
        ...guardArgs, row.request_id, meta.linkId,
      ),
    ]).catch(() => null);
    if (Number(batch?.[0]?.meta?.changes ?? 0) === 1) activated += 1;
  }
  return activated;
}

// Giftcard tick: sweep due intents, expire bonus lots, fulfill due
// redemptions (bounded), promote queued entitlements whose window
// started. Caller resolves the write gate first; a closed gate
// means this never runs (fail-closed, zero writes).
export async function runGiftcardTickIsolated({
  db, gate, nowMs, limit = 8, env,
}) {
  const now = nowMs ?? Date.now();
  const at = new Date(now).toISOString();
  const { guardSql, guardArgs } = giftcardGuard(gate);
  const swept = await new GiftcardRepository(db)
    .expireDueRedemptions({ at, guardSql, guardArgs });
  const lots = await expireGiftcardBonusLots({ db, gate, nowMs: now });
  let processed = 0;
  let credited = 0;
  for (let i = 0; i < limit; i += 1) {
    const result = await claimAndProcessGiftcardRedemption({ db, gate, nowMs: now, env });
    if (!result) break;
    processed += 1;
    if (result.status === "credited") credited += 1;
  }
  let promoted = 0;
  try {
    const { promoteQueuedEntitlementsIsolated } = await import(
      "./commerce/checkout-entitlement-scheduler-isolated.mjs");
    promoted = await promoteQueuedEntitlementsIsolated({
      db, epoch: gate.epoch, limit: 8, gateMode: gate.mode,
    });
  } catch { /* absent tables in synthetic fixtures promote nothing */ }
  const linksActivated = await activateGiftcardLinks({ db, gate, nowMs: now })
    .catch(() => 0);
  return { ...swept, ...lots, processed, credited, promoted, linksActivated };
}
