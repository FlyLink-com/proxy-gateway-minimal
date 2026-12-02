#!/usr/bin/env node
// G-1 formal diff: 30-table formal difference tool for the C1 switchover
// (T07 (b); Yi 2026-12-01 06:22 unified ruling, P0 T07 takeover chain).
//
// What it is
// -----------
// A self-contained, offline, read-only three-layer difference checker for
// the 30 business tables that C1 step 7 ("execute the final incremental
// catch-up") needs. It runs on master without any unmerged PR: it does NOT
// depend on PR #961 (v03 reconciler v1.3.0, blocked) and it does NOT reuse
// `server/services/platform/c1/c1-final-delta-local.mjs`, which is
// synthetic-rehearsal-only and refuses the 30 business tables.
//
//   Layer 1 — data reconciliation: row-by-row comparison of two exports
//     (BWH side vs E4/D1 side) over the 30 tables in
//     `g1-formal-diff-tables.mjs`, with the formal V-03 rules.
//   Layer 2 — interface verification: validates an interface-evidence file
//     (one read receipt per table: read path, row count, content digest)
//     against the layer-1 exports. The tool performs NO live HTTP calls;
//     the evidence is produced by a separate live probe step and checked
//     here for cutoff binding, coverage, and digest agreement.
//   Layer 3 — Agent closed loop: validates an Agent-loop evidence file
//     (fetch digest, applied ops, receipt count, unexpected writes)
//     against the layer-1 diff. The live Agent loop itself belongs to T06;
//     this layer checks that the loop's receipts are consistent with the
//     diff it claims to have applied (same cutoff, same digests, zero
//     unexpected writes, receipts == applied ops == expected ops).
//
// Each layer reports its own verdict; the overall verdict synthesizes
// them. Precedence: input/evidence error (exit 2/3) > layer FAIL >
// PARTIAL (subset scope) > DIFFERENCES (data diffs) > PASS.
//
// Formal mode (`--formal`) is the only mode that can yield
// `acceptance_evidence: true`. Its hard conditions (C1 plan §7.2 as
// amended by the v1.3.0 upgrade report):
//   - all 30 tables explicitly present on both sides, no `--tables`;
//   - the same valid cutoff and the same valid `cutoff_evidence`;
//   - exactly two approved deviation classes, 4 rows total (1 superseded
//     parent row + 3 deferred switch quotes), each granted only when its
//     conditions hold (see `applyApprovedDeviations`);
//   - `unapproved_bwh_only` == 0 and `unapproved_e4_only` == 0;
//   - layers 2 and 3 PASS; HWM (when supplied) matches the BWH export;
//   - exit 0, verdict PASS.
// Without `--formal` the run is a spot check: its PASS is never acceptance
// evidence (`acceptance_evidence: false`), and layers 2/3 may be absent
// (reported NOT_RUN).
//
// Fail-closed (formal mode refuses, never exit 0 PASS):
//   - two empty exports (0 tables) ................. exit 2, missing_tables_formal
//   - `--tables` with an unknown name .............. exit 2, unknown_table_in_tables_arg
//   - `--tables` subset in formal mode ............. exit 1, PARTIAL, never PASS
//   - a required compare column missing on either side (missing field is
//     never treated as null; missing vs null are counted separately)
//     ................................................ exit 2, missing_required_column
//   - the same invalid cutoff on both sides ........ exit 2, cutoff_invalid
//   - missing / invalid / mismatched cutoff_evidence  exit 2, cutoff_evidence_*
//   - HWM counts vs BWH export row counts differ ... exit 2, hwm_export_count_mismatch
//   - any export row carrying an EXT column ........ exit 3, ext_column_detected
//
// Inputs are local JSON files only. The tool opens no database, no network
// connection, reads no credentials and no `.env`. The approved-deviation
// manifest is a RUNTIME input (`--approved-deviations` + its expected
// SHA-256): the real manifest contains production identifiers and is never
// committed, so its VALUES live only in that file, never in this tool.
// Only the structural rule (which tables/columns/conditions, max counts)
// is coded here; the values come from the manifest.
//
// Desensitization: the report (stdout / `--out`) contains only the tool
// name, version, mode, cutoff, table names, column names, counts, and
// verdicts. It never contains cell values, primary-key values, digests,
// or identifiers of any kind. Differences are summarized per column as
// "N rows differ in column X", never with example values.
//
// Exit codes: 0 = PASS; 1 = DIFFERENCES / FAIL / PARTIAL;
// 2 = usage / input / cutoff / evidence / manifest / HWM error;
// 3 = EXT column detected, run aborted. On exit 2/3 stdout is empty and
// the error object goes to stderr.
//
// Export format (same as the V-03 reconciler export format):
//   {"cutoff": "<ISO-8601 with time>", "cutoff_evidence": {...},
//    "tables": [{"table": "<name>", "rows": [{"pk": {...}, "fields": {...}}]}]}
// A single-table form {"table": ..., "cutoff": ..., "rows": [...]} is also
// accepted. `pk` holds the primary-key columns (match key only);
// `fields` holds compare columns (pk columns inside `fields` are ignored).
// DEFER columns, `platform_accounts.metadata_json`, and any other
// mapping-external column must not be exported; if present they are
// ignored and named in `ignored_columns` (EXT columns abort instead).
//
// Usage:
//   node tools/d1-stage2/g1-formal-diff.mjs --bwh <bwh.json> --e4 <e4.json>
//     [--formal] [--tables <t1,t2>] [--out <report.json>]
//     [--approved-deviations <manifest.json> --expected-manifest-sha <hex>]
//     [--interface-evidence <file>] [--agent-evidence <file>] [--hwm <file>]
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { G1_TABLES, G1_TABLE_NAMES } from "./g1-formal-diff-tables.mjs";

export const G1_TOOL = "g1-formal-diff";
export const G1_VERSION = "1.0.0";

// EXT columns: never enter D1, never enter comparison (field mapping §3.4).
export const G1_EXT_COLUMNS = Object.freeze([
  "encrypted_totp_secret",
  "subscription_url",
  "next_action_url",
  "checkout_url",
  "checkout_qr_code",
  "email",
  "message",
]);

