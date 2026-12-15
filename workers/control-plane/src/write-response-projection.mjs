// Frontend write-response projections (money batch remaining prep).
// The Portal commerce client parses exact field sets
// (QUOTE_FIELDS / ORDER_FIELDS in commerce-client.ts); Worker write
// responses must match them exactly or the client fails closed.
// Discount boundary: the Worker has no per-account discount reader
// ported, so quotes issue at base price with
// appliedDiscountBasisPoints 0. The offer's own
// delivery.discountBasisPoints is catalog data, never an applied
// discount; no discount is ever taken from a request body.

export function projectOfferRow(row) {
  if (!row) return null;
  try {
    return {
      offerRef: row.offer_ref,
      offerVersionRef: row.offer_version_ref,
      category: row.category,
      title: { zh: row.title_zh, en: row.title_en },
      summary: { zh: row.summary_zh, en: row.summary_en },
      importantNotices: {
        zh: JSON.parse(row.important_notices_zh_json),
        en: JSON.parse(row.important_notices_en_json),
      },
      baseCoinUnits: Number(row.base_coin_units),
      referencePrice: {
        currency: row.reference_currency,
        amountMinor: Number(row.reference_amount_minor),
      },
      acceptedCoinTypes: JSON.parse(row.accepted_coin_types_json),
      delivery: {
        kind: row.delivery_kind,
        durationDays: row.duration_days === null ? null : Number(row.duration_days),
        monthlyTrafficGb: row.monthly_traffic_gb === null ? null : Number(row.monthly_traffic_gb),
        trafficGb: row.traffic_gb === null ? null : Number(row.traffic_gb),
        neverExpires: row.never_expires === 1,
        discountBasisPoints: row.discount_basis_points === null ? null : Number(row.discount_basis_points),
      },
    };
  } catch {
    return null;
  }
}

export function projectQuoteResponse(result, offer) {
  if (!offer) return null;
  return {
    quote: {
      quoteRef: result.quoteRef,
      offer,
      amountUnits: result.amountUnits,
      appliedDiscountBasisPoints: result.appliedDiscountBasisPoints,
      purchaseAvailability: result.purchaseAvailability,
      shortfallUnits: result.shortfallUnits,
      allocation: result.allocation,
      balances: result.balances,
      expiresAt: result.expiresAt,
    },
  };
}

export function projectOrderRow(row) {
  if (!row) return null;
  try {
    const snapshot = JSON.parse(row.offer_snapshot_json);
    const allocation = JSON.parse(row.allocation_snapshot_json);
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)
        || !Array.isArray(allocation)) {
      return null;
    }
    // The stored snapshot carries an internal `version` field; the strict
    // client offer projection rejects unknown fields, so strip it exactly
    // like the read projection does. Without this every confirm response
    // failed client parsing and the purchase showed "result uncertain"
    // even though the order was created and delivered.
    const { version: _version, ...offer } = snapshot;
    // Fulfillment comes from the command row when joined. A captured
    // order without a command row yet is pending delivery, never
    // not_requested (the client rejects captured + not_requested).
    const fulfillment = row.fulfillment_status
      ? { status: row.fulfillment_status, safeCode: row.fulfillment_safe_code ?? null }
      : row.payment_status === "captured"
        ? { status: "pending", safeCode: null }
        : { status: "not_requested", safeCode: null };
    return {
      order: {
        orderRef: row.order_ref,
        offer,
        amountUnits: Number(row.amount_units),
        allocation,
        paymentStatus: row.payment_status,
        cancelUntil: row.cancel_until,
        fulfillment,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
    };
  } catch {
    return null;
  }
}
