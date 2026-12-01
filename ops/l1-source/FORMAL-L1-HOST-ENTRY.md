# L1 host entry acceptance

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: l1_formal_host_entry
  superseded_by: null
  last_verified_at: 2026-11-29
  production_authority: false
```

Risk A. One source-only change on the L1 candidate branch. Local 30-table validation uses synthetic data and a simulated D1 API. No production configuration, signing trust, access token or run authorization is installed by this change.

- The formal load entry reads a pinned native T1, HWM, sealed snapshot, target witness and signed batch plan from the root-owned BWH run directory. It independently reads the same-round durable T5 before a mutation, fixes the provider URL/account/database identity, and persists an exclusive one-attempt marker before sending. Reports contain only batch IDs, row counts and status. An empty read after a timeout never submits another batch. It does not perform V-03, switch writer authority, modify Worker bindings, or accept credentials from a user supplied bundle.
- The restart condition requires a root-owned persistent state file. Missing, malformed, indirect or changed state holds startup. An explicit idle state additionally requires BWH to be active and its coordinator chain valid; an armed state requires the exact same-round durable T5. No test fixture installs this production systemd condition or grants a broad restart capability.
- Source resources to provision only under a separate authorization: immutable pinned application/recovery release, protected policy/explicit idle marker, pre-T1 persisted arm writer under the same operator lock, rollback of only the new drop-in, and a same-round recovery witness before load. No production SQLite copy leaves its boundary.
- Formal load resources to provision only under that authorization: fresh unattached exact D1, trusted operator public key pin, separate signed snapshot/batch scope, private journal directory, target receipt/binding schema, and a short-lived pre-scoped bearer passed in process environment. The operator key and database must not be self-declared by an input manifest. Actual operation times must come from execution.
- The existing successful synthetic cloud rehearsal is not a live verification of this entry. A real L1 is not complete until the independent target export and same-cutoff V-03 confirm the approved scope. C1 remains separate.

Tests: run l1-formal-batch.fixture.mjs and l1-formal-load-entry.fixture.mjs with the prior pinned comparator, DDL and synthetic prep.json as arguments. The fixture executes the real runner with an in-memory SQLite provider double. The late receipt case simulates a provider honoring the mutation after the initial empty read.

## Actual application, isolated host

The disposable isolated systemd unit started the real FlyLink application from the prior pinned sandbox release with its scheduler timer armed. The fixture wrote only the synthetic T1 authority/receipt chain into its disposable SQLite. A killed application was held by the 3-second auto-restart condition; seven seconds later no replacement existed. The real T5 recovery adapter then wrote and independently re-read the exact durable T5, one new invocation started, /api/health returned 200 inside its private network and the commerce timer armed. Temporary systemd unit removal was verified in the same run. The old synthetic unit was also absent on independent readback. This does not exercise native T1 from the actual app, install the production dispatcher, or change any production service.
An explicit arming state holds startup before T1 is known. Do not clear this state merely because an operation times out. Promote it only using independently observed exact T1; if T1 is absent or ambiguous follow the manual no-retry recovery disposition.
