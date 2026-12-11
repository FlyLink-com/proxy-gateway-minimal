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
    "index:platform_accounts_status_idx",
    "index:platform_edge_agent_leases_node_idx",
    "index:platform_edge_agent_leases_one_active_idx",
    "index:platform_edge_apply_receipts_state_idx",
    "index:platform_edge_desired_state_notifications_node_idx",
    "index:platform_edge_desired_state_notifications_scope_idx",
    "index:platform_identity_bindings_active_account_idx",
    "index:platform_identity_bindings_active_subject_idx",
    "index:platform_identity_bindings_subject_idx",
    "index:platform_issuance_requests_account_idx",
    "index:platform_issuance_requests_entitlement_idx",
    "index:platform_issued_subscription_links_request_idx",
    "index:platform_portal_second_factor_account_id_idx",
    "index:platform_portal_second_factor_status_idx",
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
    "index:platform_support_tickets_assigned_idx",
    "index:platform_support_tickets_status_created_idx",
    "index:platform_usage_rollups_account_entitlement_idx",
    "index:platform_usage_samples_account_entitlement_idx",
    "index:platform_usage_samples_credential_idx",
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
    "table:platform_accounts",
    "table:platform_edge_agent_leases",
    "table:platform_edge_apply_receipts",
    "table:platform_edge_desired_state_notifications",
    "table:platform_edge_registered_nodes",
    "table:platform_identity_bindings",
    "table:platform_issuance_requests",
    "table:platform_issued_subscription_links",
    "table:platform_portal_second_factor_challenges",
    "table:platform_quota_counters",
    "table:platform_support_attachments",
    "table:platform_support_events",
    "table:platform_support_messages",
    "table:platform_support_outbox",
    "table:platform_support_rate_limits",
    "table:platform_support_tickets",
    "table:platform_usage_counter_cursors",
    "table:platform_usage_rollups",
    "table:platform_usage_samples",
    "table:platform_write_idempotency_keys",
    "table:platform_writer_authority",
    "table:platform_writer_gate",
    "trigger:c1_delta_guard_fail",
    "trigger:platform_writer_authority_delete_guard",
    "trigger:platform_writer_authority_insert_guard",
    "trigger:platform_writer_authority_transition_guard",
    "trigger:platform_writer_gate_insert_guard",
    "trigger:platform_writer_gate_update_guard",
  ]);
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
