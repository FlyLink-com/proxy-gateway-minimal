# G-1 formal diff — 30-table formal difference tool

`g1-formal-diff.mjs` (+ the generated column map
`g1-formal-diff-tables.mjs`) is the T07 (b) deliverable: a self-contained,
offline, read-only three-layer difference checker for the 30 business
tables that C1 step 7 ("execute the final incremental catch-up") needs.

It runs on master `ab309dd0` without any unmerged PR. It does **not**
depend on PR #961 (v03 reconciler v1.3.0, blocked on the NODE hard-code
fix), and it does **not** reuse
`server/services/platform/c1/c1-final-delta-local.mjs`, which is
synthetic-rehearsal-only and refuses the 30 business tables.

## The three layers

| Layer | What it checks | Verdicts |
|---|---|---|
| 1. Data reconciliation | Row-by-row comparison of two exports (BWH vs E4/D1) over the 30 tables, with the formal V-03 rules | `PASS` / `DIFFERENCES` / `FAIL` / `PARTIAL` |
| 2. Interface verification | Validates an interface-evidence file (one read receipt per table: read path, row count, content digest) against the layer-1 exports | `PASS` / `FAIL` / `MISSING` / `NOT_RUN` |
| 3. Agent closed loop | Validates an Agent-loop evidence file (fetch digest, applied ops, receipt count, unexpected writes) against the layer-1 diff | `PASS` / `FAIL` / `MISSING` / `NOT_RUN` |

Each layer reports its own verdict; the overall verdict synthesizes them.
Precedence: input/evidence error (exit 2/3) > layer `FAIL` > `PARTIAL`
(subset scope) > `DIFFERENCES` (data diffs) > `PASS`.

Layers 2 and 3 validate **evidence artifacts** produced by separate live
steps; this tool performs no live HTTP calls, opens no database, and reads
no credentials. The live interface probes and the live Agent loop belong
to their own workstreams (T06 owns the live loop); G-1 checks that the
evidence they produce is consistent with the diff it claims to support
(same cutoff, same digests, receipts == applied ops == expected ops,
zero unexpected writes).

## Usage

```sh
node tools/d1-stage2/g1-formal-diff.mjs --bwh <bwh.json> --e4 <e4.json>
  [--formal] [--tables <t1,t2>] [--out <report.json>]
  [--approved-deviations <manifest.json> --expected-manifest-sha <hex>]
  [--interface-evidence <file>] [--agent-evidence <file>] [--hwm <file>]
```

On exit 0/1, stdout is the JSON report and stderr carries a short human
summary. On exit 2/3, stdout is empty and stderr carries a JSON error
object (`{tool, version, mode, code, message, detail?}`).
`--out` additionally writes the JSON report to a file for evidence
archiving. The report contains only the tool name, version, mode, cutoff,
table names, column names, counts, and verdicts — never cell values,
primary-key values, digests, or identifiers.

## Inputs

### Exports (layer 1)

The V-03 reconciler export format:

```json
{
  "cutoff": "2026-11-26T02:00:00.000Z",
  "cutoff_evidence": {"kind": "snapshot", "snapshot_id": "s2s-d1-freeze-20261126-r5"},
  "tables": [
    {"table": "platform_accounts", "rows": [{"pk": {"id": "..."}, "fields": {"status": "..."}}]}
  ]
}
```

A single-table form `{"table": ..., "cutoff": ..., "rows": [...]}` is also
accepted. `pk` holds the primary-key columns (match key only, never
value-compared); `fields` holds compare columns (pk columns inside
`fields` are ignored). DEFER columns, `platform_accounts.metadata_json`,
and any other mapping-external column must not be exported; if present
they are ignored and named in `ignored_columns` (EXT columns abort the
run instead, exit 3).

`cutoff_evidence` is either
`{"kind": "snapshot", "snapshot_id": "s2s-d1-freeze-YYYYMMDD-rN"}` or
`{"kind": "hwm", "hwm": {table: rowCount}}` covering exactly the 30 tables.

