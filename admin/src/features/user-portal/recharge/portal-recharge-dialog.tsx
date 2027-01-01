import { AlertTriangle, CheckCircle2, ChevronDown, Clock3, Circle, LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { ModalFrame } from "../../../shared/public/modal-frame";

import {
  formatPortalRechargeAmount,
  formatPortalRechargeCountdown,
  portalRechargePaymentMethodIconAsset,
  portalRechargePaymentMethodLabel,
} from "./portal-recharge-presentation";
import { canContinuePortalRechargeOrder } from "./portal-recharge-payment-handoff";
import { PortalRechargeOffers } from "./portal-recharge-offers";
import type { PortalRechargeModel } from "./use-portal-recharge";
import type { PortalRechargeOffer } from "./portal-recharge-client";
import { portalAssetPath } from "../portal-entry";

type RechargeStatusTone = "neutral" | "pending" | "success" | "attention";

export type PortalRechargeOrderDetailsPlacement = "below" | "above";

// Direction-adaptive order-details panel (Yi 2026-12-25): the panel
// opens downward by default, but when the space below the trigger
// cannot fit it and there is more room above, it opens upward
// instead of running off the bottom of the screen. Pure so the
// boundary cases are unit-testable without a layout engine.
export function portalRechargeOrderDetailsPlacement({
  boundsBottom,
  boundsTop = 0,
  gap = 6,
  margin = 12,
  panelHeight,
  triggerBottom,
  triggerTop,
  viewportHeight,
}: {
  // Visible clipping bounds: the viewport intersected with the
  // modal panel (which scrolls and clips). Defaults to viewport.
  boundsBottom?: number;
  boundsTop?: number;
  gap?: number;
  margin?: number;
  panelHeight: number;
  triggerBottom: number;
  triggerTop: number;
  viewportHeight: number;
}): PortalRechargeOrderDetailsPlacement {
  const spaceBelow = (boundsBottom ?? viewportHeight) - triggerBottom - margin;
  const spaceAbove = triggerTop - boundsTop - margin;
  return spaceBelow < panelHeight + gap && spaceAbove > spaceBelow ? "above" : "below";
}

type RechargeStatusMeta = {
  description: string;
  note?: string;
  title: string;
  tone: RechargeStatusTone;
};

function statusMeta(
  status: NonNullable<PortalRechargeModel["activeOrder"]>["status"],
  zh: boolean,
  paidCoinUnits: number,
  paymentMethod?: string,
): RechargeStatusMeta {
  const labels: Record<
    NonNullable<PortalRechargeModel["activeOrder"]>["status"],
    RechargeStatusMeta
  > = {
    created: {
      title: zh ? "正在创建充值订单" : "Creating recharge order",
      description: zh ? "正在准备支付页面" : "Preparing the payment page",
      tone: "neutral",
    },
    entry_ready: {
      title: zh ? "等待付款" : "Waiting for payment",
      // Channel-isolated copy (Yi 2026-12-24): an Alipay order never
      // mentions WeChat and vice versa, even when the QR payload is
      // the aggregate landing URL. The payload is unchanged; only
      // the words follow the channel the user chose.
      description: paymentMethod === "alipay"
        ? zh ? "请使用支付宝扫描二维码完成支付" : "Scan the QR code with Alipay to pay"
        : paymentMethod === "wechat_pay"
          ? zh ? "请使用微信扫描二维码完成支付" : "Scan the QR code with WeChat to pay"
          : zh ? "即将跳转支付页面" : "You will be redirected to the payment page",
      tone: "neutral",
    },
    pending: {
      title: zh ? "支付确认中" : "Payment confirmation pending",
      description: zh ? "支付方正在处理，请勿重复支付" : "The payment provider is processing this payment. Do not pay again.",
      note: zh
        ? "系统正在自动确认，通常约 10 秒完成，最长约 2 分钟"
        : "We are confirming automatically. Usually about 10 seconds, at most 2 minutes.",
      tone: "pending",
    },
    payment_verified: {
      title: zh ? "支付已验证，正在入账" : "Payment verified; crediting Wallet",
      description: zh ? `${paidCoinUnits} Coins 正在写入钱包` : `${paidCoinUnits} Coins are being credited to the Wallet.`,
      note: zh ? "无需重复支付，到账后余额会自动刷新" : "No further payment action is needed; the Wallet updates automatically.",
      tone: "pending",
    },
    credited: {
      title: zh ? "充值已到账" : "Recharge credited",
      description: zh ? `${paidCoinUnits} paid Coins 已可用` : `${paidCoinUnits} paid Coins are available.`,
      tone: "success",
    },
    failed_no_charge: {
      title: zh ? "支付未完成，未扣款" : "Payment incomplete; no charge",
      description: zh ? "本次充值未完成，未产生扣款" : "This recharge did not complete and no charge was made.",
      tone: "attention",
    },
    reconciliation_required: {
      title: zh ? "需要人工核对" : "Support review required",
      description: zh ? "支付结果正在核对，暂不会重复入账" : "The payment result is being reviewed; no duplicate credit will be created.",
      tone: "attention",
    },
    expired: {
      title: zh ? "充值订单已过期" : "Recharge order expired",
      description: zh ? "该订单已结束，如需充值请重新创建订单" : "This order has ended. Create a new order to recharge.",
      tone: "neutral",
    },
  };
  return labels[status];
}

function statusIcon(tone: RechargeStatusTone) {
  if (tone === "pending") return Clock3;
  if (tone === "success") return CheckCircle2;
  if (tone === "attention") return AlertTriangle;
  return Circle;
}

// The provider entry URL (XSD code_url) is the scannable payment
// payload itself, same as the legacy BWH flow encoded checkoutUrl
// into the QR. Render it directly in the dialog so paying never
// requires leaving for an external page first.
function PortalRechargeQr({ url, zh, paymentMethod }: {
  url: string;
  zh: boolean;
  paymentMethod: "alipay" | "wechat_pay";
}) {
  const [dataUri, setDataUri] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setDataUri(null);
    import("qrcode")
      .then(({ default: QRCode }) => QRCode.toDataURL(url, {
        // Q (not M): the centre carries the real brand mark below,
        // so keep extra error correction for scan reliability.
        errorCorrectionLevel: "Q",
        margin: 1,
        width: 224,
      }))
      .then((uri) => { if (!cancelled) setDataUri(uri); })
      .catch(() => { if (!cancelled) setDataUri(null); });
    return () => { cancelled = true; };
  }, [url]);
  if (!dataUri) return null;
  // Real brand assets already shipped in admin/public (same files the
  // capsule button and QR title use) — never a hand-drawn stand-in.
  const brandIcon = portalRechargePaymentMethodIconAsset(paymentMethod);
  return (
    <figure className="portal-recharge-checkout__qr">
      <span className="portal-recharge-checkout__qr-media">
        <img
          alt={paymentMethod === "wechat_pay"
            ? zh ? "微信收款码" : "WeChat payment QR code"
            : zh ? "支付宝收款码" : "Alipay payment QR code"}
          height={224}
          src={dataUri}
          width={224}
        />
        {brandIcon ? (
          <img
            alt=""
            aria-hidden="true"
            className="portal-recharge-checkout__qr-logo"
            src={portalAssetPath(brandIcon)}
          />
        ) : null}
      </span>
      <figcaption>{paymentMethod === "wechat_pay"
        ? zh ? "打开微信，使用「扫一扫」完成付款" : "Open WeChat and scan to complete payment"
        : zh ? "打开支付宝，使用「扫一扫」完成付款" : "Open Alipay and scan to complete payment"}</figcaption>
    </figure>
  );
}

