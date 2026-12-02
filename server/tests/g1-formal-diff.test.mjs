// G-1 formal diff tests (T07 (b)).
// All fixtures are synthetic (SYNTH- values only); no production
// identifiers, cell values, or credentials appear anywhere here.
// The suite calls the pure `runG1FormalDiff` core in-process, plus a
// small CLI smoke test that spawns the tool on temp files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  G1_DEVIATION_PARENT_MAX,
  G1_DEVIATION_PARENT_TABLE,
  G1_DEVIATION_QUOTES_MAX,
  G1_DEVIATION_QUOTES_TABLE,
  G1_EXT_COLUMNS,
  G1_VERSION,
  runG1FormalDiff,
} from "../../tools/d1-stage2/g1-formal-diff.mjs";
import { G1_TABLES, G1_TABLE_NAMES } from "../../tools/d1-stage2/g1-formal-diff-tables.mjs";

const TOOL_PATH = fileURLToPath(new URL("../../tools/d1-stage2/g1-formal-diff.mjs", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CUTOFF = "2026-11-26T02:00:00.000Z";
const SNAPSHOT = { kind: "snapshot", snapshot_id: "s2s-d1-freeze-20261126-r5" };

// Synthetic approved-deviation manifest. Values are SYNTH- only; the
// real manifest is a runtime input and never appears in this repo.
const MANIFEST = Object.freeze({
  version: 1,
  approved_deviation: Object.freeze({
    kind: "approved_superseded_single_row",
    status: "superseded",
    switch_ref: "SYNTH-ORDER-1",
    table: "platform_scheduled_plan_switches",
  }),
  approved_quotes: Object.freeze({
    kind: "approved_deferred_trigger_dangling_quotes",
    max: 3,
    parent_switch_ref: "SYNTH-ORDER-1",
    quote_refs: ["SYNTH-QUOTE-1", "SYNTH-QUOTE-2", "SYNTH-QUOTE-3"],
    table: "platform_coin_commerce_plan_switch_quotes",
  }),
});
const MANIFEST_SHA = createHash("sha256").update(JSON.stringify(MANIFEST)).digest("hex");

// Independent canonical JSON (same documented algorithm as the tool:
// recursive key sort). Used to build interface/agent digests without
// calling the tool's own digest code.
function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return "{" + Object.keys(value).sort()
    .map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
}
const digestOf = (value) => createHash("sha256").update(canonical(value), "utf8").digest("hex");

function synthRow(table, index = 0) {
  const { pk, columns } = G1_TABLES[table];
  const pkObj = {};
  for (const column of pk) {
    pkObj[column] = column === "version" ? 1 + index : `SYNTH-${table}-${column}-${index}`;
  }
  const fields = {};
  for (const column of columns) {
    fields[column] = column === "metadata_json"
      ? `{"b":2,"a":"SYNTH-${table}-${index}"}`
      : `SYNTH-${table}-${column}-${index}`;
  }
  return { pk: pkObj, fields };
}

function hwmFor(exportValue) {
  const hwm = {};
  for (const entry of exportValue.tables) hwm[entry.table] = entry.rows.length;
  return hwm;
}

function buildExport({ cutoff = CUTOFF, evidence = "snapshot", mutate = null } = {}) {
  const exp = {
    cutoff,
    tables: G1_TABLE_NAMES.map((table) => ({ table, rows: [synthRow(table)] })),
  };
  if (evidence === "snapshot") exp.cutoff_evidence = { ...SNAPSHOT };
  else if (evidence === "hwm") exp.cutoff_evidence = { kind: "hwm", hwm: hwmFor(exp) };
  else if (evidence !== null) exp.cutoff_evidence = evidence;
  if (mutate) mutate(exp);
  return exp;
}

function tableEntry(exp, table) {
  return exp.tables.find((entry) => entry.table === table);
}
function addRow(exp, table, row) {
  tableEntry(exp, table).rows.push(row);
}
function parentRow(index = 0) {
  const row = synthRow(G1_DEVIATION_PARENT_TABLE, index);
  row.pk.switch_ref = `SYNTH-SWITCH-${index}`;
  row.fields.status = "superseded";
  row.fields.superseded_by_order_ref = "SYNTH-ORDER-1";
  return row;
}
function quoteRow(index) {
  const row = synthRow(G1_DEVIATION_QUOTES_TABLE, index);
  row.pk.quote_ref = `SYNTH-QUOTE-${index}`;
  row.fields.cancels_switch_ref = "SYNTH-ORDER-1";
  return row;
}

// BWH export carrying exactly the approved deviations (parent 1 + quotes 3).
function buildFormalBwh() {
  return buildExport({
    mutate(exp) {
      addRow(exp, G1_DEVIATION_PARENT_TABLE, parentRow(1));
      addRow(exp, G1_DEVIATION_QUOTES_TABLE, quoteRow(1));
      addRow(exp, G1_DEVIATION_QUOTES_TABLE, quoteRow(2));
      addRow(exp, G1_DEVIATION_QUOTES_TABLE, quoteRow(3));
    },
  });
}

// Interface evidence built independently from an E4 export: one read per
// table, row counts and digests computed from the export itself.
function buildInterfaceEvidence(e4, { cutoffEvidence = null, tables = null } = {}) {
  const reads = [];
  for (const entry of e4.tables) {
    if (tables !== null && !tables.includes(entry.table)) continue;
    const { columns } = G1_TABLES[entry.table];
    const indexed = new Map();
    for (const row of entry.rows) {
      const key = JSON.stringify(G1_TABLES[entry.table].pk.map((c) => row.pk[c]));
      if (!indexed.has(key)) indexed.set(key, row);
    }
    const canonicalRows = [...indexed.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, row]) => {
        const fields = {};
        for (const column of columns) {
          if (Object.hasOwn(row.fields, column)) fields[column] = row.fields[column];
        }
        return { pk: row.pk, fields };
      });
    reads.push({
      table: entry.table,
      path: "d1-api",
      row_count: entry.rows.length,
      digest: digestOf(canonicalRows),
    });
  }
  return { cutoff: e4.cutoff, cutoff_evidence: cutoffEvidence ?? e4.cutoff_evidence ?? null, reads };
}