### The 30 tables

`g1-formal-diff-tables.mjs` (generated, do not hand-edit) holds the
column map: 30 tables, 37 primary-key columns, 242 compare columns
(240 KEEP + 2 TRANSFORM). Sources, cross-checked against each other:

- `decisions/V03_FIELD_MAPPING_2026-11-27.md`, Appendix A (per-table
  pk / KEEP / TRANSFORM / DEFER / NO-COL; totals 30 / 37 / 240 / 2 /
  7 / 1 — the generated map reproduces them exactly);
- `ops/l1-source/v03-source-tables.json` in this repo (same 30 names;
  the test suite asserts the equality).

TRANSFORM columns (canonicalized JSON before comparison):
`platform_audit_events.metadata_json`,
`platform_edge_registered_nodes.metadata_json`. DEFER columns (never
compared): `platform_edge_apply_receipts` × 6 (`node_ref`, `generation`,
`receipt_digest`, `reason_code`, `listener_present`,
`credential_count`) + `platform_edge_agent_leases.released_at`. NO-COL:
`platform_accounts.metadata_json` (E4 has no such column). EXT columns
(abort, exit 3): `encrypted_totp_secret`, `subscription_url`,
`next_action_url`, `checkout_url`, `checkout_qr_code`, `email`, `message`.

### Approved-deviations manifest (formal mode)

Formal mode requires `--approved-deviations <file>` together with
`--expected-manifest-sha <hex>`. The tool hashes the raw manifest bytes
and refuses (exit 2) on any mismatch. The manifest is a **runtime
input**: it contains production identifiers and is never committed to
this repo, so its values live only in that file. Only the structural
rule is coded in the tool; the values come from the manifest.

Manifest shape (values illustrative, `SYNTH-` in tests):

```json
{
  "version": 1,
  "approved_deviation": {
    "kind": "approved_superseded_single_row",
    "status": "superseded",
    "switch_ref": "<approved order ref>",
    "table": "platform_scheduled_plan_switches"
  },
  "approved_quotes": {
    "kind": "approved_deferred_trigger_dangling_quotes",
    "max": 3,
    "parent_switch_ref": "<approved order ref>",
    "quote_refs": ["<quote_ref>", "<quote_ref>", "<quote_ref>"],
    "table": "platform_coin_commerce_plan_switch_quotes"
  }
}
```

Exemption conditions (v1.3.0 upgrade report §2; the seven quote
conditions and the v1.2.0 parent conditions):

- Parent row (max 1): BWH-only, `status == "superseded"`, and
  `superseded_by_order_ref` equals the manifest's approved order ref.
- Quote rows (max 3): the parent precheck passed (a BWH parent row with
  the approved order ref still has status `"superseded"`), the row is
  BWH-only, its `quote_ref` is one of the three approved refs, and its
  `cancels_switch_ref` still points at the approved parent ref.
- Anything else — a fourth quote, a changed ref/status, a parent row
  that is no longer superseded, a missing parent, or the same `quote_ref`
  in `platform_coin_commerce_quotes` — is **not** exempt: it counts as a
  normal BWH-only difference. Table gating, never a whole-class waiver.

### Interface evidence (layer 2)

```json
{
  "cutoff": "<same cutoff as the exports>",
  "cutoff_evidence": "<same evidence object as the exports>",
  "reads": [
    {"table": "platform_accounts", "path": "d1-api", "row_count": 77, "digest": "<sha256 hex>"},
    {"table": "platform_edge_apply_receipts", "path": "d1-api", "row_count": 1513, "digest": "<sha256 hex>"}
  ]
}
```

