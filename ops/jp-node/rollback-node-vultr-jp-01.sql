-- JP child node registration rollback. SOURCE ONLY, run manually.
-- Setting status='retired' stops NEW giftcard/Admin issuance from
-- including JP channels. It does NOT remove already-issued JP material
-- rows (harmless: rendering is gated by the Worker secret server list)
-- and does NOT stop the JP node itself (stop its sync/metering timers
-- on the host if the node must stop serving existing users).
-- Replace the timestamp placeholder before running.
UPDATE platform_edge_registered_nodes
   SET status = 'retired',
       updated_at = 'REPLACE_WITH_EXECUTION_TIME_UTC'
 WHERE node_ref = 'node-vultr-jp-01'
   AND status = 'active';

-- Full removal variant (only if the row must disappear entirely and no
-- issuance ever referenced it; prefer 'retired' above):
-- DELETE FROM platform_edge_registered_nodes
--  WHERE node_ref = 'node-vultr-jp-01';