function buildAgentEvidence(bwh, { applyOps = 0, unexpectedWrites = 0, receiptCount = null, tables = null } = {}) {
  const byTable = {};
  for (const entry of bwh.tables) {
    if (tables !== null && !tables.includes(entry.table)) continue;
    const { pk, columns } = G1_TABLES[entry.table];
    const indexed = new Map();
    for (const row of entry.rows) {
      const key = JSON.stringify(pk.map((c) => row.pk[c]));
      if (!indexed.has(key)) indexed.set(key, row);
    }
    byTable[entry.table] = [...indexed.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, row]) => {
        const fields = {};
        for (const column of columns) {
          if (Object.hasOwn(row.fields, column)) fields[column] = row.fields[column];
        }
        return { pk: row.pk, fields };
      });
  }
  return {
    cutoff: bwh.cutoff,
    cutoff_evidence: bwh.cutoff_evidence ?? null,
    loop: {
      fetch_digest: digestOf(byTable),
      apply_ops: applyOps,
      receipt_count: receiptCount ?? applyOps,
      receipt_digest: digestOf("SYNTH-RECEIPT-CHAIN"),
      unexpected_writes: unexpectedWrites,
    },
  };
}

function formalInput({ bwh, e4, manifest = MANIFEST, interfaceEvidence, agentEvidence, hwm = null } = {}) {
  return {
    formal: true,
    bwh,
    e4,
    approvedDeviations: manifest,
    manifestSha: manifest === null ? null : MANIFEST_SHA,
    expectedManifestSha: MANIFEST_SHA,
    interfaceEvidence: interfaceEvidence ?? null,
    agentEvidence: agentEvidence ?? null,
    hwm,
  };
}

// Full formal-pass fixture: approved 4 rows, HWM evidence, both evidence files.
function formalPassFixture() {
  const bwh = buildFormalBwh();
  const e4 = buildExport({ evidence: null });
  const hwm = hwmFor(bwh);
  const evidence = { kind: "hwm", hwm };
  bwh.cutoff_evidence = { ...evidence };
  e4.cutoff_evidence = { ...evidence };
  return {
    bwh,
    e4,
    interfaceEvidence: buildInterfaceEvidence(e4, { cutoffEvidence: { ...evidence } }),
    agentEvidence: buildAgentEvidence(bwh, { applyOps: 0 }),
  };
}

function assertNoSynthLeak(value, label) {
  assert.ok(!JSON.stringify(value).includes("SYNTH"), `${label} leaks synthetic identifiers`);
}

test("map integrity: 30 tables, 37 PK, 242 compare cols, 2 transform", () => {
  assert.equal(G1_TABLE_NAMES.length, 30);
  const sourceTables = JSON.parse(readFileSync(join(REPO_ROOT, "ops/l1-source/v03-source-tables.json"), "utf8"));
  assert.deepEqual([...G1_TABLE_NAMES].sort(), [...sourceTables].sort());
  let pk = 0;
  let columns = 0;
  let transform = 0;
  for (const table of G1_TABLE_NAMES) {
    const entry = G1_TABLES[table];
    pk += entry.pk.length;
    columns += entry.columns.length;
    transform += entry.transform.length;
    assert.equal(new Set(entry.pk).size, entry.pk.length, `${table}: duplicate pk`);
    assert.equal(new Set(entry.columns).size, entry.columns.length, `${table}: duplicate column`);
    assert.deepEqual(entry.pk.filter((c) => entry.columns.includes(c)), [], `${table}: pk/column overlap`);
    for (const column of entry.transform) assert.ok(entry.columns.includes(column), `${table}: transform not in columns`);
  }
  assert.equal(pk, 37);
  assert.equal(columns, 242);
  assert.equal(transform, 2);
  assert.deepEqual([...G1_EXT_COLUMNS].sort(), [
    "checkout_qr_code", "checkout_url", "email", "encrypted_totp_secret",
    "message", "next_action_url", "subscription_url",
  ]);
});

test("formal pass: approved 4 rows, all three layers PASS, acceptance evidence", () => {
  const { bwh, e4, interfaceEvidence, agentEvidence } = formalPassFixture();
  const { exitCode, report, error } = runG1FormalDiff(formalInput({ bwh, e4, interfaceEvidence, agentEvidence }));
  assert.equal(error, undefined);
  assert.equal(exitCode, 0);
  assert.equal(report.verdict, "PASS");
  assert.equal(report.acceptance_evidence, true);
  assert.equal(report.mode, "formal");
  assert.equal(report.version, G1_VERSION);
  assert.equal(report.tables_compared, 30);
  assert.equal(report.verification_scope, "full");
  assert.equal(report.hwm_check.status, "pass");
  const data = report.layers.data;
  assert.equal(data.verdict, "PASS");
  assert.equal(data.approved_deviation_rows_total, 4);
  assert.deepEqual(data.approved_deviations, [
    { table: G1_DEVIATION_PARENT_TABLE, kind: "approved_superseded_single_row", count: 1 },
    { table: G1_DEVIATION_QUOTES_TABLE, kind: "approved_deferred_trigger_dangling_quotes", count: 3 },
  ]);
  assert.equal(data.unapproved_bwh_only, 0);
  assert.equal(data.unapproved_e4_only, 0);
  assert.equal(data.total_bwh_only, 4);
  assert.equal(data.total_column_mismatches, 0);
  assert.equal(report.layers.interface.verdict, "PASS");
  assert.equal(report.layers.agent.verdict, "PASS");
  const parent = data.per_table.find((s) => s.table === G1_DEVIATION_PARENT_TABLE);
  assert.equal(parent.bwh_rows, 2);
  assert.equal(parent.e4_rows, 1);
  assert.equal(parent.bwh_only, 1);
  assertNoSynthLeak(report, "formal PASS report");
});