// Approved-deviation structure (values come from the runtime manifest).
export const G1_DEVIATION_PARENT_TABLE = "platform_scheduled_plan_switches";
export const G1_DEVIATION_PARENT_KIND = "approved_superseded_single_row";
export const G1_DEVIATION_PARENT_MAX = 1;
export const G1_DEVIATION_QUOTES_TABLE = "platform_coin_commerce_plan_switch_quotes";
export const G1_DEVIATION_QUOTES_KIND = "approved_deferred_trigger_dangling_quotes";
export const G1_DEVIATION_QUOTES_MAX = 3;
// Parent-row columns used by the exemption conditions (field mapping App. A).
export const G1_PARENT_STATUS_COLUMN = "status";
export const G1_PARENT_STATUS_SUPERSEDED = "superseded";
export const G1_PARENT_ORDER_REF_COLUMN = "superseded_by_order_ref";
export const G1_QUOTES_PARENT_REF_COLUMN = "cancels_switch_ref";
// platform_edge_apply_receipts has no GET route (POST-only); its interface
// read must come from the D1 API, never from a Worker GET route.
export const G1_RECEIPTS_TABLE = "platform_edge_apply_receipts";

const EXT_SET = new Set(G1_EXT_COLUMNS);
const TABLE_SET = new Set(G1_TABLE_NAMES);
const SNAPSHOT_ID_RE = /^s2s-d1-freeze-\d{8}-r\d+(-drill)?$/;
const CUTOFF_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const HEX64_RE = /^[a-f0-9]{64}$/;

export class G1FormalDiffError extends Error {
  constructor(code, message, detail) {
    super(message ?? code);
    this.name = "G1FormalDiffError";
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

const fail = (code, message, detail) => {
  throw new G1FormalDiffError(code, message, detail);
};

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Canonical JSON: recursive key sort, no whitespace. Used for digests and
// for deep equality (so key order never matters, values always do).
function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.keys(value).sort()
    .map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
}
const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const digestOf = (value) => sha256Hex(canonical(value));
const deepEqual = (a, b) => canonical(a) === canonical(b);

// Strict ISO-8601 with a time part. Date-only, impossible month/day/hour,
// and non-UTC offsets are rejected. Round-trip through Date catches
// 2026-02-30-style values that merely match the shape.
function isValidCutoff(value) {
  if (typeof value !== "string" || !CUTOFF_RE.test(value)) return false;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return false;
  const roundTripped = date.toISOString().replace(".000Z", "Z");
  return roundTripped === value.replace(/\.000Z$/, "Z");
}

// cutoff_evidence: {"kind":"snapshot","snapshot_id":"s2s-d1-freeze-YYYYMMDD-rN"}
// or {"kind":"hwm","hwm":{table: rowCount}} covering exactly the 30 tables.
function validateCutoffEvidence(evidence) {
  if (!isPlainObject(evidence)) return false;
  if (evidence.kind === "snapshot") {
    return typeof evidence.snapshot_id === "string" && SNAPSHOT_ID_RE.test(evidence.snapshot_id);
  }
  if (evidence.kind === "hwm") {
    if (!isPlainObject(evidence.hwm)) return false;
    const names = Object.keys(evidence.hwm);
    if (names.length !== G1_TABLE_NAMES.length) return false;
    return names.every((t) => TABLE_SET.has(t)
      && Number.isSafeInteger(evidence.hwm[t]) && evidence.hwm[t] >= 0);
  }
  return false;
}

function hwmFromEvidence(evidence) {
  return evidence && evidence.kind === "hwm" ? evidence.hwm : null;
}

function normalizeExport(raw, side) {
  if (!isPlainObject(raw)) fail("export_invalid", `${side} export is not a JSON object`);
  if (typeof raw.cutoff !== "string") {
    fail("cutoff_mismatch_or_missing", `${side} export has no cutoff`);
  }
  let entries = raw.tables;
  if (entries === undefined && Array.isArray(raw.rows) && typeof raw.table === "string") {
    entries = [{ table: raw.table, rows: raw.rows }];
  }
  if (!Array.isArray(entries)) fail("export_invalid", `${side} export has no tables array`);
  const tables = new Map();
  for (const entry of entries) {
    if (!isPlainObject(entry) || typeof entry.table !== "string" || !Array.isArray(entry.rows)) {
      fail("export_invalid", `${side} export has a malformed table entry`);
    }
    if (!TABLE_SET.has(entry.table)) {
      fail("unknown_table_in_export", `${side} export contains table outside the 30-table scope`, { table: entry.table });
    }
    if (tables.has(entry.table)) {
      fail("duplicate_table_in_export", `${side} export lists a table twice`, { table: entry.table });
    }
    tables.set(entry.table, entry.rows);
  }
  return { cutoff: raw.cutoff, cutoffEvidence: raw.cutoff_evidence ?? null, tables };
}

function validateManifest(manifest, manifestSha, expectedManifestSha) {
  if (typeof expectedManifestSha !== "string" || !HEX64_RE.test(expectedManifestSha)) {
    fail("approved_manifest_sha_invalid", "expected manifest SHA-256 must be 64 lowercase hex characters");
  }
  if (typeof manifestSha !== "string" || manifestSha !== expectedManifestSha) {
    fail("approved_manifest_sha_mismatch", "approved-deviations manifest SHA-256 does not match the expected value");
  }
  if (!isPlainObject(manifest)) fail("approved_manifest_invalid", "manifest is not a JSON object");
  const deviation = manifest.approved_deviation;
  const quotes = manifest.approved_quotes;
  if (!isPlainObject(deviation) || !isPlainObject(quotes)) {
    fail("approved_manifest_invalid", "manifest lacks approved_deviation / approved_quotes objects");
  }
  if (deviation.table !== G1_DEVIATION_PARENT_TABLE
    || deviation.kind !== G1_DEVIATION_PARENT_KIND
    || typeof deviation.switch_ref !== "string" || deviation.switch_ref.length === 0) {
    fail("approved_manifest_invalid", "approved_deviation table/kind/switch_ref does not match the approved structure");
  }
  if (quotes.table !== G1_DEVIATION_QUOTES_TABLE
    || quotes.kind !== G1_DEVIATION_QUOTES_KIND
    || quotes.parent_switch_ref !== deviation.switch_ref
    || !Array.isArray(quotes.quote_refs) || quotes.quote_refs.length !== G1_DEVIATION_QUOTES_MAX
    || new Set(quotes.quote_refs).size !== G1_DEVIATION_QUOTES_MAX
    || quotes.quote_refs.some((r) => typeof r !== "string" || r.length === 0)
    || quotes.max !== G1_DEVIATION_QUOTES_MAX) {
    fail("approved_manifest_invalid", "approved_quotes table/kind/refs/max does not match the approved structure");
  }
  return {
    orderRef: deviation.switch_ref,
    parentSwitchRef: quotes.parent_switch_ref,
    quoteRefs: new Set(quotes.quote_refs),
  };
}

// Canonical row digest input: compare columns only, keys sorted, rows
// sorted by primary-key key string. Missing fields are simply absent here;
// the digest therefore only agrees when the prober read the same rows.
function canonicalRows(table, rowsByKey) {
  const { columns } = G1_TABLES[table];
  const rows = [...rowsByKey.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, row]) => {
      const fields = {};
      for (const column of columns) {
        if (Object.hasOwn(row.fields, column)) fields[column] = row.fields[column];
      }
      return { pk: row.pk, fields };
    });
  return rows;
}

