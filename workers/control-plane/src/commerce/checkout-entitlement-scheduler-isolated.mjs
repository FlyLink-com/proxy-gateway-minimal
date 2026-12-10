// Entitlement effect + scheduler, isolated synthetic slice: the
// segment after capture. A pending fulfillment command is claimed
// under a lease, the data_pack entitlement row is generated
// (deterministic id, so duplicate delivery cannot mint a second
// entitlement), an injected desired-state notifier is asked to push
// and confirm the desired state, and only an "applied" answer writes
// the delivered fulfillment receipt + order event and closes the
// command. The scheduler tick also recovers expired holds and runs
// due claim/capture, mirroring the BWH coordinator's pass order
// (recover -> claim captures -> capture -> claim commands -> deliver).
//
// Scope honesty: the real desired-state chain (runtime/edge issuance,
// edge material, node desired-state generation, agent applied
// receipt) is NOT ported. It stays behind the injected notifier
// interface; with no notifier the tick never claims a command and
// nothing is marked delivered. The Agent claim loop (S8 duplicate
// claim) is untouched and not claimed as passing: what is proven
// here is that duplicate scheduler ticks / duplicate notifications
// cannot duplicate the entitlement or the delivered receipt, because
// command claiming is a lease compare-and-swap and both effect rows
// are deterministic. Recharge, referral and refund remain absent.
//
// Isolation: synthetic marker + epoch-fenced batches, same gate as
// checkout-generic-isolated.mjs. Entitlement rows go to the real
// platform_entitlements shape (id/account/plan/status/validity/
// traffic); if that table is absent the command is deferred, never
// failed terminally and never marked delivered.

import { createHash } from "node:crypto";
import { createEpochFencedD1 } from "../epoch-fenced-d1.mjs";
import { WriterAuthorityRepository, WriterAuthorityError } from "../writer-authority.mjs";
import { assertGateMarker, markerGuardSql } from "../business-write-gate.mjs";
import { captureClaimedIsolated, claimDueCapturesIsolated } from "./checkout-generic-isolated.mjs";

const clock = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const GIB = 1024 ** 3;
const TECHNICAL_VALID_UNTIL = "9999-12-31T23:59:59.999Z"; // mirrors BWH data-pack handler
const ref = (prefix) => prefix + "_" + crypto.randomUUID().replaceAll("-", "");
const digestRef = (prefix, value) => prefix + "_" +
  createHash("sha256").update(value).digest("hex").slice(0, 32);
// Production D1 column is lease_token_hash: only the hash is stored.
const leaseHash = (token) => createHash("sha256").update(token).digest("hex");
function reject(code) { throw Object.assign(new Error(code), { code }); }

async function assertIsolated(db, epoch, gateMode = "synthetic") {
  try { await assertGateMarker(db, gateMode); }
  catch (error) { reject(error?.code ?? "checkout_isolation_required"); }
  await new WriterAuthorityRepository(db).assertWritable(epoch);
}

const lotsSnapshot = `SELECT coalesce(json_group_array(json(item)),'[]') FROM (
  SELECT json_array(pa.allocation_ref,pa.allocation_sequence,pa.allocated_units,l.lot_ref,l.coin_type,
    l.available_units,l.held_units,l.consumed_units,l.expired_units,l.expires_at,l.source_type,l.source_ref) AS item
  FROM platform_coin_hold_allocations pa JOIN platform_coin_lots l ON l.lot_ref=pa.lot_ref AND l.wallet_ref=?
  WHERE pa.hold_ref=? ORDER BY pa.allocation_sequence)`;

