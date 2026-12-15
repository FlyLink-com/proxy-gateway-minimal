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
