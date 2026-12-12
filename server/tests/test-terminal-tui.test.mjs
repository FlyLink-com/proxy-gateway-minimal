import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { parseTapText, createTapParser } from "../../tools/test-diagnostics/tap-events.mjs";
import { createLiveState, applyTapEvent, applyTick, cycleViewedModule, displayCounts, finishLiveState, moduleSummaries, progressOf, selectFailure } from "../../tools/test-diagnostics/tui-state.mjs";
import { renderFrame } from "../../tools/test-diagnostics/tui-render.mjs";
import { runModuleLive } from "../../tools/test-diagnostics/live-run.mjs";
import { inspectTap, runModule } from "../../tools/test-diagnostics/diagnose.mjs";

const CLI = fileURLToPath(new URL("../../tools/test-diagnostics/diagnose.mjs", import.meta.url));
const SHA = "d".repeat(40);

const FLAT_TAP = [
  "TAP version 13",
  "# Subtest: auth login",
  "ok 1 - auth login",
  "  ---",
  "  duration_ms: 42.1",
  "  type: 'test'",
  "  ...",
  "# Subtest: auth reject",
  "ok 2 - auth reject",
  "  ---",
  "  duration_ms: 38.0",
  "  type: 'test'",
  "  ...",
  "# Subtest: user update",
  "not ok 3 - user update",
  "  ---",
  "  duration_ms: 63.5",
  "  type: 'test'",
  "  location: '/repo/server/tests/user.test.mjs:87:24'",
  "  failureType: 'testCodeFailure'",
  "  error: |-",
  "    Expected values to be strictly equal:",
  "    ",
  "    200 !== 201",
  "  code: 'ERR_ASSERTION'",
  "  name: 'AssertionError'",
  "  stack: |-",
  "    TestContext.<anonymous> (file:///repo/server/tests/user.test.mjs:87:24)",
  "    Test.run (node:internal/test_runner/test:1402:25)",
  "  ...",
  "# Subtest: skipped case",
  "ok 4 - skipped case # SKIP",
  "  ---",
  "  duration_ms: 0.3",
  "  type: 'test'",
  "  ...",
  "# Subtest: todo case",
  "not ok 5 - todo case # TODO",
  "  ---",
  "  duration_ms: 0.2",
  "  type: 'test'",
  "  ...",
  "1..5",
  "# tests 5",
  "# suites 0",
  "# pass 2",
  "# fail 1",
  "# cancelled 0",
  "# skipped 1",
  "# todo 1",
  "# duration_ms 10",
  "",
].join("\n");

const NESTED_TAP = [
  "TAP version 13",
  "# Subtest: user update",
  "not ok 1 - user update",
  "  ---",
  "  duration_ms: 2.5",
  "  type: 'test'",
  "  location: '/tmp/probe/fail.test.mjs:3:1'",
  "  failureType: 'testCodeFailure'",
  "  error: 'boom'",
  "  code: 'ERR_TEST_FAILURE'",
  "  stack: |-",
  "    TestContext.<anonymous> (file:///tmp/probe/fail.test.mjs:3:48)",
  "  ...",
  "# Subtest: outer",
  "    # Subtest: inner pass",
  "    ok 1 - inner pass",
  "      ---",
  "      duration_ms: 0.25",
  "      type: 'test'",
  "      ...",
  "    # Subtest: inner fail",
  "    not ok 2 - inner fail",
  "      ---",
  "      duration_ms: 0.16",
  "      type: 'test'",
  "      ...",
  "    1..2",
  "not ok 2 - outer",
  "  ---",
  "  duration_ms: 1.1",
  "  type: 'test'",
  "  location: '/tmp/probe/fail.test.mjs:6:1'",
  "  failureType: 'subtestsFailed'",
  "  error: '1 subtest failed'",
  "  code: 'ERR_TEST_FAILURE'",
  "  ...",
  "1..2",
  "# tests 4",
  "# suites 0",
  "# pass 1",
  "# fail 2",
  "# cancelled 0",
  "# skipped 0",
  "# todo 0",
  "# duration_ms 5",
  "",
].join("\n");

function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
}