test("formal pass without HWM (snapshot evidence): hwm_check not_provided", () => {
  const bwh = buildFormalBwh();
  const e4 = buildExport();
  const input = formalInput({
    bwh, e4,
    interfaceEvidence: buildInterfaceEvidence(e4),
    agentEvidence: buildAgentEvidence(bwh),
  });
  const { exitCode, report } = runG1FormalDiff(input);
  assert.equal(exitCode, 0);
  assert.equal(report.verdict, "PASS");
  assert.equal(report.hwm_check.status, "not_provided");
});

test("spot-check identical, no layers: PASS but never acceptance evidence", () => {
  const { exitCode, report } = runG1FormalDiff({
    formal: false, bwh: buildExport(), e4: buildExport(),
  });
  assert.equal(exitCode, 0);
  assert.equal(report.verdict, "PASS");
  assert.equal(report.acceptance_evidence, false);
  assert.equal(report.layers.interface.verdict, "NOT_RUN");
  assert.equal(report.layers.agent.verdict, "NOT_RUN");
});

test("unapproved BWH-only rows (T04 sessions-drift shape): DIFFERENCES", () => {
  const bwh = buildExport({
    mutate(exp) {
      addRow(exp, "platform_portal_sessions", synthRow("platform_portal_sessions", 1));
      addRow(exp, "platform_portal_sessions", synthRow("platform_portal_sessions", 2));
    },
  });
  const { exitCode, report } = runG1FormalDiff({ formal: false, bwh, e4: buildExport() });
  assert.equal(exitCode, 1);
  assert.equal(report.verdict, "DIFFERENCES");
  assert.equal(report.layers.data.unapproved_bwh_only, 2);
  const sessions = report.layers.data.per_table.find((s) => s.table === "platform_portal_sessions");
  assert.equal(sessions.bwh_only, 2);
  assert.equal(sessions.bwh_rows, 3);
});

test("E4-only row and value mismatch are DIFFERENCES with per-column counts", () => {
  const bwh = buildExport();
  const e4 = buildExport({
    mutate(exp) {
      addRow(exp, "platform_accounts", synthRow("platform_accounts", 9));
      tableEntry(exp, "platform_accounts").rows[0].fields.status = "SYNTH-CHANGED";
    },
  });
  const { exitCode, report } = runG1FormalDiff({ formal: false, bwh, e4 });
  assert.equal(exitCode, 1);
  assert.equal(report.verdict, "DIFFERENCES");
  const accounts = report.layers.data.per_table.find((s) => s.table === "platform_accounts");
  assert.equal(accounts.e4_only, 1);
  assert.equal(accounts.column_mismatch.status, 1);
  assert.equal(report.layers.data.total_value_mismatch_rows, 1);
});

test("TRANSFORM: same JSON in different key order is equal; different value differs", () => {
  const bwh = buildExport();
  const e4 = buildExport({
    mutate(exp) {
      const row = tableEntry(exp, "platform_audit_events").rows[0];
      row.fields.metadata_json = `{"a":"SYNTH-platform_audit_events-0","b":2}`;
    },
  });
  const same = runG1FormalDiff({ formal: false, bwh, e4 });
  assert.equal(same.exitCode, 0);
  assert.equal(same.report.verdict, "PASS");
  const e4b = buildExport({
    mutate(exp) {
      tableEntry(exp, "platform_audit_events").rows[0].fields.metadata_json = `{"a":"SYNTH-OTHER","b":2}`;
    },
  });
  const diff = runG1FormalDiff({ formal: false, bwh, e4: e4b });
  assert.equal(diff.exitCode, 1);
  const audit = diff.report.layers.data.per_table.find((s) => s.table === "platform_audit_events");
  assert.equal(audit.column_mismatch.metadata_json, 1);
});

test("no CAST: TEXT '3' vs INTEGER 3 is a mismatch", () => {
  const bwh = buildExport();
  const e4 = buildExport({
    mutate(exp) {
      tableEntry(exp, "platform_scheduled_plan_switches").rows[0].fields.paid_units = "3";
    },
  });
  tableEntry(bwh, "platform_scheduled_plan_switches").rows[0].fields.paid_units = 3;
  const { exitCode, report } = runG1FormalDiff({ formal: false, bwh, e4 });
  assert.equal(exitCode, 1);
  const switches = report.layers.data.per_table.find((s) => s.table === "platform_scheduled_plan_switches");
  assert.equal(switches.column_mismatch.paid_units, 1);
});

test("f1 empty exports: exit 2 missing_tables_formal, never PASS", () => {
  const empty = { cutoff: CUTOFF, cutoff_evidence: { ...SNAPSHOT }, tables: [] };
  const { exitCode, report, error } = runG1FormalDiff(formalInput({ bwh: empty, e4: empty }));
  assert.equal(exitCode, 2);
  assert.equal(report, undefined);
  assert.equal(error.code, "missing_tables_formal");
  assert.deepEqual(error.detail.missing_bwh.length, 30);
  const spot = runG1FormalDiff({ formal: false, bwh: empty, e4: empty });
  assert.equal(spot.exitCode, 2);
  assert.equal(spot.error.code, "missing_tables_formal");
});

test("f2 --tables typo: exit 2 unknown_table_in_tables_arg", () => {
  const { exitCode, error } = runG1FormalDiff({
    formal: false, bwh: buildExport(), e4: buildExport(), tables: ["platform_account"],
  });
  assert.equal(exitCode, 2);
  assert.equal(error.code, "unknown_table_in_tables_arg");
  assert.equal(error.detail.table, "platform_account");
});

test("f3 both sides missing a required column: formal exit 2, spot-check exit 1", () => {
  const drop = (exp) => {
    delete tableEntry(exp, "platform_accounts").rows[0].fields.status;
  };
  const bwh = buildExport({ mutate: drop });
  const e4 = buildExport({ mutate: drop });
  const formal = runG1FormalDiff(formalInput({ bwh, e4 }));
  assert.equal(formal.exitCode, 2);
  assert.equal(formal.error.code, "missing_required_column");
  assert.equal(formal.error.detail.columns[0].table, "platform_accounts");
  assert.equal(formal.error.detail.columns[0].column, "status");
  const spot = runG1FormalDiff({ formal: false, bwh, e4 });
  assert.equal(spot.exitCode, 1);
  const accounts = spot.report.layers.data.per_table.find((s) => s.table === "platform_accounts");
  assert.equal(accounts.missing_field_bwh.status, 1);
  assert.equal(accounts.missing_field_e4.status, 1);
});

