-- JP child node registration row (node-vultr-jp-01).
-- SOURCE ONLY: not executed by this PR. Run manually against production
-- D1 only after Yi approves deployment (see docs/runbooks/jp-node-onboarding.md).
--
-- Production shape today (live-verified 2026-12-27): BWH is three rows,
-- one per channel, only the vless row carries metadata.autoIssuance=true.
-- JP is ONE row carrying its three channels (template identity from
-- config/proxy-servers.vultr-jp-child.template.json); issuance code
-- expands channel_refs_json for every active row, so both shapes work.
-- channel_refs_json puts vless first: Admin link issuance uses the
-- selected row's first channel as the tenant's primary channel, matching
-- the BWH tenant distribution (primary = vless).
--
-- metadata.autoIssuance is explicitly false: the giftcard mall default
-- node query filters autoIssuance=1, so JP can never hijack default
-- issuance. Do not change this to true.
--
-- registered_at/updated_at use a placeholder timestamp: replace
-- 'REPLACE_WITH_EXECUTION_TIME_UTC' with the execution time (ISO-8601 Z)
-- before running. INSERT OR IGNORE keeps re-runs idempotent; verify the
-- row afterwards with the SELECT at the bottom.
INSERT OR IGNORE INTO platform_edge_registered_nodes (
  node_ref, provider_ref, region_ref, role_ref, channel_refs_json,
  image_manifest_ref, release_ref, lifecycle, status,
  first_boot_packet_ref, registered_at, updated_at, metadata_json
) VALUES (
  'node-vultr-jp-01',
  'provider-vultr',
  'region-jp',
  'data-plane',
  '["channel-vultr-jp-01-vless-reality-tcp","channel-vultr-jp-01-hy2","channel-vultr-jp-01-tuic"]',
  'manual-vultr-nrt-20261228',
  'manual-vultr-nrt-20261228',
  'registered',
  'active',
  'manual-vultr-nrt-20261228',
  'REPLACE_WITH_EXECUTION_TIME_UTC',
  'REPLACE_WITH_EXECUTION_TIME_UTC',
  '{"displayName":"自有节点 JP · Tokyo (Vultr)","autoIssuance":false,"source":"jp-node-register-20261228","credentialMode":"per-order","noRuntimeMaterialStored":true}'
);

-- Verify (read-only): expect exactly one row, status=active,
-- autoIssuance=0, and the BWH vless row still the only autoIssuance=1.
-- SELECT node_ref, status, channel_refs_json,
--        json_extract(metadata_json, '$.autoIssuance') AS auto_issuance
--   FROM platform_edge_registered_nodes ORDER BY node_ref;