function feedAll(state, text, nowMs = 1000) {
  for (const event of parseTapText(text)) applyTapEvent(state, event, nowMs);
  return state;
}

function conceptState() {
  const state = createLiveState({
    module: "server", label: "Server / SQLite", command: "npm test",
    branch: "test/modular-diagnostics", sha: SHA, node: "v24.22.1",
    startedAtMs: Date.parse("2026-12-07T12:53:12Z"),
  });
  applyTick(state, Date.parse("2026-12-07T12:53:14.41Z"));
  const names = [
    "auth › should login successfully", "auth › reject invalid password",
    "user › create new user", "user › get user profile",
    "user › update user info", "user › delete user", "user › list users",
    "session › should create session", "session › should expire session",
    "api › health endpoint returns 200", "api › rejects unauthenticated",
    "diagnostics › writes offline report", "diagnostics › verifies evidence hash",
  ];
  const durations = [42, 38, 55, 47, 63, 44, 51, 44, 39, 36, 41, 58];
  for (let i = 0; i < 12; i++) {
    applyTapEvent(state, { type: "test-start", depth: 0, name: names[i], line: i * 2 + 2 }, 1000 + i);
    const result = { type: "test-result", depth: 0, index: i + 1, ok: i !== 4, name: names[i], directive: null, line: i * 2 + 3 };
    applyTapEvent(state, result, 1000 + i);
    const detail = { type: "test-detail", depth: 0, index: i + 1, durationMs: durations[i], isSuite: false, line: i * 2 + 4,
      failure: i === 4 ? { name: "AssertionError", message: "Expected values to be strictly equal:", code: "ERR_ASSERTION", location: "/repo/server/tests/user.test.mjs:87:24", stack: "" } : null };
    applyTapEvent(state, detail, 1000 + i);
  }
  applyTapEvent(state, { type: "test-start", depth: 0, name: names[12], line: 27 }, 2000);
  applyTapEvent(state, { type: "plan", depth: 0, total: 16, line: 28 }, 2000);
  return state;
}

// --- TAP event parser ---

test("TAP parser emits start, result, detail, plan and summary events in order", () => {
  const events = parseTapText(FLAT_TAP);
  assert.equal(events[0].type, "section-start");
  const starts = events.filter((e) => e.type === "test-start");
  assert.deepEqual(starts.map((e) => e.name), ["auth login", "auth reject", "user update", "skipped case", "todo case"]);
  const results = events.filter((e) => e.type === "test-result");
  assert.equal(results.length, 5);
  assert.equal(results[0].ok, true);
  assert.equal(results[2].ok, false);
  assert.equal(results[3].directive, "skip");
  assert.equal(results[4].directive, "todo");
  assert.equal(results[4].ok, false);
  const plan = events.find((e) => e.type === "plan");
  assert.equal(plan.total, 5);
  const summary = events.find((e) => e.type === "summary");
  assert.deepEqual(summary.counters, { tests: 5, pass: 2, fail: 1, cancelled: 0, skipped: 1, todo: 1, suites: 0 });
});

test("TAP parser captures failure detail: duration, error name, message and location", () => {
  const events = parseTapText(FLAT_TAP);
  const detail = events.find((e) => e.type === "test-detail" && e.index === 3);
  assert.equal(detail.durationMs, 63.5);
  assert.equal(detail.isSuite, false);
  assert.equal(detail.failure.name, "AssertionError");
  assert.equal(detail.failure.code, "ERR_ASSERTION");
  assert.equal(detail.failure.location, "/repo/server/tests/user.test.mjs:87:24");
  assert.match(detail.failure.message, /Expected values to be strictly equal/);
  assert.match(detail.failure.stack, /user\.test\.mjs:87:24/);
});

test("TAP parser is incremental: no plan event before the plan line arrives", () => {
  const parser = createTapParser();
  parser.write("TAP version 13\n# Subtest: first\nok 1 - first\n");
  assert.equal(parser.events.some((e) => e.type === "plan"), false);
  parser.write("1..1\n# tests 1\n");
  assert.equal(parser.events.find((e) => e.type === "plan").total, 1);
  assert.equal(parser.events.some((e) => e.type === "summary"), false);
  parser.end();
  assert.equal(parser.events.find((e) => e.type === "plan").total, 1);
});