function compareTable(table, bwhRows, e4Rows) {
  const { pk, columns, transform } = G1_TABLES[table];
  const transformSet = new Set(transform);
  const columnSet = new Set(columns);
  const stats = {
    table,
    bwh_rows: bwhRows.length,
    e4_rows: e4Rows.length,
    matched_rows: 0,
    bwh_only: 0,
    e4_only: 0,
    duplicate_pk_bwh: 0,
    duplicate_pk_e4: 0,
    malformed_rows_bwh: 0,
    malformed_rows_e4: 0,
    missing_field_bwh: {},
    missing_field_e4: {},
    null_bwh: {},
    null_e4: {},
    column_mismatch: {},
    ignored_columns: [],
    value_mismatch_rows: 0,
  };
  const ignored = new Set();

  function index(rows, side) {
    const map = new Map();
    const dupKey = side === "bwh" ? "duplicate_pk_bwh" : "duplicate_pk_e4";
    const malformedKey = side === "bwh" ? "malformed_rows_bwh" : "malformed_rows_e4";
    for (const row of rows) {
      if (!isPlainObject(row) || !isPlainObject(row.pk) || !isPlainObject(row.fields)) {
        stats[malformedKey] += 1;
        continue;
      }
      for (const key of [...Object.keys(row.pk), ...Object.keys(row.fields)]) {
        if (EXT_SET.has(key)) {
          fail("ext_column_detected", `export row carries EXT column in table ${table}`, { table, column: key });
        }
      }
      for (const key of Object.keys(row.fields)) {
        if (!columnSet.has(key) && !pk.includes(key)) ignored.add(key);
      }
      const keyParts = [];
      let bad = false;
      for (const column of pk) {
        if (!Object.hasOwn(row.pk, column) || row.pk[column] === null
          || (typeof row.pk[column] !== "string" && typeof row.pk[column] !== "number")) {
          bad = true;
          break;
        }
        keyParts.push(row.pk[column]);
      }
      if (bad) {
        stats[malformedKey] += 1;
        continue;
      }
      const key = JSON.stringify(keyParts);
      if (map.has(key)) {
        stats[dupKey] += 1;
        continue;
      }
      map.set(key, row);
    }
    return map;
  }

  const bwh = index(bwhRows, "bwh");
  const e4 = index(e4Rows, "e4");
  stats.ignored_columns = [...ignored].sort();

  const bump = (bucket, column) => {
    stats[bucket][column] = (stats[bucket][column] ?? 0) + 1;
  };

  // Missing-field and null counts are collected for every indexed row, on
  // both sides, whether or not the row has a counterpart.
  function scanSide(map, missingBucket, nullBucket) {
    for (const row of map.values()) {
      for (const column of columns) {
        if (!Object.hasOwn(row.fields, column)) bump(missingBucket, column);
        else if (row.fields[column] === null) bump(nullBucket, column);
      }
    }
  }
  scanSide(bwh, "missing_field_bwh", "null_bwh");
  scanSide(e4, "missing_field_e4", "null_e4");

  function valuesEqual(column, a, b) {
    if (transformSet.has(column)) {
      // TRANSFORM: canonicalize JSON, then compare text. Either side not
      // valid JSON counts as a mismatch for that row (never as equal).
      let canonA = null;
      let canonB = null;
      try { canonA = canonical(JSON.parse(a)); } catch { canonA = null; }
      try { canonB = canonical(JSON.parse(b)); } catch { canonB = null; }
      if (canonA === null || canonB === null) return false;
      return canonA === canonB;
    }
    if (a === null || b === null) return a === b;
    if (typeof a !== typeof b) return false; // no CAST, no numeric coercion
    if (typeof a === "object") return canonical(a) === canonical(b);
    return a === b;
  }

  const bwhOnlyRows = new Map();
  for (const key of [...new Set([...bwh.keys(), ...e4.keys()])].sort()) {
    const a = bwh.get(key) ?? null;
    const b = e4.get(key) ?? null;
    if (a && !b) {
      stats.bwh_only += 1;
      bwhOnlyRows.set(key, a);
      continue;
    }
    if (!a && b) {
      stats.e4_only += 1;
      continue;
    }
    stats.matched_rows += 1;
    let rowDiffers = false;
    for (const column of columns) {
      const aHas = Object.hasOwn(a.fields, column);
      const bHas = Object.hasOwn(b.fields, column);
      if (!aHas || !bHas) {
        // Missing field is never "equal to null": it is a difference.
        bump("column_mismatch", column);
        rowDiffers = true;
        continue;
      }
      if (!valuesEqual(column, a.fields[column], b.fields[column])) {
        bump("column_mismatch", column);
        rowDiffers = true;
      }
    }
    if (rowDiffers) stats.value_mismatch_rows += 1;
  }
  return { stats, bwh, e4, bwhOnlyRows };
}

