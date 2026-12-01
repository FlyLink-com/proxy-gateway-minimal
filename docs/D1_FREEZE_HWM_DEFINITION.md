# Freeze high-water-mark definition (T07 HWM alignment)

```yaml
document_metadata:
  doc_type: canonical
  lifecycle: active
  authority_scope: d1_freeze_hwm_definition
  superseded_by: null
  last_verified_at: 2026-12-01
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

## Legacy receipts

Receipts built before this fix carry no `hwmDefinition` marker and the
old (one-table-excluded) HWM. They are historical evidence only: they
still verify structurally (`verifyFreezeReceipt` tolerates a missing
marker), but they must never be reused as the write-lock receipt of a
new preparation bundle and never be compared against a fresh receipt —
such a comparison is refused at T1 with `freeze_t1_hwm_moved`. A
receipt that does carry a marker with any other value is refused at
verification with a `hwm definition mismatch` error, not as a moved HWM.

## Verification

Cross-constructor regression tests live in
`server/tests/t07-hwm-alignment.test.mjs`:

- T07-1: master and c1 `readHighWaterMark` agree on a fixture database
  carrying a populated `platform_agent_writer_authority` table; the
  legacy definition is exactly one row heavier.
- T07-2: master and c1 `buildFreezeReceipt` produce identical receipts
  (same HWM, same `hwmDefinition`) for the same database.
- T07-3 / T07-3b: a legacy master-definition bundle is refused by both
  the c1 and the master coordinator with `freeze_t1_hwm_moved`
  (fail-closed proof).
- T07-4: a same-definition bundle passes T1 on the c1 coordinator
  (BWH_ACTIVE epoch 1 → FROZEN epoch 2).
- T07-5 / T07-6: an unknown `hwmDefinition` value is refused as a
  definition mismatch; a legacy receipt without a marker still verifies.

## Scope note

This document fixes the HWM definition only. It does not authorize a
formal T1 run, a takeover, or an activation: those remain frozen until
the T07 HWM reconciliation acceptance is recorded (cross-constructor
tests passing plus a c1 full-flow rehearsal HWM check). The C1 scheme
epoch-arithmetic errata and the formal V-03 artifact selection are
separate items and are not covered here.