test("TAP parser handles CRLF, split chunks and ANSI escapes", () => {
  const parser = createTapParser();
  const colored = FLAT_TAP.replaceAll("\n", "\r\n").replace("ok 1 - auth login", "\x1b[32mok 1 - auth login\x1b[0m");
  for (let i = 0; i < colored.length; i += 7) parser.write(colored.slice(i, i + 7));
  parser.end();
  const results = parser.events.filter((e) => e.type === "test-result");
  assert.equal(results.length, 5);
  assert.equal(results[0].name, "auth login");
  const summary = parser.events.find((e) => e.type === "summary");
  assert.equal(summary.counters.tests, 5);
});

test("TAP parser marks suite wrappers and reports bail out", () => {
  const suiteTap = [
    "TAP version 13",
    "# Subtest: suite name",
    "    ok 1 - inner",
    "    1..1",
    "ok 1 - suite name",
    "  ---",
    "  duration_ms: 1",
    "  type: 'suite'",
    "  ...",
    "1..1",
    "# tests 1",
    "# suites 1",
    "# pass 1",
    "# fail 0",
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
    "",
  ].join("\n");
  const events = parseTapText(suiteTap);
  const detail = events.find((e) => e.type === "test-detail");
  assert.equal(detail.isSuite, true);
  assert.equal(parseTapText("TAP version 13\nBail out! something broke\n").some((e) => e.type === "bailout"), true);
});

test("parser counters agree with inspectTap on real nested Node TAP", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gccgw-tui-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const name = join(dir, "probe.test.mjs");
  await writeFile(name, [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'test("user update", () => { assert.equal(200, 201); });',
    'test("skipped one", { skip: true }, () => {});',
    'test("todo one", { todo: true }, () => { throw new Error("expected"); });',
    'test("outer", async (t) => { await t.test("inner pass", () => {}); await t.test("inner fail", () => { throw new Error("boom"); }); });',
    "",
  ].join("\n"));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", name], { encoding: "utf8", env });
  assert.equal(run.status, 1);
  const events = parseTapText(run.stdout);
  const summary = events.find((e) => e.type === "summary");
  const checked = inspectTap(run.stdout, run.status, 1);
  assert.deepEqual(summary.counters, { ...checked.totals, suites: 0 });
  assert.equal(checked.status, "failed");
  const detail = events.find((e) => e.type === "test-detail" && e.failure);
  assert.equal(detail.failure.name, "AssertionError");
  assert.match(detail.failure.location, /probe\.test\.mjs:3:1$/);
});

// --- Live state machine ---

test("state opens a running row on Subtest and closes it on result with detail duration", () => {
  const state = createLiveState({ module: "server", label: "Server", command: "npm test", branch: "x", sha: SHA, node: "v24.22.1", startedAtMs: 1000 });
  applyTapEvent(state, { type: "test-start", depth: 0, name: "first", line: 2 }, 1100);
  assert.equal(state.tests[0].status, "running");
  assert.equal(state.totals.running, 1);
  applyTapEvent(state, { type: "test-result", depth: 0, index: 1, ok: true, name: "first", directive: null, line: 3 }, 1200);
  applyTapEvent(state, { type: "test-detail", depth: 0, index: 1, durationMs: 42.5, isSuite: false, failure: null, line: 4 }, 1200);
  assert.equal(state.tests[0].status, "passed");
  assert.equal(state.tests[0].durationMs, 42.5);
  assert.equal(state.rows.pass, 1);
  assert.equal(displayCounts(state).pass, 1);
  assert.equal(state.totals.running, 0);
});

test("state never counts pending as passed; skip and todo stay separate", () => {
  const state = feedAll(createLiveState({ module: "server", label: "Server", command: "npm test", branch: "x", sha: SHA, node: "v24.22.1", startedAtMs: 1000 }), FLAT_TAP);
  assert.equal(state.totals.pass, 2);
  assert.equal(state.totals.fail, 1);
  assert.equal(state.totals.skipped, 1);
  assert.equal(state.totals.todo, 1);
  assert.equal(state.totals.tests, 5);
  assert.equal(state.tests.length, 5);
  assert.equal(state.failures.length, 1);
});