// Approved deviations. Conditions (v1.3.0 upgrade report §2; the seven
// quote conditions and the v1.2.0 parent conditions):
//   Parent row (max 1): BWH-only, status == "superseded", and
//     superseded_by_order_ref == manifest approved switch_ref.
//   Quote rows (max 3): the parent precheck passed (a BWH parent row with
//     the approved order ref still has status "superseded"), the row is
//     BWH-only, its quote_ref is one of the three approved refs, and its
//     cancels_switch_ref still points at the approved parent ref.
//   Anything else — a fourth quote, a changed ref/status, a parent row
//   that is no longer superseded, a missing parent, or the same quote_ref
//   in platform_coin_commerce_quotes — is NOT exempt: it counts as a
//   normal BWH-only difference (table gating, never a whole-class waiver).
function applyApprovedDeviations(manifestInfo, perTable, bwhOnlyByTable) {
  const granted = {
    parent: 0,
    quotes: 0,
  };
  const parentRows = bwhOnlyByTable.get(G1_DEVIATION_PARENT_TABLE);
  const quotesRows = bwhOnlyByTable.get(G1_DEVIATION_QUOTES_TABLE);
  let precheckPassed = false;
  if (parentRows) {
    for (const row of parentRows.values()) {
      if (row.fields[G1_PARENT_ORDER_REF_COLUMN] === manifestInfo.orderRef
        && row.fields[G1_PARENT_STATUS_COLUMN] === G1_PARENT_STATUS_SUPERSEDED) {
        precheckPassed = true;
        break;
      }
    }
  }
  // The parent precheck above only sees BWH-only rows. A parent row that
  // was already loaded (matched) cannot be the deferred parent either, so
  // also accept a matched parent row as precheck evidence: it must exist
  // in the BWH export with status superseded. (Checked by the caller via
  // `matchedParentSuperseded`; see runG1FormalDiff.)
  if (manifestInfo.matchedParentSuperseded) precheckPassed = true;

  if (parentRows) {
    for (const key of [...parentRows.keys()].sort()) {
      if (granted.parent >= G1_DEVIATION_PARENT_MAX) break;
      const row = parentRows.get(key);
      if (row.fields[G1_PARENT_STATUS_COLUMN] === G1_PARENT_STATUS_SUPERSEDED
        && row.fields[G1_PARENT_ORDER_REF_COLUMN] === manifestInfo.orderRef) {
        granted.parent += 1;
      }
    }
  }
  if (precheckPassed && quotesRows) {
    const quotePk = G1_TABLES[G1_DEVIATION_QUOTES_TABLE].pk[0];
    for (const key of [...quotesRows.keys()].sort()) {
      if (granted.quotes >= G1_DEVIATION_QUOTES_MAX) break;
      const row = quotesRows.get(key);
      if (manifestInfo.quoteRefs.has(row.pk[quotePk])
        && row.fields[G1_QUOTES_PARENT_REF_COLUMN] === manifestInfo.parentSwitchRef) {
        granted.quotes += 1;
      }
    }
  }
  const approvedDeviations = [
    { table: G1_DEVIATION_PARENT_TABLE, kind: G1_DEVIATION_PARENT_KIND, count: granted.parent },
    { table: G1_DEVIATION_QUOTES_TABLE, kind: G1_DEVIATION_QUOTES_KIND, count: granted.quotes },
  ];
  let unapprovedBwhOnly = 0;
  let unapprovedE4Only = 0;
  for (const stats of perTable) {
    let bwhOnly = stats.bwh_only;
    if (stats.table === G1_DEVIATION_PARENT_TABLE) bwhOnly -= granted.parent;
    if (stats.table === G1_DEVIATION_QUOTES_TABLE) bwhOnly -= granted.quotes;
    unapprovedBwhOnly += bwhOnly;
    unapprovedE4Only += stats.e4_only;
  }
  return { approvedDeviations, approvedRowsTotal: granted.parent + granted.quotes, unapprovedBwhOnly, unapprovedE4Only, precheckPassed };
}

function sumCounts(perTable, field) {
  return perTable.reduce((n, s) => n + (s[field] ?? 0), 0);
}
function sumBucket(perTable, bucket) {
  return perTable.reduce((n, s) => n + Object.values(s[bucket] ?? {}).reduce((a, b) => a + b, 0), 0);
}

function checkInterfaceEvidence(evidence, { cutoff, cutoffEvidence, comparedTables, e4ByTable }) {
  const layer = { verdict: "FAIL", reads_checked: 0, failures: [] };
  if (!isPlainObject(evidence)) {
    fail("interface_evidence_invalid", "interface evidence is not a JSON object");
  }
  if (evidence.cutoff !== cutoff
    || (cutoffEvidence !== null && !deepEqual(evidence.cutoff_evidence ?? null, cutoffEvidence))) {
    layer.failures.push({ code: "interface_cutoff_mismatch" });
    return layer;
  }
  if (!Array.isArray(evidence.reads)) {
    fail("interface_evidence_invalid", "interface evidence has no reads array");
  }
  const seen = new Set();
  for (const read of evidence.reads) {
    if (!isPlainObject(read) || typeof read.table !== "string" || typeof read.path !== "string"
      || !Number.isSafeInteger(read.row_count) || read.row_count < 0
      || typeof read.digest !== "string" || !HEX64_RE.test(read.digest)) {
      fail("interface_evidence_invalid", "interface evidence has a malformed read entry");
    }
    if (!TABLE_SET.has(read.table)) {
      layer.failures.push({ code: "interface_unknown_table", table: read.table });
      continue;
    }
    if (seen.has(read.table)) {
      layer.failures.push({ code: "interface_duplicate_read", table: read.table });
      continue;
    }
    seen.add(read.table);
    if (read.path !== "d1-api" && read.path !== "worker-route") {
      layer.failures.push({ code: "interface_unknown_path", table: read.table });
      continue;
    }
    if (read.path === "worker-route"
      && (typeof read.route !== "string" || !read.route.startsWith("/"))) {
      layer.failures.push({ code: "interface_route_missing", table: read.table });
      continue;
    }
    if (read.table === G1_RECEIPTS_TABLE && read.path !== "d1-api") {
      layer.failures.push({ code: "interface_receipts_path", table: read.table });
      continue;
    }
    layer.reads_checked += 1;
    const entry = e4ByTable.get(read.table);
    if (!entry) {
      layer.failures.push({ code: "interface_table_not_compared", table: read.table });
      continue;
    }
    const expectedDigest = digestOf(canonicalRows(read.table, entry.index));
    // Row count is compared against the export's total rows seen for the
    // table (including duplicate-PK extras, which the prober also reads).
    if (read.row_count !== entry.totalRows) {
      layer.failures.push({ code: "interface_row_count_mismatch", table: read.table });
      continue;
    }
    if (read.digest !== expectedDigest) {
      layer.failures.push({ code: "interface_digest_mismatch", table: read.table });
    }
  }
  for (const table of comparedTables) {
    if (!seen.has(table)) {
      layer.failures.push({ code: "interface_read_missing", table });
    }
  }
  if (layer.failures.length === 0) layer.verdict = "PASS";
  return layer;
}

