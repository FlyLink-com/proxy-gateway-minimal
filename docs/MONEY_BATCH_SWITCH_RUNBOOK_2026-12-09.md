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

Baseline: master `1e31c808` (#1018 production recharge order creation port)
deployed 2026-12-09 (Worker version 17;
BWH/frontends/relay had no runtime diff). Business writes remain
closed at every layer (Worker production gate, BFF write proxy,
relay write whitelist, XSD callback ingress).

## Already prepared (merged, default-off)

- Production gate: explicit enable + provider pinned `xsd` + D1
  authority `D1/D1_ACTIVE` + no synthetic marker + optional epoch pin;
  half-open or mismatched configuration fails closed with zero writes.
- XSD callback route with MD5 form-signature verification (protocol
  mandated), CNY only, replay idempotent, bad signature / wrong
  merchant / amount mismatch credit nothing.
- Frontend BFF write proxy: four-route whitelist, default off,
  upstream failure 502, no BWH fallback.
- Relay money-entry contract (`relay-money-entry.mjs`) plus handler
  (`relay-money-handler.mjs`, #1015 merged): exact whitelist of
  four user writes plus XSD callback, POST only, no query string,
  header forwarding rules. Handler is merged code only; the relay
  deployment itself does not implement it yet (write path 404).
- Recharge offer projection from injected
  `RECHARGE_OFFER_CATALOG_JSON`; absent or malformed catalog fails
  closed 503. No catalog is configured in production yet.
- Write-response projections aligned to frontend exact fields
  (`quoteRef`/`orderRef`); discount boundary is original price,
  `appliedDiscountBasisPoints=0`.
- Key custody rules in `docs/MONEY_BATCH_KEY_CUSTODY_2026-12-08.md`.
  Document only; production keys are not placed by it.
- Recharge digest-column switch (#1016 merged, deployed closed):
  payment order and receipt runtime queries/inserts use
  `create_idempotency_key_digest` / `event_dedupe_key_digest`
  with codec dual-read [runtime, legacy]; synthetic fallback
  writes the fixture digest. Plaintext keys no longer enter D1
  payment tables from this code path.
- Recharge insert-column completion (#1017 merged, deployed closed): order/receipt
  inserts fill the full real D1 column set (blocker 6 values from
  the BWH payment-store contract; synthetic rehearsal labelled
  `synthetic_fixture`). XSD verified fact carries provider
  order/capture refs, merchant-scope + payload digests and the
  BWH event dedupe key; missing scope digest fails closed.
  Synthetic tests run against the real column set with the
  credited/verified CHECK constraints.
- Production recharge order creation port (#1018 merged, deployed
  closed): create route reads the injected catalog (not the
  synthetic fixture table), XSD create-entry client, production
  gate for the create route, Portal 17-field order projection;
  entry URL returned transiently only, D1 stores only
  next_action_type/expires, replay does not re-call the provider,
  missing catalog/config fails closed 503 with zero order rows.

## Blockers before switch

1. Deploy latest master with writes still closed: DONE
   2026-12-09 (`56e7592e`, Worker version 15, bindings preserved,
   probes closed). No longer a blocker. Each later prep merge
   repeats this step with writes still closed.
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
6. Load mapping: five plaintext-key to digest column mappings
   (Appendix A). Production digest construction ruled by Yi
   2026-12-09 (Appendix E dual-read), wired in #1015 (merged and
   deployed closed): load transform module plus Worker receipt
   codec factory injected into quote/confirm/cancel/scheduler
   routes when `MONEY_DIGEST_HMAC_KEY` is present (absent keeps
   synthetic fallback, invalid fails closed; no key placed yet).
   Recharge order/receipt digest-column queries are prepared in
   the prep6 Draft (dual-read, legacy replay tested synthetic).
   Preserve NULL payment-receipt keys (118/133 NULL); lease
   columns are all NULL and load directly; D1 coin-receipt 2 rows
   stay isolated, BWH rows are source of truth, key overlap is 0.
   Insert-column completion is prepared in the prep9 Draft:
   order inserts fill `quote_version` 1, `currency_exponent` 2,
   canonical `quote_digest`, `adapter_key` `xsd_v1`,
   `merchant_binding_ref` `xsd_production_primary` and a
   configured `payment_method` (BWH
   `PLATFORM_XSD_PAYMENT_METHOD`, alipay or wechat_pay; never
   guessed, synthetic rehearsal labelled `synthetic_fixture`);
   receipt inserts fill `attempt_ref`, `provider_request_ref`
   (`xsd_callback_` + payload digest), `charge_certainty`
   `confirmed_charged`, `verification_result` `verified`,
   `currency_exponent`, `expected_paid_coin_units` and the
   verified fields `provider_order_ref` / `provider_capture_ref`
   / `merchant_scope_digest` / `payload_digest`; credited orders
   set `provider_order_ref`. Production order creation port is
   done in #1018 (merged, deployed closed, see above); the
   create route stays closed until catalog/config injection and
   the switch step itself.
7. Decisions: all four plus the digest construction decided by Yi
   2026-12-09 (next section); no decision blocker remains.

## Decisions (Yi, 2026-12-09, all as recommended)

- `legacy_archive` `checkout_url`/`checkout_qr_code`: load the 33
  rows without those columns; register the discarded columns
  (28/33 rows had `checkout_url`) in reconciliation. No L1 DDL
  change to retain expired payment links.
- Refunds: stay fail-closed in the first money switch. No refunds
  table is created and no refund semantics are authorized by this
  switch; table creation and production semantics need a separate
  ruling and authorization. Acceptance contains no refund case.
- Registration: stays closed during the money switch; reopening is
  a separate step after acceptance, so welcome-coin and
  referral-binding timing are not entangled with the cutover.
- Digest construction: Appendix E dual-read scheme ruled
  2026-12-09. One HMAC key, versioned domain separation, runtime
  reads [runtime, legacy], NULL stays NULL; load transform and
  runtime codec wired in #1015 (merged, deployed closed, no key
  placed).
- Acceptance: Yi personally makes one real payment at the smallest
  catalog amount, with true provider callback crediting once,
  idempotent replay crediting no second time, referral
  accrual/settle checked, BWH write probe still refused, and
  three-way amount reconciliation (provider, Worker/D1, wallet
  ledger). Muse verifies counts/reconciliation only and does not
  log into a real account.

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

## Appendix A: key-digest mappings and synthetic vectors

Five mappings (`RAW_TO_DIGEST_COLUMN` in
`server/services/platform/d1-card7-70-table-importer.mjs`):

| Table | Source column | Target column |
|---|---|---|
| `platform_coin_commerce_operation_receipts` | `idempotency_key` | `idempotency_key_digest` |
| `platform_coin_operation_receipts` | `idempotency_key` | `idempotency_key_digest` |
| `platform_payment_orders` | `create_idempotency_key` | `create_idempotency_key_digest` |
| `platform_payment_receipts` | `event_dedupe_key` | `event_dedupe_key_digest` |
| `platform_portal_registration_welcome_coin_grants` | `idempotency_key` | `idempotency_key_digest` |

Synthetic vector run 2026-12-09, raw value `synthetic-key-0001`
(synthetic only, no production key read):

- Importer construction `SHA-256("d1-card7-synthetic-digest:" +
  table + ":" + column + ":" + raw)`, lowercase hex: commerce
  receipts `cff6e67a...d276`, coin receipts `40229adb...2cb6`,
  payment orders `bf027809...a3`, payment receipts
  `99e82a93...0fd5`, welcome grants `9f790763...79d7`.
  Deterministic, 64 lowercase hex, table/column-labelled so the
  same raw key differs per table. NULL raw stays NULL (importer
  skips null/undefined and leaves the digest column null).
- Worker runtime construction today is HMAC-SHA-256 with the
  fixture key `isolated fixtures only: not a migration key` over
  `kind + "\0" + key` unless a `receiptCodec` is injected; no
  production receipt codec/key is wired. Its vectors differ from
  the importer vectors for every mapping.
- The importer code states its construction is a synthetic
  stand-in and the production digest algorithm/input are fixed by
  DDL finalisation, not by that card. Conclusion: synthetic
  validation proves determinism, labelling, hex shape and NULL
  preservation, and proves load/runtime mismatch. Before load,
  fix one production construction (algorithm, preimage labelling,
  key custody, dual-read list for rotation) and use it in both
  the load transform and Worker runtime; never load plaintext
  into a digest column and never load with the synthetic stand-in
  expecting runtime replay to hit.

## Appendix B: recharge offer catalog template

Inject as Worker env `RECHARGE_OFFER_CATALOG_JSON` (non-secret
price book) only at switch preparation with separate go; absent
or malformed catalog fails closed 503
(`workers/control-plane/src/recharge-offer-projection.mjs`).
Shape: JSON array, 1-50 items, each item exactly projected to
`offerRef` (unique, `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`),
`coinUnits` (positive safe integer), `currency` (`"CNY"` only),
`amountMinor` (positive safe integer), `provider` (`"xsd"`
only). Extra fields are dropped by projection; do not put
provider credentials or checkout URLs in the catalog.

```json
[
  {"offerRef":"coins_10","coinUnits":10,"currency":"CNY","amountMinor":1000,"provider":"xsd"},
  {"offerRef":"coins_30","coinUnits":30,"currency":"CNY","amountMinor":3000,"provider":"xsd"},
  {"offerRef":"coins_50","coinUnits":50,"currency":"CNY","amountMinor":5000,"provider":"xsd"},
  {"offerRef":"coins_100","coinUnits":100,"currency":"CNY","amountMinor":10000,"provider":"xsd"},
  {"offerRef":"coins_200","coinUnits":200,"currency":"CNY","amountMinor":20000,"provider":"xsd"},
  {"offerRef":"coins_300","coinUnits":300,"currency":"CNY","amountMinor":30000,"provider":"xsd"}
]
```

Filled 2026-12-09 from the in-repo production price book
(`server/services/platform/production-cny-payment-recharge-price-book.mjs`,
`paidCoinUnits` mapped to `coinUnits`) and validated against
`projectRechargeOffers`: 6 offers pass, smallest `amountMinor`
1000 (CNY 10) is the acceptance payment amount. This catalog is
prepared, not injected; injection is a separate go, and at
injection re-verify each item against the live BWH price book
read-only in case tiers changed after this preparation.

## Appendix C: key placement checklist (names/presence only)

No key is created, rotated, read or placed by this preparation.
At switch, with separate go per step, verify presence and length
only; values never enter chat, files, logs or receipts.

- [ ] Relay ingress key: Vercel relay env + BWH server env file
      (mode 600) agree; rotation updates both sides together.
- [ ] Cloudflare Access service token: Vercel relay env only.
- [ ] Worker read/write token: Worker secret, connector-token
      reuse per Yi ruling (known tradeoff: read leak = write
      leak).
- [ ] `XSD_MERCHANT_ID` / `XSD_CALLBACK_SECRET`: Worker secrets,
      sourced from 1Password `gccltd.co` by pipe only; 1Password
      service account is read-only, new entries are created by Yi
      interactively.
- [ ] `XSD_MERCHANT_SCOPE_DIGEST`: Worker env, 64 lowercase hex,
      same value as BWH `PLATFORM_XSD_MERCHANT_SCOPE_DIGEST`
      (pipe only, presence/length in reports). Absent/invalid
      XSD callback fails closed with zero credit (prep9).
- [ ] `XSD_PAYMENT_METHOD`: Worker env, `alipay` or
      `wechat_pay`, same value as BWH
      `PLATFORM_XSD_PAYMENT_METHOD`; non-secret config, read
      from BWH config at landing, never guessed.
- [ ] Receipt HMAC key: production key generated and custodied
      per `docs/MONEY_BATCH_KEY_CUSTODY_2026-12-08.md`, wired as
      the Worker receipt codec with dual-read list (write new,
      read old+new); aligned with Appendix A production digest
      construction before load.
- [ ] `RECHARGE_OFFER_CATALOG_JSON`: Worker env per Appendix B;
      absent catalog must keep failing closed 503.
- [ ] `XSD_NOTIFY_URL` / `XSD_RETURN_URL`: Worker env, https URLs
      (notify = public relay callback
      `/api/callback/v1/recharge/xsd`, return = Portal wallet);
      absent/malformed production create fails closed 503 with
      zero order rows (prep10).
- [ ] Freeze key: intentionally not created (Yi ruling); freeze
      stays manual.
- [ ] Suspected leak: rotate first, then reconcile money writes
      in the exposure window; do not switch on a leaked key.

## Appendix D: relay deployment package (prepared, not deployed)

#1015 (merged) adds `workers/control-plane/src/relay-money-handler.mjs`
(framework-agnostic fetch handler, tests 5/5 local synthetic) implementing
the merged contract verbatim. Relay deployment step, separate Yi go:
adopt the handler in the Vercel relay project, set env names
`AGENT_FRONT_SECRET` / `CF_ACCESS_CLIENT_ID` /
`CF_ACCESS_CLIENT_SECRET` / `WORKER_ORIGIN` (https Worker origin),
deploy, then probe closed state before any switch: non-whitelist
404, query string 404, GET 404, bad ingress key 401, whitelisted
POST reaches Worker and is refused by the still-closed production
gate, callback path reaches Worker and credits nothing without a
valid provider signature. Deploying the relay opens no write while
the Worker gate and BFF proxy stay off. Rollback is the previous
relay deployment; write path returns to 404.

## Appendix E: production digest construction (ruled 2026-12-09)

Yi ruled the dual-read scheme as recommended on 2026-12-09.
#1015 (merged, deployed closed) wires it: `workers/control-plane/src/money-digest-construction.mjs`
(codec factory `createMoneyReceiptCodec` / `moneyReceiptCodecFromEnv`,
injected into quote/confirm/cancel/scheduler routes in
`business-write-routes.mjs` when `MONEY_DIGEST_HMAC_KEY` is present)
and `server/services/platform/money-digest-load-transform.mjs`
(synchronous load transform mirroring the legacy digest exactly;
synthetic importer untouched). Tests cover dual-read shape, env
absent/invalid behaviour, load/runtime vector equality for all five
mappings, NULL preservation and raw-column dropping. Merged and
deployed closed; no key placed. Ruled single construction: legacy
load digest =
HMAC-SHA-256(key, `flylink-money-digest-v1\0legacy\0` + table +
`\0` + column + `\0` + raw), NULL raw stays NULL; runtime digest =
HMAC-SHA-256(key, `flylink-money-digest-v1\0runtime\0` + kind +
`\0` + scope + `\0` + raw); receipt read list [runtime, legacy] so
replay of a pre-switch idempotency key hits the loaded historical
row once. Key at least 32 characters, generated and custodied per
Appendix C, same key feeds load transform (by pipe, never in files
or logs) and Worker receipt codec. Rotation: write new key, read
old+new; historical digest columns are never rewritten. Never
load plaintext into a digest column, never load the synthetic
stand-in expecting runtime replay to hit. Recharge query switch
merged in #1016 and deployed closed: order create/replay and
callback prior/guard/replay all read the digest columns via the
codec read list, inserts write the runtime digest, routes inject
`moneyReceiptCodecFromEnv(env)`; legacy loaded order/receipt
replay-hit is covered by a synthetic test. The NOT NULL
insert-column gap is prepared in the prep9 Draft (blocker 6);
the XSD event dedupe raw key there is the BWH
`xsd_sha256(scope + NUL + capture)` value, so loaded receipts
replay-hit under the legacy digest.

## Appendix F: freeze and load rehearsal checklist (not executed)

Separate Yi go per step, manual, Yi present. Counts only; no cell
contents read or copied.

- [ ] Preflight recount (read-only): unmoved money rows by table,
      wallets/lots totals, ledger balance, order/accrual states;
      record freeze baseline. Last count 708 unmoved; recount
      governs.
- [ ] Backup/recovery points: D1 Time Travel point recorded, BWH
      snapshot taken, relay/Worker previous versions identified.
- [ ] Freeze: stop BWH money writes and coin-wallet expiry
      scheduler; probe write refusal and scheduler stopped; drain
      in-flight orders/callbacks to terminal or itemized pending.
- [ ] Load: unmoved rows with Appendix E digests (NULL keys stay
      NULL, `legacy_archive` two columns discarded per decision,
      D1 coin-receipt 2 rows isolated, BWH source of truth),
      wallets/lots alignment refreshed after expiry drift.
- [ ] Reconcile: row counts, wallet lot totals, ledger balance,
      order states, accrual states; differences zero or itemized
      with the discarded-column register.
- [ ] Abort boundary: any mismatch before cut-over unfreezes BWH
      and discards the load; after D1 money writes, forward repair
      only.

## Appendix G: remaining go checklist (prep12, 2026-12-09)

No item below is executed by preparation. Each needs Yi's
separate explicit go for that step; business writes stay closed
until the switch step itself.

- [x] Merge + deploy prep6 recharge digest-column switch (#1016,
      Worker version 15, writes still closed, probes closed).
- [x] Merge + deploy prep9 insert-column completion (#1017,
      Worker version 16, writes still closed, probes closed).
- [x] Merge + deploy prep10 production recharge order creation
      port (writes still closed): injected catalog (not fixture
      table), XSD create-entry client
      (`xsd-create-client.mjs`), production gate for the create
      route, Portal 17-field order projection; entry URL returned
      transiently, D1 stores only next_action_type/expires, replay
      does not re-call the provider. Synthetic production-gate
      test against the real column set. Done: #1018 merged
      `1e31c808`, Worker version 17, writes still closed.
- [ ] Relay本体部署: adopt `relay-money-handler.mjs` in the
      Vercel relay project per Appendix D; probe matrix closed
      (non-whitelist/query/GET 404, bad ingress 401, whitelisted
      POST refused by closed Worker gate, callback credits
      nothing without valid signature). Rollback: previous relay
      deployment, write path back to 404.
- [ ] Catalog注入: inject Appendix B catalog as
      `RECHARGE_OFFER_CATALOG_JSON` after read-only re-verify
      against the live BWH price book; absent/malformed must
      keep failing closed 503. Non-secret; no checkout URLs.
- [ ] 密钥落地: Appendix C names/presence/length only.
      `MONEY_DIGEST_HMAC_KEY` (>=32 chars, custodied, same key
      to load transform by pipe and Worker codec),
      `XSD_MERCHANT_ID` / `XSD_CALLBACK_SECRET` from 1Password
      `gccltd.co` by pipe, `XSD_MERCHANT_SCOPE_DIGEST` +
      `XSD_PAYMENT_METHOD` matching BWH config by pipe; relay
      ingress + Access token in Vercel
      env. 1Password service account is read-only; new entries
      are Yi interactive. Values never in chat/files/logs.
- [x] Recharge insert-column completion (blocker 6): #1017
      merged and deployed closed.
- [ ] 冻结装载: Appendix F verbatim. Freeze BWH money writes
      AND expiry scheduler, probe both, drain, recount (708
      last count; recount governs), load with Appendix E
      digests, refresh wallets/lots, reconcile zero or itemized.
- [ ] Switch + acceptance: only after all above; Yi smallest
      real payment (CNY 10 catalog minimum), true callback,
      idempotent replay, referral check, BWH refusal probe,
      three-way reconciliation. After D1 money writes, forward
      repair only.

Decision needed from Yi: none new in prep12. Insert-column values
are an engineering contract read from BWH code; the payment
method and merchant scope digest are config values copied from
BWH at landing, not product decisions and never guessed.
