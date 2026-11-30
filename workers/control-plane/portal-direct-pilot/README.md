# Isolated Portal callback recovery

Risk: B for this source-only, synthetic pilot change. Production adoption is not in scope.
This directory has no deployment workflow or production binding. The entry under
fixtures/ is a historical wrapper used only for the in-memory regression.

## Behavior

The Portal preserves a newer one-time browser login record when an invalid or
stale callback arrives. It reports fixed error codes with a restart action and
does not return callback values in error messages. The Worker still consumes
the flow once, exchanges with PKCE and validates Cognito JWT and D1 permission.
Both identity HTTP calls refuse redirects through manual redirect handling
and explicit rejection of non-OK responses.

## Local verification

Run from the repo root with Node 24:

    node --test workers/control-plane/portal-direct-pilot/pilot-callback.test.mjs

Tests use synthetic OAuth, signed synthetic tokens and in-memory SQLite only.
This repository version imports the existing shared country registry through
the existing Node JSON module; the isolated Cloudflare artifact wrapped the
same registry as JavaScript for its packaging. No provider setup, credentials,
live node config, or sandbox-to-production migration is included.

## Evidence boundary

The Vercel callback file matches the reviewed isolated deployment input.
Cloud VM verification recorded two downloads on 2026-11-30 and no additional
issuance after opening or refreshing the scrubbed callback. It reused Cognito
SSO; Lucky browser and clean re-entry of credentials were not verified after
this patch. This PR does not deploy, reopen the test window, change production
Worker/D1, or establish production readiness.