function checkAgentEvidence(evidence, { cutoff, cutoffEvidence, expectedOps, bwhDigest }) {
  const layer = { verdict: "FAIL", failures: [] };
  if (!isPlainObject(evidence)) {
    fail("agent_evidence_invalid", "agent evidence is not a JSON object");
  }
  if (evidence.cutoff !== cutoff
    || (cutoffEvidence !== null && !deepEqual(evidence.cutoff_evidence ?? null, cutoffEvidence))) {
    layer.failures.push({ code: "agent_cutoff_mismatch" });
    return layer;
  }
  const loop = evidence.loop;
  if (!isPlainObject(loop)) {
    fail("agent_evidence_invalid", "agent evidence has no loop object");
  }
  if (typeof loop.fetch_digest !== "string" || !HEX64_RE.test(loop.fetch_digest)
    || !Number.isSafeInteger(loop.apply_ops) || loop.apply_ops < 0
    || !Number.isSafeInteger(loop.receipt_count) || loop.receipt_count < 0
    || typeof loop.receipt_digest !== "string" || !HEX64_RE.test(loop.receipt_digest)
    || !Number.isSafeInteger(loop.unexpected_writes) || loop.unexpected_writes < 0) {
    fail("agent_evidence_invalid", "agent evidence loop fields are malformed");
  }
  if (loop.fetch_digest !== bwhDigest) {
    layer.failures.push({ code: "agent_fetch_digest_mismatch" });
  }
  if (loop.apply_ops !== expectedOps) {
    layer.failures.push({ code: "agent_apply_ops_mismatch" });
  }
  if (loop.receipt_count !== loop.apply_ops) {
    layer.failures.push({ code: "agent_receipt_count_mismatch" });
  }
  if (loop.unexpected_writes !== 0) {
    layer.failures.push({ code: "agent_unexpected_writes" });
  }
  if (evidence.steps !== undefined) {
    if (!Array.isArray(evidence.steps)) {
      fail("agent_evidence_invalid", "agent evidence steps is not an array");
    }
    for (const step of evidence.steps) {
      if (!isPlainObject(step) || !["fetch", "apply", "receipt"].includes(step.kind)
        || step.status !== "ok") {
        layer.failures.push({ code: "agent_step_not_ok" });
        break;
      }
    }
  }
  if (layer.failures.length === 0) layer.verdict = "PASS";
  return layer;
}

// Pure core. Inputs are already-parsed JSON values; no file/network/DB
// access happens here, so tests can call it directly with synthetic data.
// Returns { exitCode, report } on success/differences, or
// { exitCode: 2|3, error: { code, message, detail? } } on input refusal.
export function runG1FormalDiff(input) {
  const formal = input.formal === true;
  const mode = formal ? "formal" : "spot-check";
  try {
    return runG1FormalDiffInner(input, formal, mode);
  } catch (error) {
    if (error instanceof G1FormalDiffError) {
      const exitCode = error.code === "ext_column_detected" ? 3 : 2;
      const out = { exitCode, error: { tool: G1_TOOL, version: G1_VERSION, mode, code: error.code, message: error.message } };
      if (error.detail !== undefined) out.error.detail = error.detail;
      return out;
    }
    throw error;
  }
}

