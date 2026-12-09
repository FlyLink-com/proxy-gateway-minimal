# C1 one-shot cutover runner (ops)

```yaml
document_metadata:
  doc_type: operational
  lifecycle: active
  authority_scope: c1_cutover_runner
  superseded_by: null
  last_verified_at: 2026-12-06
  production_authority: false
```

Production entry for the C1 cutover: a BWH one-shot runner that assembles
the host lock + the operator + the final-delta factory from one handover
file and calls `operator.commit` exactly once. Design (workspace):
`pgm-lanes/e9-impl/g1-cutover-runner-design-2026-12-06.md`.

## Files

- `flylink-c1-cutover@.service` — systemd one-shot template unit. `%i` is
  the run-id; it names the handoff and record files. Not installed by the
  PR that adds it.
- Runner library: `server/services/platform/c1/c1-cutover-runner.mjs`.
- CLI: `tools/c1-cutover-runner.mjs`.
- Tests: `server/tests/c1-cutover-runner.test.mjs`.

## Start (manual only)

```sh
# 1. Place the handover file (0600) and confirm its SHA-256 with the
#    handover channel. Archive any previous record of the same run-id:
#    the CLI never overwrites a record file.
# 2. Dry run first (no --yes): evaluates the read-side gates and prints
#    the plan. Nothing is locked or committed. The write transport is
#    constructed (no I/O) and reported as bound in the plan.
node tools/c1-cutover-runner.mjs run --handoff /opt/proxy-gateway-minimal-candidate/protected/c1-cutover-handoff-<run-id>.json \
  --out /opt/proxy-gateway-minimal-candidate/protected/c1-cutover-run-<run-id>.json \
  --source-db <BWH-SOURCE-DB> --d1-account <D1-ACCOUNT> --d1-database <D1-DATABASE> \
  --signer-public-key-file <SIGNER-PUBKEY-FILE>

# 3. Real run, via the unit (or the same CLI with --yes):
systemctl start flylink-c1-cutover@<run-id>
```

## Exit codes

- `0` — `activated`, or the dry-run plan printed.
- `1` — usage error.
- `2` — refused by a gate (bad handoff, transport unbound, lock held,
  source/target read gate failed, record already exists).
- `3` — `commit` ran but the report is not `activated` (record written).
- `4` — the run record could not be written.

## After a run

- Read the run record (`--out`): `status`, `report`, `gates`, `outcome`.
- `stop_unknown` retains the host lock. Release it only with
  `tools/c1-operator-release-lock.mjs` (its five preconditions, Yi's
  approval record id, executor, reviewer). Never delete the lock by hand.
- The runner never retries and never resumes. A non-`activated` report
  means: investigate, then start over with a new handover file and a new
  run-id.

## What this runner does not do

No `prepare` / `activate` / `abort` / `resume` verb, no timer, no Worker
route, no server endpoint, no DDL, no checkpoint rebuild, no automatic
retry. The D1 write transport is bound by route A (implementation
2026-12-06): the CLI builds the REST write transport
(`server/services/platform/c1/c1-d1-rest-write-transport.mjs`) and the
signed-receipt adapter on top of it, and passes both to the runner. The
transport gate still exists: an unbound call stops there, exit 2.