// Expired-hold recovery (generic): a held/capture_pending data_pack
// order whose hold has expired can never capture. Release the lots
// (expired bonus to expired_units, mirroring cancel), expire the
// hold, and close the order (held -> cancelled,
// capture_pending -> capture_failed) with a release receipt, one
// epoch-fenced batch per order. Replay finds the receipt and skips.
export async function recoverExpiredHoldsIsolated({ db, epoch, limit = 8, gateMode = "synthetic" }) {
  await assertIsolated(db, epoch, gateMode);
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) reject("recovery_limit_invalid");
  const p = (sql, ...args) => db.prepare(sql).bind(...args);
  const { results } = await p(`SELECT o.order_ref,o.account_id,o.payment_status,o.amount_units,
      h.hold_ref,h.expires_at,w.wallet_ref,w.version
    FROM platform_coin_commerce_orders o
    JOIN platform_coin_holds h ON h.hold_ref=o.hold_ref AND h.purpose='product_purchase'
      AND h.purpose_ref=o.order_ref AND h.amount_units=o.amount_units
    JOIN platform_coin_wallets w ON w.wallet_ref=h.wallet_ref AND w.account_id=o.account_id
      AND w.status='active'
    JOIN platform_accounts a ON a.id=o.account_id AND a.status='active'
    WHERE json_extract(o.offer_snapshot_json,'$.category') IN (${gateMode === "production" ? "'data_pack','plan'" : "'data_pack'"})
      AND o.payment_status IN ('held','capture_pending')
      AND h.status='active' AND h.expires_at<=${clock}
      AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_fulfillment_commands c
        WHERE c.order_ref=o.order_ref)
    ORDER BY h.expires_at,o.order_ref LIMIT ?`, limit).all();
  const recovered = [];
  for (const r of results) {
    const scope = "commerce:" + r.account_id;
    const keyDigest = createHash("sha256")
      .update("release_expired_hold\0" + r.hold_ref).digest("hex");
    const existing = await p(`SELECT status,safe_result_code,result_ref
      FROM platform_coin_operation_receipts WHERE actor_scope=?
        AND operation_type='release_coin_hold' AND idempotency_key_digest=?`,
      scope, keyDigest).first();
    if (existing) {
      if (existing.status === "succeeded" && existing.safe_result_code === "hold_expired"
          && existing.result_ref === r.hold_ref) continue;
      reject("recovery_reconciliation_required");
    }
    const observed = (await p(`SELECT (${lotsSnapshot}) AS value`, r.wallet_ref, r.hold_ref).first()).value;
    const rows = JSON.parse(observed);
    if (!rows.length || rows.length > 64) reject("order_allocations_invalid");
    let total = 0;
    const at = (await p("SELECT " + clock + " AS utc").first()).utc;
    const transfers = rows.map((row, i) => {
      const [, sequence, units, lot, coin, available, held, , expired, expires, sourceType, sourceRef] = row;
      if (sequence !== i + 1 || !Number.isSafeInteger(units) || units <= 0 || held < units) {
        reject("order_allocations_invalid");
      }
      total += units;
      const due = coin === "bonus_coins" && expires !== null && expires <= at;
      return {
        lot, units, sourceType, sourceRef,
        nextAvailable: available + (due ? 0 : units),
        nextExpired: expired + (due ? units : 0),
        nextHeld: held - units, op: due ? "held_to_expired" : "held_to_available",
      };
    });
    if (total !== r.amount_units) reject("order_allocations_invalid");
    const requestDigest = createHash("sha256")
      .update("release_coin_hold\0" + r.hold_ref).digest("hex");
    const walletOp = ref("walletop");
    const nextStatus = r.payment_status === "held" ? "cancelled" : "capture_failed";
    const f = createEpochFencedD1(db, epoch);
    const s = (sql, ...args) => f.prepare(sql).bind(...args);
    try {
      await f.batch([
        s(`INSERT INTO platform_coin_operation_receipts(operation_ref,wallet_ref,actor_scope,operation_type,
            idempotency_key_digest,request_digest,status,created_at)
          SELECT ?,?,?,'release_coin_hold',?,CASE WHEN
            EXISTS(SELECT 1 FROM platform_coin_commerce_orders o
              JOIN platform_coin_holds h ON h.hold_ref=o.hold_ref
              JOIN platform_coin_wallets w ON w.wallet_ref=h.wallet_ref
              WHERE o.order_ref=? AND o.payment_status=? AND h.status='active'
                AND h.expires_at<=${clock} AND w.wallet_ref=? AND w.version=? AND w.status='active')
            AND (${lotsSnapshot})=? AND (SELECT count(*) FROM platform_coin_hold_allocations WHERE hold_ref=?)=?
            AND ${markerGuardSql(gateMode)}
            AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_fulfillment_commands WHERE order_ref=?)
            AND NOT EXISTS(SELECT 1 FROM platform_coin_operation_receipts
              WHERE actor_scope=? AND operation_type='release_coin_hold' AND idempotency_key_digest=?)
            THEN ? ELSE NULL END,'started',?`,
          walletOp, r.wallet_ref, scope, keyDigest, r.order_ref, r.payment_status,
          r.wallet_ref, r.version, r.wallet_ref, r.hold_ref, observed, r.hold_ref, rows.length,
          r.order_ref, scope, keyDigest, requestDigest, at),
        ...transfers.flatMap((x) => [
          s("UPDATE platform_coin_lots SET available_units=?,held_units=?,expired_units=?,updated_at=? WHERE lot_ref=?",
            x.nextAvailable, x.nextHeld, x.nextExpired, at, x.lot),
          s(`INSERT INTO platform_coin_ledger_entries(entry_ref,operation_ref,wallet_ref,lot_ref,operation,
              amount_units,hold_ref,order_ref,source_type,source_ref,actor_type,actor_ref,
              previous_wallet_version,resulting_wallet_version,resulting_wallet_status,occurred_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,'commerce_system','coin_commerce_recovery',?,?,'active',?)`,
            ref("ledger"), walletOp, r.wallet_ref, x.lot, x.op, x.units, r.hold_ref, r.order_ref,
            x.sourceType, x.sourceRef, r.version, r.version + 1, at),
        ]),
        s("UPDATE platform_coin_wallets SET version=?,updated_at=? WHERE wallet_ref=?",
          r.version + 1, at, r.wallet_ref),
        s("UPDATE platform_coin_holds SET status='expired',updated_at=? WHERE hold_ref=?", at, r.hold_ref),
        s(`UPDATE platform_coin_operation_receipts SET status='succeeded',previous_wallet_version=?,
            resulting_wallet_version=?,resulting_wallet_status='active',result_ref=?,
            safe_result_code='hold_expired',completed_at=? WHERE operation_ref=?`,
          r.version, r.version + 1, r.hold_ref, at, walletOp),
        s("UPDATE platform_coin_commerce_orders SET payment_status=?,updated_at=? WHERE order_ref=?",
          nextStatus, at, r.order_ref),
        ...(nextStatus === "cancelled" ? [s(
          `INSERT INTO platform_coin_commerce_order_events(event_ref,order_ref,event_type,actor_type,actor_ref,occurred_at)
           VALUES(?,?,'order_cancelled','commerce_system','coin_commerce_recovery',?)`,
          ref("event"), r.order_ref, at)] : []),
      ]);
      recovered.push(r.order_ref);
    } catch (e) {
      if (e instanceof WriterAuthorityError) throw e;
      const done = await p(`SELECT 1 FROM platform_coin_operation_receipts
        WHERE actor_scope=? AND operation_type='release_coin_hold'
          AND idempotency_key_digest=? AND status='succeeded'`, scope, keyDigest).first();
      if (!done) throw e;
    }
  }
  return recovered;
}