One read per compared table, no duplicates, no unknown tables.
`path` is `d1-api` or `worker-route` (a `worker-route` read must name
its `route`, starting with `/`). `platform_edge_apply_receipts` has no
GET route (POST-only), so its read must be `d1-api`. `row_count` must
equal the E4 export's total rows for the table. `digest` must equal the
tool's canonical digest of the E4 export rows for the table (see below).

### Agent evidence (layer 3)

```json
{
  "cutoff": "<same cutoff as the exports>",
  "cutoff_evidence": "<same evidence object as the exports>",
  "loop": {
    "fetch_digest": "<sha256 hex>",
    "apply_ops": 0,
    "receipt_count": 0,
    "receipt_digest": "<sha256 hex>",
    "unexpected_writes": 0
  },
  "steps": [{"kind": "fetch", "status": "ok"}]
}
```

`fetch_digest` must equal the canonical digest of the BWH export over
the compared tables. `apply_ops` must equal the expected ops derived
from layer 1: unapproved BWH-only inserts + unapproved E4-only deletes
+ matched rows with value differences. Approved rows are deferred, never
applied, so they add no ops. `receipt_count` must equal `apply_ops`;
`unexpected_writes` must be 0; `steps`, if present, must all be
`{kind: fetch|apply|receipt, status: "ok"}`.

### Digest algorithm (for evidence producers)

Canonical JSON: objects with recursively sorted keys, arrays in order,
no whitespace; `sha256` hex of the UTF-8 bytes. A table digest covers
the table's rows deduplicated by primary key (first row wins), sorted by
the primary-key key string (`JSON.stringify` of the pk values in DDL
order); each row is `{pk, fields}` with `fields` restricted to compare
columns actually present. The fetch digest covers the object
`{table: [canonical rows]}` over the compared tables (object key order
is irrelevant — canonicalization sorts it).

### HWM (`--hwm` or hwm-kind evidence)

When HWM counts are supplied (hwm-kind `cutoff_evidence`, or a separate
`--hwm` JSON file `{table: rowCount}` for exactly the 30 tables), the
tool checks the **BWH side only**: the BWH export's per-table row counts
must equal the HWM exactly, or the run is void (exit 2,
`hwm_export_count_mismatch`). The E4 side is deliberately not
HWM-checked: its gap to the HWM is the data diff itself (exit 1), not
void evidence. If both HWM sources are present they must agree.

## Formal mode — hard conditions

`--formal` is the only mode that can yield `acceptance_evidence: true`.
All of these must hold (C1 plan §7.2 as amended by the v1.3.0 upgrade
report):

- all 30 tables explicitly present on both sides; no `--tables` (formal
  + `--tables` always yields `PARTIAL`, never `PASS`);
- the same valid cutoff and the same valid `cutoff_evidence` on both sides;
- exactly two approved deviation classes, 4 rows total (parent 1 +
  quotes 3), each granted only when its conditions hold;
- `unapproved_bwh_only == 0` and `unapproved_e4_only == 0`;
- zero column mismatches, zero missing fields, zero duplicate PKs, zero
  malformed rows;
- layers 2 and 3 `PASS`; HWM (when supplied) matches the BWH export;
- exit 0, verdict `PASS`.

Without `--formal` the run is a spot check: its `PASS` is never
acceptance evidence (`acceptance_evidence: false`), the manifest is
optional (no manifest = no exemptions), and layers 2/3 may be absent
(reported `NOT_RUN`).

## Fail-closed list (formal mode refuses, never exit 0 `PASS`)

- Two empty exports (0 tables) → exit 2 `missing_tables_formal`.
- `--tables` with an unknown name → exit 2 `unknown_table_in_tables_arg`.
- `--tables` subset in formal mode → exit 1 `PARTIAL`, never `PASS`.
- A required compare column missing on either side → exit 2
  `missing_required_column`. A missing field is never treated as null;
  missing-field and null counts are kept separate per column and side.
- The same invalid cutoff on both sides → exit 2 `cutoff_invalid`
  (the cutoff is format-validated unconditionally, not just compared
  as a string; date-only and impossible dates are rejected).
