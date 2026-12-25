import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, test, vi } from "vitest";
import { portalRechargeOrderDetailsPlacement } from "../features/user-portal/recharge";
import * as recharge from "../features/user-portal/recharge";
import type { PortalRechargeModel, PortalRechargeOrder } from "../features/user-portal/recharge";

vi.mock("qrcode", () => ({ default: { toDataURL: vi.fn(async () => "data:image/png;base64,cXJjb2Rl") } }));

afterEach(cleanup);

function model(order: PortalRechargeOrder | null = null): PortalRechargeModel {
  return { available: true, dialogOpen: true, offersState: { status: "ready" },
    offers: [10, 30, 50, 100, 200, 300].map(units => ({ offerRef: `layout_coins_${units}`,
      quoteVersion: 1, paidCoinUnits: units, amountMinor: units * 100, currency: "CNY",
      currencyExponent: 2, paymentMethods: ["alipay"] })),
    activeOrder: order, busy: false, error: null, openDialog: vi.fn(), closeDialog: vi.fn(),
    retryOffers: vi.fn(), createOrder: vi.fn(async () => undefined),
    continueOrderPayment: vi.fn(() => "redirected" as const), retryCreateOrder: vi.fn(async () => undefined) };
}
function order(status: PortalRechargeOrder["status"] = "entry_ready"): PortalRechargeOrder {
  return { orderRef: "layout_payment_order_long_private_reference_001", offerRef: "layout_coins_30",
    quoteVersion: 1, expectedPaidCoinUnits: 30, amountMinor: 3000, currency: "CNY", currencyExponent: 2,
    adapterKey: "xsd_v1", paymentMethod: "alipay", status, providerOrderRef: null,
    nextAction: { type: "redirect", url: "https://checkout.example.test/synthetic", expiresAt: "2030-01-01T00:00:00.000Z" },
    walletOperationRef: null, walletLotRef: null, expiresAt: "2030-01-01T00:00:00.000Z",
    createdAt: "2026-09-06T00:00:00.000Z", updatedAt: "2026-09-06T00:00:00.000Z" };
}

