// Ops daily trends projection (2026-12-31, Yi approved filling
// the curve page). Rides the ops-alerts/health response as
// `opsTrends`, like costMultiplier / meteringReconciliation /
// slopeBilling before it, because the relay cannot gain a new
// route file on the Vercel Hobby 12-function cap and the health
// route is already relay-whitelisted. Same ops.read|node.read
// gate as the health route itself, so the ride-along widens no
// access.
//
// Contract (fixed with the frontend, do not rename fields):
//   { schemaVersion: 1, generatedAt, window_days: 30,
//     days: [{ beijing_day: "YYYY-MM-DD",
//              user_traffic_gb: number|null,
//              nic_traffic_gb: number|null,
//              payment_success_rate: number|null (0-1),
//              payment_attempts: number,
//              payment_successes: number,
//              latency_ms_avg: number|null,
//              packet_loss_rate: number|null (0-1),
//              latency_samples: number }] }
// Days are the last 30 Beijing days including today, oldest
// first. A day with no source row is null (traffic / rate) with
// zero counts -- never a fabricated 0 GB or 0% that would draw
// a fake cliff on the curve. A day whose source row exists and
// is genuinely zero stays 0.
//
// Sources, all real rows already collected (no new collector):
//   * traffic: platform_metering_daily_reconciliation (0043),
//     summed across nodes per Beijing day; user = upload +
//     download (user ledger), nic = rx + tx (NIC ledger), GB
//     decimal (bytes / 1e9), matching the reconciliation and
//     cost-multiplier projections above it.
//   * payment: platform_payment_orders (wechat_pay + alipay
//     combined), classified by the exact same
//     classifyPaymentOrder as payment-health, so the curve and
//     the payment light can never disagree. That is the
//     QR-issuance (出码) caliber, not settled/credited (到账):
//     success = an entry was issued (entry_ready and every
//     state past it, plus expired/failed_no_charge orders that
//     carry a real provider ref), failure = a diag-* provider
//     failure shape (issuance failed upstream), everything else
//     (no entry, no diag shape: user never got/used a code) is
//     ignored and counts in neither attempts nor successes.
//     payment_attempts = successes + failures,
//     payment_success_rate = successes / attempts, null when
//     attempts is 0. Orders carry no probe/inspection marker
//     yet (probe marking is phase 2 in the alarm report; see
//     ops-alert-evaluators.mjs), so recharge-inspection orders
//     cannot be excluded and count like real ones -- stated
//     here and in the PR rather than silently assumed away.
//     Day bucketing is by order created_at in Beijing time.
//   * latency / packet loss: platform_node_latency_samples
//     (0051, external TCP-handshake probe). latency_ms_avg is
//     success-weighted across rounds; packet_loss_rate is the
//     handshake failure rate (failures/attempts) -- TCP caliber,
//     not ICMP loss, labeled as such. No sample that day =
//     null with latency_samples 0, never a fabricated 0.
//
// Degrade contract, same as the sibling projections: this
// function never throws. Each source is isolated -- a missing
// reconciliation table (pre-0043) nulls only traffic, a missing
// payment table zeroes only payment counts -- so a source
// failure can never blank the health lights it rides on, and
// pre-migration schemas return the full 30-day null series
// instead of a 500.

import { nowIso } from "./admin-backend-shared.mjs";
import { classifyPaymentOrder } from "./ops-alert-evaluators.mjs";

export const OPS_TRENDS_WINDOW_DAYS = 30;

const DAY_MS = 86_400_000;
const BEIJING_OFFSET_MS = 8 * 3600_000;

const gb = (bytes) => Number(bytes ?? 0) / 1e9;

// The 30 Beijing day labels ending on the Beijing day that
// contains generatedAt, oldest first, plus the UTC instant
// range [startIso, endIso) covering exactly those Beijing days
// (for created_at bucketing of payment orders).
export function opsTrendsWindow(generatedAt) {
  const atMs = Date.parse(generatedAt);
  const baseMs = Number.isFinite(atMs) ? atMs : Date.now();
  const beijing = new Date(baseMs + BEIJING_OFFSET_MS);
  const todayStartUtcMs = Date.UTC(
    beijing.getUTCFullYear(), beijing.getUTCMonth(),
    beijing.getUTCDate()) - BEIJING_OFFSET_MS;
  const startUtcMs = todayStartUtcMs
    - (OPS_TRENDS_WINDOW_DAYS - 1) * DAY_MS;
  const days = [];
  for (let i = 0; i < OPS_TRENDS_WINDOW_DAYS; i += 1) {
    days.push(new Date(
      startUtcMs + i * DAY_MS + BEIJING_OFFSET_MS)
      .toISOString().slice(0, 10));
  }
  return {
    days,
    startIso: new Date(startUtcMs).toISOString(),
    endIso: new Date(todayStartUtcMs + DAY_MS).toISOString(),
  };
}