// Ticks once a second inside this component only, so the countdown
// never re-renders the whole dialog.
function usePortalRechargeCountdown(deadlineMs: number | null) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (deadlineMs === null) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [deadlineMs]);
  if (deadlineMs === null) return null;
  return deadlineMs - nowMs;
}

export function PortalRechargeDialog({
  locale,
  model,
  selectedOffer,
}: {
  locale: "zh" | "en";
  model: PortalRechargeModel;
  selectedOffer?: PortalRechargeOffer;
}) {
  const zh = locale === "zh";
  const order = model.activeOrder;
  const [detailsOpenFor, setDetailsOpenFor] = useState<string | null>(null);
  const detailsOpen = Boolean(order && detailsOpenFor === order.orderRef);
  const [detailsPlacement, setDetailsPlacement] =
    useState<PortalRechargeOrderDetailsPlacement>("below");
  const [detailsMaxHeight, setDetailsMaxHeight] = useState<number | null>(null);
  const detailsRef = useRef<HTMLDivElement | null>(null);
  const detailsPanelRef = useRef<HTMLDivElement | null>(null);
  // Measure the real trigger/panel against the visible bounds
  // (viewport ∩ modal panel, which clips). The panel is absolutely
  // positioned either way, so flipping direction never stretches
  // or shifts the main dialog. Its height is capped to the actual
  // space in the chosen direction — on a short screen neither side
  // may fit it whole, and a viewport-wide cap would let an upward
  // panel run past the modal's top edge and hide details.
  const measureDetailsPlacement = useCallback(() => {
    const trigger = detailsRef.current;
    const panel = detailsPanelRef.current;
    if (!trigger || !panel) return;
    const triggerRect = trigger.getBoundingClientRect();
    const modalRect = trigger.closest(".modal-panel")?.getBoundingClientRect();
    const boundsTop = Math.max(0, modalRect?.top ?? 0);
    const boundsBottom = Math.min(window.innerHeight, modalRect?.bottom ?? window.innerHeight);
    // Natural (uncapped) height: scrollHeight stays whole even
    // when a previous cap shrank the rendered box.
    const panelHeight = Math.max(panel.scrollHeight, panel.getBoundingClientRect().height);
    const placement = portalRechargeOrderDetailsPlacement({
      boundsBottom,
      boundsTop,
      panelHeight,
      triggerBottom: triggerRect.bottom,
      triggerTop: triggerRect.top,
      viewportHeight: window.innerHeight,
    });
    const space = placement === "above"
      ? triggerRect.top - boundsTop - 12
      : boundsBottom - triggerRect.bottom - 12;
    setDetailsPlacement(placement);
    setDetailsMaxHeight(Math.max(0, space - 6));
  }, []);
  // Layout effect: runs before paint, so an upward flip on open is
  // never seen as a downward flash first. Resize/scroll (capture,
  // to catch the modal's own scroller) re-measure while open.
  useLayoutEffect(() => {
    if (!detailsOpen) return;
    measureDetailsPlacement();
    window.addEventListener("resize", measureDetailsPlacement);
    window.addEventListener("scroll", measureDetailsPlacement, true);
    return () => {
      window.removeEventListener("resize", measureDetailsPlacement);
      window.removeEventListener("scroll", measureDetailsPlacement, true);
    };
  }, [detailsOpen, measureDetailsPlacement]);
  useEffect(() => {
    if (!detailsOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (detailsRef.current && !detailsRef.current.contains(event.target as Node)) {
        setDetailsOpenFor(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDetailsOpenFor(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [detailsOpen]);
  const canPay = Boolean(order && canContinuePortalRechargeOrder(order));
  const meta = order ? statusMeta(order.status, zh, order.expectedPaidCoinUnits, order.paymentMethod) : null;
  const Icon = meta ? statusIcon(meta.tone) : null;
  const isQrMethod = order?.paymentMethod === "alipay" || order?.paymentMethod === "wechat_pay";
  const methodIcon = order ? portalRechargePaymentMethodIconAsset(order.paymentMethod) : null;
  const methodLabel = order ? portalRechargePaymentMethodLabel(order.paymentMethod, locale) : "";
  const openMethodLabel = zh
    ? `打开${order?.paymentMethod === "alipay" ? "支付宝支付" : methodLabel}`
    : `Open ${methodLabel} to pay`;
  const deadlineMs = useMemo(() => {
    if (!order || order.status !== "entry_ready") return null;
    const orderExpiry = Date.parse(order.expiresAt);
    const actionExpiry = order.nextAction
      ? Date.parse(order.nextAction.expiresAt)
      : Number.POSITIVE_INFINITY;
    const deadline = Math.min(orderExpiry, actionExpiry);
    return Number.isFinite(deadline) ? deadline : null;
  }, [order]);
  const remainingMs = usePortalRechargeCountdown(deadlineMs);
  const entryExpired = remainingMs !== null && remainingMs <= 0;
  const delayed = model.error === "delayed";
  const pending = !delayed
    && (order?.status === "pending" || order?.status === "payment_verified");
  return (
    <ModalFrame
      closeDisabled={model.busy}
      closeLabel={zh ? "关闭" : "Close"}
      onClose={model.closeDialog}
      panelClassName={order || (model.busy && selectedOffer)
        ? "portal-recharge-dialog portal-recharge-dialog--checkout" : "portal-recharge-dialog"}
      title={zh ? "充值 Coins" : "Recharge Coins"}
      titleId="portal-recharge-dialog-title"
    >
      {model.error ? (
        <div className="portal-recharge-state" role="alert">
          {model.error === "create_unknown"
            ? zh
              ? "充值订单结果尚未确认。请确认本次订单，不要重新创建或重复支付。"
              : "The recharge order result is not yet confirmed. Check this attempt; do not create another order or pay again."
            : model.error === "entry_expired"
              ? zh ? "支付入口已过期，请更新订单状态后再继续；未创建新的充值订单。"
                : "The payment entry has expired. Refresh the order status before continuing; no new order was created."
            : model.error === "channel_unavailable"
              ? zh ? "该支付渠道暂时不可用，请使用另一支付渠道。"
                : "That payment channel is temporarily unavailable. Please use another payment channel."
            : model.error === "unavailable"
            ? zh ? "Coins 充值暂不可用。" : "Coins recharge is unavailable."
            : model.error === "delayed"
              ? zh
                ? "支付确认时间较长。可前往订单中心查看最新状态，请勿重复支付。"
                : "Payment confirmation is taking longer than expected. Check Orders for the latest status. Do not pay again."
              : zh ? "充值请求失败，请安全重试。" : "Recharge request failed. Retry safely."}
        </div>
      ) : null}
      {model.unresolvedCreateOfferRef ? (
        <div className="portal-recharge-state">
          <button type="button" disabled={model.busy}
            aria-busy={model.busy ? "true" : undefined}
            onClick={() => void model.retryCreateOrder?.()}>
            {model.busy
              ? zh ? "正在确认本次订单…" : "Checking this attempt…"
              : zh ? "确认本次充值订单" : "Check this recharge attempt"}
          </button>
          <p>{zh ? "可关闭此窗口，稍后返回确认。关闭不会取消已经创建的订单。"
            : "You can close this window and return to check. Closing does not cancel an order already created."}</p>
        </div>
      ) : order ? (
        <section className="portal-recharge-order portal-recharge-checkout" aria-label={zh ? "充值订单" : "Recharge order"}>
          <div className="portal-recharge-checkout__summary">
            <span className="portal-recharge-offer-label">{zh ? "支付金额" : "Payment amount"}</span>
            <strong className="portal-recharge-checkout__amount">{formatPortalRechargeAmount(order)}</strong>
            <p className="portal-recharge-checkout__product">{order.expectedPaidCoinUnits} Coins</p>
          </div>
          <div
            aria-busy={model.busy || pending ? "true" : undefined}
            aria-label={meta?.title}
            aria-live="polite"
            className={order.status === "entry_ready" && isQrMethod
              ? "portal-recharge-status-card portal-recharge-status-card--waiting"
              : `portal-recharge-status-card portal-recharge-status-card--${meta?.tone ?? "neutral"}`}
            role="status"
          >
            <div className="portal-recharge-status-card__icon" aria-hidden="true">
              {Icon ? <Icon /> : null}
            </div>
            <h4>{meta?.title}</h4>
            <p>{meta?.description}</p>
            {meta?.note && !delayed ? (
              <p className="portal-recharge-status-card__note">
                <LoaderCircle aria-hidden="true" className="portal-recharge-status-card__spinner" />
                {meta.note}
              </p>
            ) : null}
            {entryExpired ? (
              <p className="portal-recharge-status-card__note">
                {zh
                  ? "支付入口已过期，正在确认订单状态，请勿重复支付。"
                  : "The payment entry has expired. We are confirming the order status; do not pay again."}
              </p>
            ) : null}
            {remainingMs !== null ? (
              <span className="portal-recharge-expiry" role="timer">
                <span>{zh ? "订单有效期" : "Order valid for"}</span>
                <strong>{entryExpired
                  ? zh ? "已过期" : "Expired"
                  : formatPortalRechargeCountdown(remainingMs)}</strong>
              </span>
            ) : null}
          </div>
          {/* Order details as a dropdown (Yi 2026-12-25): blue
              thin-line rounded trigger, translucent-white floating
              panel. The panel is absolutely positioned so expanding
              it never stretches or shifts the main dialog, and it
              flips upward when the screen below cannot fit it. */}
          <div
            className="portal-recharge-checkout__order-details"
            data-placement={detailsOpen ? detailsPlacement : undefined}
            ref={detailsRef}
          >
            <button
              aria-controls="portal-recharge-order-details-panel"
              aria-expanded={detailsOpen}
              aria-haspopup="true"
              className="portal-recharge-checkout__order-details-trigger"
              type="button"
              onClick={() => {
                // Reset to the default direction on every toggle;
                // the layout effect re-measures before paint.
                setDetailsPlacement("below");
                setDetailsMaxHeight(null);
                setDetailsOpenFor(detailsOpen ? null : order.orderRef);
              }}
            >
              <span>{zh ? "订单详情" : "Order details"}</span>
              <ChevronDown aria-hidden="true" className={detailsOpen
                ? detailsPlacement === "above"
                  ? "portal-recharge-checkout__order-details-chevron portal-recharge-checkout__order-details-chevron--open portal-recharge-checkout__order-details-chevron--open-above"
                  : "portal-recharge-checkout__order-details-chevron portal-recharge-checkout__order-details-chevron--open"
                : "portal-recharge-checkout__order-details-chevron"} />
            </button>
            {detailsOpen ? (
              <div
                className={detailsPlacement === "above"
                  ? "portal-recharge-checkout__order-details-panel portal-recharge-checkout__order-details-panel--above"
                  : "portal-recharge-checkout__order-details-panel"}
                data-placement={detailsPlacement}
                id="portal-recharge-order-details-panel"
                ref={detailsPanelRef}
                style={detailsMaxHeight === null ? undefined : { maxHeight: detailsMaxHeight }}
              >
                <dl className="portal-recharge-checkout__details">
                  <div><dt>{zh ? "支付方式" : "Payment method"}</dt><dd>{portalRechargePaymentMethodLabel(order.paymentMethod, locale)}</dd></div>
                  <div><dt>{zh ? "支付金额" : "Payment amount"}</dt><dd>{formatPortalRechargeAmount(order)}</dd></div>
                  <div><dt>{zh ? "到账" : "Coins"}</dt><dd>{order.expectedPaidCoinUnits} Coins</dd></div>
                  <div className="portal-recharge-checkout__details-reference">
                    <dt>{zh ? "订单号" : "Order number"}</dt><dd>{order.orderRef}</dd>
                  </div>
                </dl>
              </div>
            ) : null}
          </div>
          {canPay && isQrMethod && order.nextAction ? (
            <div className="portal-recharge-checkout__qr-card">
              <div className="portal-recharge-checkout__qr-title">
                {methodIcon ? <img alt="" aria-hidden="true" src={portalAssetPath(methodIcon)} /> : null}
                <span>{order.paymentMethod === "wechat_pay"
                  ? zh ? "微信扫码支付" : "Scan with WeChat"
                  : zh ? "支付宝扫码支付" : "Scan with Alipay"}</span>
              </div>
              <PortalRechargeQr
                url={order.nextAction.aggregateUrl ?? order.nextAction.url}
                zh={zh}
                paymentMethod={order.paymentMethod === "wechat_pay" ? "wechat_pay" : "alipay"}
              />
            </div>
          ) : null}
          {canPay ? (
            <button type="button" disabled={model.busy} aria-busy={model.busy ? "true" : undefined}
              aria-label={isQrMethod
                ? zh ? `${openMethodLabel}，继续本次充值` : `${openMethodLabel}, continue this recharge`
                : zh ? "继续支付" : "Continue payment"}
              className={isQrMethod
                ? `portal-recharge-pay-button portal-recharge-pay-button--${order.paymentMethod} portal-recharge-checkout__pay`
                : "portal-recharge-pay-button portal-recharge-pay-button--primary portal-recharge-checkout__pay"}
              onClick={() => model.continueOrderPayment(order)}>
              {isQrMethod && methodIcon ? (
                <span className="portal-recharge-pay-button__logo" aria-hidden="true">
                  <img alt="" src={portalAssetPath(methodIcon)} />
                </span>
              ) : null}
              <span className="portal-recharge-pay-button__label">
                {isQrMethod ? openMethodLabel : zh ? "继续支付" : "Continue payment"}
              </span>
              {isQrMethod ? <span aria-hidden="true" className="portal-recharge-pay-button__spacer" /> : null}
            </button>
          ) : null}
          {!canPay && (order.status === "expired"
            || order.status === "failed_no_charge"
            || order.status === "entry_ready") ? (
            // Historical unpaid order with no live payment entry
            // (entry URLs are transient and never stored): never
            // wedge the dialog on it; offer a fresh recharge.
            <button type="button" disabled={model.busy}
              className="portal-recharge-pay-button portal-recharge-pay-button--primary portal-recharge-checkout__pay"
              onClick={model.openDialog}>
              {zh ? "重新充值" : "Start a new recharge"}
            </button>
          ) : null}
        </section>
      ) : model.busy && selectedOffer ? (
        <section className="portal-recharge-order portal-recharge-checkout portal-recharge-checkout--loading" aria-label={zh ? "充值摘要" : "Recharge summary"}>
          <div className="portal-recharge-checkout__summary">
            <span className="portal-recharge-offer-label">{zh ? "支付金额" : "Payment amount"}</span>
            <strong className="portal-recharge-checkout__amount">{formatPortalRechargeAmount(selectedOffer)}</strong>
            <p className="portal-recharge-checkout__product">{selectedOffer.paidCoinUnits} Coins</p>
          </div>
          <div className="portal-recharge-loading" role="status" aria-live="polite">
            <span className="portal-recharge-loading__dots" aria-hidden="true"><i /><i /><i /></span>
            <p className="portal-recharge-loading__text">{zh ? "正在创建充值订单…" : "Creating recharge order…"}</p>
            <p className="portal-recharge-loading__hint">{zh ? "请稍候，支付二维码即将生成" : "Please wait, your payment QR code is on its way"}</p>
          </div>
        </section>
      ) : (
        <PortalRechargeOffers locale={locale} model={model} />
      )}
    </ModalFrame>
  );
}