// Claim the next deliverable command under a lease. The claim is a
// compare-and-swap on (status, lease_generation, lease_token,
// lease_until): two concurrent ticks cannot both claim the same
// command; the loser observes zero changed rows and gets null.
// Per-account predecessor ordering mirrors BWH selectClaimableCommand.
export async function claimNextFulfillmentCommandIsolated({
  db, epoch, leaseMs = 30_000, excludeCommandRefs = [], gateMode = "synthetic",
}) {
  await assertIsolated(db, epoch, gateMode);
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 86_400_000) {
    reject("fulfillment_lease_invalid");
  }
  if (!Array.isArray(excludeCommandRefs) || excludeCommandRefs.length > 64
      || excludeCommandRefs.some((x) => typeof x !== "string")) {
    reject("fulfillment_lease_invalid");
  }
  const p = (sql, ...args) => db.prepare(sql).bind(...args);
  const candidate = await p(`SELECT c.command_ref,c.order_ref,c.account_id,c.payload_json,
      c.status,c.attempt_count,c.lease_generation,c.lease_token_hash AS lease_token,c.lease_until
    FROM platform_coin_commerce_fulfillment_commands c
    JOIN platform_coin_commerce_orders o ON o.order_ref=c.order_ref
      AND o.account_id=c.account_id AND o.payment_status='captured'
    JOIN platform_accounts a ON a.id=c.account_id AND a.status='active'
    WHERE (c.status='pending' OR (c.status='processing' AND c.lease_until<=${clock}))
      AND json_extract(c.payload_json,'$.delivery.kind') IN ('data_pack','subscription_plan')
      AND c.command_ref NOT IN (SELECT value FROM json_each(?))
      AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_fulfillment_commands predecessor
        WHERE predecessor.account_id=c.account_id
          AND predecessor.status IN ('pending','processing')
          AND (predecessor.created_at<c.created_at
            OR (predecessor.created_at=c.created_at
              AND predecessor.command_ref<c.command_ref)))
    ORDER BY CASE c.status WHEN 'pending' THEN 0 ELSE 1 END,
      coalesce(c.lease_until,c.updated_at),c.command_ref LIMIT 1`,
    JSON.stringify(excludeCommandRefs)).first();
  if (!candidate) return null;
  if (candidate.attempt_count >= 2_147_483_647 || candidate.lease_generation >= 2_147_483_647) {
    reject("fulfillment_attempt_limit");
  }
  let payload;
  try { payload = JSON.parse(candidate.payload_json); } catch { reject("fulfillment_payload_invalid"); }
  const leaseToken = [...crypto.getRandomValues(new Uint8Array(32))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  const leaseGeneration = candidate.lease_generation + 1;
  const f = createEpochFencedD1(db, epoch);
  const results = await f.batch([
    f.prepare(`UPDATE platform_coin_commerce_fulfillment_commands
      SET status='processing',attempt_count=?,lease_generation=?,lease_token_hash=?,
        lease_until=strftime('%Y-%m-%dT%H:%M:%fZ','now',?),
        safe_failure_code=NULL,updated_at=${clock}
      WHERE command_ref=? AND status=? AND lease_generation=?
        AND lease_token_hash IS ? AND lease_until IS ?
        AND ${markerGuardSql(gateMode)}`)
      .bind(candidate.attempt_count + 1, leaseGeneration, leaseHash(leaseToken),
        `+${leaseMs / 1000} seconds`, candidate.command_ref, candidate.status,
        candidate.lease_generation, candidate.lease_token, candidate.lease_until),
  ]);
  if (results[0]?.meta?.changes !== 1) return null; // lost the claim race
  const leased = await p(`SELECT lease_until FROM platform_coin_commerce_fulfillment_commands
    WHERE command_ref=? AND status='processing' AND lease_generation=? AND lease_token_hash=?`,
    candidate.command_ref, leaseGeneration, leaseHash(leaseToken)).first();
  if (!leased) return null;
  return {
    commandRef: candidate.command_ref, orderRef: candidate.order_ref,
    accountId: candidate.account_id, payload,
    attemptCount: candidate.attempt_count + 1,
    leaseGeneration, leaseToken, leaseUntil: leased.lease_until,
  };
}