function runG1FormalDiffInner(input, formal, mode) {
  const bwh = normalizeExport(input.bwh, "bwh");
  const e4 = normalizeExport(input.e4, "e4");

  // Cutoff: validated unconditionally (format), then required equal.
  if (!isValidCutoff(bwh.cutoff) || !isValidCutoff(e4.cutoff)) {
    fail("cutoff_invalid", "cutoff must be a valid ISO-8601 timestamp with a time part");
  }
  if (bwh.cutoff !== e4.cutoff) {
    fail("cutoff_mismatch_or_missing", "bwh and e4 cutoffs differ");
  }
  const cutoff = bwh.cutoff;

  // Cutoff evidence: formal requires it on both sides; either side's
  // evidence must be well-formed; when both are present they must agree.
  const bwhEvidence = bwh.cutoffEvidence;
  const e4Evidence = e4.cutoffEvidence;
  if (formal && (bwhEvidence === null || e4Evidence === null)) {
    fail("cutoff_evidence_missing", "formal mode requires cutoff_evidence on both sides");
  }
  if (bwhEvidence !== null && !validateCutoffEvidence(bwhEvidence)) {
    fail("cutoff_evidence_invalid", "bwh cutoff_evidence is malformed");
  }
  if (e4Evidence !== null && !validateCutoffEvidence(e4Evidence)) {
    fail("cutoff_evidence_invalid", "e4 cutoff_evidence is malformed");
  }
  if (bwhEvidence !== null && e4Evidence !== null && !deepEqual(bwhEvidence, e4Evidence)) {
    fail("cutoff_evidence_mismatch", "bwh and e4 cutoff_evidence differ");
  }
  const cutoffEvidence = bwhEvidence ?? e4Evidence ?? null;

  // --tables: every name must exist; a subset is always PARTIAL, never PASS.
  let tablesArg = null;
  if (input.tables !== undefined && input.tables !== null) {
    if (!Array.isArray(input.tables) || input.tables.length === 0
      || input.tables.some((t) => typeof t !== "string")) {
      fail("tables_arg_invalid", "--tables must be a non-empty list of table names");
    }
    for (const table of input.tables) {
      if (!TABLE_SET.has(table)) {
        fail("unknown_table_in_tables_arg", `--tables names an unknown table`, { table });
      }
    }
    if (new Set(input.tables).size !== input.tables.length) {
      fail("tables_arg_invalid", "--tables lists a table twice");
    }
    tablesArg = [...input.tables].sort();
  }
  const comparedTables = tablesArg ?? [...G1_TABLE_NAMES].sort();
  // C1 §7.2: in formal mode --tables always yields PARTIAL, never PASS —
  // even when it lists all 30 tables. In spot-check, listing all 30
  // counts as full scope (v1.1.0 rule 5).
  const scopeFull = comparedTables.length === G1_TABLE_NAMES.length
    && (tablesArg === null || !formal);

  // Formal mode without --tables: all 30 tables must be explicitly
  // present on both sides (two empty exports = 30 missing tables).
  if (formal && tablesArg === null) {
    const missingBwh = G1_TABLE_NAMES.filter((t) => !bwh.tables.has(t));
    const missingE4 = G1_TABLE_NAMES.filter((t) => !e4.tables.has(t));
    if (missingBwh.length > 0 || missingE4.length > 0) {
      fail("missing_tables_formal", "formal mode requires all 30 tables on both sides",
        { missing_bwh: missingBwh, missing_e4: missingE4 });
    }
  }
  // A table asked for (or in the full set) but absent from one side is a
  // missing-table difference, not a silent skip: compare against zero rows
  // only in spot-check subset mode; in formal full mode it was already
  // refused above. In spot-check full mode (no --tables), an absent table
  // is likewise refused: a 0-table export must never PASS.
  if (!formal && tablesArg === null) {
    const missingBwh = G1_TABLE_NAMES.filter((t) => !bwh.tables.has(t));
    const missingE4 = G1_TABLE_NAMES.filter((t) => !e4.tables.has(t));
    if (missingBwh.length > 0 || missingE4.length > 0) {
      fail("missing_tables_formal", "all 30 tables must be present on both sides (spot-check full mode)",
        { missing_bwh: missingBwh, missing_e4: missingE4 });
    }
  }

  // Approved-deviations manifest: required in formal mode, optional in
  // spot-check (no manifest = no exemptions). Values come from the file.
  let manifestInfo = null;
  if (input.approvedDeviations !== undefined && input.approvedDeviations !== null) {
    manifestInfo = validateManifest(input.approvedDeviations, input.manifestSha, input.expectedManifestSha);
  } else if (formal) {
    fail("approved_deviations_manifest_missing", "formal mode requires --approved-deviations and --expected-manifest-sha");
  }

  // HWM: from hwm-kind cutoff evidence and/or a separate --hwm file. When
  // both are present they must agree. HWM is the BWH side's own
  // consistent-read counts: the BWH export must match it exactly.
  let hwm = hwmFromEvidence(cutoffEvidence);
  if (input.hwm !== undefined && input.hwm !== null) {
    if (!isPlainObject(input.hwm)) fail("hwm_invalid", "--hwm file must be a JSON object of table -> row count");
    const names = Object.keys(input.hwm);
    if (names.length !== G1_TABLE_NAMES.length
      || !names.every((t) => TABLE_SET.has(t) && Number.isSafeInteger(input.hwm[t]) && input.hwm[t] >= 0)) {
      fail("hwm_invalid", "--hwm must list exactly the 30 tables with non-negative integer counts");
    }
    if (hwm !== null && !deepEqual(hwm, input.hwm)) {
      fail("hwm_evidence_conflict", "--hwm disagrees with the hwm-kind cutoff_evidence");
    }
    hwm = input.hwm;
  }

  // Layer 1: row-by-row comparison.
  const perTable = [];
  const bwhOnlyByTable = new Map();
  const bwhIndexedByTable = new Map();
  const e4IndexedByTable = new Map();
  let matchedParentSuperseded = false;
  for (const table of comparedTables) {
    const bwhRows = bwh.tables.get(table) ?? [];
    const e4Rows = e4.tables.get(table) ?? [];
    const { stats, bwh: bwhIndex, e4: e4Index, bwhOnlyRows } = compareTable(table, bwhRows, e4Rows);
    perTable.push(stats);
    bwhOnlyByTable.set(table, bwhOnlyRows);
    // Keep the indexed rows (plus total rows seen) for layer-2/3 digests.
    bwhIndexedByTable.set(table, bwhIndex);
    e4IndexedByTable.set(table, { index: e4Index, totalRows: e4Rows.length });
    if (table === G1_DEVIATION_PARENT_TABLE && manifestInfo) {
      for (const row of bwhIndex.values()) {
        if (row.fields[G1_PARENT_ORDER_REF_COLUMN] === manifestInfo.orderRef
          && row.fields[G1_PARENT_STATUS_COLUMN] === G1_PARENT_STATUS_SUPERSEDED) {
          matchedParentSuperseded = true;
        }
      }
    }
  }
  if (manifestInfo) manifestInfo.matchedParentSuperseded = matchedParentSuperseded;

  // Formal mode: any missing required compare field is an input refusal
  // (missing is never null). Spot-check counts it as a difference.
  const missingColumns = [];
  for (const stats of perTable) {
    for (const column of new Set([...Object.keys(stats.missing_field_bwh), ...Object.keys(stats.missing_field_e4)])) {
      missingColumns.push({
        table: stats.table,
        column,
        missing_bwh: stats.missing_field_bwh[column] ?? 0,
        missing_e4: stats.missing_field_e4[column] ?? 0,
      });
    }
  }
  if (formal && missingColumns.length > 0) {
    fail("missing_required_column", "a required compare column is missing on at least one side",
      { columns: missingColumns });
  }
  // Malformed rows (missing/null primary key) are likewise refused in
  // formal mode; in spot-check they count as differences.
  const malformedTotal = sumCounts(perTable, "malformed_rows_bwh") + sumCounts(perTable, "malformed_rows_e4");
  if (formal && malformedTotal > 0) {
    const detail = perTable
      .filter((s) => s.malformed_rows_bwh > 0 || s.malformed_rows_e4 > 0)
      .map((s) => ({ table: s.table, malformed_bwh: s.malformed_rows_bwh, malformed_e4: s.malformed_rows_e4 }));
    fail("malformed_row", "a row has a missing or null primary key", { rows: detail });
  }

  // Approved deviations (only when a manifest was supplied).
  let approvedDeviations = [
    { table: G1_DEVIATION_PARENT_TABLE, kind: G1_DEVIATION_PARENT_KIND, count: 0 },
    { table: G1_DEVIATION_QUOTES_TABLE, kind: G1_DEVIATION_QUOTES_KIND, count: 0 },
  ];
  let approvedRowsTotal = 0;
  let unapprovedBwhOnly = sumCounts(perTable, "bwh_only");
  let unapprovedE4Only = sumCounts(perTable, "e4_only");
  if (manifestInfo) {
    const applied = applyApprovedDeviations(manifestInfo, perTable, bwhOnlyByTable);
    approvedDeviations = applied.approvedDeviations;
    approvedRowsTotal = applied.approvedRowsTotal;
    unapprovedBwhOnly = applied.unapprovedBwhOnly;
    unapprovedE4Only = applied.unapprovedE4Only;
  }
  const totalMatchedRows = sumCounts(perTable, "matched_rows");
  const totalColumnMismatches = sumBucket(perTable, "column_mismatch");
  const totalValueMismatchRows = sumCounts(perTable, "value_mismatch_rows");
  const totalDuplicates = sumCounts(perTable, "duplicate_pk_bwh") + sumCounts(perTable, "duplicate_pk_e4");
  const totalMissingFields = sumBucket(perTable, "missing_field_bwh") + sumBucket(perTable, "missing_field_e4");

  // HWM check (BWH side only): the export must contain exactly what the
  // consistent read observed. The E4 side is NOT HWM-checked: its gap to
  // the HWM is the data diff itself (exit 1), not void evidence.
  let hwmCheck = { status: "not_provided" };
  if (hwm !== null) {
    const mismatches = [];
    for (const table of comparedTables) {
      const stats = perTable.find((s) => s.table === table);
      if (stats.bwh_rows !== hwm[table]) {
        mismatches.push({ table, hwm: hwm[table], bwh_rows: stats.bwh_rows });
      }
    }
    if (mismatches.length > 0) {
      fail("hwm_export_count_mismatch", "HWM row counts do not match the BWH export row counts",
        { tables: mismatches });
    }
    hwmCheck = { status: "pass", tables_checked: comparedTables.length };
  }

  // Data-layer verdict.
  const dataLayer = {
    verdict: "PASS",
    tables_compared: comparedTables.length,
    total_matched_rows: totalMatchedRows,
    total_bwh_only: sumCounts(perTable, "bwh_only"),
    total_e4_only: sumCounts(perTable, "e4_only"),
    unapproved_bwh_only: unapprovedBwhOnly,
    unapproved_e4_only: unapprovedE4Only,
    total_column_mismatches: totalColumnMismatches,
    total_value_mismatch_rows: totalValueMismatchRows,
    total_duplicate_pk: totalDuplicates,
    total_malformed_rows: malformedTotal,
    total_missing_fields: totalMissingFields,
    approved_deviations: approvedDeviations,
    approved_deviation_rows_total: approvedRowsTotal,
    per_table: perTable,
  };
  let dataFailed = false;
  // The "exactly 4 approved rows" condition is a full-scope formal
  // condition: a partial-scope run is PARTIAL by definition, and the
  // approved rows may live outside the compared subset.
  if (formal && manifestInfo && scopeFull
    && (approvedDeviations[0].count !== G1_DEVIATION_PARENT_MAX
      || approvedDeviations[1].count !== G1_DEVIATION_QUOTES_MAX)) {
    dataLayer.verdict = "FAIL";
    dataLayer.failure = "approved_deviation_rows_missing";
    dataFailed = true;
  } else if (unapprovedBwhOnly > 0 || unapprovedE4Only > 0 || totalColumnMismatches > 0
    || totalDuplicates > 0 || malformedTotal > 0 || totalMissingFields > 0) {
    dataLayer.verdict = "DIFFERENCES";
  }
  if (!scopeFull && dataLayer.verdict === "PASS") dataLayer.verdict = "PARTIAL";

  // Layer 2: interface evidence.
  let interfaceLayer;
  if (input.interfaceEvidence === undefined || input.interfaceEvidence === null) {
    if (formal) {
      fail("interface_evidence_missing", "formal mode requires --interface-evidence",
        { layers: { interface: { verdict: "MISSING" } } });
    }
    interfaceLayer = { verdict: "NOT_RUN" };
  } else {
    interfaceLayer = checkInterfaceEvidence(input.interfaceEvidence, {
      cutoff, cutoffEvidence, comparedTables, e4ByTable: e4IndexedByTable,
    });
  }

  // Layer 3: Agent closed-loop evidence. Expected ops = the unapproved
  // delta the loop would have to apply: unapproved BWH-only inserts +
  // unapproved E4-only deletes + matched rows with value differences.
  // Approved rows are deferred, never applied, so they add no ops.
  const expectedOps = unapprovedBwhOnly + unapprovedE4Only + totalValueMismatchRows;
  const bwhDigest = digestOf(Object.fromEntries(
    comparedTables.map((table) => [table, canonicalRows(table, bwhIndexedByTable.get(table))]),
  ));
  let agentLayer;
  if (input.agentEvidence === undefined || input.agentEvidence === null) {
    if (formal) {
      fail("agent_evidence_missing", "formal mode requires --agent-evidence",
        { layers: { agent: { verdict: "MISSING" } } });
    }
    agentLayer = { verdict: "NOT_RUN" };
  } else {
    agentLayer = checkAgentEvidence(input.agentEvidence, {
      cutoff, cutoffEvidence, expectedOps, bwhDigest,
    });
  }

  // Overall verdict.
  let verdict = "PASS";
  if (interfaceLayer.verdict === "FAIL" || agentLayer.verdict === "FAIL" || dataFailed) {
    verdict = "FAIL";
  } else if (!scopeFull) {
    verdict = "PARTIAL";
  } else if (dataLayer.verdict === "DIFFERENCES") {
    verdict = "DIFFERENCES";
  }
  const acceptanceEvidence = formal && verdict === "PASS";
  const exitCode = verdict === "PASS" ? 0 : 1;

  const report = {
    tool: G1_TOOL,
    version: G1_VERSION,
    mode,
    acceptance_evidence: acceptanceEvidence,
    cutoff,
    cutoff_evidence: cutoffEvidence,
    tables_compared: comparedTables.length,
    verification_scope: scopeFull ? "full" : "partial",
    verdict,
    exit_code: exitCode,
    hwm_check: hwmCheck,
    layers: {
      data: dataLayer,
      interface: interfaceLayer,
      agent: agentLayer,
    },
  };
  return { exitCode, report };
}