test("progress is indeterminate without a plan and exact once the plan arrives", () => {
  const state = createLiveState({ module: "server", label: "Server", command: "npm test", branch: "x", sha: SHA, node: "v24.22.1", startedAtMs: 1000 });
  applyTapEvent(state, { type: "test-start", depth: 0, name: "first", line: 2 }, 1100);
  applyTapEvent(state, { type: "test-result", depth: 0, index: 1, ok: true, name: "first", directive: null, line: 3 }, 1200);
  let p = progressOf(state);
  assert.equal(p.indeterminate, true);
  assert.equal(p.total, null);
  assert.equal(p.completed, 1);
  applyTapEvent(state, { type: "plan", depth: 0, total: 4, line: 4 }, 1200);
  p = progressOf(state);
  assert.equal(p.indeterminate, false);
  assert.equal(p.total, 4);
  assert.equal(p.pct, 25);
});

test("module summaries keep migration Manual and integration Not Run and never double count", () => {
  const state = feedAll(createLiveState({ module: "server", label: "Server", command: "npm test", branch: "x", sha: SHA, node: "v24.22.1", startedAtMs: 1000 }), FLAT_TAP);
  const modules = moduleSummaries(state);
  assert.deepEqual(modules.map((m) => m.id), ["server", "worker", "agent", "migration", "integration"]);
  assert.equal(modules[0].status, "running");
  assert.equal(modules[0].counts.pass, 2);
  assert.equal(modules[1].status, "pending");
  assert.equal(modules[1].counts, null);
  assert.equal(modules[3].status, "manual");
  assert.equal(modules[4].status, "not_run");
});

test("parser.end flushes a trailing partial line", () => {
  const parser = createTapParser();
  parser.write("TAP version 13\n# Subtest: split test\nok 1 - split test");
  assert.equal(parser.events.filter((e) => e.type === "test-result").length, 0);
  parser.end();
  const results = parser.events.filter((e) => e.type === "test-result");
  assert.equal(results.length, 1);
  assert.equal(results[0].name, "split test");
});

// Node runs test files concurrently, so its TAP stream can print results
// out of numeric order and can print a `# Subtest:` header after its own
// result line (seen in the real full server run: `ok 10` before `ok 8`,
// and the header for `ok 6955` printed after the result). Rows must pair
// by test name within the section, never by arrival order.
const OUT_OF_ORDER_TAP = [
  "TAP version 13",
  "# Subtest: alpha one",
  "ok 1 - alpha one",
  "  ---",
  "  duration_ms: 1.0",
  "  type: 'test'",
  "  ...",
  "# Subtest: beta two",
  "# Subtest: gamma three",
  "ok 3 - gamma three",
  "  ---",
  "  duration_ms: 1.0",
  "  type: 'test'",
  "  ...",
  "ok 2 - beta two",
  "  ---",
  "  duration_ms: 1.0",
  "  type: 'test'",
  "  ...",
  "ok 4 - delta four",
  "  ---",
  "  duration_ms: 1.0",
  "  type: 'test'",
  "  ...",
  "# Subtest: delta four",
  "1..4",
  "# tests 4",
  "# suites 0",
  "# pass 4",
  "# fail 0",
  "# cancelled 0",
  "# skipped 0",
  "# todo 0",
  "# duration_ms 5",
  "",
].join("\n");

test("state pairs out-of-order results by name and never leaves a phantom running row", () => {
  const state = feedAll(createLiveState({ module: "server", label: "Server", command: "npm test", branch: "x", sha: SHA, node: "v24.22.1", startedAtMs: 1000 }), OUT_OF_ORDER_TAP);
  assert.equal(state.tests.length, 4);
  assert.deepEqual(state.tests.map((t) => [t.index, t.name, t.status]), [
    [1, "alpha one", "passed"],
    [2, "beta two", "passed"],
    [3, "gamma three", "passed"],
    [4, "delta four", "passed"],
  ]);
  assert.equal(state.tests.filter((t) => t.status === "running").length, 0);
  assert.equal(state.resultsSeen, 4);
  const p = progressOf(state);
  assert.equal(p.completed, 4);
  assert.equal(p.pending, 0);
  assert.equal(p.pct, 100);
});