- Missing / invalid / mismatched `cutoff_evidence` → exit 2
  `cutoff_evidence_missing` / `cutoff_evidence_invalid` /
  `cutoff_evidence_mismatch`.
- HWM counts vs BWH export row counts differ → exit 2
  `hwm_export_count_mismatch`.
- Any export row carrying an EXT column → exit 3 `ext_column_detected`,
  run aborted, stdout empty.
- Missing manifest / manifest SHA mismatch / malformed manifest in
  formal mode → exit 2. Missing interface or agent evidence in formal
  mode → exit 2 (`interface_evidence_missing` / `agent_evidence_missing`).

## Exit codes

| Code | Meaning |
|---|---|
| 0 | `PASS` (formal: acceptance evidence; spot-check: not acceptance) |
| 1 | `DIFFERENCES` (data diffs) / `FAIL` (a layer failed) / `PARTIAL` (subset scope) |
| 2 | Usage / input / cutoff / evidence / manifest / HWM error |
| 3 | EXT column detected, run aborted |

## Tests

`server/tests/g1-formal-diff.test.mjs` — 31 tests, all synthetic
(`SYNTH-` values only):

- map integrity (30 tables == `ops/l1-source/v03-source-tables.json`,
  37 PK / 242 compare / 2 transform, no pk/column overlap);
- formal pass (approved 4 rows, all three layers `PASS`, HWM pass) and
  formal pass without HWM (snapshot evidence);
- spot-check semantics (never acceptance evidence);
- data diffs (BWH-only, E4-only, value mismatch, no-CAST type check,
  TRANSFORM key-order equality, duplicate PK, malformed rows, DEFER
  columns ignored-and-named, unknown table refused);
- the five Yi false positives (f1 empty exports, f2 `--tables` typo,
  f3 both sides missing a column, f4 missing-vs-null, f5 same invalid
  cutoff) plus the HWM-mismatch refusal;
- the approved-deviation cases (fourth quote, parent status changed,
  quote parent-ref changed, commerce_quotes table gating, parent absent);
- interface layer (digest / row-count / receipts-path / missing-read
  failures) and agent layer (unexpected writes, ops mismatch, fetch
  digest, receipt count, ops == diffs agreement);
- CLI smoke test (formal pass on temp files, desensitized stdout —
  no `SYNTH` in output — empty stdout on error).

Run: `node --test server/tests/g1-formal-diff.test.mjs`.
The file is picked up by `npm test` (the source-validation runner runs
every `server/tests/*.test.mjs`).

## Limitations (honest)

- Layers 2 and 3 check evidence artifacts; they do not perform live
  probes or run the Agent loop. A layer `PASS` means "the supplied
  evidence is consistent with this diff", not "the live system was
  observed". Live execution belongs to its own workstream (T06).
- A BWH-only quote row's other compare columns have no E4 counterpart
  to compare against, so the tool cannot detect changes in them from the
  exports alone. Before a formal run, the three deferred quotes must get
  a BWH live read-only recheck per the disposition attachment (§5
  predicates); if any predicate fails, stop and re-rule — do not rerun
  to force a pass. (Same residual limitation as the v1.3.0 reconciler,
  upgrade report §6.)
- The tool compares exports. It cannot prove the exports themselves were
  taken at the same cutoff from live systems — that is the exporter's
  job (same-cutoff taking + `cutoff_evidence` binding), which the tool
  verifies only as far as the evidence reaches.
- `platform_credential_versions` (714 trigger-derived rows) is not one
  of the 30 tables and is not compared here, by design (field mapping
  §4.3).
- This tool does not write any database, does not freeze or drain, does
  not change T1/T2/T3/T5/R1 semantics, and is not a formal V-03 run
  by itself: a formal V-03 still needs a fresh same-cutoff export pair
  and its own authorization (step 7 of the C1 plan).