function printUsage() {
  process.stderr.write(
    "usage: node tools/d1-stage2/g1-formal-diff.mjs --bwh <bwh.json> --e4 <e4.json>\n"
    + "  [--formal] [--tables <t1,t2>] [--out <report.json>]\n"
    + "  [--approved-deviations <manifest.json> --expected-manifest-sha <hex>]\n"
    + "  [--interface-evidence <file>] [--agent-evidence <file>] [--hwm <file>]\n",
  );
}

function parseArgs(argv) {
  const options = { formal: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = (name) => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        fail("usage_error", `option ${name} requires a value`);
      }
      i += 1;
      return value;
    };
    if (arg === "--formal") options.formal = true;
    else if (arg === "--help") { printUsage(); process.exit(0); }
    else if (arg === "--bwh") options.bwhPath = take(arg);
    else if (arg === "--e4") options.e4Path = take(arg);
    else if (arg === "--tables") options.tables = take(arg).split(",").map((t) => t.trim()).filter(Boolean);
    else if (arg === "--out") options.outPath = take(arg);
    else if (arg === "--approved-deviations") options.manifestPath = take(arg);
    else if (arg === "--expected-manifest-sha") options.expectedManifestSha = take(arg);
    else if (arg === "--interface-evidence") options.interfacePath = take(arg);
    else if (arg === "--agent-evidence") options.agentPath = take(arg);
    else if (arg === "--hwm") options.hwmPath = take(arg);
    else fail("usage_error", `unknown option ${arg}`);
  }
  if (!options.bwhPath || !options.e4Path) {
    fail("usage_error", "--bwh and --e4 are required");
  }
  if ((options.manifestPath === undefined) !== (options.expectedManifestSha === undefined)) {
    fail("usage_error", "--approved-deviations and --expected-manifest-sha must be given together");
  }
  return options;
}

