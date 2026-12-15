// Streaming TAP event parser for the live test terminal.
//
// The parser consumes the same Node TAP stream the offline verifier
// (inspectTap in diagnose.mjs) reads after the run, but emits events as
// lines arrive so the terminal can update while tests are still running.
// It never guesses: a test row opens on its `# Subtest:` line, closes on
// its result line, and only gains duration/failure detail from the YAML
// block Node prints after the result. Totals come from the plan and the
// `# tests / # pass / ...` summary lines, exactly like the offline
// verifier. Non-TAP lines (for example the final policy-check output)
// are ignored here; the raw log keeps them verbatim.
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const TAP_VERSION_RE = /^TAP version \d+$/;
const SUBTEST_RE = /^( *)# Subtest: (.*)$/;
const RESULT_RE = /^( *)(ok|not ok) (\d+)(?=\s|$)/;
const DIRECTIVE_RE = /\s+#\s+(TODO|SKIP)\b/i;
const PLAN_RE = /^( *)1\.\.(\d+)$/;
const COUNTER_RE = /^# (tests|pass|fail|cancelled|skipped|todo|suites) (\d+)$/;
const DURATION_RE = /^# duration_ms ([\d.]+)$/;
const BAILOUT_RE = /^Bail out!/i;
const SUMMARY_KEYS = ["tests", "pass", "fail", "cancelled", "skipped", "todo"];

function clean(line) {
  return line.replace(ANSI_RE, "");
}

function stripQuotes(value) {
  if (typeof value !== "string") return value;
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1);
  return value;
}

function locationFromStack(stack) {
  if (!stack) return null;
  const match = /\(?(file:\/\/\/[^()\s]+):(\d+):(\d+)\)?/.exec(stack);
  if (!match) return null;
  try {
    return `${decodeURIComponent(match[1].replace("file://", ""))}:${match[2]}:${match[3]}`;
  } catch {
    return null;
  }
}

// Minimal YAML-lite reader for a Node TAP detail block (`---` ... `...`).
// Only the keys the terminal displays are extracted: duration_ms, type,
// location, failureType, error, code, name, stack. Block scalars (`|-`)
// are collected as raw text; everything else is a plain scalar.
function parseDetailBlock(lines) {
  const detail = { durationMs: null, isSuite: false, failure: null };
  if (!lines.length) return detail;
  const baseIndent = lines[0].indent;
  const fields = new Map();
  let current = null;
  for (const { text, indent } of lines) {
    if (current && indent > baseIndent) {
      current.lines.push(text.slice(baseIndent + 2));
      continue;
    }
    current = null;
    if (indent !== baseIndent) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s+(.*))?$/.exec(text.trim());
    if (!match) continue;
    const [, key, raw] = match;
    if (raw === "|--" || raw === "|-" || raw === ">-" || raw === ">") {
      current = { key, lines: [] };
      fields.set(key, current);
    } else if (raw !== undefined) {
      fields.set(key, stripQuotes(raw));
    } else {
      current = { key, lines: [] };
      fields.set(key, current);
    }
  }
  const valueOf = (key) => {
    const entry = fields.get(key);
    if (entry === undefined) return undefined;
    if (typeof entry === "object") return entry.lines.join("\n");
    return entry;
  };
  const duration = valueOf("duration_ms");
  if (duration !== undefined) {
    const n = Number(duration);
    if (Number.isFinite(n)) detail.durationMs = n;
  }
  detail.isSuite = valueOf("type") === "suite";
  const error = valueOf("error");
  const stack = valueOf("stack");
  const hasFailure = error !== undefined || valueOf("failureType") !== undefined;
  if (hasFailure && !detail.isSuite) {
    let message = "";
    if (typeof error === "string") {
      message = error.split("\n").find((line) => line.trim() !== "") ?? "";
      message = message.trim();
    }
    const location = valueOf("location");
    detail.failure = {
      name: typeof valueOf("name") === "string" ? valueOf("name") : null,
      message,
      code: typeof valueOf("code") === "string" ? valueOf("code") : null,
      location: typeof location === "string" ? stripQuotes(location) : locationFromStack(typeof stack === "string" ? stack : null),
      stack: typeof stack === "string" ? stack : "",
    };
  }
  return detail;
}