function validateDelivery(payload, orderOfferVersionRef) {
  const delivery = payload?.delivery;
  const trafficGb = delivery?.kind === "subscription_plan"
    ? delivery.monthlyTrafficGb : delivery?.trafficGb;
  if (!payload || payload.offerVersionRef !== orderOfferVersionRef
      || !["data_pack", "subscription_plan"].includes(delivery?.kind)
      || !Number.isSafeInteger(trafficGb)
      || trafficGb < 1 || trafficGb > 100_000
      || typeof delivery.neverExpires !== "boolean"
      || (delivery.kind === "subscription_plan"
        && (delivery.neverExpires !== false
          || !Number.isSafeInteger(delivery.durationDays)
          || delivery.durationDays < 1))
      || !(delivery.durationDays === null
        || (Number.isSafeInteger(delivery.durationDays) && delivery.durationDays >= 1))) {
    reject("fulfillment_payload_invalid");
  }
  return delivery;
}

// Production delivery effect: the entitlement row generated above is
// what subscription rendering, usage/quota and metering read in the
// Worker architecture; there is no separate desired-state push to
// confirm. Reporting applied here therefore records delivery of the
// entitlement itself, never a faked edge acknowledgement.
export const entitlementEffectNotifier = Object.freeze({
  notify: async () => ({ status: "applied" }),
});

