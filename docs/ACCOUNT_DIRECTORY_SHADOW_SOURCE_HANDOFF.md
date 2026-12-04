# Account directory shadow source handoff
- Previously trialed: BWH served the original admin responses and compared them with a separately deployed read-only D1 Worker. The timed sampling window ended. The primary Worker and write authority were unchanged.
- The Worker verifier is extracted from trial source without the unrelated C1 route. This branch is not a byte-identical copy of the deployed Worker bundle.
- Local-only candidate: use a short-lived signed snapshot containing only id, status, createdAt and registrationSource. Preserve filters and cursor pagination; fall back to BWH on missing, stale, invalid or unavailable data. No production publisher or serving hook is wired for this candidate.
- Local Miniflare validation uses 78 synthetic rows and exercises readback, pagination and fallback. It is not a production rollout or remote Access validation.
- No deployment workflow, credential, live account data, production binding config or systemd config is included. Orders, payments, subscriptions, and Agent/C1 handoff are out of scope.