test("f4 one side missing column vs null: counted separately, never equal", () => {
  const bwh = buildExport({
    mutate(exp) { delete tableEntry(exp, "platform_accounts").rows[0].fields.status; },
  });
  const e4 = buildExport({
    mutate(exp) { tableEntry(exp, "platform_accounts").rows[0].fields.status = null; },
  });
  const formal = runG1FormalDiff(formalInput({ bwh, e4 }));
  assert.equal(formal.exitCode, 2);
  assert.equal(formal.error.code, "missing_required_column");
  const spot = runG1FormalDiff({ formal: false, bwh, e4 });
  assert.equal(spot.exitCode, 1);
  const accounts = spot.report.layers.data.per_table.find((s) => s.table === "platform_accounts");
  assert.equal(accounts.missing_field_bwh.status, 1);
  assert.equal(accounts.null_e4.status, 1);
  assert.equal(accounts.column_mismatch.status, 1);
});

test("f5 same invalid cutoff on both sides: exit 2 cutoff_invalid", () => {
  for (const bad of ["2026-02-30T02:00:00.000Z", "2026-11-26", "2026-13-01T02:00:00.000Z"]) {
    const { exitCode, error } = runG1FormalDiff({
      formal: false, bwh: buildExport({ cutoff: bad }), e4: buildExport({ cutoff: bad }),
    });
    assert.equal(exitCode, 2, bad);
    assert.equal(error.code, "cutoff_invalid", bad);
  }
});

test("cutoff mismatch and evidence problems are exit 2", () => {
  const mismatch = runG1FormalDiff({
    formal: false, bwh: buildExport(), e4: buildExport({ cutoff: "2026-11-27T02:00:00.000Z" }),
  });
  assert.equal(mismatch.exitCode, 2);
  assert.equal(mismatch.error.code, "cutoff_mismatch_or_missing");

  const noEvidence = runG1FormalDiff(formalInput({ bwh: buildExport({ evidence: null }), e4: buildExport({ evidence: null }) }));
  assert.equal(noEvidence.exitCode, 2);
  assert.equal(noEvidence.error.code, "cutoff_evidence_missing");

  const evMismatch = runG1FormalDiff({
    formal: false,
    bwh: buildExport(),
    e4: buildExport({ evidence: { kind: "snapshot", snapshot_id: "s2s-d1-freeze-20261127-r1" } }),
  });
  assert.equal(evMismatch.exitCode, 2);
  assert.equal(evMismatch.error.code, "cutoff_evidence_mismatch");
});

test("HWM mismatch voids the run (exit 2); matching HWM passes", () => {
  const { bwh, e4 } = formalPassFixture();
  const badHwm = hwmFor(bwh);
  badHwm[G1_DEVIATION_PARENT_TABLE] = 1; // BWH actually has 2 rows here
  const badEvidence = { kind: "hwm", hwm: badHwm };
  bwh.cutoff_evidence = { ...badEvidence };
  e4.cutoff_evidence = { ...badEvidence };
  const bad = runG1FormalDiff(formalInput({
    bwh, e4,
    interfaceEvidence: buildInterfaceEvidence(e4, { cutoffEvidence: { ...badEvidence } }),
    agentEvidence: buildAgentEvidence(bwh, { applyOps: 0 }),
  }));
  assert.equal(bad.exitCode, 2);
  assert.equal(bad.error.code, "hwm_export_count_mismatch");
  assert.equal(bad.error.detail.tables[0].table, G1_DEVIATION_PARENT_TABLE);
  const goodFixture = formalPassFixture();
  const good = runG1FormalDiff(formalInput(goodFixture));
  assert.equal(good.exitCode, 0);
});

test("fourth unapproved quote: exit 1, approved stays 4", () => {
  const { bwh, e4 } = formalPassFixture();
  const extra = quoteRow(4);
  extra.pk.quote_ref = "SYNTH-QUOTE-9";
  addRow(bwh, G1_DEVIATION_QUOTES_TABLE, extra);
  // The mutation changes BWH row counts, so repoint the run at snapshot
  // evidence (the HWM fixture would void it for count reasons instead).
  bwh.cutoff_evidence = { ...SNAPSHOT };
  e4.cutoff_evidence = { ...SNAPSHOT };
  // The agent evidence must match the mutated diff (1 unapproved insert).
  const { exitCode, report } = runG1FormalDiff(formalInput({
    bwh, e4,
    interfaceEvidence: buildInterfaceEvidence(e4),
    agentEvidence: buildAgentEvidence(bwh, { applyOps: 1 }),
  }));
  assert.equal(exitCode, 1);
  assert.equal(report.verdict, "DIFFERENCES");
  assert.equal(report.layers.data.approved_deviation_rows_total, 4);
  assert.equal(report.layers.data.unapproved_bwh_only, 1);
  assert.equal(report.layers.agent.verdict, "PASS");
});

test("parent status changed: no exemption at all, exit 1", () => {
  const { bwh, e4, interfaceEvidence, agentEvidence } = formalPassFixture();
  tableEntry(bwh, G1_DEVIATION_PARENT_TABLE).rows[1].fields.status = "scheduled";
  const { exitCode, report } = runG1FormalDiff(formalInput({ bwh, e4, interfaceEvidence, agentEvidence }));
  assert.equal(exitCode, 1);
  assert.equal(report.layers.data.verdict, "FAIL");
  assert.equal(report.layers.data.approved_deviation_rows_total, 0);
  assert.equal(report.layers.data.unapproved_bwh_only, 4);
});

