# Freeze high-water-mark definition (T07 HWM alignment)

```yaml
document_metadata:
  doc_type: canonical
  lifecycle: active
  authority_scope: d1_freeze_hwm_definition
  superseded_by: null
  last_verified_at: 2026-12-03
  production_authority: false
```

## Purpose

This document fixes the high-water-mark (HWM) definition that a freeze
readiness preparation bundle and a freeze receipt must share. It is the
preparation-package record for the T07 HWM fix: a bundle built under this
definition, and only such a bundle, may be compared against a fresh freeze
receipt at coordinator T1.

Background: before this fix the master receipt builder excluded only
`platform_writer_authority` from the HWM table enumeration, while the c1
builder excluded both authority tables. The same database at the same
instant therefore produced two HWMs differing by exactly one row
(`totalRows` off by one), and coordinator T1 — which compares the two
HWMs byte for byte — refused every freeze with `freeze_t1_hwm_moved`
even when no write had landed. See
`T07_FREEZE_DRAIN_DELTA_REPORT_2026-12-01.md` §2.2 (FL-ENGINEERING-CLOSURE-001).

## Definition — hwm-v1 (historical record)

```yaml
superseded_by: hwm-v2
```

The v1 definition below is retained verbatim as a historical record. It
is no longer the current definition: no new freeze may be built under
it, and no v1 receipt may be used on the operational path (see
"Legacy receipts" and the hwm-v2 section below).

## Definition

```text
hwmDefinition: hwm-v1:exclude=platform_writer_authority,platform_agent_writer_authority
```

Rules:

- The HWM enumerates every table in `sqlite_master` except `sqlite_%`
  internals and the two writer-authority tables above.
- Per table the mark records `rowCount` and `maxUpdatedAt` (normalized to
  a string, or `null` when the table carries no `updated_at` column).
- Tables are sorted by name; `totalRows` is the sum of the row counts.
- The definition version is recorded on every freeze receipt as the
  `hwmDefinition` field and is covered by the receipt digest.
- The master builder (`server/services/platform/writer-freeze-receipt.mjs`)
  and the c1 builder (`server/services/platform/c1/writer-freeze-receipt.mjs`)
  carry the identical definition. After the fix the two modules differ only
  by which authority module they read.

## Building a preparation bundle under this definition

> Historical record for v1 bundles. The current v2 bundle rules are in
> "Definition — hwm-v2" above.

A preparation (readiness) bundle is built with the shared builder in
`server/services/platform/d1-stage2-freeze-drain.mjs`:

- `buildWriteLockReceipt(db, { snapshotId, checkpointId, outstandingJobs })`
  — builds the write-lock receipt with `buildFreezeReceipt` (master module,
  post-fix definition).
- `buildFreezeReadinessBundle({ snapshotId, writeLock, schedulerQuiescence,
  callbackDrain, hwmCompleteness, credentialManifestHash })` — bundles the
  four receipts; the bundle hash covers the write-lock receipt in full,
  including its `hwmDefinition`.

Bundle validity checklist (all must hold before the bundle is presented
to a T1 freeze):

1. The bundle's write-lock receipt carries
   `hwmDefinition: hwm-v1:exclude=platform_writer_authority,platform_agent_writer_authority`.
2. The bundle hash verifies (`verifyFreezeReadinessBundle`).
3. A fresh receipt built from the same database at T1 time carries the
   same `hwmDefinition` and a byte-identical `highWaterMark`; the
   coordinator enforces this and refuses with `freeze_t1_hwm_moved`
   on any difference.

## Definition — hwm-v2 (current)

```text
hwmDefinition: hwm-v2:exclude=c1_scoped_signed_basis,d1_agent_freeze_drain_coordinator_log,d1_agent_snapshot_gate_log,d1_freeze_drain_coordinator_log,d1_snapshot_gate_log,platform_agent_writer_authority,platform_writer_authority
```

The v2 definition string above is frozen (FL-005 D-1, G1 §6.1). Copy it
verbatim; never retype or reorder it. The exclusion list is alphabetical
order — that is the only ordering rule, independent of history.

The exclusion list and table contents are recorded independently.

- The HWM enumerates every table in `sqlite_master` except `sqlite_%`
  internals and the seven tables above.
- Per table the mark records `rowCount` and `maxUpdatedAt` (normalized to
  a string, or `null` when the table carries no `updated_at` column).
- Each table also carries `contentSha256`. The shared builder uses a single
  SQLite snapshot, hashes each row with SQLite storage classes and byte
  lengths, and hashes the sorted row digests and column layout into the
  table digest. When a table exposes a hidden rowid, that value is bound
  to its row because queries can use it as a tie-breaker. Duplicate rows
  contribute separately. The builder outputs the digest and the existing
  count and timestamp fields.
- `highWaterMark.contentDefinition = "sqlite-table-content-sha256-v1"`
  identifies the content algorithm. The field and every table's digest are
  required for new freeze receipts and signed drain observations. The
  scope definition string above remains unchanged.
