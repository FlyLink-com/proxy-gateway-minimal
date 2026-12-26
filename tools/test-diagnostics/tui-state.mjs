// Pure live-test state for the terminal UI.
//
// The state machine consumes TAP events (tap-events.mjs) and nothing else:
// no I/O, no timers, no guessing. Rows exist only for tests TAP actually
// announced; a pending test has no name until its `# Subtest:` line, so
// pending is a count, never a fabricated row. Counters shown while a run
// is in flight come from the rows (depth-0 results); once Node prints a
// `# tests / # pass / ...` summary, the summary counters (all depths,
// the same numbers the offline verifier checks) take over. The plan
// (`1..N`, top level) is the only progress denominator; before it
// arrives progress is indeterminate by design.
//
// Row pairing is by test NAME within the current TAP section, not by
// arrival order: Node runs test files concurrently, so its TAP stream can
// print results out of numeric order and can print a `# Subtest:` header
// after its own result line. Arrival-order pairing mis-assigns names in
// both cases (a stale running row gets the next result, and a late header
// opens a phantom row that never closes). A result therefore closes the
// most recent running row with the same name, or opens its own row when
// none is running; a header that arrives after its result attaches to
// that already-completed row instead of opening a duplicate. Rows carry
// their section so a result from one section can never close a row left
// running by the previous section.
//
// Module honesty (task book section 5): only the module this session runs
// gets a live status. Worker and Agent are `pending` ("not started in
// this session") until actually run. Migration is always `manual` and
// Integration always `not_run`: they have no executable module here, and
// must never be shown as passed, failed, or pending-to-run.
export const MODULE_ORDER = ["server", "worker", "agent", "migration", "integration"];

const MODULE_META = {
  server: { label: "Server / SQLite", command: "npm test" },
  worker: { label: "Worker / D1 (local Miniflare)", command: "npm --prefix workers/control-plane test" },
  agent: { label: "Agent protocol", command: "node --test server/tests/agent-g4-contract.test.mjs" },
  migration: { label: "Migration / reconciliation", command: "Run the exact authorized local synthetic suite from its PR or runbook." },
  integration: { label: "BWH / Worker / Agent joint validation", command: "Use the Worker suite or the pinned synthetic rehearsal receipt; do not run a remote rehearsal here." },
};

export function moduleMeta(id) {
  return MODULE_META[id];
}

export function createLiveState({ module, label, command, branch, sha, node, startedAtMs = Date.now(), expectedSections = 1 }) {
  return {
    module,
    label: label ?? MODULE_META[module]?.label ?? module,
    command: command ?? MODULE_META[module]?.command ?? "",
    branch: branch ?? "",
    sha: sha ?? "",
    node: node ?? "",
    startedAtMs,
    nowMs: startedAtMs,
    status: "running", // running | passed | failed | unverified | interrupted
    verdict: null, // inspectTap verdict once the run ends
    exitCode: null,
    signal: null,
    bailout: false,
    tests: [], // depth-0 rows only: { seq, index, name, status, durationMs, lineNumber, failure, headerSeen, section }
    suites: 0,
    resultsSeen: 0, // depth-0 result lines seen; the progress numerator
    section: 0, // current TAP section (incremented on section-start)
    droppedSuiteNames: new Set(), // suite rows already dropped; a late header for one opens nothing
    expectedSections,
    plannedSections: new Set(),
    planTotal: null, // sum of top-level plans across sections
    totals: { tests: null, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0, running: 0 },
    rows: { pass: 0, fail: 0, skipped: 0, todo: 0, cancelled: 0 },
    durationMs: null,
    failures: [], // seq numbers of failed rows, in arrival order
    selectedFailure: 0,
    selectedRow: 0,
    expandedSeq: null,
    showLog: false,
    logTail: [],
    viewedModule: module, // Tab cycles which module the list shows
  };
}