test("quote parent ref changed: that quote is not exempt, exit 1", () => {
  const { bwh, e4, interfaceEvidence, agentEvidence } = formalPassFixture();
  tableEntry(bwh, G1_DEVIATION_QUOTES_TABLE).rows[1].fields.cancels_switch_ref = "SYNTH-OTHER";
  const { exitCode, report } = runG1FormalDiff(formalInput({ bwh, e4, interfaceEvidence, agentEvidence }));
  assert.equal(exitCode, 1);
  assert.equal(report.layers.data.approved_deviation_rows_total, 3);
  assert.equal(report.layers.data.unapproved_bwh_only, 1);
});

test("same quote_ref in platform_coin_commerce_quotes is NOT exempt (table gating)", () => {
  const { bwh, e4 } = formalPassFixture();
  const row = synthRow("platform_coin_commerce_quotes", 7);
  row.pk.quote_ref = "SYNTH-QUOTE-1";
  addRow(bwh, "platform_coin_commerce_quotes", row);
  // Repoint at snapshot evidence: the added row changes BWH counts, and
  // the HWM fixture would void the run for count reasons instead.
  bwh.cutoff_evidence = { ...SNAPSHOT };
  e4.cutoff_evidence = { ...SNAPSHOT };
  const { exitCode, report } = runG1FormalDiff(formalInput({
    bwh, e4,
    interfaceEvidence: buildInterfaceEvidence(e4),
    agentEvidence: buildAgentEvidence(bwh, { applyOps: 1 }),
  }));
  assert.equal(exitCode, 1);
  assert.equal(report.layers.data.approved_deviation_rows_total, 4);
  assert.equal(report.layers.data.unapproved_bwh_only, 1);
});

test("parent absent: quotes lose their exemption (h8 shape), exit 1", () => {
  const bwh = buildExport({
    mutate(exp) {
      addRow(exp, G1_DEVIATION_QUOTES_TABLE, quoteRow(1));
      addRow(exp, G1_DEVIATION_QUOTES_TABLE, quoteRow(2));
      addRow(exp, G1_DEVIATION_QUOTES_TABLE, quoteRow(3));
    },
  });
  const { exitCode, report } = runG1FormalDiff(formalInput({
    bwh, e4: buildExport(),
    interfaceEvidence: buildInterfaceEvidence(buildExport()),
    agentEvidence: buildAgentEvidence(bwh),
  }));
  assert.equal(exitCode, 1);
  assert.equal(report.layers.data.approved_deviation_rows_total, 0);
  assert.equal(report.layers.data.unapproved_bwh_only, 3);
});

test("formal + --tables subset is PARTIAL, never PASS", () => {
  const subset = ["platform_accounts", "platform_portal_sessions"];
  const bwh = buildFormalBwh();
  const e4 = buildExport();
  const { exitCode, report } = runG1FormalDiff({
    formal: true, bwh, e4,
    tables: subset,
    approvedDeviations: MANIFEST, manifestSha: MANIFEST_SHA, expectedManifestSha: MANIFEST_SHA,
    interfaceEvidence: buildInterfaceEvidence(e4, { tables: subset }),
    agentEvidence: buildAgentEvidence(bwh, { tables: subset }),
  });
  assert.equal(exitCode, 1);
  assert.equal(report.verdict, "PARTIAL");
  assert.equal(report.acceptance_evidence, false);
  assert.equal(report.layers.data.verdict, "PARTIAL");
  // ...tables listing all 30 in spot-check counts as full scope.
  const spot = runG1FormalDiff({
    formal: false, bwh: buildExport(), e4: buildExport(), tables: [...G1_TABLE_NAMES],
  });
  assert.equal(spot.exitCode, 0);
  assert.equal(spot.report.verification_scope, "full");
});

test("interface layer: digest / row-count / receipts-path / missing-read failures", () => {
  const { bwh, e4 } = formalPassFixture();
  const base = () => formalInput({
    bwh, e4,
    interfaceEvidence: buildInterfaceEvidence(e4),
    agentEvidence: buildAgentEvidence(bwh),
  });
  // Digest mismatch on one table.
  const badDigest = base();
  badDigest.interfaceEvidence.reads[0].digest = "0".repeat(64);
  const r1 = runG1FormalDiff(badDigest);
  assert.equal(r1.exitCode, 1);
  assert.equal(r1.report.verdict, "FAIL");
  assert.equal(r1.report.layers.interface.verdict, "FAIL");
  assert.equal(r1.report.layers.interface.failures[0].code, "interface_digest_mismatch");
  // Row-count mismatch.
  const badCount = base();
  badCount.interfaceEvidence.reads[0].row_count += 1;
  const r2 = runG1FormalDiff(badCount);
  assert.equal(r2.report.layers.interface.failures[0].code, "interface_row_count_mismatch");
  // Receipts table must be read via the D1 API, never a Worker GET route.
  const badPath = base();
  const receipts = badPath.interfaceEvidence.reads.find((r) => r.table === "platform_edge_apply_receipts");
  receipts.path = "worker-route";
  receipts.route = "/v1/agent/receipts";
  const r3 = runG1FormalDiff(badPath);
  assert.equal(r3.report.layers.interface.failures[0].code, "interface_receipts_path");
  // A missing read fails the layer.
  const missing = base();
  missing.interfaceEvidence.reads = missing.interfaceEvidence.reads.slice(1);
  const r4 = runG1FormalDiff(missing);
  assert.equal(r4.report.layers.interface.failures[0].code, "interface_read_missing");
});

test("formal mode without interface/agent evidence: exit 2", () => {
  const { bwh, e4 } = formalPassFixture();
  const noInterface = runG1FormalDiff(formalInput({ bwh, e4, agentEvidence: buildAgentEvidence(bwh) }));
  assert.equal(noInterface.exitCode, 2);
  assert.equal(noInterface.error.code, "interface_evidence_missing");
  const noAgent = runG1FormalDiff(formalInput({ bwh, e4, interfaceEvidence: buildInterfaceEvidence(e4) }));
  assert.equal(noAgent.exitCode, 2);
  assert.equal(noAgent.error.code, "agent_evidence_missing");
  const noManifest = runG1FormalDiff({
    formal: true, bwh, e4,
    interfaceEvidence: buildInterfaceEvidence(e4), agentEvidence: buildAgentEvidence(bwh),
  });
  assert.equal(noManifest.exitCode, 2);
  assert.equal(noManifest.error.code, "approved_deviations_manifest_missing");
});

