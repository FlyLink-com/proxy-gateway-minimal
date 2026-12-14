// Gift-card anti-loop policy (Yi, 2026-12-13).
//
// Value received by claiming a gifted gift card is for the claiming
// account's own consumption only. It must never fund buying another
// gift card: with a discounted mall price and a buyer reward, allowing
// claimed value to re-enter gift-card purchases would let balances
// circulate and compound at the platform's expense.
//
// Enforcement is layered, all server-side:
// 1. Claimed Coins are credited as bonus_coins lots whose source_type
//    is 'giftcard_coins_grant' (giftcard-fulfillment.mjs). A claimed
//    subscription entitlement is account-bound and cannot be re-gifted.
// 2. A gift-card purchase may only be funded by paid_coins. Bonus and
//    reward coins are refused even if a mall offer is misconfigured to
//    accept them, and gift-sourced lots are excluded at lot selection
//    even if their coin_type were ever changed.
// 3. Until the mall purchase backend exists, generic checkout only
//    accepts plan/data_pack offers, so no gift-card purchase can be
//    funded at all. When the purchase path is built it must plan lots
//    with purpose 'giftcard_purchase' (checkout-lot-parity.mjs), which
//    applies this policy, and must additionally refuse a buyer claiming
//    their own card.

export const GIFTCARD_PURCHASE_PURPOSE = "giftcard_purchase";

// The only coin type that may fund a gift-card purchase: coins the
// buyer actually paid for. Never bonus_coins (gift claims, welcome
// grants) and never reward_coins (referral/buyer rewards).
export const GIFTCARD_PURCHASE_ACCEPTED_COIN_TYPES = Object.freeze(["paid_coins"]);

// Lot source types that originate from claiming a gift card. Lots with
// these sources are self-consumption only, regardless of coin_type.
export const GIFT_SOURCED_LOT_SOURCE_TYPES = Object.freeze([
  "giftcard_coins_grant",
]);

function reject(code) {
  throw Object.assign(new Error(code), { code });
}

export function isGiftSourcedLot(lot) {
  return GIFT_SOURCED_LOT_SOURCE_TYPES.includes(lot?.sourceType ?? lot?.source_type);
}

// Refuse any accepted-coin-type set for a gift-card purchase that is
// not exactly paid_coins. Fail closed on malformed input.
export function assertGiftcardPurchaseCoinTypes(acceptedCoinTypes) {
  if (!Array.isArray(acceptedCoinTypes)
    || acceptedCoinTypes.length !== GIFTCARD_PURCHASE_ACCEPTED_COIN_TYPES.length
    || acceptedCoinTypes.some((type, i) => type !== GIFTCARD_PURCHASE_ACCEPTED_COIN_TYPES[i])) {
    reject("giftcard_purchase_coin_type_forbidden");
  }
  return GIFTCARD_PURCHASE_ACCEPTED_COIN_TYPES;
}

// Final assertion over a planned allocation: no mutation may draw on a
// gift-sourced lot or on a non-paid coin type.
export function assertNoGiftSourcedAllocations(mutations) {
  for (const mutation of mutations ?? []) {
    if (isGiftSourcedLot(mutation) || mutation.coinType !== "paid_coins") {
      reject("giftcard_purchase_gift_value_forbidden");
    }
  }
}
