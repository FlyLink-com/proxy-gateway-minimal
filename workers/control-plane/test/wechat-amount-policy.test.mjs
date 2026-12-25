import assert from "node:assert/strict";
import test from "node:test";
import { isWechatAmountSupported } from "../src/wechat-amount-policy.mjs";
import { projectRechargeOffers } from "../src/recharge-offer-projection.mjs";
import { xsdCreateEntryFromEnv } from "../src/xsd-create-client.mjs";

// XSD WeChat channel 1923 fixed amounts: 30/50 CNY only.
test("wechat amount policy is exactly 30/50 CNY", () => {
  for (const [amountMinor, expected] of [
    [1000, false], [3000, true], [5000, true],
    [10000, false], [20000, false], [30000, false],
  ]) {
    assert.equal(isWechatAmountSupported(amountMinor), expected, String(amountMinor));
  }
});

test("offer projection advertises wechat only on 30/50", () => {
  const offers = projectRechargeOffers(JSON.stringify(
    [10, 30, 50, 100, 200, 300].map((units) => ({
      offerRef: `coins_${units}`, coinUnits: units, currency: "CNY",
      amountMinor: units * 100, provider: "xsd",
    }))));
  assert.deepEqual(offers.map((offer) => offer.paymentMethods), [
    ["alipay"], ["alipay", "wechat_pay"], ["alipay", "wechat_pay"],
    ["alipay"], ["alipay"], ["alipay"],
  ]);
});

test("xsd create client refuses wechat non-30/50 before provider call", async () => {
  const env = {
    XSD_MERCHANT_ID: "synthetic-merchant-1",
    XSD_CALLBACK_SECRET: "synthetic-xsd-secret-0001",
    XSD_PAYMENT_METHOD: "alipay",
    XSD_NOTIFY_URL: "https://agent-control.example.test/notify",
    XSD_RETURN_URL: "https://portal.example.test/wallet",
  };
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls += 1;
    const codeUrl = init.body.includes("channel=1923")
      ? "weixin://wxpay/bizpayurl?pr=synthetic"
      : "https://www.xsd8866.com/pay/synthetic";
    return new Response(JSON.stringify(
      { code: "200", error: "ok", datas: { code_url: codeUrl } }),
      { headers: { "content-type": "application/json" } });
  };
  const createEntry = xsdCreateEntryFromEnv(env, fetchImpl);
  for (const amountMinor of [1000, 10000]) {
    await assert.rejects(
      createEntry({ paymentOrderRef: "order-x", amountMinor, paymentMethod: "wechat_pay" }),
      (error) => error.code === "wechat_amount_not_supported"
        && /微信支付仅支持30\/50元/.test(error.message));
  }
  assert.equal(calls, 0);
  for (const [amountMinor, paymentMethod] of [
    [3000, "wechat_pay"], [5000, "wechat_pay"], [1000, "alipay"],
  ]) {
    const entry = await createEntry(
      { paymentOrderRef: "order-x", amountMinor, paymentMethod });
    assert.ok(entry.url);
  }
  assert.equal(calls, 3);
});