test("agent layer: unexpected writes, ops mismatch, fetch digest, receipt count", () => {
  const { bwh, e4, interfaceEvidence } = formalPassFixture();
  const base = (agentEvidence) => formalInput({ bwh, e4, interfaceEvidence, agentEvidence });
  const writes = runG1FormalDiff(base(buildAgentEvidence(bwh, { unexpectedWrites: 1 })));
  assert.equal(writes.report.layers.agent.failures[0].code, "agent_unexpected_writes");
  assert.equal(writes.report.verdict, "FAIL");
  const ops = runG1FormalDiff(base(buildAgentEvidence(bwh, { applyOps: 2 })));
  assert.equal(ops.report.layers.agent.failures[0].code, "agent_apply_ops_mismatch");
  const fetch = buildAgentEvidence(bwh);
  fetch.loop.fetch_digest = "0".repeat(64);
  const r3 = runG1FormalDiff(base(fetch));
  assert.equal(r3.report.layers.agent.failures[0].code, "agent_fetch_digest_mismatch");
  const receipts = buildAgentEvidence(bwh, { applyOps: 0, receiptCount: 1 });
  const r4 = runG1FormalDiff(base(receipts));
  assert.equal(r4.report.layers.agent.failures[0].code, "agent_receipt_count_mismatch");
});

test("agent layer agrees with a real unapproved delta (ops == diffs)", () => {
  const bwh = buildExport({
    mutate(exp) { addRow(exp, "platform_portal_sessions", synthRow("platform_portal_sessions", 1)); },
  });
  const e4 = buildExport({
    mutate(exp) { tableEntry(exp, "platform_accounts").rows[0].fields.status = "SYNTH-CHANGED"; },
  });
  // Expected ops: 1 insert (sessions) + 1 update (accounts value mismatch).
  const { exitCode, report } = runG1FormalDiff({
    formal: false, bwh, e4,
    agentEvidence: buildAgentEvidence(bwh, { applyOps: 2 }),
  });
  assert.equal(exitCode, 1);
  assert.equal(report.verdict, "DIFFERENCES");
  assert.equal(report.layers.agent.verdict, "PASS");
});

test("EXT column aborts with exit 3 and no report", () => {
  const bwh = buildExport({
    mutate(exp) { tableEntry(exp, "platform_accounts").rows[0].fields.encrypted_totp_secret = "SYNTH-X"; },
  });
  const { exitCode, report, error } = runG1FormalDiff({ formal: false, bwh, e4: buildExport() });
  assert.equal(exitCode, 3);
  assert.equal(report, undefined);
  assert.equal(error.code, "ext_column_detected");
  assert.equal(error.detail.table, "platform_accounts");
  assert.equal(error.detail.column, "encrypted_totp_secret");
});

test("duplicate PK and malformed rows are counted, never silently matched", () => {
  const bwh = buildExport({
    mutate(exp) { addRow(exp, "platform_accounts", synthRow("platform_accounts", 0)); },
  });
  const dup = runG1FormalDiff({ formal: false, bwh, e4: buildExport() });
  assert.equal(dup.exitCode, 1);
  assert.equal(dup.report.layers.data.per_table
    .find((s) => s.table === "platform_accounts").duplicate_pk_bwh, 1);
  const bad = buildExport({
    mutate(exp) { tableEntry(exp, "platform_accounts").rows[0].pk.id = null; },
  });
  const malformedFormal = runG1FormalDiff(formalInput({ bwh: bad, e4: buildExport() }));
  assert.equal(malformedFormal.exitCode, 2);
  assert.equal(malformedFormal.error.code, "malformed_row");
  const malformedSpot = runG1FormalDiff({ formal: false, bwh: bad, e4: buildExport() });
  assert.equal(malformedSpot.exitCode, 1);
  assert.equal(malformedSpot.report.layers.data.total_malformed_rows, 1);
});

test("manifest SHA mismatch and malformed manifest are exit 2", () => {
  const { bwh, e4, interfaceEvidence, agentEvidence } = formalPassFixture();
  const control = runG1FormalDiff(formalInput({
    bwh, e4, interfaceEvidence, agentEvidence,
    manifest: MANIFEST,
  }));
  assert.equal(control.exitCode, 0); // control: matching SHA passes
  const bad = formalInput({ bwh, e4, interfaceEvidence, agentEvidence });
  bad.expectedManifestSha = "0".repeat(64);
  const r1 = runG1FormalDiff(bad);
  assert.equal(r1.exitCode, 2);
  assert.equal(r1.error.code, "approved_manifest_sha_mismatch");
  const wrongShape = formalInput({ bwh, e4, interfaceEvidence, agentEvidence });
  wrongShape.approvedDeviations = {
    ...MANIFEST,
    approved_quotes: { ...MANIFEST.approved_quotes, quote_refs: ["SYNTH-QUOTE-1"] },
  };
  wrongShape.manifestSha = createHash("sha256").update(JSON.stringify(wrongShape.approvedDeviations)).digest("hex");
  wrongShape.expectedManifestSha = wrongShape.manifestSha;
  const r2 = runG1FormalDiff(wrongShape);
  assert.equal(r2.exitCode, 2);
  assert.equal(r2.error.code, "approved_manifest_invalid");
});

test("unknown table in an export is refused (exit 2)", () => {
  const bwh = buildExport({
    mutate(exp) { exp.tables.push({ table: "platform_usage_samples", rows: [] }); },
  });
  const { exitCode, error } = runG1FormalDiff({ formal: false, bwh, e4: buildExport() });
  assert.equal(exitCode, 2);
  assert.equal(error.code, "unknown_table_in_export");
});

