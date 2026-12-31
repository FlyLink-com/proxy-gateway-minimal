# flylink-agent-control-relay (Vercel) — single-function tree

Source of truth for the Vercel relay deployment
(`agent-control.flinkvpn.com`, plus the `sub.*` subscription
hosts). Until 2026-12-31 this tree existed only as the deployed
Vercel file set: 171 `api/*.mjs` thin wrappers in production, each
picking one of four handlers by path. The Vercel team is on Hobby
(12 serverless functions per deployment), so whole-tree deploys
were rejected and merged whitelist routes (admin user
disable/enable #1226, cost-multiplier read #1228, node rate
policy, subscription-links metrics/detail #1225) could not reach
production.

This tree is the same relay as **one function**:

```
api/index.mjs           the only function (maxDuration 60)
handler.mjs             agent front door (desired-state/writer-readback/receipts), unchanged
lib/relay-dispatch.mjs  route table + host checks, reproduces wrapper selection
lib/relay-admin-handler.mjs   Admin surface handler + whitelist (incl. metrics/detail)
lib/relay-money-handler.mjs   money/write/read handler (Vercel-adapted copy)
lib/relay-money-entry.mjs     whitelist; byte-identical to ../src/relay-money-entry.mjs (test-guarded)
lib/relay-read-core.mjs       read-only core handler
vercel.json             rewrites: /api/:path* + agent/sub/pay -> /api/index?__relay_path=...
```

Behaviour equivalence and the deliberate deltas (unknown-path 404
body shape, pending whitelist routes becoming reachable) are
documented at the top of `lib/relay-dispatch.mjs` and covered by
`../test/relay-vercel-slim.test.mjs`.

The first single-function deploy used `api/[...all].mjs`;
production probes proved Vercel's zero-config catch-all route
only matched one segment, so every nested `/api/*` path 404'd at
the platform and the deploy was rolled back. The function is now
`api/index.mjs` behind the `/api/:path*` rewrite, which carries
the original segments in `__relay_path` for the dispatcher to
restore (duplicate/malformed values fail closed).

## Adding a route

1. Add the whitelist entry in the owning handler
   (`relay-money-entry.mjs` changes start in `../src/` and are
   copied here byte-identical; admin routes in
   `relay-admin-handler.mjs`).
2. `/api/admin/*` and `/api/sub/*` need nothing else (domain
   delegation). Any other prefix needs one row in the `ROUTES`
   table in `lib/relay-dispatch.mjs`.
3. Never add a second file under `api/` without re-checking the
   function cap; the test asserts the count stays at 1.

## Deploy (separate go; not part of the slimming PR)

Deploy this directory as the project root files via the Vercel
API (same mechanism as before: file list upload, `target:
production`), then verify the production alias moved, function
count is 1, and probe: five public domains, unauthenticated
admin/write/read routes return 401/404 as before, the user-disable
write route returns 401 (not 404) without credentials, and
subscription fetch on both `sub.*` hosts still works. Rollback is
promoting the previous production deployment
(`dpl_7JaQvQYjE88DpUCK4vwYF4z2CVYq` at slimming time); env vars on
the project are untouched by this change.