// Generate (or replay) the entitlement for a claimed command, ask
// the notifier to push+confirm desired state, then record the
// delivered receipt. Returns {status: delivered|deferred|failed}.
// Duplicate notification is possible after lease expiry; duplicate
// entitlement/receipt is not (deterministic ids + lease CAS).
export async function processFulfillmentCommandIsolated({ db, epoch, command, notifier, gateMode = "synthetic" }) {
  await assertIsolated(db, epoch, gateMode);
  if (typeof notifier?.notify !== "function") reject("fulfillment_notifier_unavailable");
  const p = (sql, ...args) => db.prepare(sql).bind(...args);
  const row = await p(`SELECT c.status,c.lease_generation,c.lease_token_hash AS lease_token,c.lease_until,
      o.offer_version_ref,o.payment_status
    FROM platform_coin_commerce_fulfillment_commands c
    JOIN platform_coin_commerce_orders o ON o.order_ref=c.order_ref AND o.account_id=c.account_id
    WHERE c.command_ref=? AND c.order_ref=? AND c.account_id=?`,
    command.commandRef, command.orderRef, command.accountId).first();
  if (!row || row.payment_status !== "captured") reject("fulfillment_reconciliation_required");
  const delivery = validateDelivery(command.payload, row.offer_version_ref);
  const entitlementRef = digestRef("ent", command.commandRef);
  const effectRef = digestRef("effect", command.commandRef + "\0" + entitlementRef);
  const trafficLimitBytes = (delivery.kind === "subscription_plan"
    ? delivery.monthlyTrafficGb : delivery.trafficGb) * GIB;
  if (!Number.isSafeInteger(trafficLimitBytes)) reject("fulfillment_payload_invalid");

  const leaseGuard = `EXISTS(SELECT 1 FROM platform_coin_commerce_fulfillment_commands
    WHERE command_ref=? AND status='processing' AND lease_generation=?
      AND lease_token_hash=? AND lease_until>${clock})`;
  const leaseArgs = [command.commandRef, command.leaseGeneration, leaseHash(command.leaseToken)];
  const f = createEpochFencedD1(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);

  // Entitlement generation: insert-or-replay under the lease. An
  // existing row must match account/plan/traffic/active exactly,
  // otherwise this is reconciliation, not a silent overwrite.
  const at = (await p("SELECT " + clock + " AS utc").first()).utc;
  // Yi 2026-12-10: a plan bought while another entitlement is still
  // running queues behind it instead of ticking away unused (monthly
  // bought on top of an annual plan starts when the annual ends).
  // Queue behind the latest-ending other active entitlement, which
  // also chains multiple queued purchases in delivery order.
  let validFrom = at;
  if (delivery.kind === "subscription_plan") {
    const queued = await p(`SELECT MAX(valid_until) AS until
      FROM platform_entitlements
      WHERE account_id=? AND status='active' AND id<>? AND valid_until>?
        AND valid_until<'9000'
        AND (plan LIKE 'offerv_plan_%'
          OR plan IN ('trial','monthly','monthly_basic','monthly_plus','yearly'))`,
      command.accountId, entitlementRef, at).first().catch(() => null);
    if (queued?.until && queued.until > validFrom) validFrom = queued.until;
  }
  const validUntil = delivery.neverExpires ? TECHNICAL_VALID_UNTIL
    : new Date(Date.parse(validFrom) + (delivery.durationDays ?? 0) * 86_400_000).toISOString();
  try {
    await f.batch([
      s(`INSERT INTO platform_entitlements(id,account_id,plan,status,valid_from,valid_until,
          max_artifacts,max_devices,traffic_limit_bytes,created_at,updated_at)
        SELECT ?,?,?,'active',?,?,1,1,?,?,?
        WHERE ${leaseGuard}
          AND ${markerGuardSql(gateMode)}
          AND NOT EXISTS(SELECT 1 FROM platform_entitlements WHERE id=?)`,
        entitlementRef, command.accountId, command.payload.offerVersionRef, validFrom, validUntil,
        trafficLimitBytes, at, at, ...leaseArgs, entitlementRef),
    ]);
  } catch (e) {
    if (e instanceof WriterAuthorityError) throw e;
    if (/no such table/i.test(String(e?.message ?? e))) {
      await releaseLease(db, epoch, command).catch(() => {});
      return { commandRef: command.commandRef, status: "deferred", code: "entitlement_source_unavailable" };
    }
    throw e;
  }
  const entitlement = await p(`SELECT account_id,plan,status,traffic_limit_bytes
    FROM platform_entitlements WHERE id=?`, entitlementRef).first();
  if (!entitlement) {
    // Lease was lost before generation; another claimer owns it now.
    return { commandRef: command.commandRef, status: "deferred", code: "fulfillment_lease_lost" };
  }
  if (entitlement.account_id !== command.accountId
      || entitlement.plan !== command.payload.offerVersionRef
      || entitlement.status !== "active"
      || entitlement.traffic_limit_bytes !== trafficLimitBytes) {
    await failCommand(db, epoch, command, "fulfillment_handler_unavailable");
    return { commandRef: command.commandRef, status: "failed", code: "entitlement_mismatch" };
  }

  // A queued plan must not let the subscription vehicle expire at
  // the predecessor's end: extend the account's delivered portal
  // request and its tenant to cover the queued window. Tables are
  // absent in synthetic fixtures; that is not a delivery failure.
  if (delivery.kind === "subscription_plan") {
    try {
      await f.batch([
        s(`UPDATE subscription_tenants SET expires_at=?,updated_at=?
          WHERE expires_at<? AND id IN (SELECT tenant_id
            FROM platform_portal_access_requests
            WHERE portal_user_ref=? AND status IN ('delivered','issued')
              AND tenant_id IS NOT NULL)`,
          validUntil, at, validUntil, command.accountId),
        s(`UPDATE platform_portal_access_requests
          SET valid_until=CASE WHEN valid_until<? THEN ? ELSE valid_until END,
              expires_at=CASE WHEN expires_at<? THEN ? ELSE expires_at END,
              updated_at=?
          WHERE portal_user_ref=? AND status IN ('delivered','issued')`,
          validUntil, validUntil, validUntil, validUntil, at, command.accountId),
      ]);
    } catch (e) {
      if (e instanceof WriterAuthorityError) throw e;
      if (!/no such table/i.test(String(e?.message ?? e))) throw e;
    }
  }

  let notified;
  try {
    notified = await notifier.notify({
      commandRef: command.commandRef, orderRef: command.orderRef,
      accountId: command.accountId, entitlementRef,
      offerVersionRef: command.payload.offerVersionRef, delivery,
    });
  } catch (e) {
    const code = typeof e?.code === "string" ? e.code : "";
    if (code === "desired_state_retryable") {
      await releaseLease(db, epoch, command);
      return { commandRef: command.commandRef, status: "deferred", code };
    }
    const safeCode = code === "desired_state_reconciliation_required"
      ? "fulfillment_handler_unavailable" : "fulfillment_handler_failed";
    await failCommand(db, epoch, command, safeCode);
    return { commandRef: command.commandRef, status: "failed", code: safeCode };
  }
  if (notified?.status === "pending") {
    await releaseLease(db, epoch, command);
    return { commandRef: command.commandRef, status: "deferred", code: "desired_state_pending" };
  }
  if (notified?.status !== "applied") {
    await failCommand(db, epoch, command, "fulfillment_result_invalid");
    return { commandRef: command.commandRef, status: "failed", code: "fulfillment_result_invalid" };
  }

  // Delivered receipt + event + command close, one batch, lease CAS.
  const receiptRef = digestRef("receipt", command.commandRef + "\0" + effectRef);
  const eventRef = digestRef("event", command.commandRef + "\0delivered");
  const doneAt = (await p("SELECT " + clock + " AS utc").first()).utc;
  try {
    await f.batch([
      s(`INSERT INTO platform_coin_commerce_fulfillment_receipts(receipt_ref,command_ref,effect_ref,
          status,safe_code,recorded_at)
        SELECT ?,?,?,'delivered',NULL,?
        WHERE ${leaseGuard}
          AND ${markerGuardSql(gateMode)}
          AND EXISTS(SELECT 1 FROM platform_entitlements
            WHERE id=? AND account_id=? AND status='active')
          AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_fulfillment_receipts
            WHERE command_ref=?)`,
        receiptRef, command.commandRef, effectRef, doneAt, ...leaseArgs,
        entitlementRef, command.accountId, command.commandRef),
      s(`INSERT INTO platform_coin_commerce_order_events(event_ref,order_ref,event_type,
          actor_type,actor_ref,occurred_at)
        SELECT ?,?,'fulfillment_delivered','commerce_system','coin_commerce_fulfillment',?
        WHERE EXISTS(SELECT 1 FROM platform_coin_commerce_fulfillment_receipts
            WHERE receipt_ref=? AND command_ref=?)
          AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_order_events WHERE event_ref=?)`,
        eventRef, command.orderRef, doneAt, receiptRef, command.commandRef, eventRef),
      s(`UPDATE platform_coin_commerce_fulfillment_commands
        SET status='delivered',lease_token_hash=NULL,lease_until=NULL,
          safe_failure_code=NULL,updated_at=?
        WHERE command_ref=? AND status='processing' AND lease_generation=?
          AND lease_token_hash=? AND lease_until>${clock}
          AND EXISTS(SELECT 1 FROM platform_coin_commerce_fulfillment_receipts
            WHERE receipt_ref=? AND command_ref=?)`,
        doneAt, ...leaseArgs, receiptRef, command.commandRef),
    ]);
  } catch (e) {
    if (e instanceof WriterAuthorityError) throw e;
    // fall through to readback: a duplicate claimer may have delivered
  }
  const final = await p(`SELECT c.status,r.effect_ref
    FROM platform_coin_commerce_fulfillment_commands c
    LEFT JOIN platform_coin_commerce_fulfillment_receipts r ON r.command_ref=c.command_ref
    WHERE c.command_ref=?`, command.commandRef).first();
  if (final?.status === "delivered" && final.effect_ref === effectRef) {
    return {
      commandRef: command.commandRef, orderRef: command.orderRef,
      entitlementRef, effectRef, status: "delivered",
    };
  }
  return { commandRef: command.commandRef, status: "deferred", code: "fulfillment_lease_lost" };
}

