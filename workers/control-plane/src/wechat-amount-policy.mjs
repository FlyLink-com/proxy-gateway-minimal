// XSD WeChat channel 1923 only accepts fixed 30 / 50 CNY amounts
// (Yi 2026-12-25: a 10 CNY WeChat order is rejected by the
// provider with code 400 and no payment entry, while 30 CNY
// returns an entry). Every other denomination must pay via
// Alipay (channel 1917, all amounts). This is the single rule
// shared by the offer projection, order creation, the aggregate
// QR landing, and the XSD create client.
export const WECHAT_SUPPORTED_AMOUNT_MINOR = Object.freeze([3000, 5000]);

export function isWechatAmountSupported(amountMinor) {
  return WECHAT_SUPPORTED_AMOUNT_MINOR.includes(amountMinor);
}

export const WECHAT_AMOUNT_NOT_SUPPORTED_CODE = "wechat_amount_not_supported";
export const WECHAT_AMOUNT_NOT_SUPPORTED_MESSAGE =
  "微信支付仅支持30/50元，其他金额请使用支付宝。";