describe("shared recharge offers", () => {
  test("removes only compact Alipay-only chips while retaining the named payment action", () => {
    const current = model();
    const { rerender } = render(<recharge.PortalRechargeOffers compact locale="zh" model={current} />);
    expect(screen.queryAllByText("支付宝", { exact: true })).toHaveLength(0);
    expect(screen.getAllByRole("button", { name: /^支付宝支付/ })).toHaveLength(6);
    rerender(<recharge.PortalRechargeOffers locale="zh" model={current} />);
    expect(screen.getAllByText("支付宝", { exact: true })).toHaveLength(6);
  });
  test("preserves multi-method and non-Alipay method information in compact cards", () => {
    const current = model();
    current.offers[1].paymentMethods = ["alipay", "wechat_pay"];
    current.offers[2].paymentMethods = ["paypal"];
    render(<recharge.PortalRechargeOffers compact locale="en" model={current} />);
    const cards = screen.getAllByRole("listitem");
    expect(within(cards[1]).getByText("Alipay", { exact: true })).toBeVisible();
    expect(within(cards[1]).getByText("WeChat Pay", { exact: true })).toBeVisible();
    expect(within(cards[2]).getByText("PayPal", { exact: true })).toBeVisible();
    expect(within(cards[1]).getByRole("button")).toHaveTextContent("Create order and pay");
    expect(within(cards[2]).getByRole("button")).toHaveTextContent("Create order and pay");
  });
  test("renders the six server denominations inline and delegates selection without creating twice", () => {
    const current = model(); const onChoose = vi.fn();
    render(<recharge.PortalRechargeOffers locale="zh" model={current} onChoose={onChoose} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    const cards = screen.getAllByRole("listitem");
    expect(cards).toHaveLength(6);
    const button = within(cards[1]).getByRole("button", { name: "支付宝支付 30 Coins，CNY 30.00，第 2 个档位" });
    expect(button).toHaveTextContent("支付宝支付");
    expect(button.querySelector("img")).toHaveAttribute("src", "/payment-alipay-icon.png");
    fireEvent.click(button);
    expect(onChoose).toHaveBeenCalledExactlyOnceWith("layout_coins_30");
    expect(current.createOrder).not.toHaveBeenCalled();
  });
  test("keeps default model dispatch and generic labels for multi-method offers", () => {
    const current = model(); current.offers[1].paymentMethods = ["alipay", "wechat_pay"];
    render(<recharge.PortalRechargeOffers locale="zh" model={current} />);
    const first = screen.getAllByRole("listitem")[1];
    const button = within(first).getByRole("button");
    expect(button).toHaveTextContent("创建订单并支付");
    expect(button.querySelector("img")).toBeNull();
    fireEvent.click(button);
    expect(current.createOrder).toHaveBeenCalledExactlyOnceWith("layout_coins_30");
  });
  test("wechat only on 30/50: other amounts alipay-only with bilingual note", () => {
    const current = model();
    for (const offer of current.offers) offer.paymentMethods = ["alipay", "wechat_pay"];
    const { rerender } = render(<recharge.PortalRechargeOffers compact locale="zh" model={current} />);
    expect(screen.getByText("微信支付仅支持30/50元，其他金额请使用支付宝。")).toBeVisible();
    const cards = screen.getAllByRole("listitem");
    // 10/100/200/300: no WeChat chip, Alipay action; 30/50 keep WeChat.
    for (const index of [0, 3, 4, 5]) {
      expect(within(cards[index]).queryByText("微信支付", { exact: true })).toBeNull();
      expect(within(cards[index]).getByRole("button")).toHaveTextContent("支付宝支付");
    }
    for (const index of [1, 2]) {
      expect(within(cards[index]).getByText("微信支付", { exact: true })).toBeVisible();
    }
    rerender(<recharge.PortalRechargeOffers compact locale="en" model={current} />);
    expect(screen.getByText(/WeChat Pay is available for ¥30 \/ ¥50 only/)).toBeVisible();
  });
  test("cannot start another denomination while the original create result is unresolved", () => {
    const current = { ...model(), unresolvedCreateOfferRef: "layout_coins_30", error: "create_unknown" as const };
    render(<recharge.PortalRechargeOffers locale="zh" model={current} />);
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });
  test("all inline payment buttons remain disabled and announce busy while creating", () => {
    const current = { ...model(), busy: true };
    render(<recharge.PortalRechargeOffers locale="zh" model={current} />);
    for (const button of screen.getAllByRole("button")) {
      expect(button).toBeDisabled(); expect(button).toHaveAttribute("aria-busy", "true"); fireEvent.click(button);
    }
    expect(current.createOrder).not.toHaveBeenCalled();
  });
});

describe("compact recharge checkout", () => {
  test("shows the payment amount, Coins product and exact handoff copy with the order reference collapsed", () => {
    const active = order(); const current = model(active);
    render(<recharge.PortalRechargeDialog locale="zh" model={current} />);
    expect(screen.getByText("CNY 30.00")).toHaveClass("portal-recharge-checkout__amount");
    expect(screen.getByText("30 Coins")).toBeVisible();
    expect(screen.getByText("请使用支付宝扫描二维码完成支付")).toBeVisible();
    expect(screen.queryByText(/第三方收银台/)).toBeNull();
    expect(screen.queryByText(active.orderRef)).toBeNull();
    // Order details is a dropdown: floating panel, collapsed by
    // default, expanding reveals method/amount/order number.
    const reveal = screen.getByRole("button", { name: "订单详情" });
    expect(reveal).toHaveAttribute("aria-expanded", "false");
    expect(reveal).toHaveClass("portal-recharge-checkout__order-details-trigger");
    fireEvent.click(reveal);
    expect(reveal).toHaveAttribute("aria-expanded", "true");
    const panel = document.getElementById("portal-recharge-order-details-panel");
    expect(panel).toHaveClass("portal-recharge-checkout__order-details-panel");
    expect(screen.getByText(active.orderRef)).toBeVisible();
    expect(panel).toHaveTextContent("支付方式");
    expect(panel).toHaveTextContent("支付宝");
    fireEvent.click(reveal);
    expect(reveal).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(active.orderRef)).toBeNull();
  });
  test("shows the payment QR code directly in the dialog with the button as fallback", async () => {
    const active = order(); const current = model(active);
    render(<recharge.PortalRechargeDialog locale="zh" model={current} />);
    const qr = await screen.findByRole("img", { name: "支付宝收款码" });
    expect(qr).toHaveAttribute("src", "data:image/png;base64,cXJjb2Rl");
    // QR centre and capsule both use the real shipped brand asset,
    // never a hand-drawn stand-in.
    const qrLogo = qr.parentElement?.querySelector(".portal-recharge-checkout__qr-logo");
    expect(qrLogo).toHaveAttribute("src", "/payment-alipay-icon.png");
    const capsule = screen.getByRole("button", { name: "打开支付宝支付，继续本次充值" });
    expect(capsule.querySelector(".portal-recharge-pay-button__logo img"))
      .toHaveAttribute("src", "/payment-alipay-icon.png");
    expect(screen.getByText("支付宝扫码支付")).toBeVisible();
    expect(screen.getByText("打开支付宝，使用「扫一扫」完成付款")).toBeVisible();
    expect(screen.getByRole("button", { name: "打开支付宝支付，继续本次充值" })).toBeVisible();
    expect(current.continueOrderPayment).not.toHaveBeenCalled();
  });
  test("wechat QR centre and capsule use the real WeChat Pay brand asset", async () => {
    const active = { ...order(), paymentMethod: "wechat_pay" as const };
    render(<recharge.PortalRechargeDialog locale="zh" model={model(active)} />);
    const qr = await screen.findByRole("img", { name: "微信收款码" });
    const qrLogo = qr.parentElement?.querySelector(".portal-recharge-checkout__qr-logo");
    expect(qrLogo).toHaveAttribute("src", "/payment-wechat-pay-icon.svg");
    const capsule = screen.getByRole("button", { name: /打开微信支付/ });
    expect(capsule.querySelector(".portal-recharge-pay-button__logo img"))
      .toHaveAttribute("src", "/payment-wechat-pay-icon.svg");
    expect(screen.queryByText(/支付宝/)).toBeNull();
  });
  test("continues the exact existing Alipay order without creating or settling an order", () => {
    const active = order(); const current = model(active);
    render(<recharge.PortalRechargeDialog locale="zh" model={current} />);
    const pay = screen.getByRole("button", { name: "打开支付宝支付，继续本次充值" });
    expect(pay).toHaveTextContent("打开支付宝支付");
    expect(pay.querySelector("img")).toHaveAttribute("src", "/payment-alipay-icon.png");
    expect(current.continueOrderPayment).not.toHaveBeenCalled();
    fireEvent.click(pay);
    expect(current.continueOrderPayment).toHaveBeenCalledExactlyOnceWith(active);
    expect(current.createOrder).not.toHaveBeenCalled();
  });
  test("busy keeps both existing-order payment and close controls disabled", () => {
    const current = { ...model(order()), busy: true };
    render(<recharge.PortalRechargeDialog locale="zh" model={current} />);
    const pay = screen.getByRole("button", { name: "打开支付宝支付，继续本次充值" });
    expect(pay).toBeDisabled();
    expect(pay).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "关闭" })).toBeDisabled();
    fireEvent.click(pay);
    expect(current.continueOrderPayment).not.toHaveBeenCalled();
    expect(current.createOrder).not.toHaveBeenCalled();
  });
  test.each(["created", "pending", "payment_verified", "credited", "failed_no_charge", "reconciliation_required", "expired"] as const)(
    "%s never presents a payment CTA", status => {
      render(<recharge.PortalRechargeDialog locale="zh" model={model(order(status))} />);
      expect(screen.queryByRole("button", { name: /继续支付|支付宝支付/ })).toBeNull();
    });
  test("expired redirect deadlines and missing next actions cannot continue payment", () => {
    const active = order(); active.nextAction = { ...active.nextAction!, expiresAt: "2020-01-01T00:00:00.000Z" };
    const { rerender } = render(<recharge.PortalRechargeDialog locale="zh" model={model(active)} />);
    expect(screen.queryByRole("button", { name: /继续支付|支付宝支付/ })).toBeNull();
    rerender(<recharge.PortalRechargeDialog locale="zh" model={model({ ...order(), nextAction: null })} />);
    expect(screen.queryByRole("button", { name: /继续支付|支付宝支付/ })).toBeNull();
  });
  test("shows only the chosen denomination while an inline order is being created", () => {
    const current = { ...model(), busy: true };
    const selectedOffer = current.offers[1];
    render(<recharge.PortalRechargeDialog locale="zh" model={current} selectedOffer={selectedOffer} />);
    expect(screen.getByRole("dialog")).toHaveClass("portal-recharge-dialog--checkout");
    expect(screen.getByText(`${selectedOffer.paidCoinUnits} Coins`)).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("正在创建充值订单");
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByRole("button", { name: /支付宝支付|继续支付/ })).toBeNull();
    expect(current.createOrder).not.toHaveBeenCalled();
  });
  test("preserves unknown-create recovery without new offers or payment actions", () => {
    const current = { ...model(), unresolvedCreateOfferRef: "layout_coins_30", error: "create_unknown" as const };
    render(<recharge.PortalRechargeDialog locale="zh" model={current} />);
    expect(screen.getByRole("alert")).toHaveTextContent("不要重新创建或重复支付");
    fireEvent.click(screen.getByRole("button", { name: "确认本次充值订单" }));
    expect(current.retryCreateOrder).toHaveBeenCalledOnce();
    expect(current.createOrder).not.toHaveBeenCalled();
    expect(screen.queryByRole("list")).toBeNull();
  });

  test("an Alipay order with an aggregate QR never mentions WeChat anywhere", async () => {
    const aggregateUrl =
      "https://agent-control.flinkvpn.com/pay/recharge/layout_payment_order_002?t=synthetic-hmac";
    const active: PortalRechargeOrder = {
      ...order(), amountMinor: 1000, expectedPaidCoinUnits: 10,
      nextAction: { ...order().nextAction!, aggregateUrl },
    };
    render(<recharge.PortalRechargeDialog locale="zh" model={model(active)} />);
    expect(await screen.findByRole("img", { name: "支付宝收款码" })).toBeVisible();
    expect(screen.getByText("支付宝扫码支付")).toBeVisible();
    expect(screen.getByRole("dialog").textContent).not.toContain("微信");
  });
  test("a WeChat order never mentions Alipay anywhere", async () => {
    const active: PortalRechargeOrder = { ...order(), paymentMethod: "wechat_pay" };
    render(<recharge.PortalRechargeDialog locale="zh" model={model(active)} />);
    expect(await screen.findByRole("img", { name: "微信收款码" })).toBeVisible();
    expect(screen.getByText("微信扫码支付")).toBeVisible();
    expect(screen.getByText("请使用微信扫描二维码完成支付")).toBeVisible();
    expect(screen.getByRole("button", { name: "打开微信支付，继续本次充值" })).toBeVisible();
    expect(screen.getByRole("dialog").textContent).not.toContain("支付宝");
  });
});

