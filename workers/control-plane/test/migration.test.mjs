import assert from "node:assert/strict";
import test from "node:test";
import { createWorker } from "./helpers.mjs";

test("migration applies and creates the slice schema verbatim", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());

  const { results } = await db
    .prepare(
      `SELECT type, name FROM sqlite_master
        WHERE name NOT LIKE 'sqlite_%'
          AND name NOT LIKE '_cf_%'
          AND name <> 'd1_migrations'`,
    )
    .all();
  const objects = results.map((row) => `${row.type}:${row.name}`).sort();
  assert.deepEqual(objects, [
    "index:agent_api_credentials_node_status_idx",
    "index:agent_api_credentials_one_rotation_candidate_idx",
    "index:agent_apply_receipts_node_generation_idx",
    "index:agent_credential_events_key_time_idx",
    "index:agent_desired_state_materials_channel_idx",
    "index:agent_desired_states_node_status_idx",
    "index:agent_desired_states_one_active_per_node",
    "index:agent_manifest_claims_lease_idx",
    "index:agent_manifest_claims_node_generation_idx",
    "index:agent_node_channels_status_idx",
    "index:agent_request_nonces_expires_idx",
    "index:fulfillment_commands_claim_idx",
    "index:fulfillment_receipts_command_idx",
    "index:idx_platform_telegram_conversations_last",
    "index:idx_platform_telegram_messages_chat",
    "index:offer_versions_one_published_idx",
    "index:offer_versions_published_list_idx",
    "index:operation_receipts_replay_idx",
    "index:order_events_order_page_idx",
    "index:orders_capture_pending_idx",
    "index:orders_due_capture_idx",
    "index:platform_accounts_status_idx",
    "index:platform_coin_commerce_refunds_account_idx",
    "index:platform_coin_commerce_refunds_order_idx",
    "index:platform_coin_holds_active_expiry_idx",
    "index:platform_coin_ledger_entries_wallet_page_idx",
    "index:platform_coin_lots_eligible_allocation_idx",
    "index:platform_coin_operation_receipts_replay_idx",
    "index:platform_coin_wallets_account_id_idx",
    "index:platform_edge_agent_leases_node_idx",
    "index:platform_edge_agent_leases_one_active_idx",
    "index:platform_edge_apply_receipts_state_idx",
    "index:platform_edge_desired_state_notifications_node_idx",
    "index:platform_edge_desired_state_notifications_scope_idx",
    "index:platform_giftcard_codes_batch_status_idx",
    "index:platform_giftcard_codes_claimed_by_idx",
    "index:platform_giftcard_codes_redemption_idx",
    "index:platform_giftcard_events_batch_created_idx",
    "index:platform_giftcard_events_type_created_idx",
    "index:platform_giftcard_purchases_buyer_idx",
    "index:platform_giftcard_rate_limits_window_idx",
    "index:platform_giftcard_redemptions_account_idx",
    "index:platform_giftcard_redemptions_batch_created_idx",
    "index:platform_giftcard_redemptions_claim_idx",
    "index:platform_giftcard_redemptions_one_per_account_idx",
    "index:platform_giftcards_created_idx",
    "index:platform_giftcards_status_claim_window_idx",
    "index:platform_identity_bindings_active_account_idx",
    "index:platform_identity_bindings_active_subject_idx",
    "index:platform_identity_bindings_subject_idx",
    "index:platform_issuance_requests_account_idx",
    "index:platform_issuance_requests_entitlement_idx",
    "index:platform_issued_subscription_links_request_idx",
    "index:platform_payment_orders_account_created_idx",
    "index:platform_payment_receipts_order_accepted_idx",
    "index:platform_portal_edge_credentials_ref_idx",
    "index:platform_portal_edge_credentials_request_idx",
    "index:platform_portal_second_factor_account_id_idx",
    "index:platform_portal_second_factor_status_idx",
    "index:platform_referral_bindings_referrer",
    "index:platform_referral_origins_referrer",
    "index:platform_support_attachments_message_idx",
    "index:platform_support_attachments_r2_key_uidx",
    "index:platform_support_attachments_ticket_created_idx",
    "index:platform_support_events_ticket_created_idx",
    "index:platform_support_events_ticket_type_idx",
    "index:platform_support_messages_ticket_seq_idx",
    "index:platform_support_messages_ticket_visible_idx",
    "index:platform_support_outbox_pending_idx",
    "index:platform_support_outbox_ticket_created_idx",
    "index:platform_support_rate_limits_window_idx",
    "index:platform_support_tickets_account_created_idx",
    "index:platform_support_tickets_account_related_order_idx",
    "index:platform_support_tickets_assigned_idx",
    "index:platform_support_tickets_related_order_idx",
    "index:platform_support_tickets_status_created_idx",
    "index:platform_support_tickets_urgency_created_idx",
    "index:platform_third_party_nodes_country_idx",
    "index:platform_third_party_nodes_source_active_idx",
    "index:platform_third_party_source_tiers_plan_idx",
    "index:platform_third_party_sources_enabled_idx",
    "index:platform_usage_rollups_account_entitlement_idx",
    "index:platform_usage_samples_account_entitlement_idx",
    "index:platform_usage_samples_credential_idx",
    "index:quotes_account_status_expiry_idx",
    "index:subscription_artifacts_hash_idx",
    "index:subscription_artifacts_status_idx",
    "index:subscription_artifacts_tenant_id_idx",
    "index:subscription_temp_links_expires_at_idx",
    "index:subscription_temp_links_tenant_id_idx",
    "index:subscription_temp_links_token_hash_idx",
    "index:subscription_tenants_expires_at_idx",
    "index:subscription_tenants_status_idx",
    "index:subscription_tenants_token_hash_idx",
    "table:agent_api_credentials",
    "table:agent_apply_receipts",
    "table:agent_credential_events",
    "table:agent_desired_state_materials",
    "table:agent_desired_states",
    "table:agent_manifest_claims",
    "table:agent_node_channels",
    "table:agent_nodes",
    "table:agent_request_nonces",
    "table:c1_delta_guard",
    "table:c1_delta_progress",
    "table:checkout_candidate_marker",
    "table:checkout_fixture_legacy_mode",
    "table:checkout_fixture_quote_grants",
    "table:checkout_plan50_drain_receipts",
    "table:checkout_plan50_handoffs",
    "table:checkout_plan50_order_resources",
    "table:checkout_plan50_permits",
    "table:checkout_plan50_receipt_supplements",
    "table:platform_account_resource_authorities",
    "table:platform_accounts",
    "table:platform_admin_supply_desired",
    "table:platform_ads_consent_decisions",
    "table:platform_coin_commerce_fulfillment_commands",
    "table:platform_coin_commerce_fulfillment_receipts",
    "table:platform_coin_commerce_offer_versions",
    "table:platform_coin_commerce_operation_receipts",
    "table:platform_coin_commerce_order_events",
    "table:platform_coin_commerce_orders",
    "table:platform_coin_commerce_plan_switch_quotes",
    "table:platform_coin_commerce_quotes",
    "table:platform_coin_commerce_refunds",
    "table:platform_coin_credit_origins",
    "table:platform_coin_hold_allocations",
    "table:platform_coin_holds",
    "table:platform_coin_ledger_entries",
    "table:platform_coin_lots",
    "table:platform_coin_operation_receipts",
    "table:platform_coin_wallets",
    "table:platform_commerce_authority_quote_bindings",
    "table:platform_edge_agent_leases",
    "table:platform_edge_apply_receipts",
    "table:platform_edge_desired_state_notifications",
    "table:platform_edge_registered_nodes",
    "table:platform_entitlements",
    "table:platform_giftcard_codes",
    "table:platform_giftcard_events",
    "table:platform_giftcard_purchases",
    "table:platform_giftcard_rate_limits",
    "table:platform_giftcard_redemptions",
    "table:platform_giftcards",
    "table:platform_identity_bindings",
    "table:platform_issuance_requests",
    "table:platform_issued_subscription_links",
    "table:platform_payment_orders",
    "table:platform_payment_receipts",
    "table:platform_portal_access_requests",
    "table:platform_portal_edge_credentials",
    "table:platform_portal_second_factor_challenges",
    "table:platform_quota_counters",
    "table:platform_referral_accruals",
    "table:platform_referral_bindings",
    "table:platform_referral_events",
    "table:platform_referral_origins",
    "table:platform_referral_policies",
    "table:platform_referral_profiles",
    "table:platform_referral_touches",
    "table:platform_schema_0011_verification",
    "table:platform_subscription_distribution_owned",
    "table:platform_subscription_distribution_policy",
    "table:platform_subscription_distribution_routes",
    "table:platform_support_assistant_daily_usage",
    "table:platform_support_attachments",
    "table:platform_support_events",
    "table:platform_support_messages",
    "table:platform_support_outbox",
    "table:platform_support_rate_limits",
    "table:platform_support_tickets",
    "table:platform_telegram_conversations",
    "table:platform_telegram_messages",
    "table:platform_third_party_nodes",
    "table:platform_third_party_source_tiers",
    "table:platform_third_party_sources",
    "table:platform_usage_counter_cursors",
    "table:platform_usage_rollups",
    "table:platform_usage_samples",
    "table:platform_write_idempotency_keys",
    "table:platform_writer_authority",
    "table:platform_writer_authority_global",
    "table:platform_writer_gate",
    "table:platform_writer_gate_global",
    "table:subscription_artifacts",
    "table:subscription_audit_events",
    "table:subscription_credential_materials",
    "table:subscription_temp_links",
    "table:subscription_tenants",
    "trigger:c1_delta_guard_fail",
    "trigger:platform_giftcard_codes_delete_guard",
    "trigger:platform_giftcard_codes_immutable_guard",
    "trigger:platform_giftcard_events_delete_guard",
    "trigger:platform_giftcard_events_update_guard",
    "trigger:platform_giftcard_purchases_delete_guard",
    "trigger:platform_giftcard_purchases_update_guard",
    "trigger:platform_giftcard_redemptions_delete_guard",
    "trigger:platform_giftcard_redemptions_immutable_guard",
    "trigger:platform_giftcards_delete_guard",
    "trigger:platform_giftcards_immutable_guard",
    "trigger:platform_giftcards_theme_insert_guard",
    "trigger:platform_writer_authority_delete_guard",
    "trigger:platform_writer_authority_global_delete_guard",
    "trigger:platform_writer_authority_global_insert_guard",
    "trigger:platform_writer_authority_global_transition_guard",
    "trigger:platform_writer_authority_insert_guard",
    "trigger:platform_writer_authority_transition_guard",
    "trigger:platform_writer_gate_global_insert_guard",
    "trigger:platform_writer_gate_global_update_guard",
    "trigger:platform_writer_gate_insert_guard",
    "trigger:platform_writer_gate_update_guard",
    "view:checkout_plan50_handoff_unsettled",
  ]);
});