function emptyDay(beijingDay) {
  return {
    beijing_day: beijingDay,
    user_traffic_gb: null,
    nic_traffic_gb: null,
    payment_success_rate: null,
    payment_attempts: 0,
    payment_successes: 0,
    latency_ms_avg: null,
    packet_loss_rate: null,
    latency_samples: 0,
  };
}

async function fillTraffic(db, byDay, window) {
  const { results } = await db.prepare(
    `SELECT beijing_day,
            SUM(user_upload_bytes + user_download_bytes)
              AS user_bytes,
            SUM(nic_rx_bytes + nic_tx_bytes) AS nic_bytes
       FROM platform_metering_daily_reconciliation
      WHERE beijing_day >= ? AND beijing_day <= ?
      GROUP BY beijing_day`,
  ).bind(window.days[0], window.days.at(-1)).all();
  for (const row of results ?? []) {
    const day = byDay.get(row.beijing_day);
    if (!day) continue;
    day.user_traffic_gb = gb(row.user_bytes);
    day.nic_traffic_gb = gb(row.nic_bytes);
  }
}

async function fillPayment(db, byDay, window) {
  const { results } = await db.prepare(
    `SELECT payment_method, status, provider_order_ref,
            date(created_at, '+8 hours') AS beijing_day
       FROM platform_payment_orders
      WHERE payment_method IN ('wechat_pay', 'alipay')
        AND created_at >= ? AND created_at < ?`,
  ).bind(window.startIso, window.endIso).all();
  for (const row of results ?? []) {
    const day = byDay.get(row.beijing_day);
    if (!day) continue;
    const kind = classifyPaymentOrder(row);
    if (kind === "ignored") continue;
    day.payment_attempts += 1;
    if (kind === "success") day.payment_successes += 1;
  }
  for (const day of byDay.values()) {
    day.payment_success_rate = day.payment_attempts > 0
      ? day.payment_successes / day.payment_attempts : null;
  }
}

async function fillLatency(db, byDay, window) {
  const { results } = await db.prepare(
    `SELECT date(sampled_at, '+8 hours') AS beijing_day,
            SUM(attempts) AS attempts, SUM(failures) AS failures,
            SUM(latency_ms_avg * successes) AS weighted_ms,
            SUM(CASE WHEN latency_ms_avg IS NOT NULL
                     THEN successes ELSE 0 END) AS latency_n
       FROM platform_node_latency_samples
      WHERE sampled_at >= ? AND sampled_at < ?
      GROUP BY beijing_day`,
  ).bind(window.startIso, window.endIso).all();
  for (const row of results ?? []) {
    const day = byDay.get(row.beijing_day);
    if (!day || !row.attempts) continue;
    day.latency_samples = Number(row.attempts);
    day.packet_loss_rate = Number(row.failures) / Number(row.attempts);
    day.latency_ms_avg = row.latency_n > 0
      ? Number(row.weighted_ms) / Number(row.latency_n) : null;
  }
}

// Never throws (see header): a broken source degrades only its
// own fields, the 30-day skeleton always comes back whole.
export async function opsTrendsProjection(db, generatedAt) {
  const at = typeof generatedAt === "string" && generatedAt
    && Number.isFinite(Date.parse(generatedAt))
    ? generatedAt : nowIso();
  const window = opsTrendsWindow(at);
  const byDay = new Map(
    window.days.map((day) => [day, emptyDay(day)]));
  try { await fillTraffic(db, byDay, window); } catch {
    // Pre-0043 / source down: traffic stays null, never 0.
    for (const day of byDay.values()) {
      day.user_traffic_gb = null;
      day.nic_traffic_gb = null;
    }
  }
  try { await fillPayment(db, byDay, window); } catch {
    // Payment source down: counts stay 0, rate stays null.
    for (const day of byDay.values()) {
      day.payment_attempts = 0;
      day.payment_successes = 0;
      day.payment_success_rate = null;
    }
  }
  try { await fillLatency(db, byDay, window); } catch {
    for (const day of byDay.values()) {
      day.latency_ms_avg = null;
      day.packet_loss_rate = null;
      day.latency_samples = 0;
    }
  }
  return {
    schemaVersion: 1,
    generatedAt: at,
    window_days: OPS_TRENDS_WINDOW_DAYS,
    days: window.days.map((day) => byDay.get(day)),
  };
}
