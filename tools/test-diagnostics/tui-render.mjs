// Pure frame renderer for the live test terminal.
//
// renderFrame(state, size) returns the whole screen as one string. It does
// no I/O, reads no clock, and is deterministic for a given state and size,
// which is what the tests assert. The live runner (live-run.mjs) owns the
// alternate screen, cursor, keyboard, and the render loop.
//
// Colors follow the task-book palette (#35B85A pass, #F15B60 fail,
// #38BDF8 running, #8B949E waiting). Truecolor escapes are used only when
// the caller says the terminal supports them; otherwise the standard
// 8/16-color palette is used. With colors off the frame is plain text:
// non-TTY output must never contain ANSI control sequences.
import { displayCounts, moduleSummaries, progressOf, selectFailure } from "./tui-state.mjs";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function paletteFor(colors, trueColor) {
  if (!colors) {
    return { ok: "", bad: "", run: "", pend: "", warn: "", dim: "", text: "", reset: "", reverse: "", failBg: "", bold: "" };
  }
  if (trueColor) {
    return { ok: "\x1b[38;2;53;184;90m", bad: "\x1b[38;2;241;91;96m", run: "\x1b[38;2;56;189;248m",
      pend: "\x1b[38;2;139;148;158m", warn: "\x1b[38;2;227;179;65m", dim: "\x1b[38;2;92;102;112m",
      text: "\x1b[38;2;215;222;227m", reset: "\x1b[0m", reverse: "\x1b[7m",
      failBg: "\x1b[48;2;64;22;25m", bold: "\x1b[1m" };
  }
  return { ok: "\x1b[32m", bad: "\x1b[31m", run: "\x1b[36m", pend: "\x1b[90m", warn: "\x1b[33m",
    dim: "\x1b[90m", text: "", reset: "\x1b[0m", reverse: "\x1b[7m", failBg: "\x1b[41m", bold: "\x1b[1m" };
}

export function supportsTrueColor(env = process.env) {
  if (env.WT_SESSION) return true;
  return env.COLORTERM === "truecolor" || env.COLORTERM === "24bit";
}

function fmtElapsed(ms) {
  return `${(ms / 1000).toFixed(2)} s`;
}