export function applyTapEvent(state, event, nowMs = Date.now()) {
  state.nowMs = nowMs;
  switch (event.type) {
    case "section-start": {
      state.section++;
      return state;
    }
    case "test-start": {
      if (event.depth !== 0) return state;
      const section = event.section ?? state.section;
      // A result can arrive before its `# Subtest:` header under
      // concurrent Node TAP output. That early result already created a
      // completed row with headerSeen false; the late header belongs to
      // it, not to a new row. Same for a suite row already dropped.
      const late = [...state.tests].reverse().find((t) => t.status !== "running" && t.headerSeen === false && t.section === section && t.name === event.name);
      if (late) { late.headerSeen = true; return state; }
      if (state.droppedSuiteNames.has(event.name)) return state;
      state.tests.push({ seq: state.tests.length + 1, index: null, name: event.name, status: "running", durationMs: null, lineNumber: event.line, failure: null, startedMs: nowMs, headerSeen: true, section });
      state.totals.running++;
      state.selectedRow = state.tests.length - 1;
      return state;
    }
    case "test-result": {
      if (event.depth !== 0) return state;
      const section = event.section ?? state.section;
      state.resultsSeen++;
      // Match by name within the current section. Arrival order alone
      // mis-pairs when Node prints results out of numeric order.
      let row = [...state.tests].reverse().find((t) => t.status === "running" && t.section === section && t.name === event.name);
      if (!row) {
        row = { seq: state.tests.length + 1, index: event.index, name: event.name, status: "running", durationMs: null, lineNumber: event.line, failure: null, startedMs: nowMs, headerSeen: false, section };
        state.tests.push(row);
        state.totals.running++;
      }
      row.index = event.index;
      row.name = event.name;
      if (event.directive === "skip") row.status = "skipped";
      else if (event.directive === "todo") row.status = "todo";
      else row.status = event.ok ? "passed" : "failed";
      state.rows[row.status === "passed" ? "pass" : row.status === "failed" ? "fail" : row.status]++;
      state.totals.running--;
      if (row.status === "failed") state.failures.push(row.seq);
      return state;
    }
    case "test-detail": {
      if (event.depth !== 0) return state;
      const section = event.section ?? state.section;
      // Indices repeat across sections; match the most recent row in
      // this section, not the first row with that index overall.
      const row = [...state.tests].reverse().find((t) => t.section === section && t.index === event.index);
      if (!row) return state;
      if (event.isSuite) {
        // A suite wrapper is not a test: drop its row, count it separately.
        state.rows[row.status === "passed" ? "pass" : row.status === "failed" ? "fail" : row.status]--;
        state.tests = state.tests.filter((t) => t !== row);
        state.droppedSuiteNames.add(row.name);
        state.suites++;
        state.tests.forEach((t, i) => { t.seq = i + 1; });
        state.failures = state.failures.filter((seq) => seq !== row.seq);
        return state;
      }
      if (event.durationMs !== null && event.durationMs !== undefined) row.durationMs = event.durationMs;
      else if (row.startedMs !== undefined) row.durationMs = nowMs - row.startedMs;
      if (event.failure) row.failure = event.failure;
      return state;
    }
    case "plan": {
      if (event.depth !== 0) return state;
      const section = event.section ?? state.section;
      if (state.plannedSections.has(section)) return state;
      state.plannedSections.add(section);
      state.planTotal = (state.planTotal ?? 0) + event.total;
      return state;
    }
    case "summary": {
      // Authoritative counters (all depths), same numbers inspectTap checks.
      state.totals.tests = (state.totals.tests ?? 0) + event.counters.tests;
      state.totals.pass += event.counters.pass;
      state.totals.fail += event.counters.fail;
      state.totals.cancelled += event.counters.cancelled;
      state.totals.skipped += event.counters.skipped;
      state.totals.todo += event.counters.todo;
      state.suites += event.counters.suites;
      for (const key of Object.keys(state.rows)) state.rows[key] = 0;
      return state;
    }
    case "duration": {
      state.durationMs = event.ms;
      return state;
    }
    case "bailout": {
      state.bailout = true;
      return state;
    }
    default:
      return state;
  }
}

export function applyTick(state, nowMs = Date.now()) {
  state.nowMs = nowMs;
  return state;
}

// Use authoritative summaries for completed sections and stream the observed
// top-level counts from the current section until its summary arrives.
export function displayCounts(state) {
  return { tests: state.totals.tests, pass: state.totals.pass + state.rows.pass, fail: state.totals.fail + state.rows.fail,
    cancelled: state.totals.cancelled + state.rows.cancelled, skipped: state.totals.skipped + state.rows.skipped,
    todo: state.totals.todo + state.rows.todo, running: state.totals.running };
}

export function progressOf(state) {
  // Completed counts result lines seen, not rows on screen: suite
  // wrappers are dropped from the list but their results did arrive, so
  // counting rows would leave phantom "pending" tests at the end.
  const completed = state.resultsSeen;
  const running = state.tests.filter((t) => t.status === "running").length;
  if (!state.planTotal || state.plannedSections.size < state.expectedSections) {
    return { indeterminate: true, total: null, completed, running, pending: null, pct: null };
  }
  const pending = Math.max(0, state.planTotal - completed - running);
  return { indeterminate: false, total: state.planTotal, completed, running, pending, pct: Math.floor((completed * 100) / state.planTotal) };
}

export function finishLiveState(state, { exitCode, signal, verdict }) {
  state.exitCode = exitCode;
  state.signal = signal ?? null;
  state.verdict = verdict ?? null;
  if (signal) state.status = "interrupted";
  else if (verdict === "passed") state.status = "passed";
  // "unverified" (and "no_tests_passed") is not a failure: exit code 0
  // with zero failed tests must never render as Failed. It is its own
  // status, shown in amber, until the evidence proves a pass.
  else if (verdict === "unverified" || verdict === "no_tests_passed") state.status = "unverified";
  else state.status = "failed";
  return state;
}

export function moduleSummaries(state) {
  return MODULE_ORDER.map((id) => {
    if (id === "migration") return { id, label: MODULE_META.migration.label, status: "manual", detail: "runbook only", counts: null };
    if (id === "integration") return { id, label: MODULE_META.integration.label, status: "not_run", detail: "evidence required", counts: null };
    if (id !== state.module) return { id, label: MODULE_META[id].label, status: "pending", detail: "not started in this session", counts: null };
    const p = progressOf(state);
    const counts = displayCounts(state);
    return { id, label: MODULE_META[id].label, status: state.status === "running" ? "running" : state.status,
      detail: `${p.completed}${p.total === null ? "" : ` / ${p.total}`} · ${counts.pass} passed · ${counts.fail} failed`,
      counts: { total: p.total, completed: p.completed, pass: counts.pass, fail: counts.fail } };
  });
}

export function selectFailure(state, index = state.selectedFailure) {
  if (!state.failures.length) return null;
  const safe = Math.max(0, Math.min(index, state.failures.length - 1));
  state.selectedFailure = safe;
  const seq = state.failures[safe];
  return state.tests.find((t) => t.seq === seq) ?? null;
}

export function moveRowSelection(state, delta) {
  if (!state.tests.length) return state;
  state.selectedRow = Math.max(0, Math.min(state.selectedRow + delta, state.tests.length - 1));
  return state;
}

export function cycleViewedModule(state) {
  const at = MODULE_ORDER.indexOf(state.viewedModule);
  state.viewedModule = MODULE_ORDER[(at + 1) % MODULE_ORDER.length];
  return state;
}
