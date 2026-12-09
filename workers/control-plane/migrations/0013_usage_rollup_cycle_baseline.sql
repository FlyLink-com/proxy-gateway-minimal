-- Monthly quota refresh: rollups stay cumulative for the credential
-- lifetime (history is never deleted by the cycle mechanism); the
-- baseline columns snapshot cumulative totals at the start of the
-- current usage cycle so reads can report current-cycle usage.
-- Legacy rows keep cycle_started_at NULL until the next metering
-- write initializes them.
ALTER TABLE platform_usage_rollups ADD COLUMN cycle_started_at text;
ALTER TABLE platform_usage_rollups ADD COLUMN cycle_baseline_upload_bytes integer NOT NULL DEFAULT 0;
ALTER TABLE platform_usage_rollups ADD COLUMN cycle_baseline_download_bytes integer NOT NULL DEFAULT 0;
ALTER TABLE platform_usage_rollups ADD COLUMN cycle_baseline_total_bytes integer NOT NULL DEFAULT 0;