test("DEFER column in an export is ignored and named, not compared", () => {
  const bwh = buildExport({
    mutate(exp) {
      tableEntry(exp, "platform_edge_agent_leases").rows[0].fields.released_at = "SYNTH-DIFFERENT";
    },
  });
  const { exitCode, report } = runG1FormalDiff({ formal: false, bwh, e4: buildExport() });
  assert.equal(exitCode, 0);
  const leases = report.layers.data.per_table.find((s) => s.table === "platform_edge_agent_leases");
  assert.deepEqual(leases.ignored_columns, ["released_at"]);
});

test("CLI smoke: formal pass on temp files, desensitized stdout, empty stdout on error", () => {
  const dir = mkdtempSync(join(tmpdir(), "g1-cli-"));
  try {
    const { bwh, e4, interfaceEvidence, agentEvidence } = formalPassFixture();
    const manifestPath = join(dir, "manifest.json");
    const bwhPath = join(dir, "bwh.json");
    const e4Path = join(dir, "e4.json");
    const interfacePath = join(dir, "interface.json");
    const agentPath = join(dir, "agent.json");
    const outPath = join(dir, "report.json");
    writeFileSync(manifestPath, JSON.stringify(MANIFEST));
    writeFileSync(bwhPath, JSON.stringify(bwh));
    writeFileSync(e4Path, JSON.stringify(e4));
    writeFileSync(interfacePath, JSON.stringify(interfaceEvidence));
    writeFileSync(agentPath, JSON.stringify(agentEvidence));
    const ok = spawnSync(process.execPath, [TOOL_PATH,
      "--bwh", bwhPath, "--e4", e4Path, "--formal",
      "--approved-deviations", manifestPath, "--expected-manifest-sha", MANIFEST_SHA,
      "--interface-evidence", interfacePath, "--agent-evidence", agentPath,
      "--out", outPath,
    ], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    const report = JSON.parse(ok.stdout);
    assert.equal(report.verdict, "PASS");
    assert.equal(report.acceptance_evidence, true);
    assert.ok(!ok.stdout.includes("SYNTH"), "CLI stdout leaks synthetic identifiers");
    assert.deepEqual(JSON.parse(readFileSync(outPath, "utf8")), report);
    assert.match(ok.stderr, /verdict=PASS/);
    // Error case: stdout stays empty, stderr carries the error code.
    const emptyPath = join(dir, "empty.json");
    writeFileSync(emptyPath, JSON.stringify({ cutoff: CUTOFF, cutoff_evidence: { ...SNAPSHOT }, tables: [] }));
    const bad = spawnSync(process.execPath, [TOOL_PATH,
      "--bwh", emptyPath, "--e4", emptyPath, "--formal",
      "--approved-deviations", manifestPath, "--expected-manifest-sha", MANIFEST_SHA,
    ], { encoding: "utf8" });
    assert.equal(bad.status, 2);
    assert.equal(bad.stdout, "");
    assert.match(bad.stderr, /missing_tables_formal/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- E2 (FL-ENGINEERING-CLOSURE-002): incremental catch-up, repeat runs,
// exception recovery. The G-1 tool itself is read-only: it derives the
// delta and the expected apply ops, it never applies them. These tests
// prove the delta it derives is closable by incremental catch-up: apply
// the derived ops to the E4 export and the same-cutoff re-run passes.

function deriveApplyPlan(bwh, e4) {
  // Independent in-test differ (pk key + compare columns only, same
  // rule as the tool): BWH-only -> insert, E4-only -> delete, same pk
  // with different compare columns -> update. Approved rows are not
  // special-cased here; the fixture below carries no approved rows.
  const plan = [];
  const keyOf = (table, row) => JSON.stringify(G1_TABLES[table].pk.map((c) => row.pk[c]));
  const compareFields = (table, row) => {
    const out = {};
    for (const column of G1_TABLES[table].columns) out[column] = row.fields[column] ?? null;
    return out;
  };
  for (const entry of bwh.tables) {
    const table = entry.table;
    const e4Entry = e4.tables.find((x) => x.table === table);
    const e4ByKey = new Map(e4Entry.rows.map((row) => [keyOf(table, row), row]));
    for (const row of entry.rows) {
      const match = e4ByKey.get(keyOf(table, row));
      if (!match) plan.push({ kind: "insert", table, pk: row.pk, after: row });
      else if (canonical(compareFields(table, row)) !== canonical(compareFields(table, match))) {
        plan.push({ kind: "update", table, pk: row.pk, after: row });
      }
    }
    const bwhKeys = new Set(entry.rows.map((row) => keyOf(table, row)));
    for (const row of e4Entry.rows) {
      if (!bwhKeys.has(keyOf(table, row))) plan.push({ kind: "delete", table, pk: row.pk });
    }
  }
  return plan;
}

function applyPlan(e4, plan) {
  const out = JSON.parse(JSON.stringify(e4));
  const keyOf = (table, row) => JSON.stringify(G1_TABLES[table].pk.map((c) => row.pk[c]));
  for (const op of plan) {
    const entry = out.tables.find((x) => x.table === op.table);
    if (op.kind === "insert") entry.rows.push(JSON.parse(JSON.stringify(op.after)));
    else if (op.kind === "delete") {
      entry.rows = entry.rows.filter((row) => keyOf(op.table, row) !== JSON.stringify(G1_TABLES[op.table].pk.map((c) => op.pk[c])));
    } else if (op.kind === "update") {
      const row = entry.rows.find((r) => keyOf(op.table, r) === JSON.stringify(G1_TABLES[op.table].pk.map((c) => op.pk[c])));
      row.fields = JSON.parse(JSON.stringify(op.after.fields));
    }
  }
  return out;
}

test("E2 incremental catch-up: derived ops close the diff, same-cutoff re-run passes", () => {
  const bwh = buildExport({
    mutate(exp) { addRow(exp, "platform_portal_sessions", synthRow("platform_portal_sessions", 1)); },
  });
  const e4 = buildExport({
    mutate(exp) {
      addRow(exp, "platform_accounts", synthRow("platform_accounts", 1));
      tableEntry(exp, "platform_coin_commerce_quotes").rows[0].fields.status = "SYNTH-CHANGED";
    },
  });
  const before = runG1FormalDiff({
    formal: false, bwh, e4,
    agentEvidence: buildAgentEvidence(bwh, { applyOps: 3 }),
  });
  assert.equal(before.exitCode, 1);
  assert.equal(before.report.verdict, "DIFFERENCES");
  assert.equal(before.report.layers.data.unapproved_bwh_only, 1);
  assert.equal(before.report.layers.data.unapproved_e4_only, 1);
  assert.equal(before.report.layers.data.total_value_mismatch_rows, 1);
  assert.equal(before.report.layers.agent.verdict, "PASS", "expected ops == derived delta (3)");

  const plan = deriveApplyPlan(bwh, e4);
  assert.equal(plan.length, 3);
  assert.deepEqual(plan.map((op) => `${op.kind}:${op.table}`).sort(), [
    "delete:platform_accounts",
    "insert:platform_portal_sessions",
    "update:platform_coin_commerce_quotes",
  ], "deletion is identified explicitly as a delete op for the E4-only row");
  const caughtUp = applyPlan(e4, plan);
  assert.equal(caughtUp.cutoff, bwh.cutoff, "catch-up re-runs at the same cutoff");
  const after = runG1FormalDiff({ formal: false, bwh, e4: caughtUp });
  assert.equal(after.exitCode, 0, JSON.stringify(after.report ?? after.error));
  assert.equal(after.report.verdict, "PASS");
  assert.equal(after.report.layers.data.unapproved_bwh_only, 0);
  assert.equal(after.report.layers.data.unapproved_e4_only, 0);
  assert.equal(after.report.layers.data.total_value_mismatch_rows, 0);
});

test("E2 repeated execution: same inputs give identical verdicts and reports", () => {
  const { bwh, e4, interfaceEvidence, agentEvidence } = formalPassFixture();
  const first = runG1FormalDiff(formalInput({ bwh, e4, interfaceEvidence, agentEvidence }));
  const second = runG1FormalDiff(formalInput({
    bwh: JSON.parse(JSON.stringify(bwh)),
    e4: JSON.parse(JSON.stringify(e4)),
    interfaceEvidence: JSON.parse(JSON.stringify(interfaceEvidence)),
    agentEvidence: JSON.parse(JSON.stringify(agentEvidence)),
  }));
  assert.equal(first.exitCode, 0);
  assert.equal(second.exitCode, 0);
  assert.deepEqual(second.report, first.report, "in-process repeat is byte-identical in structure");
  assert.deepEqual(second, first);

  const dir = mkdtempSync(join(tmpdir(), "g1-cli-repeat-"));
  try {
    const manifestPath = join(dir, "manifest.json");
    const bwhPath = join(dir, "bwh.json");
    const e4Path = join(dir, "e4.json");
    const interfacePath = join(dir, "interface.json");
    const agentPath = join(dir, "agent.json");
    writeFileSync(manifestPath, JSON.stringify(MANIFEST));
    writeFileSync(bwhPath, JSON.stringify(bwh));
    writeFileSync(e4Path, JSON.stringify(e4));
    writeFileSync(interfacePath, JSON.stringify(interfaceEvidence));
    writeFileSync(agentPath, JSON.stringify(agentEvidence));
    const runCli = (outName) => spawnSync(process.execPath, [TOOL_PATH,
      "--bwh", bwhPath, "--e4", e4Path, "--formal",
      "--approved-deviations", manifestPath, "--expected-manifest-sha", MANIFEST_SHA,
      "--interface-evidence", interfacePath, "--agent-evidence", agentPath,
      "--out", join(dir, outName),
    ], { encoding: "utf8" });
    const run1 = runCli("report1.json");
    const run2 = runCli("report2.json");
    assert.equal(run1.status, 0, run1.stderr);
    assert.equal(run2.status, 0, run2.stderr);
    assert.equal(run2.stdout, run1.stdout, "CLI repeat stdout is identical");
    assert.equal(
      readFileSync(join(dir, "report2.json"), "utf8"),
      readFileSync(join(dir, "report1.json"), "utf8"),
      "CLI repeat report file is identical",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("E2 exception recovery: truncated input fails closed, the next valid run passes", () => {
  const dir = mkdtempSync(join(tmpdir(), "g1-cli-recover-"));
  try {
    const { bwh, e4, interfaceEvidence, agentEvidence } = formalPassFixture();
    const manifestPath = join(dir, "manifest.json");
    const bwhPath = join(dir, "bwh.json");
    const e4Path = join(dir, "e4.json");
    const interfacePath = join(dir, "interface.json");
    const agentPath = join(dir, "agent.json");
    writeFileSync(manifestPath, JSON.stringify(MANIFEST));
    writeFileSync(e4Path, JSON.stringify(e4));
    writeFileSync(interfacePath, JSON.stringify(interfaceEvidence));
    writeFileSync(agentPath, JSON.stringify(agentEvidence));
    const args = [
      "--bwh", bwhPath, "--e4", e4Path, "--formal",
      "--approved-deviations", manifestPath, "--expected-manifest-sha", MANIFEST_SHA,
      "--interface-evidence", interfacePath, "--agent-evidence", agentPath,
    ];
    const full = JSON.stringify(bwh);
    writeFileSync(bwhPath, full.slice(0, Math.floor(full.length / 2)));
    const broken = spawnSync(process.execPath, [TOOL_PATH, ...args], { encoding: "utf8" });
    assert.equal(broken.status, 2, broken.stderr);
    assert.equal(broken.stdout, "", "error run emits no report on stdout");
    writeFileSync(bwhPath, full);
    const recovered = spawnSync(process.execPath, [TOOL_PATH, ...args], { encoding: "utf8" });
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.equal(JSON.parse(recovered.stdout).verdict, "PASS");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