- Tables are sorted by name; `totalRows` is the sum of the row counts.
- The definition version is recorded on every freeze receipt as the
  `hwmDefinition` field and is covered by the receipt digest.
- The master builder (`server/services/platform/writer-freeze-receipt.mjs`)
  and the c1 builder (`server/services/platform/c1/writer-freeze-receipt.mjs`)
  carry the identical definition, derived from one `EXCLUDED_TABLES`
  array in each module; the SQL `NOT IN` list is parameterized from the
  same array, never hand written a second time. After the fix the two
  modules differ only by which authority module they read.
- The two builders self-check at load time: a derived definition that
  does not equal the frozen v2 string refuses to load
  (`freeze_v5_hwm_definition_mismatch`, fail-closed), and each freeze/
  drain coordinator compares both builders' exported definitions at
  load time and refuses to load on any drift.

### Excluded tables — proof summaries (G1 §3–§4)

A table is excluded only when (a) its rows carry no business-authority
data, (b) its integrity does not depend on the HWM, and (c) excluding
it weakens no existing gate. Each proof is summarized here; the full
proof is in G1.

| Table | Why excluded |
|---|---|
| `platform_writer_authority` | v1, retained. The single authority row is recorded in the receipt's own phase/epoch fields; counting it would make every transition self-report a moved HWM. |
| `platform_agent_writer_authority` | v1, retained. Same as above (Agent variant). |
| `d1_freeze_drain_coordinator_log` | Freeze/drain transition receipt chain (master variant). Rows are transition summaries only; authority lives in the authority table and the log tip must match it. Integrity: hash chain + full-chain re-verification on every transition. |
| `d1_agent_freeze_drain_coordinator_log` | Same as above (c1 variant). Both variants must be excluded: one source database may have run either coordinator. |
| `d1_snapshot_gate_log` | Snapshot-gate action log (master variant). Rows are gate-action summaries (instruction/refusal/binding/void); snapshot authority lives in the manifest. Integrity: hash chain + full-chain re-verification. All four kinds must be excluded — refusal and void rows grow the HWM exactly like instruction rows. |
| `d1_agent_snapshot_gate_log` | Same as above (c1 variant). |
| `c1_scoped_signed_basis` | Signed-basis anchor for `prepare`. The row stores only an encoded basis (identifiers and digests), no business rows. Integrity is weaker than the hash-chained logs — immutability triggers plus re-encode comparison at `switchToD1` — and that boundary is accepted (FL-005 D-4); tampering still refuses `switchToD1` with `c1_scope_basis_mismatch`. |

### Not excluded — reasons (G1 §5, §3.5)

- `d1_delta_journal` / `d1_delta_checkpoint` (FL-005 D-2): journal
  entries are fingerprints of business-row changes, and the checkpoint
  is the replay pointer — both are business-increment evidence, not
  process logs. They stay in the v2 scan permanently; any append or
  replay after T1 must move the HWM and fail V-5. Excluding them in
  future requires a new HWM version plus an independent journal
  integrity gate (G1 appendix A), never an in-place edit of v2.
- `platform_credential_versions`: the credential version mirror. Its
  rows are derived from credential-table writes by trigger, so the
  only lawful writer inside a freeze window is a business credential
  write — exactly what the HWM must catch.
- Every business table, and `sqlite_%` internals remain filtered by
  the existing `not like 'sqlite_%'` rule.

### Building a preparation bundle under hwm-v2

Same four receipts as under v1 (`buildWriteLockReceipt`,
`buildFreezeReadinessBundle` in
`server/services/platform/d1-stage2-freeze-drain.mjs`), with the
bundle checklist updated to v2:

1. The bundle's write-lock receipt carries
   `hwmDefinition: hwm-v2:exclude=c1_scoped_signed_basis,d1_agent_freeze_drain_coordinator_log,d1_agent_snapshot_gate_log,d1_freeze_drain_coordinator_log,d1_snapshot_gate_log,platform_agent_writer_authority,platform_writer_authority`.
2. The bundle hash verifies (`verifyFreezeReadinessBundle`).
3. A fresh receipt built from the same database at T1 time carries the
   same `hwmDefinition` and a byte-identical `highWaterMark`; the
   coordinator enforces this and refuses with `freeze_t1_hwm_moved`
   on any difference. Note: `freeze_t1_hwm_moved` can also be triggered
   by a table-set mismatch (tables present on one side only), not only
   by a data write — see the D-3 note below.

### D-3 note — coordinator `freeze()` stabilizes the journal table set

