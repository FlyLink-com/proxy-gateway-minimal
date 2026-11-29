# Plan50 same-plan renewal release candidate

This is a source-only, default-off release candidate for an ordinary 50 GB,
30-day renewal at 20 Coins. It does not register a route in the primary Worker,
activate production, or move BWH writer authority.

## Local acceptance

In a clean Linux checkout with Node 22+, the repository lockfiles installed
at the root and in `workers/control-plane`, and OpenSSL on PATH:

```sh
bash tools/run-plan50-tls-isolated.sh --full
```

The suite uses synthetic identities, fresh local Miniflare D1, loopback TLS
and separate synthetic SQLite stores. It checks duplicate confirm, capture,
permit and delivery handling, plus durable receiver evidence and recovery.
No production credential, remote database ID or SSH configuration is needed.

The SQL under `rehearsal-plan50/` and `release-candidate-migrations/` is not
part of the active Worker migration directory. The local identity fixture
must never be applied to a remote or production D1. The standalone receiver
requires explicit synthetic mode and a new private state directory.
No fixture is imported into the primary Worker's entry point.

## Promotion gate

A separately protected Staging run must use the exact reviewed build and
verify post-capture acknowledgment loss: reconcile the same transaction
without a second debit or renewal, or halt with an auditable recovery record.
Confirm disabled/default-off behavior, target binding, and the stop procedure.
Do not treat the isolated success or a merged PR as production authorization.
