# Money Batch Switch Runbook (2026-12-09, prep only)

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: money_batch_switch_runbook
  superseded_by: null
  last_verified_at: 2026-12-09
  production_authority: false
```

Status: preparation only. This document does not authorize deployment,
enabling business writes, production data changes, or real payment.
Money switch remains NO-GO until every blocker below is cleared and Yi
gives a separate explicit go for the switch step itself.

Baseline: master `8f30dc39` (#1013 merged, not deployed). Production
still runs master `bd18380b` (#1012) with business writes closed at
every layer (Worker production gate, BFF write proxy, relay write
whitelist, XSD callback ingress).

## Already prepared (merged, default-off)

- Production gate: explicit enable + provider pinned `xsd` + D1
  authority `D1/D1_ACTIVE` + no synthetic marker + optional epoch pin;
  half-open or mismatched configuration fails closed with zero writes.
- XSD callback route with MD5 form-signature verification (protocol
  mandated), CNY only, replay idempotent, bad signature / wrong
  merchant / amount mismatch credit nothing.
- Frontend BFF write proxy: four-route whitelist, default off,
  upstream failure 502, no BWH fallback.
- Relay money-entry contract (`relay-money-entry.mjs`): exact
  whitelist of four user writes plus XSD callback, POST only, no
  query string, header forwarding rules. Contract only; the relay
  deployment itself does not implement it yet.
- Recharge offer projection from injected
  `RECHARGE_OFFER_CATALOG_JSON`; absent or malformed catalog fails
  closed 503. No catalog is configured in production yet.
- Write-response projections aligned to frontend exact fields
  (`quoteRef`/`orderRef`); discount boundary is original price,
  `appliedDiscountBasisPoints=0`.
- Key custody rules in `docs/MONEY_BATCH_KEY_CUSTODY_2026-12-08.md`.
  Document only; production keys are not placed by it.

## Blockers before switch

1. Deploy master `8f30dc39` (Worker/BWH/frontends) with writes still
   closed, and probe closed state. Separate Yi go required.
2. Relay deployment implements the money-entry contract verbatim
   (write + callback ingress). Today relay write path returns 404.
   Deploying it still does not open writes while the Worker gate and
   BFF proxy stay off.
3. Recharge offer catalog: inject the real BWH price book as
   `RECHARGE_OFFER_CATALOG_JSON`; verify offerRef/coinUnits/
   amountMinor against the BWH price book read-only before switch.
   Missing catalog must keep failing closed 503.
4. Key placement: XSD merchant id / callback secret into Worker
   secrets from 1Password `gccltd.co`; receipt HMAC key generated
   and custodied per the custody doc. Values never enter chat,
   files, logs, or receipts; report names/presence/length only.
   1Password service account is read-only; new entries are created
   by Yi interactively.
5. Data load: freeze BWH money writes AND the coin-wallet expiry
   scheduler (it wrote one expiry on 2026-12-08 while business
   writes were closed; at most one more lot expires 2026-12-10),
   probe both stopped, drain in-flight work, recount at freeze
   (last count: 708 unmoved rows; recount governs), load unmoved
   rows, refresh wallets/lots alignment after expiry drift.
6. Load mapping: five plaintext-key to digest/hash column mappings
   with synthetic-vector validation of the digest algorithm before
   load; preserve NULL payment-receipt keys (118/133 NULL); lease
   columns are all NULL and load directly; D1 coin-receipt 2 rows
   stay isolated, BWH rows are source of truth, key overlap is 0.
7. Decisions in the next section.

## Decisions for Yi (with recommendation)

- `legacy_archive` `checkout_url` (28/33 rows have a value; L1 has
  no such column): recommend load the 33 rows without
  `checkout_url`/`checkout_qr_code`, register the discarded column
  in reconciliation. Alternative is adding columns to L1 to retain
  expired payment links.
- Refunds: no refunds table on BWH or L1, no stock, no BWH
  precedent. Recommend refunds stay fail-closed in the first money
  switch; table creation and production semantics get a separate
  ruling and authorization. If Yi wants a refund acceptance case in
  the switch, that ruling must come first.
- Registration reopening: recommend keep registration closed during
  the money switch and reopen as a separate step after acceptance,
  so welcome-coin and referral-binding timing are not entangled
  with the money cutover.
- Acceptance execution: recommend Yi personally makes one real
  payment at the smallest catalog amount; Muse verifies counts and
  reconciliation only and does not log into a real account.

## Switch sequence (manual, Yi present, one go per step)

1. Preflight: blockers 1-7 cleared; backups/recovery points taken;
   freeze baseline counts recorded.
2. Freeze: stop BWH money writes and expiry scheduler; probe refusal
   and stopped state; drain in-flight orders/callbacks.
3. Load: unmoved rows plus wallets/lots refresh; row counts, wallet
   lot totals, ledger balance, order states, accrual states
   reconciled; differences zero or itemized.
4. Cut over: open Worker production gate, BFF write proxy, relay
   write/callback ingress, XSD callback; BWH money writes stay
   permanently closed. One write authority only; no dual write.
5. Acceptance: one real smallest-amount payment with true callback;
   idempotent replay credits once; referral accrual/settle checked;
   BWH write probe still refused; three-way amount reconciliation
   (provider, Worker/D1, wallet ledger) matches.
6. Rollback boundary: before step 4, unfreeze BWH. Once D1 has
   money writes, rollback is forward repair, not switchback.

## Out of scope for this batch

Admin money writes, subscription distribution/runtime, metering,
capture entitlement commands (stay pending to the subscription
batch), credential_versions content reconciliation (subscription
batch).