async function releaseLease(db, epoch, command) {
  const f = createEpochFencedD1(db, epoch);
  await f.batch([
    f.prepare(`UPDATE platform_coin_commerce_fulfillment_commands
      SET status='pending',lease_token_hash=NULL,lease_until=NULL,
        safe_failure_code=NULL,updated_at=${clock}
      WHERE command_ref=? AND status='processing' AND lease_generation=?
        AND lease_token_hash=?`)
      .bind(command.commandRef, command.leaseGeneration, leaseHash(command.leaseToken)),
  ]);
}

async function failCommand(db, epoch, command, safeCode) {
  const f = createEpochFencedD1(db, epoch);
  const s = (sql, ...args) => f.prepare(sql).bind(...args);
  const at = (await db.prepare("SELECT " + clock + " AS utc").first()).utc;
  const eventRef = digestRef("event", command.commandRef + "\0failed\0" + command.leaseGeneration);
  await f.batch([
    s(`UPDATE platform_coin_commerce_fulfillment_commands
      SET status='failed',lease_token_hash=NULL,lease_until=NULL,
        safe_failure_code=?,updated_at=?
      WHERE command_ref=? AND status='processing' AND lease_generation=?
        AND lease_token_hash=?`,
      safeCode, at, command.commandRef, command.leaseGeneration, leaseHash(command.leaseToken)),
    s(`INSERT INTO platform_coin_commerce_order_events(event_ref,order_ref,event_type,safe_code,
        actor_type,actor_ref,occurred_at)
      SELECT ?,?,'fulfillment_failed',?,'commerce_system','coin_commerce_fulfillment',?
      WHERE EXISTS(SELECT 1 FROM platform_coin_commerce_fulfillment_commands
          WHERE command_ref=? AND status='failed' AND safe_failure_code=? AND updated_at=?)
        AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_order_events WHERE event_ref=?)`,
      eventRef, command.orderRef, safeCode, at, command.commandRef, safeCode, at, eventRef),
  ]);
}

