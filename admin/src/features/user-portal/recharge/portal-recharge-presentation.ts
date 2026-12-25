import type {
  PortalRechargeOffer,
  PortalRechargeOrder,
  PortalRechargePaymentMethod,
} from "./portal-recharge-client";

type PortalRechargeAmount = Pick<
  PortalRechargeOffer | PortalRechargeOrder,
  "amountMinor" | "currency" | "currencyExponent"
>;

export function formatPortalRechargeAmount({
  amountMinor,
  currency,
  currencyExponent,
}: PortalRechargeAmount) {
  const digits = String(amountMinor).padStart(currencyExponent + 1, "0");
  if (currencyExponent === 0) return `${currency} ${digits}`;
  const integer = digits.slice(0, -currencyExponent);
  const fraction = digits.slice(-currencyExponent);
  return `${currency} ${integer}.${fraction}`;
}

// XSD WeChat channel only accepts fixed 30 / 50 CNY amounts
// (provider rejects other WeChat orders). The Worker projection
// already omits wechat_pay for other amounts; filtering here too
// keeps a stale catalog from ever advertising WeChat on a
// denomination that cannot pay with it. Alipay is unaffected.
export function portalRechargeWechatAmountSupported(
  offer: Pick<PortalRechargeOffer, "amountMinor" | "currency" | "currencyExponent">,
) {
  return offer.currency === "CNY" && offer.currencyExponent === 2
    && (offer.amountMinor === 3000 || offer.amountMinor === 5000);
}

export function portalRechargeEffectivePaymentMethods(
  offer: PortalRechargeOffer,
): readonly PortalRechargePaymentMethod[] {
  if (portalRechargeWechatAmountSupported(offer)) return offer.paymentMethods;
  return offer.paymentMethods.filter((method) => method !== "wechat_pay");
}

export function portalRechargePaymentMethodLabel(
  method: PortalRechargePaymentMethod,
  locale: "zh" | "en",
) {
  const labels: Record<PortalRechargePaymentMethod, { zh: string; en: string }> = {
    alipay: { zh: "支付宝", en: "Alipay" },
    wechat_pay: { zh: "微信支付", en: "WeChat Pay" },
    paypal: { zh: "PayPal", en: "PayPal" },
  };
  return labels[method][locale];
}