function readJson(path, label) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    fail("input_read_error", `cannot read ${label} file`);
  }
  try {
    return JSON.parse(text);
  } catch {
    fail("input_parse_error", `${label} file is not valid JSON`);
  }
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof G1FormalDiffError) {
      process.stderr.write(JSON.stringify({
        tool: G1_TOOL, version: G1_VERSION, code: error.code, message: error.message,
      }) + "\n");
      printUsage();
      return 2;
    }
    throw error;
  }

  const readInput = (path, label) => (path === undefined ? null : readJson(path, label));
  let manifestSha = null;
  if (options.manifestPath !== undefined) {
    try {
      // Hash the raw bytes, not a decoded string, so the check is exact.
      manifestSha = createHash("sha256").update(readFileSync(options.manifestPath)).digest("hex");
    } catch {
      process.stderr.write(JSON.stringify({
        tool: G1_TOOL, version: G1_VERSION, code: "input_read_error",
        message: "cannot read approved-deviations file",
      }) + "\n");
      return 2;
    }
  }

  const input = {
    formal: options.formal,
    tables: options.tables ?? null,
    bwh: readInput(options.bwhPath, "bwh"),
    e4: readInput(options.e4Path, "e4"),
    approvedDeviations: readInput(options.manifestPath, "approved-deviations"),
    manifestSha,
    expectedManifestSha: options.expectedManifestSha ?? null,
    interfaceEvidence: readInput(options.interfacePath, "interface evidence"),
    agentEvidence: readInput(options.agentPath, "agent evidence"),
    hwm: readInput(options.hwmPath, "hwm"),
  };
  // readInput throws G1FormalDiffError on unreadable/unparseable files.
  const result = runG1FormalDiff(input);
  if (result.error) {
    process.stderr.write(JSON.stringify({
      tool: G1_TOOL, version: G1_VERSION, mode: result.error.mode,
      code: result.error.code, message: result.error.message,
      ...(result.error.detail !== undefined ? { detail: result.error.detail } : {}),
    }) + "\n");
    return result.exitCode;
  }
  const text = JSON.stringify(result.report, null, 2) + "\n";
  process.stdout.write(text);
  if (options.outPath !== undefined) {
    writeFileSync(options.outPath, text, "utf8");
  }
  const layers = result.report.layers;
  process.stderr.write(
    `${G1_TOOL} ${G1_VERSION} [${result.report.mode}] verdict=${result.report.verdict} `
    + `acceptance_evidence=${result.report.acceptance_evidence}\n`
    + `layer data: ${layers.data.verdict} (${layers.data.tables_compared} tables, `
    + `unapproved_bwh_only=${layers.data.unapproved_bwh_only}, `
    + `unapproved_e4_only=${layers.data.unapproved_e4_only}, `
    + `approved=${layers.data.approved_deviation_rows_total})\n`
    + `layer interface: ${layers.interface.verdict}\n`
    + `layer agent: ${layers.agent.verdict}\n`,
  );
  return result.exitCode;
}

function isDirectExecution() {
  return process.argv[1] !== undefined
    && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
}

if (isDirectExecution()) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof G1FormalDiffError) {
      process.stderr.write(JSON.stringify({
        tool: G1_TOOL, version: G1_VERSION, code: error.code, message: error.message,
      }) + "\n");
      process.exitCode = error.code === "ext_column_detected" ? 3 : 2;
    } else {
      throw error;
    }
  }
}