// Queued-plan promotion: when the entitlement a subscription is
// bound to has ended and a queued entitlement has come into its
// window, rebind the portal request and issuance requests to it so
// link eligibility, usage/quota and third-party checks follow the
// plan that is actually running. Idempotent; absent tables (synthetic
// fixtures) promote nothing.
export async function promoteQueuedEntitlementsIsolated({ db, epoch, limit = 8, gateMode = "synthetic" }) {
  await assertIsolated(db, epoch, gateMode);
  const p = (sql, ...args) => db.prepare(sql).bind(...args);
  let rows;
  try {
    ({ results: rows } = await p(`SELECT p.id AS request_id,p.portal_user_ref AS account_id,
        p.entitlement_ref AS old_ref,e.id AS new_ref,
        e.valid_from AS new_from,e.valid_until AS new_until
      FROM platform_portal_access_requests p
      JOIN platform_entitlements old ON old.id=p.entitlement_ref
      JOIN platform_entitlements e ON e.account_id=p.portal_user_ref
        AND e.id<>p.entitlement_ref AND e.status='active'
        AND e.valid_from<=${clock} AND e.valid_until>${clock}
        AND e.valid_until<'9000'
        AND (e.plan LIKE 'offerv_plan_%'
          OR e.plan IN ('trial','monthly','monthly_basic','monthly_plus','yearly'))
      WHERE p.status IN ('delivered','issued')
        AND (old.status<>'active' OR old.valid_until<=${clock})
      ORDER BY e.valid_until DESC,p.id LIMIT ?`, limit).all());
  } catch (e) {
    if (/no such table/i.test(String(e?.message ?? e))) return 0;
    throw e;
  }
  let promoted = 0;
  const seen = new Set();
  for (const row of rows) {
    if (seen.has(row.request_id)) continue;
    seen.add(row.request_id);
    const at = (await p("SELECT " + clock + " AS utc").first()).utc;
    const f = createEpochFencedD1(db, epoch);
    const s = (sql, ...args) => f.prepare(sql).bind(...args);
    const results = await f.batch([
      s(`UPDATE platform_portal_access_requests
        SET entitlement_ref=?,
            valid_until=CASE WHEN valid_until<? THEN ? ELSE valid_until END,
            expires_at=CASE WHEN expires_at<? THEN ? ELSE expires_at END,
            updated_at=?
        WHERE id=? AND entitlement_ref=? AND ${markerGuardSql(gateMode)}`,
        row.new_ref, row.new_until, row.new_until, row.new_until, row.new_until,
        at, row.request_id, row.old_ref),
      s(`UPDATE platform_issuance_requests SET entitlement_id=?,updated_at=?
        WHERE account_id=? AND entitlement_id=? AND status='issued'`,
        row.new_ref, at, row.account_id, row.old_ref),
    ]).catch((e) => {
      if (/no such table/i.test(String(e?.message ?? e))) return null;
      throw e;
    });
    if (results?.[0]?.meta?.changes === 1) {
      promoted += 1;
      // Metering follows the running plan: move rollup ownership and
      // restart the quota cycle at the queued plan's start so the
      // predecessor's usage does not count against its quota.
      await f.batch([
        s(`UPDATE platform_usage_rollups
          SET entitlement_id=?,cycle_started_at=?,
              cycle_baseline_upload_bytes=upload_bytes,
              cycle_baseline_download_bytes=download_bytes,
              cycle_baseline_total_bytes=total_bytes,updated_at=?
          WHERE account_id=? AND entitlement_id=?`,
          row.new_ref, row.new_from, at, row.account_id, row.old_ref),
      ]).catch((e) => {
        if (!/no such table/i.test(String(e?.message ?? e))) throw e;
      });
    }
  }
  return promoted;
}