describe("order-details panel placement (direction-adaptive)", () => {
  test("opens below when the space below fits the panel, including an exact fit", () => {
    expect(portalRechargeOrderDetailsPlacement({
      panelHeight: 200, triggerBottom: 144, triggerTop: 100, viewportHeight: 768,
    })).toBe("below");
    // spaceBelow = 768 - 550 - 12 = 206 = panelHeight + gap exactly.
    expect(portalRechargeOrderDetailsPlacement({
      panelHeight: 200, triggerBottom: 550, triggerTop: 506, viewportHeight: 768,
    })).toBe("below");
  });
  test("opens above when below cannot fit it and above is roomier", () => {
    expect(portalRechargeOrderDetailsPlacement({
      panelHeight: 200, triggerBottom: 644, triggerTop: 600, viewportHeight: 768,
    })).toBe("above");
  });
  test("stays below when below cannot fit it but above is not roomier", () => {
    // Short viewport, trigger near the top: above has less room.
    expect(portalRechargeOrderDetailsPlacement({
      panelHeight: 200, triggerBottom: 144, triggerTop: 100, viewportHeight: 300,
    })).toBe("below");
    // Equal room both ways is not "roomier above".
    expect(portalRechargeOrderDetailsPlacement({
      panelHeight: 200, triggerBottom: 212, triggerTop: 168, viewportHeight: 380,
    })).toBe("below");
  });

  // jsdom has no layout: drive the component's measurement with
  // mocked rects keyed by the trigger wrapper / panel identity.
  function mockLayout(triggerTop: number, panelHeight = 200, viewportHeight = 768) {
    const state = { triggerTop };
    Object.defineProperty(window, "innerHeight", { configurable: true, value: viewportHeight });
    const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const isPanel = this.id === "portal-recharge-order-details-panel";
      const isModal = this.classList.contains("modal-panel");
      const top = isPanel || isModal ? 0 : state.triggerTop;
      const height = isPanel ? panelHeight : isModal ? viewportHeight : 44;
      return {
        bottom: top + height, height, left: 0, right: 320, top, width: 320, x: 0, y: top,
        toJSON: () => ({}),
      } as DOMRect;
    });
    return { state, restore: () => spy.mockRestore() };
  }

  test("flips upward with placement marker and flipped chevron when the trigger sits low", () => {
    const layout = mockLayout(600);
    try {
      render(<recharge.PortalRechargeDialog locale="zh" model={model(order())} />);
      const reveal = screen.getByRole("button", { name: "订单详情" });
      fireEvent.click(reveal);
      const panel = document.getElementById("portal-recharge-order-details-panel");
      expect(panel).toHaveAttribute("data-placement", "above");
      expect(panel).toHaveClass("portal-recharge-checkout__order-details-panel--above");
      expect(panel?.parentElement).toHaveAttribute("data-placement", "above");
      expect(reveal.querySelector("svg")).toHaveClass(
        "portal-recharge-checkout__order-details-chevron--open-above");
      // Height capped to the actual space above: 600 - 12 margin - 6 gap.
      expect(panel).toHaveStyle({ maxHeight: "582px" });
      expect(screen.getByText(order().orderRef)).toBeVisible();
    } finally {
      layout.restore();
    }
  });
  test("opens downward when there is room below, and re-measures on resize/scroll", () => {
    const layout = mockLayout(100);
    try {
      render(<recharge.PortalRechargeDialog locale="zh" model={model(order())} />);
      const reveal = screen.getByRole("button", { name: "订单详情" });
      fireEvent.click(reveal);
      const panel = document.getElementById("portal-recharge-order-details-panel");
      expect(panel).toHaveAttribute("data-placement", "below");
      expect(panel).not.toHaveClass("portal-recharge-checkout__order-details-panel--above");
      expect(reveal.querySelector("svg")).not.toHaveClass(
        "portal-recharge-checkout__order-details-chevron--open-above");
      // Screen shrinks / content scrolls so the trigger ends up low:
      // the open panel re-measures and flips instead of clipping.
      layout.state.triggerTop = 600;
      fireEvent(window, new Event("resize"));
      expect(panel).toHaveAttribute("data-placement", "above");
      layout.state.triggerTop = 100;
      fireEvent(window, new Event("scroll"));
      expect(panel).toHaveAttribute("data-placement", "below");
    } finally {
      layout.restore();
    }
  });

  test("short viewport: upward panel is capped to the space above, not the viewport", () => {
    // Neither side fits 200px in a 300px viewport; above (158px)
    // beats below (74px), and the cap must be 158 - 6 gap = 152px
    // so the panel cannot run past the modal's top edge.
    const layout = mockLayout(170, 200, 300);
    try {
      render(<recharge.PortalRechargeDialog locale="zh" model={model(order())} />);
      fireEvent.click(screen.getByRole("button", { name: "订单详情" }));
      const panel = document.getElementById("portal-recharge-order-details-panel");
      expect(panel).toHaveAttribute("data-placement", "above");
      expect(panel).toHaveStyle({ maxHeight: "152px" });
    } finally {
      layout.restore();
    }
  });
});