export function createTapParser({ onEvent } = {}) {
  const events = [];
  let buffer = "";
  let summary = null;
  let detail = null; // { depth, index, indent, lines: [{text, indent}], section }
  let section = 0; // incremented on each `TAP version` line; stamped on events
  const emit = (event) => {
    events.push(event);
    onEvent?.(event);
  };
  const closeDetail = (complete) => {
    if (!detail) return;
    const parsed = parseDetailBlock(detail.lines);
    emit({ type: "test-detail", depth: detail.depth, index: detail.index, section: detail.section, complete, ...parsed });
    detail = null;
  };
  const handleLine = (rawLine, lineNumber) => {
    const line = clean(rawLine);
    if (detail) {
      const indent = /^ */.exec(line)?.[0].length ?? 0;
      if (line.trim() === "..." && indent === detail.indent) {
        closeDetail(true);
        return;
      }
      detail.lines.push({ text: line, indent });
      return;
    }
    if (TAP_VERSION_RE.test(line)) {
      summary = null;
      section++;
      emit({ type: "section-start", section, line: lineNumber });
      return;
    }
    if (BAILOUT_RE.test(line)) {
      emit({ type: "bailout", section, line: lineNumber });
      return;
    }
    const subtest = SUBTEST_RE.exec(line);
    if (subtest) {
      emit({ type: "test-start", depth: subtest[1].length, section, name: subtest[2].trim(), line: lineNumber });
      return;
    }
    const result = RESULT_RE.exec(line);
    if (result) {
      const depth = result[1].length;
      const rest = line.slice(result[0].length);
      const directive = DIRECTIVE_RE.exec(rest)?.[1]?.toUpperCase() ?? null;
      const name = rest.replace(/^\s+-\s+/, "").replace(/\s+#\s+(TODO|SKIP)\b.*$/i, "").trim();
      emit({ type: "test-result", depth, section, index: Number(result[3]), ok: result[2] === "ok", name, directive: directive === "SKIP" ? "skip" : directive === "TODO" ? "todo" : null, line: lineNumber });
      return;
    }
    const plan = PLAN_RE.exec(line);
    if (plan) {
      emit({ type: "plan", depth: plan[1].length, section, total: Number(plan[2]), line: lineNumber });
      return;
    }
    const duration = DURATION_RE.exec(line);
    if (duration) {
      emit({ type: "duration", section, ms: Number(duration[1]), line: lineNumber });
      return;
    }
    const counter = COUNTER_RE.exec(line);
    if (counter) {
      summary ??= {};
      summary[counter[1]] = Number(counter[2]);
      if (SUMMARY_KEYS.every((key) => Object.hasOwn(summary, key))) {
        const counters = { tests: summary.tests, pass: summary.pass, fail: summary.fail,
          cancelled: summary.cancelled, skipped: summary.skipped, todo: summary.todo,
          suites: summary.suites ?? 0 };
        emit({ type: "summary", section, counters, line: lineNumber });
        summary = null;
      }
      return;
    }
    // Detail blocks open on the line after a result, at the result's
    // depth + 2. They are captured, not treated as test output.
    const detailOpen = /^ *---$/.exec(line);
    if (detailOpen) {
      const last = events[events.length - 1];
      if (last?.type === "test-result") {
        detail = { depth: last.depth, index: last.index, section: last.section, indent: line.indexOf("---"), lines: [] };
      }
      return;
    }
  };
  const write = (chunk) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    buffer += text;
    let newline;
    let lineNumber = handleLine.lineNumber ?? 0;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const raw = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      handleLine(raw, ++lineNumber);
    }
    handleLine.lineNumber = lineNumber;
  };
  const end = () => {
    if (buffer.length) {
      handleLine(buffer.replace(/\r$/, ""), (handleLine.lineNumber ?? 0) + 1);
      buffer = "";
    }
    closeDetail(false);
  };
  return { write, end, events };
}

export function parseTapText(text) {
  const parser = createTapParser();
  parser.write(text);
  parser.end();
  return parser.events;
}
