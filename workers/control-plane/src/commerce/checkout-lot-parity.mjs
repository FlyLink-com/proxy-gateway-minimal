// Isolated checkout component. No routes, Cloudflare calls, or writes by itself.
import {
  allocateCoinLots, COIN_ALLOCATION_PRIORITY, normalizeAcceptedCoinTypes,
} from "../../../../shared/domain/commerce/coin-wallet-domain.mjs";
import {
  assertGiftcardPurchaseCoinTypes, assertNoGiftSourcedAllocations,
  GIFTCARD_PURCHASE_PURPOSE, GIFT_SOURCED_LOT_SOURCE_TYPES,
} from "../giftcard-antiloop.mjs";

function reject(code) {
  throw Object.assign(new Error(code), { code });
}

const fields = ["lot_ref", "coin_type", "available_units", "held_units",
  "pending_units", "expires_at", "created_at", "source_type", "source_ref"];
// Candidate bound: don't silently select only a subset of a larger wallet.
const maxLots = 64;
function eligible(alias, purpose) {
  // Anti-loop: a gift-card purchase never draws on gift-sourced lots,
  // whatever their coin_type. Self-consumption is unaffected.
  const giftExclusion = purpose === GIFTCARD_PURCHASE_PURPOSE
    ? ` AND ${alias}.source_type NOT IN (${GIFT_SOURCED_LOT_SOURCE_TYPES.map(() => "?").join(", ")})`
    : "";
  return `${alias}.available_units > 0
    AND ${alias}.coin_type IN (SELECT value FROM json_each(?))
    AND (${alias}.coin_type <> 'bonus_coins' OR
      ${alias}.expires_at IS NULL OR ${alias}.expires_at > ?)${giftExclusion}`;
}

export async function readCheckoutLotPlan(db, {
  walletRef, amountUnits, acceptedCoinTypes, quotedAllocation, at, preview=false,
  purpose = "self_consumption",
}) {
  if (!Number.isSafeInteger(amountUnits) || amountUnits <= 0) reject("invalid_quote_amount");
  // Anti-loop: buying a gift card may only be funded by paid_coins.
  // Claimed gift value (bonus) and rewards are refused here even if a
  // mall offer is misconfigured to accept them.
  if (purpose === GIFTCARD_PURCHASE_PURPOSE) {
    assertGiftcardPurchaseCoinTypes(acceptedCoinTypes);
  } else if (purpose !== "self_consumption") {
    reject("checkout_purpose_unknown");
  }
  const accepted = normalizeAcceptedCoinTypes(acceptedCoinTypes);
  const filter = purpose === GIFTCARD_PURCHASE_PURPOSE
    ? [JSON.stringify(accepted), at, ...GIFT_SOURCED_LOT_SOURCE_TYPES]
    : [JSON.stringify(accepted), at];
  const { results: rows } = await db.prepare(`SELECT ${fields.join(", ")}
    FROM platform_coin_lots l WHERE l.wallet_ref = ? AND ${eligible("l", purpose)}
    LIMIT ${maxLots + 1}`).bind(walletRef, ...filter).all();
  if (rows.length > maxLots) reject("checkout_lot_limit");
  const allocations = allocateCoinLots({
    amountUnits, acceptedCoinTypes: accepted, now: at,
    lots: rows.map(l => ({
      lotRef: l.lot_ref, coinType: l.coin_type, availableUnits: l.available_units,
      heldUnits: l.held_units, pendingUnits: l.pending_units, expiresAt: l.expires_at,
      createdAt: l.created_at,
    })),
  });
  if (!preview && !allocations.length) reject("insufficient_coins");
  const totals = new Map();
  const map = new Map(rows.map(l => [l.lot_ref, l]));
  const mutations = allocations.map(a => {
    const l = map.get(a.lotRef);
    const afterHeld = l.held_units + a.allocatedUnits;
    if (!Number.isSafeInteger(afterHeld)) reject("checkout_lot_overflow");
    totals.set(a.coinType, (totals.get(a.coinType) ?? 0) + a.allocatedUnits);
    return { ...a, afterHeld, afterAvailable: l.available_units - a.allocatedUnits,
      sourceType: l.source_type, sourceRef: l.source_ref };
  });
  if (purpose === GIFTCARD_PURCHASE_PURPOSE) assertNoGiftSourcedAllocations(mutations);
  const allocation = COIN_ALLOCATION_PRIORITY.filter(type => totals.has(type))
    .map(coinType => ({ coinType, amountUnits: totals.get(coinType) }));
  if (!preview && (!Array.isArray(quotedAllocation) || quotedAllocation.length !== allocation.length ||
    allocation.some((a, i) => {
      const q = quotedAllocation[i];
      return !q || Object.keys(q).length !== 2 ||
        q.coinType !== a.coinType || q.amountUnits !== a.amountUnits;
    }))) reject("quote_allocation_changed");

  // Add the following predicate INSIDE the first abort-on-mismatch write of
  // the epoch-fenced transaction. The checkout must also guard the wallet
  // version, quote, offer and resource authority independently.
  const observed = JSON.stringify(rows.map(l => fields.map(k => l[k])));
  const guard = {
    sql: `(SELECT count(*) FROM platform_coin_lots l
        WHERE l.wallet_ref = ? AND ${eligible("l", purpose)}) = ?
      AND NOT EXISTS (
        SELECT 1 FROM platform_coin_lots l
        WHERE l.wallet_ref = ? AND ${eligible("l", purpose)}
        AND NOT EXISTS (SELECT 1 FROM json_each(?) snapshot WHERE
          ${fields.map((k, i) => `l.${k} IS json_extract(snapshot.value, '$[${i}]')`).join(" AND ")}))`,
    args: [walletRef, ...filter, rows.length, walletRef, ...filter, observed],
  };
  const balances={bonusCoins:0,paidCoins:0,rewardCoins:0};
  const names={bonus_coins:"bonusCoins",paid_coins:"paidCoins",reward_coins:"rewardCoins"};
  for(const row of rows) {
    balances[names[row.coin_type]]+=row.available_units;
    if(!Number.isSafeInteger(balances[names[row.coin_type]]))reject("checkout_lot_overflow");
  }
  return { allocation, mutations, guard, balances };
}
