# Formal L1 candidate and source restart fence

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: l1_formal_candidate
  superseded_by: null
  last_verified_at: 2026-11-29
  production_authority: false
```

Risk: A. Process: one source-only candidate; local SQLite acceptance and one disposable isolated systemd fixture; production activation and real-data write path remain off. Expected PR count: one. Production/AWS impact: none for this candidate.

## What was exercised

- Native-shaped T1 and matching high-water observations, independently sealed SQLite bytes, the exact new-target witness, and the pinned disposition plan are treated as distinct inputs. The assembly will not substitute a reconstructed freeze receipt, a different snapshot, an existing populated target, or an edited batch manifest.
- The same validated 30-table projection is compiled to insert-only statements. The two reciprocal coin rows cannot be separated across batches; aliases or unapproved parent/quote dispositions stop before writing. An exact exception list is pinned to the current snapshot and cutoff. The input-derived credential version count is a separate target check, not a source row.
- The candidate SQL uses an exact database identity, 30-table prefix counts, default BWH authority and gate, and an atomic batch receipt. The local trial tests rollback and committed-but-response-lost. It never retries an ambiguous or already committed batch.
- On the isolated Linux test machine, a disposable fixture with Restart=always and RestartSec=3s automatically restarted for a normal crash. After a durable synthetic T1, its ExecCondition held the replacement for 7 seconds. Only once the same-round synthetic T5 committed did a new invocation start and answer its private health probe. No live BWH unit or DB was involved. The shell trap stops/removes the temporary unit; an independent SSH cleanup check timed out.

## Still not enabled

- The loader core has a local fixture adapter. The candidate release transport allows only compiled statements for the exact signed target and round, checks independent durable T5 and a one-attempt claim, and is tested with a fake provider. It has no live CLI or installed trust policy. Wire trusted on-host verification, the durable journal, current authority/gate readback and fresh database witness to an actual release entry before deployment. Real source rows must stay in the authorized BWH execution boundary; no copies into chat, cloud connector traffic, or Lucky. The previous remote test used a different synthetic runner; it is not evidence for a real production write.
- Integrate the restart fence into the released application service and build the privileged owner-controlled same-round arm, recovery, verified restart and cleanup lifecycle. Never let a missing, renamed, unreadable, or wrongly owned armed record act like a normal unarmed run; bind it to a durable pre-T1 journal and fail closed on disagreement. The isolated fixture proves the systemd condition under real restart timing, not the wiring of the production unit, actual application scheduler, or authorization.
- Before seeking the formal L1 authorization, verify the actual backed-out recovery path, same-round production T5, fresh target, native T1, cutoff, credential manifest and explicit policy for any real deferrals. L1 returns a separate V-03 verdict; C1 writer activation is not included.

Fixture invocation: node ops/l1-source/l1-formal-batch.fixture.mjs <pinned V03 script> <pinned target DDL> <synthetic prep.json from isolated rehearsal>. The fixture expects only the already-generated 30-table/36-row synthetic export; do not supply production data. The transport has no operator signing key provisioned and does not infer authority from a chat approval or a locally calculated digest. The isolated shell fixture assumes a fresh matching private directory and isolated admin host. It is not an install script for production.