test("a running row is never closed by the next section's result", () => {
  const twoSections = [
    "TAP version 13",
    "# Subtest: first section leftover",
    "TAP version 13",
    "# Subtest: second one",
    "ok 1 - second one",
    "  ---",
    "  duration_ms: 1.0",
    "  type: 'test'",
    "  ...",
    "1..1",
    "# tests 1",
    "# suites 0",
    "# pass 1",
    "# fail 0",
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
    "",
  ].join("\n");
  const state = feedAll(createLiveState({ module: "server", label: "Server", command: "npm test", branch: "x", sha: SHA, node: "v24.22.1", startedAtMs: 1000 }), twoSections);
  assert.equal(state.tests.length, 2);
  assert.equal(state.tests[0].status, "running");
  assert.equal(state.tests[0].name, "first section leftover");
  assert.equal(state.tests[1].status, "passed");
  assert.equal(state.tests[1].index, 1);
  assert.equal(state.tests[1].name, "second one");
});

test("progress counts suite wrappers as completed, not pending", () => {
  const withSuite = [
    "TAP version 13",
    "# Subtest: some file",
    "ok 1 - some file",
    "  ---",
    "  duration_ms: 1.0",
    "  type: 'suite'",
    "  ...",
    "# Subtest: real test",
    "ok 2 - real test",
    "  ---",
    "  duration_ms: 1.0",
    "  type: 'test'",
    "  ...",
    "1..2",
    "# tests 2",
    "# suites 1",
    "# pass 1",
    "# fail 0",
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
    "",
  ].join("\n");
  const state = feedAll(createLiveState({ module: "server", label: "Server", command: "npm test", branch: "x", sha: SHA, node: "v24.22.1", startedAtMs: 1000 }), withSuite);
  assert.equal(state.tests.length, 1);
  assert.equal(state.tests[0].name, "real test");
  // suites counts the dropped suite row plus the summary's own suite
  // count; the progress assertion below is the load-bearing one.
  assert.equal(state.suites, 2);
  const p = progressOf(state);
  assert.equal(p.completed, 2);
  assert.equal(p.pending, 0);
  assert.equal(p.pct, 100);
});

test("detail attaches to the same-section row when indices repeat across sections", () => {
  const repeated = [
    "TAP version 13",
    "# Subtest: first alpha",
    "ok 1 - first alpha",
    "  ---",
    "  duration_ms: 11.0",
    "  type: 'test'",
    "  ...",
    "1..1",
    "# tests 1",
    "# suites 0",
    "# pass 1",
    "# fail 0",
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
    "TAP version 13",
    "# Subtest: second alpha",
    "ok 1 - second alpha",
    "  ---",
    "  duration_ms: 22.0",
    "  type: 'test'",
    "  ...",
    "1..1",
    "# tests 1",
    "# suites 0",
    "# pass 1",
    "# fail 0",
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
    "",
  ].join("\n");
  const state = feedAll(createLiveState({ module: "server", label: "Server", command: "npm test", branch: "x", sha: SHA, node: "v24.22.1", startedAtMs: 1000 }), repeated);
  assert.equal(state.tests.length, 2);
  assert.equal(state.tests[0].durationMs, 11);
  assert.equal(state.tests[1].durationMs, 22);
});

test("unverified finish renders Unverified, never Failed, with zero failures", () => {
  const state = feedAll(createLiveState({ module: "agent", label: "Agent", command: "node --test server/tests/agent-g4-contract.test.mjs", branch: "x", sha: SHA, node: "v24.22.1", startedAtMs: 1000 }), FLAT_TAP);
  finishLiveState(state, { exitCode: 0, signal: null, verdict: "unverified" });
  assert.equal(state.status, "unverified");
  const frame = stripAnsi(renderFrame(state, { columns: 120, rows: 40, colors: false }));
  assert.match(frame, /Test Result: Unverified/);
  assert.match(frame, /Exit Code: 0/);
  assert.match(frame, /Server \? Unverified|Agent \? Unverified/);
  assert.doesNotMatch(frame, /Test Result: Failed/);
});

// --- Renderer ---

