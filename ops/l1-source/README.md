# BWH L1 source recovery candidate

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: l1_source
  superseded_by: null
  last_verified_at: 2026-11-29
  production_authority: false
```

- Risk: A. Process: source-only integration, local fixture checks and existing isolated receipts; no release authorization. Expected PR count: one. Validation: focused source CLI, capture/handoff, recovery, lifecycle and restart journal. Production/AWS impact: none in this change.
- The application entrypoint does not call this candidate automatically. No installation, production configuration, credential, data export, live access grant, or service unit is included.
- Existing evidence: the isolated 30-table snapshot and isolated application-exit/T5 recovery were separate runs. The latter used automatic restart disabled. They do not establish the production restart ordering or production V-03.
- Outstanding production gate: validate the equivalent 3-second automatic restart policy in isolation, including release only after durable same-round thaw and ordinary crash behavior outside an armed round. Confirm the actual service identity and rollback configuration before activation.
- If the T1 response is unknown, independently read back the round; do not resend T1. If durable T5 is unknown, do not issue a further thaw or restart based on a lost reply. Any later production stop/start, formal D1 load, V-03 and C1 are separate operations.