The coordinator `freeze()` calls `ensureDeltaJournal(db)` before
building the T1 receipt (FL-005 D-3 option 1, G1 §5.5). This fixes
gap J only: a T1 receipt built on a database where the executor A2
never ran (coordinator-first / cross-database rehearsal) used to miss
the two journal tables and report `freeze_t1_hwm_moved` with zero
writes. Gap C is NOT fixed by this call: a bundle built before the
coordinator was constructed lacks the two coordinator log tables on
the bundle side, and no extra table-creation call can repair that
direction. Gap C is handled by an exercise-order constraint: always
construct the coordinator before building the bundle. That constraint
lives in the PR body / exercise procedure, not in code.

### Legacy rules (G1 §8)

- Every receipt in a single freeze round (A2
  lock receipt, A3 bundle write-lock receipt, T1 fresh receipt, drain
  observations) uses the current scope and content definitions. A round
  prepared with count-only evidence needs fresh observations and receipts.
- v1 receipts are never rewritten or recomputed. A v1 receipt's HWM
  value is a v1-scope snapshot; recomputing it under v2 would change
  `totalRows` and invalidate the original digest.
- No migration script exists or is needed: receipts are built fresh
  per round (`buildFreezeReceipt` against the live database); there is
  no stored receipt table to migrate.
- A future hwm-v3 starts a new definition string and a new document
  section; it must never change the meaning of the v2 string.

## Legacy receipts

The historical verifier (`verifyFreezeReceiptHistorical`) can verify
markerless, v1, and original count-only v2 freeze receipts against their
recorded bytes. The operational verifier requires both the v2 scope
definition and the current content definition. Bundle verification
refuses an older receipt with `freeze_receipt_invalid` before the freeze
runs. An unknown scope definition produces a `hwm definition mismatch`
error.

## Verification

Cross-constructor regression tests live in
`server/tests/t07-hwm-alignment.test.mjs`:

- T07-1: master and c1 `readHighWaterMark` agree on a fixture database
  carrying a populated `platform_agent_writer_authority` table; the
  legacy definition is exactly one row heavier.
- T07-2: master and c1 `buildFreezeReceipt` produce identical receipts
  (same HWM, same `hwmDefinition`) for the same database.
- T07-3 / T07-3b: a legacy master-definition bundle is refused at
  bundle verification with `freeze_receipt_invalid` (definition
  mismatch, fail-closed proof); the legacy receipt still verifies
  through `verifyFreezeReceiptHistorical`.
- T07-4: a same-definition bundle passes T1 on the c1 coordinator
  (BWH_ACTIVE epoch 1 → FROZEN epoch 2).
- T07-5 / T07-6: an unknown `hwmDefinition` value is refused as a
  definition mismatch; a legacy receipt without a marker still verifies
  through the historical function (the operational function refuses
  it).
- T07-7: master HWM, c1 HWM and the G-1 30-table projection agree on
  one snapshot (now under hwm-v2).

hwm-v2 regression tests (G1 §7.3, T1–T12):

- T1 (`t07-hwm-alignment.test.mjs`): master and c1 `readHighWaterMark`
  agree on a fixture carrying all seven excluded tables (with rows),
  journal tables and the version table.
- T2–T4 (`c1-drain-bound-handoff-integration.test.mjs`): after freeze +
  instruction + binding, after `prepare`, and after T2, a fresh HWM
  still equals the T1 receipt HWM.
- T5 (`d1-card9-freeze-drain-coordinator.test.mjs`): a business write
  in the A3 → T1 window still refuses with `freeze_t1_hwm_moved`
  (negative control).
- T6 (`d1-card8-delta-journal-uf18.test.mjs`): appending a journal
  entry, and replay advancing `appliedSeq`, both move the HWM.
- T7 (`d1-card9-freeze-drain-coordinator.test.mjs`): coordinator-first
  order (bundle side carries the journal tables, T1 side initially
  does not) no longer mis-reports `freeze_t1_hwm_moved` — both
  coordinator variants covered.
- T8 (`t07-hwm-alignment.test.mjs`): a v1 receipt is refused on the
  operational path and verifies through the historical function.
- T9 (`t07-hwm-alignment.test.mjs`): the parsed `HWM_DEFINITION` list
  equals the SQL actual exclusion equals the documented list.
- T10 (`c1-drain-bound-handoff-integration.test.mjs`): a gate refusal
  row and a voided manifest leave the fresh HWM equal to the T1 HWM.
- T11 (`c1-drain-bound-handoff-integration.test.mjs`): tampering with
  the signed-basis row still refuses `switchToD1` with
  `c1_scope_basis_mismatch`.
- T12 (`c1-drain-bound-handoff-integration.test.mjs`): deleting a
  middle snapshot-gate log row still refuses verification.

## Scope note

This document fixes the HWM definition only. It does not authorize a
formal T1 run, a takeover, or an activation: those remain frozen until
the T07 HWM reconciliation acceptance is recorded (cross-constructor
tests passing plus a c1 full-flow rehearsal HWM check). The C1 scheme
epoch-arithmetic errata and the formal V-03 artifact selection are
separate items and are not covered here.