test("0011 verification record certifies both 0011 files", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());

  // 0019_verify_0011_contents.sql: one row, both CHECK columns 1, i.e. the
  // refunds table + its 2 indexes (0011_refund) and the issuer_ref-shaped
  // unique index (0011_admin) are all present. A missing object would have
  // failed the migration itself; this test pins the recorded verdict.
  const row = await db
    .prepare(
      `SELECT singleton, refund_slice_applied, admin_binding_applied
         FROM platform_schema_0011_verification`,
    )
    .first();
  assert.deepEqual(row, {
    singleton: 1,
    refund_slice_applied: 1,
    admin_binding_applied: 1,
  });
});

test("schema constraints are enforced by D1", async (t) => {
  const { mf, db } = await createWorker({ seed: false });
  t.after(() => mf.dispose());

  // CHECK constraint on platform_accounts.status.
  await assert.rejects(
    db
      .prepare(
        `INSERT INTO platform_accounts (id, owner_ref, status, created_at, updated_at)
         VALUES ('acct-bad-1', 'owner-synth-x', 'bogus', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(),
  );

  // Foreign key from challenges to accounts.
  await assert.rejects(
    db
      .prepare(
        `INSERT INTO platform_portal_second_factor_challenges
           (id, account_id, challenge_hash, allowed_factors_json, status, failure_count, expires_at, used_at, created_at, updated_at)
         VALUES ('chal-bad-1', 'acct-missing', 'synth-hash', '["totp"]', 'active', 0, '2026-01-01T00:10:00.000Z', NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(),
  );
});

test("deleting an account cascades to its second-factor challenges", async (t) => {
  const { mf, db } = await createWorker();
  t.after(() => mf.dispose());

  const before = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM platform_portal_second_factor_challenges WHERE account_id = 'acct-pg-101'",
    )
    .first();
  assert.equal(before.n, 1);
  await db.prepare("DELETE FROM platform_accounts WHERE id = 'acct-pg-101'").run();
  const after = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM platform_portal_second_factor_challenges WHERE account_id = 'acct-pg-101'",
    )
    .first();
  assert.equal(after.n, 0);
});
