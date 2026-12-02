// G-1 formal diff: 30-table column map (generated, do not hand-edit).
// Source: decisions/V03_FIELD_MAPPING_2026-11-27.md, Appendix A
// (30 tables, 37 PK columns, 242 compare columns = 240 KEEP + 2 TRANSFORM),
// cross-checked against ops/l1-source/v03-source-tables.json (same 30 names).
// pk: match key only, never value-compared. columns: KEEP + TRANSFORM value
// columns (KEEP in Appendix A order, then TRANSFORM; order is irrelevant to
// comparison, which is by column name). transform: the TRANSFORM subset.
// DEFER (7) and NO-COL (platform_accounts.metadata_json) columns are NOT listed:
// they are never compared. See README-g1-formal-diff.md.
export const G1_TABLES = Object.freeze({
  platform_accounts: Object.freeze({
    pk: Object.freeze(["id"]),
    columns: Object.freeze(["owner_ref", "status", "created_at", "updated_at"]),
    transform: Object.freeze([]),
  }),
  platform_audit_events: Object.freeze({
    pk: Object.freeze(["id"]),
    columns: Object.freeze(["entity_type", "entity_ref", "action", "actor_ref", "created_at", "metadata_json"]),
    transform: Object.freeze(["metadata_json"]),
  }),
  platform_coin_commerce_fulfillment_receipts: Object.freeze({
    pk: Object.freeze(["receipt_ref"]),
    columns: Object.freeze(["command_ref", "effect_ref", "status", "safe_code", "recorded_at"]),
    transform: Object.freeze([]),
  }),
  platform_coin_commerce_offer_versions: Object.freeze({
    pk: Object.freeze(["offer_version_ref"]),
    columns: Object.freeze(["offer_ref", "version", "status", "category", "title_zh", "title_en", "summary_zh", "summary_en", "important_notices_zh_json", "important_notices_en_json", "base_coin_units", "reference_currency", "reference_amount_minor", "accepted_coin_types_json", "delivery_kind", "duration_days", "monthly_traffic_gb", "traffic_gb", "never_expires", "discount_basis_points", "created_at", "published_at", "retired_at"]),
    transform: Object.freeze([]),
  }),
  platform_coin_commerce_order_events: Object.freeze({
    pk: Object.freeze(["event_ref"]),
    columns: Object.freeze(["order_ref", "event_type", "safe_code", "actor_type", "actor_ref", "occurred_at"]),
    transform: Object.freeze([]),
  }),
  platform_coin_commerce_orders: Object.freeze({
    pk: Object.freeze(["order_ref"]),
    columns: Object.freeze(["account_id", "quote_ref", "offer_version_ref", "hold_ref", "amount_units", "offer_snapshot_json", "allocation_snapshot_json", "payment_status", "cancel_until", "created_at", "updated_at"]),
    transform: Object.freeze([]),
  }),
  platform_coin_commerce_plan_switch_quotes: Object.freeze({
    pk: Object.freeze(["quote_ref"]),
    columns: Object.freeze(["account_id", "entitlement_id", "kind", "from_offer_version_ref", "to_offer_version_ref", "snapshot_valid_from", "snapshot_valid_until", "list_price_units", "credit_units", "pending_credit_units", "charge_units", "cancels_switch_ref", "effective_at", "created_at"]),
    transform: Object.freeze([]),
  }),
  platform_coin_commerce_quotes: Object.freeze({
    pk: Object.freeze(["quote_ref"]),
    columns: Object.freeze(["account_id", "offer_version_ref", "wallet_version", "amount_units", "applied_discount_basis_points", "purchase_availability", "shortfall_units", "allocation_json", "before_balance_json", "after_balance_json", "status", "created_at", "expires_at", "consumed_at"]),
    transform: Object.freeze([]),
  }),
  platform_coin_credit_origins: Object.freeze({
    pk: Object.freeze(["credit_origin_ref"]),
    columns: Object.freeze(["wallet_ref", "coin_type", "source_type", "source_ref", "source_digest", "operation_ref", "lot_ref", "created_at"]),
    transform: Object.freeze([]),
  }),
  platform_coin_hold_allocations: Object.freeze({
    pk: Object.freeze(["allocation_ref"]),
    columns: Object.freeze(["hold_ref", "lot_ref", "allocation_sequence", "allocated_units", "created_at"]),
    transform: Object.freeze([]),
  }),
  platform_coin_lots: Object.freeze({
    pk: Object.freeze(["lot_ref"]),
    columns: Object.freeze(["wallet_ref", "coin_type", "credit_origin_ref", "issued_units", "pending_units", "available_units", "held_units", "consumed_units", "reversed_units", "expired_units", "source_type", "source_ref", "policy_ref", "policy_version", "expires_at", "created_at", "updated_at"]),
    transform: Object.freeze([]),
  }),
  platform_coin_wallets: Object.freeze({
    pk: Object.freeze(["wallet_ref"]),
    columns: Object.freeze(["account_id", "status", "version", "created_at", "updated_at"]),
    transform: Object.freeze([]),
  }),
  platform_edge_agent_leases: Object.freeze({
    pk: Object.freeze(["lease_ref"]),
    columns: Object.freeze(["agent_ref", "node_ref", "channel_ref", "desired_state_ref", "status", "acquired_at", "renewed_at", "expires_at"]),
    transform: Object.freeze([]),
  }),
  platform_edge_apply_receipts: Object.freeze({
    pk: Object.freeze(["id"]),
    columns: Object.freeze(["channel_ref", "desired_state_ref", "status", "add_count", "revoke_count", "rotate_count", "unchanged_count", "config_test_ok", "service_active", "listener_udp443", "backup_ref", "rollback_ref", "applied_at", "created_at"]),
    transform: Object.freeze([]),
  }),
  platform_edge_registered_nodes: Object.freeze({
    pk: Object.freeze(["node_ref"]),
    columns: Object.freeze(["provider_ref", "region_ref", "role_ref", "channel_refs_json", "image_manifest_ref", "release_ref", "lifecycle", "status", "first_boot_packet_ref", "registered_at", "updated_at", "metadata_json"]),
    transform: Object.freeze(["metadata_json"]),
  }),
  platform_entitlements: Object.freeze({
    pk: Object.freeze(["id"]),
    columns: Object.freeze(["account_id", "plan", "status", "valid_from", "valid_until", "max_artifacts", "max_devices", "traffic_limit_bytes", "created_at", "updated_at"]),
    transform: Object.freeze([]),
  }),
  platform_issued_subscription_links: Object.freeze({
    pk: Object.freeze(["id"]),
    columns: Object.freeze(["request_id", "tenant_ref", "artifact_ref", "status", "created_at", "updated_at"]),
    transform: Object.freeze([]),
  }),
  platform_portal_edge_credentials: Object.freeze({
    pk: Object.freeze(["request_id", "edge_channel_ref"]),
    columns: Object.freeze(["edge_credential_ref", "edge_material_digest", "ordinal"]),
    transform: Object.freeze([]),
  }),
  platform_portal_second_factor_challenges: Object.freeze({
    pk: Object.freeze(["id"]),
    columns: Object.freeze(["account_id", "challenge_hash", "allowed_factors_json", "status", "failure_count", "expires_at", "used_at", "created_at", "updated_at"]),
    transform: Object.freeze([]),
  }),
  platform_portal_sessions: Object.freeze({
    pk: Object.freeze(["id"]),
    columns: Object.freeze(["account_id", "entry_id", "auth_method", "status", "issued_at", "expires_at", "revoked_at", "updated_at"]),
    transform: Object.freeze([]),
  }),
  platform_quota_counters: Object.freeze({
    pk: Object.freeze(["account_id", "entitlement_id", "metric", "period"]),
    columns: Object.freeze(["amount", "updated_at"]),
    transform: Object.freeze([]),
  }),
  platform_referral_accruals: Object.freeze({
    pk: Object.freeze(["account_id"]),
    columns: Object.freeze(["reward_units", "reward_lot_ref", "confirmation_at", "risk_approved", "refunded_paid_units", "reversed_units", "status", "updated_at"]),
    transform: Object.freeze([]),
  }),
  platform_referral_bindings: Object.freeze({
    pk: Object.freeze(["account_id"]),
    columns: Object.freeze(["referrer_id", "touch_digest", "registered_at"]),
    transform: Object.freeze([]),
  }),
  platform_referral_events: Object.freeze({
    pk: Object.freeze(["event_ref"]),
    columns: Object.freeze(["account_id", "kind", "digest", "occurred_at"]),
    transform: Object.freeze([]),
  }),
  platform_referral_origins: Object.freeze({
    pk: Object.freeze(["account_id"]),
    columns: Object.freeze(["lot_ref", "payment_order_ref", "referrer_id", "paid_units", "credited_at", "policy_json", "created_at"]),
    transform: Object.freeze([]),
  }),
  platform_referral_policies: Object.freeze({
    pk: Object.freeze(["policy_ref", "version"]),
    columns: Object.freeze(["effective_at", "policy_json", "digest"]),
    transform: Object.freeze([]),
  }),
  platform_referral_touches: Object.freeze({
    pk: Object.freeze(["token_digest"]),
    columns: Object.freeze(["referrer_id", "observed_at", "expires_at"]),
    transform: Object.freeze([]),
  }),
  platform_scheduled_plan_switches: Object.freeze({
    pk: Object.freeze(["switch_ref"]),
    columns: Object.freeze(["account_id", "entitlement_id", "from_offer_version_ref", "to_offer_version_ref", "effective_at", "paid_units", "status", "created_at", "resolved_at", "superseded_by_order_ref"]),
    transform: Object.freeze([]),
  }),
  platform_usage_counter_cursors: Object.freeze({
    pk: Object.freeze(["source_ref", "channel_ref", "edge_credential_ref"]),
    columns: Object.freeze(["upload_bytes", "download_bytes", "observed_at", "epoch", "updated_at"]),
    transform: Object.freeze([]),
  }),
  platform_usage_rollups: Object.freeze({
    pk: Object.freeze(["edge_credential_ref"]),
    columns: Object.freeze(["account_id", "entitlement_id", "request_id", "channel_ref", "upload_bytes", "download_bytes", "total_bytes", "last_observed_at", "updated_at"]),
    transform: Object.freeze([]),
  }),
});

export const G1_TABLE_NAMES = Object.freeze(Object.keys(G1_TABLES));