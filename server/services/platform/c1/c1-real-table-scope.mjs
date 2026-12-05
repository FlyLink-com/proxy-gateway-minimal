// Real-scope (30-table) allowlist for the C1 final-delta executor (E1).
// GENERATED — do not hand-edit. Single source of truth:
//   ops/v03-reconcile/reconcile.mjs MAPPING (v1.3.0), pk + compare columns.
// Regenerate with: node server/services/platform/c1/generate-real-table-scope.mjs
// The allowlist is pinned by SHA-256. The executor verifies the digest
// before every real-scope run and fail-closes on drift; the cross-check
// against reconcile.mjs MAPPING is enforced by
// server/tests/c1-real-scope-e1e3.test.mjs (drift test).
import {createHash} from 'node:crypto';
export const REAL_SCOPE_VERSION='real-scope-v1';
export const REAL_SCOPE_SOURCE='ops/v03-reconcile/reconcile.mjs MAPPING (v1.3.0)';
export const REAL_SCOPE_SOURCE_DIGEST='44a2b0786088c036b92ba942f2f4b5d0f43ac9829ce9003315e39ea6ec6730d4';
export const REAL_ALLOWLIST_DIGEST='44a2b0786088c036b92ba942f2f4b5d0f43ac9829ce9003315e39ea6ec6730d4';
const entryOf=e=>({pk:[...(e.pk??[])],columns:[...(e.columns??e.compare??[])]});
const canonical=mapping=>{const out={};for(const name of Object.keys(mapping).sort())out[name]=entryOf(mapping[name]);return JSON.stringify(out);};
export const computeRealAllowlistDigest=mapping=>createHash('sha256').update(canonical(mapping)).digest('hex');
const freezeMap=rows=>Object.freeze(Object.fromEntries(rows.map(([name,entry])=>[name,Object.freeze({pk:Object.freeze(entry.pk),columns:Object.freeze(entry.columns)})])));
export const realAllowlist=freezeMap([
  ["platform_accounts", {pk: ["id"], columns: ["owner_ref","status","created_at","updated_at"]}],
  ["platform_audit_events", {pk: ["id"], columns: ["entity_type","entity_ref","action","actor_ref","created_at","metadata_json"]}],
  ["platform_coin_commerce_fulfillment_receipts", {pk: ["receipt_ref"], columns: ["command_ref","effect_ref","status","safe_code","recorded_at"]}],
  ["platform_coin_commerce_offer_versions", {pk: ["offer_version_ref"], columns: ["offer_ref","version","status","category","title_zh","title_en","summary_zh","summary_en","important_notices_zh_json","important_notices_en_json","base_coin_units","reference_currency","reference_amount_minor","accepted_coin_types_json","delivery_kind","duration_days","monthly_traffic_gb","traffic_gb","never_expires","discount_basis_points","created_at","published_at","retired_at"]}],
  ["platform_coin_commerce_order_events", {pk: ["event_ref"], columns: ["order_ref","event_type","safe_code","actor_type","actor_ref","occurred_at"]}],
  ["platform_coin_commerce_orders", {pk: ["order_ref"], columns: ["account_id","quote_ref","offer_version_ref","hold_ref","amount_units","offer_snapshot_json","allocation_snapshot_json","payment_status","cancel_until","created_at","updated_at"]}],
  ["platform_coin_commerce_plan_switch_quotes", {pk: ["quote_ref"], columns: ["account_id","entitlement_id","kind","from_offer_version_ref","to_offer_version_ref","snapshot_valid_from","snapshot_valid_until","list_price_units","credit_units","pending_credit_units","charge_units","cancels_switch_ref","effective_at","created_at"]}],
  ["platform_coin_commerce_quotes", {pk: ["quote_ref"], columns: ["account_id","offer_version_ref","wallet_version","amount_units","applied_discount_basis_points","purchase_availability","shortfall_units","allocation_json","before_balance_json","after_balance_json","status","created_at","expires_at","consumed_at"]}],
  ["platform_coin_credit_origins", {pk: ["credit_origin_ref"], columns: ["wallet_ref","coin_type","source_type","source_ref","source_digest","operation_ref","lot_ref","created_at"]}],
  ["platform_coin_hold_allocations", {pk: ["allocation_ref"], columns: ["hold_ref","lot_ref","allocation_sequence","allocated_units","created_at"]}],
  ["platform_coin_lots", {pk: ["lot_ref"], columns: ["wallet_ref","coin_type","credit_origin_ref","issued_units","pending_units","available_units","held_units","consumed_units","reversed_units","expired_units","source_type","source_ref","policy_ref","policy_version","expires_at","created_at","updated_at"]}],
  ["platform_coin_wallets", {pk: ["wallet_ref"], columns: ["account_id","status","version","created_at","updated_at"]}],
  ["platform_edge_agent_leases", {pk: ["lease_ref"], columns: ["agent_ref","node_ref","channel_ref","desired_state_ref","status","acquired_at","renewed_at","expires_at"]}],
  ["platform_edge_apply_receipts", {pk: ["id"], columns: ["channel_ref","desired_state_ref","status","add_count","revoke_count","rotate_count","unchanged_count","config_test_ok","service_active","listener_udp443","backup_ref","rollback_ref","applied_at","created_at"]}],
  ["platform_edge_registered_nodes", {pk: ["node_ref"], columns: ["provider_ref","region_ref","role_ref","channel_refs_json","image_manifest_ref","release_ref","lifecycle","status","first_boot_packet_ref","registered_at","updated_at","metadata_json"]}],
  ["platform_entitlements", {pk: ["id"], columns: ["account_id","plan","status","valid_from","valid_until","max_artifacts","max_devices","traffic_limit_bytes","created_at","updated_at"]}],
  ["platform_issued_subscription_links", {pk: ["id"], columns: ["request_id","tenant_ref","artifact_ref","status","created_at","updated_at"]}],
  ["platform_portal_edge_credentials", {pk: ["request_id","edge_channel_ref"], columns: ["edge_credential_ref","edge_material_digest","ordinal"]}],
  ["platform_portal_second_factor_challenges", {pk: ["id"], columns: ["account_id","challenge_hash","allowed_factors_json","status","failure_count","expires_at","used_at","created_at","updated_at"]}],
  ["platform_portal_sessions", {pk: ["id"], columns: ["account_id","entry_id","auth_method","status","issued_at","expires_at","revoked_at","updated_at"]}],
  ["platform_quota_counters", {pk: ["account_id","entitlement_id","metric","period"], columns: ["amount","updated_at"]}],
  ["platform_referral_accruals", {pk: ["account_id"], columns: ["reward_units","reward_lot_ref","confirmation_at","risk_approved","refunded_paid_units","reversed_units","status","updated_at"]}],
  ["platform_referral_bindings", {pk: ["account_id"], columns: ["referrer_id","touch_digest","registered_at"]}],
  ["platform_referral_events", {pk: ["event_ref"], columns: ["account_id","kind","digest","occurred_at"]}],
  ["platform_referral_origins", {pk: ["account_id"], columns: ["lot_ref","payment_order_ref","referrer_id","paid_units","credited_at","policy_json","created_at"]}],
  ["platform_referral_policies", {pk: ["policy_ref","version"], columns: ["effective_at","policy_json","digest"]}],
  ["platform_referral_touches", {pk: ["token_digest"], columns: ["referrer_id","observed_at","expires_at"]}],
  ["platform_scheduled_plan_switches", {pk: ["switch_ref"], columns: ["account_id","entitlement_id","from_offer_version_ref","to_offer_version_ref","effective_at","paid_units","status","created_at","resolved_at","superseded_by_order_ref"]}],
  ["platform_usage_counter_cursors", {pk: ["source_ref","channel_ref","edge_credential_ref"], columns: ["upload_bytes","download_bytes","observed_at","epoch","updated_at"]}],
  ["platform_usage_rollups", {pk: ["edge_credential_ref"], columns: ["account_id","entitlement_id","request_id","channel_ref","upload_bytes","download_bytes","total_bytes","last_observed_at","updated_at"]}],
]);
export const realShape=Symbol('real-scope');
const fail=code=>{throw Object.assign(new Error(code),{code});};
export function verifyRealAllowlistDigest(){
  if(computeRealAllowlistDigest(realAllowlist)!==REAL_ALLOWLIST_DIGEST)fail('real_scope_allowlist_digest_mismatch');
}
export function verifyRealAllowlistAgainstMapping(mapping){
  const names=Object.keys(mapping??{}).sort();
  const allowed=Object.keys(realAllowlist).sort();
  if(names.length!==allowed.length||names.some((n,i)=>n!==allowed[i]))fail('real_scope_allowlist_drift');
  for(const name of names){
    const got=entryOf(mapping[name]??{}),want=realAllowlist[name];
    if(got.pk.length!==want.pk.length||got.columns.length!==want.columns.length||
      got.pk.some((c,i)=>c!==want.pk[i])||got.columns.some((c,i)=>c!==want.columns[i]))fail('real_scope_allowlist_drift');
  }
  if(computeRealAllowlistDigest(mapping)!==REAL_SCOPE_SOURCE_DIGEST)fail('real_scope_allowlist_drift');
}
