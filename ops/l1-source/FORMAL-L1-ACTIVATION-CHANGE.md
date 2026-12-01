# L1 change bundle: native source gate, restart state and target receipts

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: l1_formal_activation_change
  superseded_by: null
  last_verified_at: 2026-11-29
  production_authority: false
```

Risk A. Candidate source and local tests only. No mutation of BWH, Cloudflare D1, service settings or traffic is performed by this bundle. No source data or private key is included.

## Exact order for a later approved window

1. Freeze the source/dependencies, rollback pointer and systemd unit digest. Resolve host-owned live witnesses (effective systemd unit, PID, release hash, exact SQLite device/inode, independent watchdog PID and ready state). The native startup adapter accepts only the exact running application and one exact window. Wiring into the real live startup and named independent recovery unit is a separately reviewed host integration, not enabled by changing a flag here. No HTTP admin or externally reachable fallback.
2. Persist the root-owned restart hold in arming mode before T1. Require the detached recovery service to be healthy and pinned to the exact database/round. Open the existing private UID-owned Unix socket via the native start adapter; do not issue T1 until the private socket reports matching round/epoch. The wrapper never retries a failed or ambiguous submit.
3. Before starting the snapshot step, know which T1 durably committed. Tie the exact digest to the restart hold and capture a sealed snapshot. Do not require the restart-state file or sealed snapshot to be healthy just to execute fail-safe, independently validated T5. If restart state is uncertain, keep restart blocked until the actual state is resolved. Never start a new application before independent same-round durable T5. Record new invocation, health and scheduler before clearing the hold.
4. On the fresh, explicitly authorized target only, recheck UUID, v03 table counts, authority and absence of Worker binding. The supplied blank D1 receipt-structure batch checks counts again inside its transaction. It creates exactly three durable tables and no binding row. Bind a valid signed run separately; no rows, schema objects or receipts are reused from earlier runs. Transport integration and real write are separate from this SQLite fixture.
5. After T5 and signing of same-round evidence, load only the new D1 from the sealed cut. V-03 is independent; C1 is excluded.

## Rollback

No T1 attempt on record and unchanged BWH writer: guarded cancellation may return arming to idle, then a host operator may roll back only this change to the recorded publish pointer/configuration. An attempted or uncertain T1 cannot use that path. Restore/verify exact T5 and application health first. Never replace SQLite, delete D1, change traffic or clear an ambiguous one-attempt journal. Keep readback evidence.

## Acceptance

Run `node ops/l1-source/l1-production-transition.fixture.mjs <pinned DDL>`. It tests exact UUID, atomic empty-target schema gates, one signed-run binding shape, root-state transition rules, native start adapter with injected host witnesses and recovery while restart is held. Host-side installation, real systemd binding and D1 provider application are not covered by these local tests.