test("Tab cycles the viewed module; other modules show their honest state, never rows", () => {
  const state = conceptState();
  assert.equal(state.viewedModule, "server");
  cycleViewedModule(state);
  assert.equal(state.viewedModule, "worker");
  const frame = stripAnsi(renderFrame(state, { columns: 120, rows: 40, colors: false }));
  assert.match(frame, /WORKER · LIVE TEST LIST/);
  assert.match(frame, /Worker has not run in this session — Pending/);
  assert.doesNotMatch(frame, /auth › should login successfully/);
  cycleViewedModule(state);
  cycleViewedModule(state);
  assert.equal(state.viewedModule, "migration");
  const manualFrame = stripAnsi(renderFrame(state, { columns: 120, rows: 40, colors: false }));
  assert.match(manualFrame, /Migration has not run in this session — Manual \(runbook only\)/);
});

test("mid-run frame matches the approved concept: header, progress, modules, rows, failure box, footer", () => {
  const state = conceptState();
  const frame = renderFrame(state, { columns: 120, rows: 40, colors: true });
  const plain = stripAnsi(frame);
  assert.match(plain, /FlyLink git:\(test\/modular-diagnostics\) \$ npm test/);
  assert.match(plain, /Running Tests \(npm test\)/);
  assert.match(plain, /75% \(12 \/ 16\)/);
  assert.match(plain, /11 Passed/);
  assert.match(plain, /1 Failed/);
  assert.match(plain, /1 Running/);
  assert.match(plain, /3 Pending/);
  assert.match(plain, /Server/);
  assert.match(plain, /Migration/);
  assert.match(plain, /Manual/);
  assert.match(plain, /Not Run/);
  assert.match(plain, /user › update user info/);
  assert.match(plain, /AssertionError/);
  assert.match(plain, /Test Result:/);
  assert.match(plain, /Exit Code: —/);
  assert.match(frame, /\x1b\[/);
});

test("renderer without colors emits no ANSI escapes", () => {
  const frame = renderFrame(conceptState(), { columns: 120, rows: 40, colors: false });
  assert.doesNotMatch(frame, /\x1b\[/);
  assert.match(frame, /75% \(12 \/ 16\)/);
});

test("renderer fits a narrow terminal and truncates long names", () => {
  const state = conceptState();
  state.tests[0].name = "a very long test name ".repeat(10).trim();
  const frame = renderFrame(state, { columns: 80, rows: 24, colors: false });
  for (const line of frame.split("\n")) assert.ok(line.length < 80, line);
  assert.doesNotMatch(frame, /\x1b\[/);
  assert.match(frame, /3 Pending/);
  assert.match(frame, /Exit Code: —/);
});

test("live progress waits for every expected TAP plan across batches", () => {
  const state = createLiveState({ module: "server", expectedSections: 2 });
  feedAll(state, FLAT_TAP);
  assert.equal(progressOf(state).indeterminate, true);
  assert.match(renderFrame(state, { colors: false }), /— Pending/);
  const first = displayCounts(state);
  applyTapEvent(state, { type: "section-start" });
  applyTapEvent(state, { type: "test-result", depth: 0, section: 2, name: "second batch test", index: 1, ok: true });
  assert.equal(displayCounts(state).pass, first.pass + 1);
  applyTapEvent(state, { type: "plan", depth: 0, section: 2, total: 3 });
  assert.equal(progressOf(state).indeterminate, false);
  assert.equal(progressOf(state).total, 8);
});

test("empty state renders indeterminate progress, not a fabricated total", () => {
  const state = createLiveState({ module: "server", label: "Server", command: "npm test", branch: "x", sha: SHA, node: "v24.22.1", startedAtMs: 1000 });
  applyTick(state, 2500);
  const frame = stripAnsi(renderFrame(state, { columns: 100, rows: 30, colors: false }));
  assert.match(frame, /total unknown/);
  assert.doesNotMatch(frame, /100%/);
});

test("final frames show 100 percent and keep the original exit code", () => {
  const pass = conceptState();
  finishLiveState(pass, { exitCode: 0, signal: null, verdict: "passed" });
  const passFrame = stripAnsi(renderFrame(pass, { columns: 120, rows: 40, colors: false }));
  assert.match(passFrame, /Test Result: .*Passed/);
  assert.match(passFrame, /Exit Code: 0/);
  const fail = feedAll(createLiveState({ module: "agent", label: "Agent", command: "node --test server/tests/agent-g4-contract.test.mjs", branch: "x", sha: SHA, node: "v24.22.1", startedAtMs: 1000 }), FLAT_TAP);
  finishLiveState(fail, { exitCode: 1, signal: null, verdict: "failed" });
  const failFrame = stripAnsi(renderFrame(fail, { columns: 120, rows: 40, colors: false }));
  assert.match(failFrame, /Test Result: .*Failed/);
  assert.match(failFrame, /Exit Code: 1/);
});

// --- Live runner ---

async function fixtureRepo(t, source) {
  const root = await mkdtemp(join(tmpdir(), "gccgw-tui-live-"));
  const results = await mkdtemp(join(tmpdir(), "gccgw-tui-live-out-"));
  t.after(() => Promise.all([rm(root, { recursive: true, force: true }), rm(results, { recursive: true, force: true })]));
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "--quiet");
  await mkdir(join(root, "server", "tests"), { recursive: true });
  await writeFile(join(root, "server", "tests", "agent-g4-contract.test.mjs"), source);
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "Fixture");
  return { root, results, sha: git("rev-parse", "HEAD") };
}

const PASS_FIXTURE = [
  'import { test } from "node:test";',
  'import assert from "node:assert/strict";',
  'test("fixture subprocess", () => { assert.equal(process.env.DIAGNOSTICS_PRIVATE_SENTINEL, undefined); console.error("stderr fixture"); });',
  "",
].join("\n");

test("non-TTY live run matches runModule receipt semantics", async (t) => {
  const { root, results, sha } = await fixtureRepo(t, PASS_FIXTURE);
  process.env.DIAGNOSTICS_PRIVATE_SENTINEL = "must-not-reach-child";
  t.after(() => { delete process.env.DIAGNOSTICS_PRIVATE_SENTINEL; });
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out = runModuleLive("agent", { root, temporaryRoot: results, stdout, stderr, stdin: new PassThrough(), live: false });
  const live = await out;
  assert.equal(live.receipt.status, "passed");
  assert.equal(live.receipt.exitCode, 0);
  assert.equal(live.receipt.worktreeClean, true);
  assert.equal(live.receipt.sha, sha);
  assert.equal(live.receipt.profile, "focused");
  assert.equal(live.receipt.attemptedSteps, 1);
  const log = await readFile(join(live.dir, "run.log"), "utf8");
  assert.match(log, /stderr fixture/);
  assert.match(log, /^TAP version /m);
  assert.doesNotMatch(log, /must-not-reach-child/);
  const saved = JSON.parse(await readFile(join(live.dir, "bundle.json"), "utf8"));
  assert.deepEqual(saved.tests[0], live.receipt);
  const viaModule = await runModule("agent", { root, temporaryRoot: results });
  const { dir: _d1, ...liveReceipt } = live.receipt;
  const { dir: _d2, ...moduleReceipt } = viaModule.receipt;
  assert.deepEqual(
    { ...liveReceipt, startedAt: null, endedAt: null },
    { ...moduleReceipt, startedAt: null, endedAt: null },
  );
});

test("failing live run keeps exit 1 and first failure without private detail", async (t) => {
  const { root, results } = await fixtureRepo(t, PASS_FIXTURE +
    '\ntest("private fixture failure", () => { throw Error("private detail"); });');
  const live = await runModuleLive("agent", { root, temporaryRoot: results, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), live: false });
  assert.equal(live.receipt.status, "failed");
  assert.equal(live.receipt.exitCode, 1);
  assert.ok(live.receipt.firstFailure?.line);
  assert.doesNotMatch(JSON.stringify(live.receipt), /private fixture failure|private detail/);
});