function fmtDuration(ms) {
  if (ms === null || ms === undefined) return "…";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function fmtClock(ms) {
  return new Date(ms).toISOString().slice(11, 19);
}

function truncate(text, width) {
  // ANSI-aware: escape sequences do not consume visible width, and a cut
  // line is reset so color cannot bleed into the next line.
  let visible = 0;
  let i = 0;
  let out = "";
  while (i < text.length) {
    if (text[i] === "\x1b") {
      const m = /^\x1b\[[0-9;]*[A-Za-z]/.exec(text.slice(i));
      if (m) { out += m[0]; i += m[0].length; continue; }
    }
    if (visible >= width) return out.includes("\x1b[") ? `${out}\x1b[0m` : out;
    out += text[i];
    visible++;
    i++;
  }
  return out;
}

function padRight(text, width) {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

export function renderFrame(state, { columns = 100, rows = 30, colors = true, trueColor = false } = {}) {
  const cols = Math.max(1, columns - 1);
  const lines = [];
  const pal = paletteFor(colors, trueColor);
  const counts = displayCounts(state);
  const progress = progressOf(state);
  const elapsedMs = Math.max(0, state.nowMs - state.startedAtMs);
  const modules = moduleSummaries(state);

  // Header: command + run line.
  lines.push(truncate(`${pal.ok}➜${pal.reset} ${pal.bold}FlyLink${pal.reset} ${pal.pend}git:(${state.branch})${pal.reset} $ ${state.command}`, cols));
  const rightHead = `Started ${fmtClock(state.startedAtMs)} · Elapsed ${fmtElapsed(elapsedMs)} · Node ${state.node}`;
  const runLine = `⚗ Running Tests (${state.command})`;
  const headPad = Math.max(1, cols - runLine.length - rightHead.length);
  lines.push(truncate(`${pal.run}⚗${pal.reset} Running Tests (${state.command})${" ".repeat(headPad)}${pal.pend}${rightHead}${pal.reset}`, cols));
  lines.push("─".repeat(cols));

  // Progress.
  const barWidth = cols >= 110 ? 16 : 10;
  let progressText;
  if (progress.indeterminate) {
    progressText = `Progress: [${"░".repeat(barWidth)}] ? (${progress.completed} done · total unknown)`;
  } else {
    const filled = Math.round((barWidth * progress.completed) / progress.total);
    progressText = `Progress: [${"█".repeat(filled)}${"░".repeat(barWidth - filled)}] ${progress.pct}% (${progress.completed} / ${progress.total})`;
  }
  const pending = progress.pending ?? "—";
  const stats = `${pal.ok}✓ ${counts.pass} Passed${pal.reset}  ${pal.bad}✕ ${counts.fail} Failed${pal.reset}  ${pal.run}◉ ${counts.running} Running${pal.reset}  ${pal.pend}○ ${pending} Pending · Skipped ${counts.skipped} · TODO ${counts.todo}${pal.reset}`;
  const statsPad = cols - progressText.length - stripLength(stats);
  if (statsPad > 0) lines.push(progressText + " ".repeat(statsPad) + stats);
  else lines.push(truncate(progressText, cols), truncate(stats, cols));

  const statusWord = state.status === "running" ? "Running" : state.status === "passed" ? "Passed" : state.status === "failed" ? "Failed" : state.status === "unverified" ? "Unverified" : "Interrupted";
  const footerColor = state.status === "running" ? pal.run : state.status === "passed" ? pal.ok : state.status === "failed" ? pal.bad : pal.warn;
  const footerLeft = `Test Result: ${footerColor}${statusWord}${pal.reset}  ${counts.pass} passed | ${counts.fail} failed | ${counts.running} running | ${pending} pending`;
  const footerRight = `Time: ${fmtElapsed(elapsedMs)} · Exit Code: ${state.exitCode ?? "—"}`;
  const footerPad = cols - stripLength(footerLeft) - footerRight.length;

  // Module tabs.
  const statusGlyph = { running: "●", passed: "✓", failed: "✕", unverified: "?", pending: "○", skipped: "○", manual: "◐", not_run: "○", interrupted: "◼" };
  const statusColor = { running: pal.run, passed: pal.ok, failed: pal.bad, unverified: pal.warn, pending: pal.pend, skipped: pal.pend, manual: pal.warn, not_run: pal.pend, interrupted: pal.warn };
  const tabs = modules.map((m) => {
    const glyph = statusGlyph[m.status] ?? "○";
    const color = statusColor[m.status] ?? pal.pend;
    const countsText = m.counts ? ` ${m.counts.completed}${m.counts.total === null ? "" : `/${m.counts.total}`}` : "";
    const name = m.id === state.viewedModule ? `${pal.reverse}${m.label.split(" ")[0]}${pal.reset}` : m.label.split(" ")[0];
    const statusWord = m.status === "not_run" ? "Not Run" : m.status === "manual" ? "Manual" : m.status[0].toUpperCase() + m.status.slice(1);
    return `${name} ${color}${glyph} ${statusWord}${pal.reset}${countsText}`;
  });
  lines.push(truncate(tabs.join(` ${pal.pend}│${pal.reset} `), cols));

  // Test list. Only the module this session runs has rows; viewing another
  // module shows its honest state instead of fabricated rows.
  const viewing = state.viewedModule;
  const listTitle = `${viewing.toUpperCase()} · LIVE TEST LIST`;
  const listRight = viewing === state.module ? `${state.tests.length} rows` : "";
  lines.push(truncate(`${pal.pend}${listTitle}${" ".repeat(Math.max(1, cols - listTitle.length - listRight.length))}${listRight}${pal.reset}`, cols));
  if (viewing !== state.module) {
    const viewed = modules.find((m) => m.id === viewing);
    lines.push(truncate(`${pal.pend}${viewed.label.split(" ")[0]} has not run in this session — ${viewed.status === "manual" ? "Manual (runbook only)" : viewed.status === "not_run" ? "Not Run (evidence required)" : "Pending"}${pal.reset}`, cols));
  } else {
  const fixedAfter = (state.showLog ? 10 : state.failures.length ? 7 : 2) + (footerPad > 0 ? 0 : 1);
  const visibleRows = Math.max(1, rows - lines.length - fixedAfter - 2);
  let start = 0;
  if (state.selectedRow >= start + visibleRows) start = state.selectedRow - visibleRows + 1;
  if (state.selectedRow < start) start = state.selectedRow;
  start = Math.max(0, Math.min(start, Math.max(0, state.tests.length - visibleRows)));
  const shown = state.tests.slice(start, start + visibleRows);
  const spin = SPINNER[Math.floor(elapsedMs / 80) % SPINNER.length];
  for (const row of shown) {
    const seq = String(row.seq).padStart(2, "0");
    const statusText = row.status === "passed" ? `${pal.ok}✓ Passed${pal.reset}`
      : row.status === "failed" ? `${pal.bad}✕ Failed${pal.reset}`
      : row.status === "running" ? `${pal.run}${spin} Running${pal.reset}`
      : row.status === "skipped" ? `${pal.pend}↷ Skipped${pal.reset}`
      : `${pal.warn}◌ TODO${pal.reset}`;
    const duration = row.status === "running" ? "…" : fmtDuration(row.durationMs);
    const nameWidth = Math.max(10, cols - 3 - 1 - 10 - 1 - 8);
    const name = truncate(row.name, nameWidth);
    const line = `${pal.pend}${seq}${pal.reset} ${padRight(name, nameWidth)} ${statusText} ${duration.padStart(8)}`;
    const plain = `${seq} ${padRight(name, nameWidth)} ${statusText.replace(/\x1b\[[0-9;]*m/g, "")} ${duration.padStart(8)}`;
    const decorated = row.status === "failed" && colors
      ? `${pal.failBg}${pal.bad}${plain}${pal.reset}`
      : row.seq - 1 === state.selectedRow && colors ? `${pal.reverse}${plain}${pal.reset}` : line;
    lines.push(truncate(decorated, cols));
    if (state.expandedSeq === row.seq) {
      const detail = [];
      if (row.failure) {
        detail.push(`  ${row.failure.name ?? "Error"}: ${row.failure.message ?? ""}`);
        if (row.failure.location) detail.push(`  at ${row.failure.location}`);
        detail.push(`  Log line ${row.lineNumber}`);
      } else {
        detail.push(`  duration ${fmtDuration(row.durationMs)} · Log line ${row.lineNumber}`);
      }
      for (const d of detail) lines.push(truncate(`${pal.pend}${d}${pal.reset}`, cols));
    }
  }
  if (progress.pending !== null && progress.pending > 0 && viewing === state.module) {
    lines.push(truncate(`${pal.pend}○ ${progress.pending} more test${progress.pending === 1 ? "" : "s"} pending…${pal.reset}`, cols));
  }
  }

  // Failure box or log pane (both belong to the running module).
  if (state.showLog && viewing === state.module) {
    lines.push(truncate(`${pal.pend}── LOG (tail, ${state.logTail.length} lines) ──${pal.reset}`, cols));
    for (const logLine of state.logTail.slice(-8)) lines.push(truncate(`${pal.pend}│${pal.reset} ${logLine}`, cols));
  } else if (state.failures.length && viewing === state.module) {
    const failure = selectFailure(state);
    const total = state.failures.length;
    const title = `✕ Failed: ${failure?.name ?? ""}`;
    const box = [`┌─ ${title} ${total > 1 ? `‹ ${state.selectedFailure + 1} / ${total} ›` : ""}`];
    if (failure?.failure) {
      box.push(`│ ${failure.failure.name ?? "Error"}: ${failure.failure.message ?? ""}`);
      if (failure.failure.location) box.push(`│ at ${failure.failure.location}`);
      box.push(`│ Log line ${failure.lineNumber}`);
    } else if (failure) {
      box.push(`│ Log line ${failure.lineNumber}`);
    }
    box.push("└" + "─".repeat(Math.max(3, cols - 1)));
    for (const b of box) lines.push(truncate(`${pal.bad}${b}${pal.reset}`, cols));
  }

  // Footer.
  if (footerPad > 0) lines.push(footerLeft + " ".repeat(footerPad) + pal.pend + footerRight + pal.reset);
  else lines.push(truncate(footerLeft, cols), truncate(pal.pend + footerRight + pal.reset, cols));
  lines.push(truncate(`${pal.dim}Up/Down select · Enter details · Tab modules · L logs · Ctrl+C interrupt${pal.reset}`, cols));
  return lines.join("\n");
}

function stripLength(text) {
  return text.replace(/\x1b\[[0-9;]*m/g, "").length;
}

export const ALT_SCREEN_ENTER = "\x1b[?1049h\x1b[H";
export const ALT_SCREEN_EXIT = "\x1b[?1049l";
export const HIDE_CURSOR = "\x1b[?25l";
export const SHOW_CURSOR = "\x1b[?25h";
export const CURSOR_HOME = "\x1b[H";
export const ERASE_TO_END = "\x1b[J";
