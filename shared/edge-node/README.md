# shared/edge-node — Node-only edge runtime adapters (Agent + BWH Server)

Moved verbatim from `server/services/edge/` (git history preserved);
behaviour, export names and constants are unchanged by the move. The two
local dependencies moved with them (`runtime-config-readonly-proof.mjs`,
`mihomo-tuic-runtime-adapter.mjs`), so relative imports inside this
directory are unchanged.

## Boundary contract — Node-only, Worker MUST NOT import

- These modules use `node:fs` and `node:child_process` (`spawnSync`) plus
  local process/filesystem state. They are Node-only and CANNOT run in a
  Cloudflare Worker.
- The Worker (`workers/`) MUST NOT import anything under `shared/edge-node/`,
  directly or indirectly. Runtime-neutral code shared with the Worker lives
  in `shared/domain/`; Node-only edge code lives here.
- `server/`, `agent/`, `scripts/` and `bin/` MAY import from here; that is
  the supported direction (Node runtimes only).
- No barrel/index re-export layer: consumers import concrete files.

## VLESS credential hotload

`xray-vless-reality-runtime-adapter.mjs` hot-applies client-only changes
(add / revoke / rotate) through Xray HandlerService `AlterInbound`
(`xray-handler-grpc-client.mjs`, zero-dependency h2c protobuf client,
loopback only) instead of restarting Xray, so per-user traffic counters
and live connections survive new subscription links. Order is: write
candidate, config-test, backup, persist active config, then hot
add/remove; a marker (`xray-hotload-state.json` in the backup dir,
config digest + process ref) proves runtime state on later passes.
Structural changes (listener, Reality keys, API services) and any
hotload failure fall back to restart, preceded by a `statsquery`
counter snapshot (`pre-restart-stats.*.txt`, mode 0600) in the backup
dir. Enabled when a loopback stats/API server is configured;
`EDGE_XRAY_HOTLOAD_ENABLED=0` disables hotload (restart path only).