test("interrupted live run keeps the signal and does not pass", async (t) => {
  const { root, results } = await fixtureRepo(t, [
    'import { test } from "node:test";',
    'test("slow fixture", async () => { await new Promise((r) => setTimeout(r, 30000)); });',
    "",
  ].join("\n"));
  const ac = new AbortController();
  const promise = runModuleLive("agent", { root, temporaryRoot: results, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), live: false, signal: ac.signal });
  await new Promise((r) => setTimeout(r, 800));
  ac.abort();
  const live = await promise;
  assert.equal(live.receipt.status, "interrupted");
  assert.equal(live.receipt.signal, "SIGINT");
  // The child exit code is preserved as the child reported it: the test
  // runner may exit 0 or 1 depending on when SIGINT lands, or die by the
  // signal itself (exitCode null). The interrupt verdict never depends on it.
  assert.ok(live.receipt.exitCode === null || Number.isInteger(live.receipt.exitCode));
});

test("TTY-like stream gets alternate screen enter and exit; plain stream gets none", async (t) => {
  const { root, results } = await fixtureRepo(t, PASS_FIXTURE);
  const ttyOut = new PassThrough();
  ttyOut.isTTY = true;
  ttyOut.columns = 100;
  ttyOut.rows = 30;
  let ttyText = "";
  ttyOut.on("data", (chunk) => { ttyText += chunk.toString("utf8"); });
  const savedCI = process.env.CI;
  delete process.env.CI;
  t.after(() => { if (savedCI === undefined) delete process.env.CI; else process.env.CI = savedCI; });
  const live = await runModuleLive("agent", { root, temporaryRoot: results, stdout: ttyOut, stderr: new PassThrough(), stdin: new PassThrough(), live: true });
  assert.equal(live.receipt.status, "passed");
  assert.match(ttyText, /\x1b\[\?1049h/);
  assert.match(ttyText, /\x1b\[\?1049l/);
  assert.match(stripAnsi(ttyText), /Passed/);

  const plainOut = new PassThrough();
  let plainText = "";
  plainOut.on("data", (chunk) => { plainText += chunk.toString("utf8"); });
  const plain = await runModuleLive("agent", { root, temporaryRoot: results, stdout: plainOut, stderr: new PassThrough(), stdin: new PassThrough(), live: true });
  assert.equal(plain.receipt.status, "passed");
  assert.doesNotMatch(plainText, /\x1b\[\?1049/);
});

// --- CLI wiring ---

test("npm test preserves streamed CI output, arguments and the child exit code", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "flylink-test-entry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const npm = join(root, "npm-fixture.mjs");
  await writeFile(npm, "console.log(JSON.stringify(process.argv.slice(2))); process.exitCode = 7;");
  const runner = fileURLToPath(new URL("../../scripts/npm-test.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [runner, "--example"], {
    env: { ...process.env, CI: "true", npm_execpath: npm },
    encoding: "utf8",
  });
  assert.equal(result.status, 7, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ["run", "test:server", "--example"]);
});

test("CLI --live runs the agent module end to end and keeps the standard report", async (t) => {
  const env = { ...process.env };
  delete env.CI;
  const r = spawnSync(process.execPath, [CLI, "--module", "agent", "--live"], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Agent protocol \| local \|/);
  // Pin the exact standard-report line, but derive the Node version and
  // pass count from the actual runtime and agent suite instead of
  // hardcoding the authoring machine's values.
  const agentSuite = await readFile(new URL("./agent-g4-contract.test.mjs", import.meta.url), "utf8");
  // Todo tests run but do not count as passes in the standard report.
  const agentTodoCount = agentSuite.match(/^\s+todo:/gm)?.length ?? 0;
  const agentTestCount = agentSuite.match(/^test\(/gm).length - agentTodoCount;
  const nodeVersion = process.version.replaceAll(".", "\\.");
  assert.match(r.stdout, new RegExp(
    `^Test: passed \\(focused; Node ${nodeVersion}; exit 0; pass ${agentTestCount}, fail 0, skipped 0\\)$`, "m"));
  assert.match(r.stdout, /^Log: /m);
  assert.match(r.stdout, /^Receipt: /m);
  assert.doesNotMatch(r.stdout, /\x1b\[\?1049/);
});

test("CLI rejects --live with --bundle as a usage error", () => {
  const r = spawnSync(process.execPath, [CLI, "--bundle", "x.json", "--live"], { encoding: "utf8" });
  assert.equal(r.status, 2);
});
