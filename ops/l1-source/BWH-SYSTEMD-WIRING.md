# BWH L1 source: startup and recovery wiring

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: l1_bwh_systemd_wiring
  superseded_by: null
  last_verified_at: 2026-11-29
  production_authority: false
```

Risk A, source-only, one eventual PR. No BWH production or D1 mutation.
This is an additive change, not an authorization to start a source round.

- The ordinary entrypoint remains unchanged unless Linux and FLYLINK_L1_BWH_SOURCE=1. In that mode it waits read-only for a root-owned exact window and active recovery, then calls the existing private socket mount once. A failed mount is not automatically reissued. A changed window invalidates its callbacks; a fresh window requires a fresh controlled application invocation.
- The independent unit uses Type=notify, has no application lifetime dependencies, has no auto-start or restart policy, and does not run T1. It announces READY only after the pinned release, source SQLite identity and pre-T1 state are checked. The app compares systemd's status digest, PID/release and expected effective unit digest. Recovery does not depend on a live application after readiness; it uses the existing exact T5 transaction, verified SQLite identity, and durable single-attempt journal.
- The external root operator/controller provisions a new private socket directory owned by the application user, a new account-owned 0700 per-round journal below root-owned /var/lib/flylink-l1-source, and an immutable release referenced by both units. It supplies /etc/flylink/l1-restart/source-window.json with the existing l1-source-window-v1 fields plus releaseRoot, coordinatorSha, dbPath, runDir, expectedRecoveryUnitSha and principal. The existing restart gate/state remains mandatory; this change does not create or arm it and cannot override it. Record actual UTC times from the execution, not sample times.
- Required deployment order for a future separately allowed BWH-only change: refresh the original current/unit/invocation baseline; verify package digests and production Node path and user; install the new unit without starting it or changing any existing drop-in; hold off the feature flag until the separately prepared runtime configuration and rollback are verified. For a future authorized round the application must be normally running before setting the restart hold to arming and explicitly starting the recovery unit. Confirm its ready state and the private socket's read-only status before the once-only T1 call.
- No T1 attempted: verify BWH_ACTIVE for the original epoch, disarm the same round and stop the independent unit before undoing only this change. T1 attempted or unknown: do not stop recovery, remove protections, restart, or roll back current until the existing same-round outcome and restart gate are resolved. Do not reset the one-shot journal or overwrite SQLite.
- Focused verification covers the default-off application hook, the one-attempt mount behavior, recovery unit configuration and real Linux systemd READY/StatusText on a short synthetic process. It does not demonstrate the new service observes a real T1/T5 or the BWH production instance has accepted the unit. The prior full source-only isolation receipt is reused for the untouched freeze/seal/T5 core.