// One scheduler pass. Manual trigger and the Worker's scheduled
// handler both call this; there is no other timer. Without a
// notifier, fulfillment commands are left pending untouched
// (fail-closed: entitlement effect is never faked as delivered).
export async function runSchedulerTickIsolated({
  db, epoch, limit = 8, leaseMs = 30_000, notifier = null, receiptCodec = null, gateMode = "synthetic",
}) {
  await assertIsolated(db, epoch, gateMode);
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) reject("scheduler_limit_invalid");
  const summary = {
    recoveredHolds: 0, capturesClaimed: 0, capturesProcessed: 0, capturesDeferred: 0,
    commandsClaimed: 0, commandsDelivered: 0, commandsFailed: 0, commandsDeferred: 0,
    entitlementsPromoted: 0,
    fulfillmentSkippedNoNotifier: notifier === null,
  };
  summary.entitlementsPromoted = await promoteQueuedEntitlementsIsolated(
    { db, epoch, limit, gateMode });
  summary.recoveredHolds = (await recoverExpiredHoldsIsolated({ db, epoch, limit, gateMode })).length;
  const claimed = await claimDueCapturesIsolated({ db, epoch, limit, gateMode });
  summary.capturesClaimed = claimed.length;
  for (const orderRef of claimed) {
    try {
      await captureClaimedIsolated({ db, epoch, orderRef, receiptCodec, gateMode });
      summary.capturesProcessed += 1;
    } catch (e) {
      if (e instanceof WriterAuthorityError) throw e;
      summary.capturesDeferred += 1;
    }
  }
  // Orders claimed by an earlier tick but not captured (crash between
  // claim and capture) are picked up here, bounded by the same limit.
  const { results: stranded } = await db.prepare(`SELECT o.order_ref
    FROM platform_coin_commerce_orders o
    JOIN platform_coin_holds h ON h.hold_ref=o.hold_ref AND h.status='active'
    WHERE json_extract(o.offer_snapshot_json,'$.category') IN (${gateMode === "production" ? "'data_pack','plan'" : "'data_pack'"})
      AND o.payment_status='capture_pending' AND o.cancel_until<=${clock}
      AND h.expires_at>${clock}
    ORDER BY o.cancel_until,o.order_ref LIMIT ?`).bind(limit).all();
  for (const { order_ref: orderRef } of stranded) {
    if (claimed.includes(orderRef)) continue;
    try {
      await captureClaimedIsolated({ db, epoch, orderRef, receiptCodec, gateMode });
      summary.capturesProcessed += 1;
    } catch (e) {
      if (e instanceof WriterAuthorityError) throw e;
      summary.capturesDeferred += 1;
    }
  }
  if (notifier !== null) {
    const seen = [];
    while (summary.commandsClaimed < limit) {
      const command = await claimNextFulfillmentCommandIsolated({
        db, epoch, leaseMs, excludeCommandRefs: seen, gateMode,
      });
      if (!command) break;
      seen.push(command.commandRef);
      summary.commandsClaimed += 1;
      const result = await processFulfillmentCommandIsolated({ db, epoch, command, notifier, gateMode });
      if (result.status === "delivered") summary.commandsDelivered += 1;
      else if (result.status === "failed") summary.commandsFailed += 1;
      else summary.commandsDeferred += 1;
    }
  }
  return summary;
}
