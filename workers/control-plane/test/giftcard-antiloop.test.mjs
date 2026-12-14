import test from "node:test";
import assert from "node:assert/strict";
import { Miniflare } from "miniflare";
import { readCheckoutLotPlan } from "../src/commerce/checkout-lot-parity.mjs";
import {
  assertGiftcardPurchaseCoinTypes, assertNoGiftSourcedAllocations,
  GIFTCARD_PURCHASE_ACCEPTED_COIN_TYPES, GIFTCARD_PURCHASE_PURPOSE,
  isGiftSourcedLot,
} from "../src/giftcard-antiloop.mjs";

// Anti-loop (Yi, 2026-12-13): value claimed from a gifted gift card is
// for the claiming account's own consumption only and must never fund
// buying another gift card.

const at = "2026-12-13T10:00:00.000Z";
const created = "2026-12-12T00:00:00.000Z";
const future = "2027-01-12T00:00:00.000Z";

async function fixture(t) {
  const mf = new Miniflare({
    host: "127.0.0.1", modules: true, script: "export default {}",
    d1Databases: { DB: "antiloop" }, d1Persist: false,
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  await db.prepare(
    "CREATE TABLE platform_coin_lots(lot_ref TEXT PRIMARY KEY,wallet_ref TEXT,coin_type TEXT,available_units INTEGER,held_units INTEGER,pending_units INTEGER,expires_at TEXT,created_at TEXT,source_type TEXT,source_ref TEXT)",
  ).run();
  const add = (id, type, available, sourceType, expiry = null) => db.prepare(
    "INSERT INTO platform_coin_lots VALUES(?,'wallet',?,?,0,0,?,? ,?,?)",
  ).bind(id, type, available, expiry, created, sourceType, id).run();
  // Claimed gift-card Coins: bonus_coins from giftcard_coins_grant.
  await add("gift", "bonus_coins", 100, "giftcard_coins_grant", future);
  // Welcome bonus is also not paid value.
  await add("welcome", "bonus_coins", 10, "registration_welcome_bonus", future);
  await add("reward", "reward_coins", 50, "referral_reward");
  await add("paid", "paid_coins", 30, "recharge");
  return db;
}

test("policy accepts exactly paid_coins for a gift-card purchase", () => {
  assert.deepEqual(
    assertGiftcardPurchaseCoinTypes(["paid_coins"]),
    GIFTCARD_PURCHASE_ACCEPTED_COIN_TYPES,
  );
  for (const bad of [
    ["bonus_coins"], ["reward_coins"], ["paid_coins", "bonus_coins"],
    ["bonus_coins", "paid_coins", "reward_coins"], [], null, "paid_coins",
  ]) {
    assert.throws(
      () => assertGiftcardPurchaseCoinTypes(bad),
      /giftcard_purchase_coin_type_forbidden/,
    );
  }
  assert.equal(isGiftSourcedLot({ sourceType: "giftcard_coins_grant" }), true);
  assert.equal(isGiftSourcedLot({ source_type: "giftcard_coins_grant" }), true);
  assert.equal(isGiftSourcedLot({ sourceType: "recharge" }), false);
  assert.throws(
    () => assertNoGiftSourcedAllocations([
      { coinType: "paid_coins", sourceType: "giftcard_coins_grant" },
    ]),
    /giftcard_purchase_gift_value_forbidden/,
  );
});

test("claimed gift value cannot fund a gift-card purchase", async t => {
  const db = await fixture(t);
  // Wallet holds 100 gift + 10 welcome + 50 reward + 30 paid. A 40-coin
  // gift-card purchase must fail: only the 30 paid coins may fund it.
  await assert.rejects(
    readCheckoutLotPlan(db, {
      walletRef: "wallet", at, amountUnits: 40,
      acceptedCoinTypes: ["paid_coins"],
      quotedAllocation: [{ coinType: "paid_coins", amountUnits: 40 }],
      purpose: GIFTCARD_PURCHASE_PURPOSE,
    }),
    /insufficient_coins/,
  );
  // Even a misconfigured offer accepting every coin type is refused.
  await assert.rejects(
    readCheckoutLotPlan(db, {
      walletRef: "wallet", at, amountUnits: 40,
      acceptedCoinTypes: ["bonus_coins", "paid_coins", "reward_coins"],
      quotedAllocation: [{ coinType: "bonus_coins", amountUnits: 40 }],
      purpose: GIFTCARD_PURCHASE_PURPOSE,
    }),
    /giftcard_purchase_coin_type_forbidden/,
  );
});

test("paid coins can fund a gift-card purchase; gift lots untouched", async t => {
  const db = await fixture(t);
  const plan = await readCheckoutLotPlan(db, {
    walletRef: "wallet", at, amountUnits: 30,
    acceptedCoinTypes: ["paid_coins"],
    quotedAllocation: [{ coinType: "paid_coins", amountUnits: 30 }],
    purpose: GIFTCARD_PURCHASE_PURPOSE,
  });
  assert.deepEqual(plan.mutations.map(m => [m.lotRef, m.allocatedUnits]), [["paid", 30]]);
  assert.equal(plan.balances.paidCoins, 30);
  assert.equal(plan.balances.bonusCoins, 0);
  assert.equal(plan.balances.rewardCoins, 0);
});

test("claimed gift value still works for own consumption", async t => {
  const db = await fixture(t);
  const plan = await readCheckoutLotPlan(db, {
    walletRef: "wallet", at, amountUnits: 100,
    acceptedCoinTypes: ["bonus_coins", "paid_coins", "reward_coins"],
    quotedAllocation: [{ coinType: "bonus_coins", amountUnits: 100 }],
  });
  // Bonus lots are spent first for self-consumption, gift lot included.
  assert.ok(plan.mutations.some(m => m.lotRef === "gift"));
  assert.deepEqual(plan.allocation, [{ coinType: "bonus_coins", amountUnits: 100 }]);
});

test("unknown checkout purpose fails closed", async t => {
  const db = await fixture(t);
  await assert.rejects(
    readCheckoutLotPlan(db, {
      walletRef: "wallet", at, amountUnits: 1,
      acceptedCoinTypes: ["paid_coins"],
      quotedAllocation: [{ coinType: "paid_coins", amountUnits: 1 }],
      purpose: "giftcard_purchse",
    }),
    /checkout_purpose_unknown/,
  );
});
