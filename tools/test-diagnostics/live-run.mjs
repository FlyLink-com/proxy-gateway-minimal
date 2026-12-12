// Live module runner for the terminal UI.
//
// runModuleLive runs exactly the same fixed steps as runModule in
// diagnose.mjs (same commands, same sanitized child environment, same
// receipt shape, same exit-code rule), but streams the child's stdout and
// stderr through the TAP event parser while the run is in progress, tees
// the raw bytes to the same run.log, and — only on an interactive terminal
// — renders the live frame on the alternate screen. On a non-TTY, or when
// CI is set, it behaves exactly like runModule: no ANSI, no alternate
// screen, same receipt, same final report.
//
// Exit-code contract (identical to diagnose.mjs --module):
//   signal      -> status "interrupted", CLI exit 1
//   launch fail -> status "not_run"
//   exit != 0   -> status "failed", CLI exit is the child exit code
//   exit 0      -> status is the inspectTap verdict; "passed" exits 0,
//                  anything else exits 1.
// The CLI exit code, the child exit code, and the report-read result are
// three different numbers and are never mixed.
import { mkdtemp, open, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFileSync, spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SOURCE_VALIDATION_EMPTY_ENV_RELATIVE_PATH, sanitizeSourceValidationChildEnvironment } from "../../scripts/source-validation-test-runner.mjs";
import { DEFAULT_PROFILE, MODULES, PROFILES, diagnosticTapSections, inspectTap } from "./diagnose.mjs";
import { createTapParser } from "./tap-events.mjs";
import { applyTapEvent, applyTick, createLiveState, cycleViewedModule, finishLiveState, moveRowSelection } from "./tui-state.mjs";
import { ALT_SCREEN_ENTER, ALT_SCREEN_EXIT, CURSOR_HOME, ERASE_TO_END, HIDE_CURSOR, SHOW_CURSOR, renderFrame, supportsTrueColor } from "./tui-render.mjs";

const SHAS = /^[a-f0-9]{40}$/;
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

function readGit(root, env, args) {
  return execFileSync("git", args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 10000 }).trim();
}

function commandReceipt(steps) {
  return steps.map(([cwd, ...argv]) => ({ cwd, argv: ["node", ...argv] }));
}

export async function runModuleLive(module, {
  root = resolve(dirname(fileURLToPath(import.meta.url)), "../.."),
  temporaryRoot = tmpdir(),
  stdout = process.stdout,
  stderr = process.stderr,
  stdin = process.stdin,
  live = null,
  signal: abortSignal = null,
} = {}) {
  if (!Object.hasOwn(DEFAULT_PROFILE, module)) throw new Error("module_not_runnable");
  const profile = DEFAULT_PROFILE[module];
  const { steps } = PROFILES[module][profile];
  const sections = diagnosticTapSections(module, profile, root);
  const dir = await mkdtemp(join(temporaryRoot, `flylink-diagnostics-${module}-`));
  const logName = "run.log";
  const env = {
    ...sanitizeSourceValidationChildEnvironment(),
    HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, TMPDIR: dir, NODE_ENV: "test",
    GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
    DOTENV_CONFIG_PATH: resolve(root, SOURCE_VALIDATION_EMPTY_ENV_RELATIVE_PATH),
    DOTENV_CONFIG_QUIET: "true", NO_COLOR: "1",
  };
  const sha = readGit(root, env, ["rev-parse", "HEAD"]);
  if (!SHAS.test(sha)) throw new Error("module_checkout_unavailable");
  let branch = "";
  try { branch = readGit(root, env, ["branch", "--show-current"]); } catch { branch = ""; }
  const clean = readGit(root, env, ["status", "--porcelain", "--untracked-files=normal"]) === "";
  const startedAt = new Date().toISOString();
  const startedMs = Date.parse(startedAt);
  const state = createLiveState({ module, label: MODULES[module].label, command: MODULES[module].command,
    branch: branch || sha.slice(0, 7), sha, node: process.version, startedAtMs: startedMs, expectedSections: sections });
  const parser = createTapParser({ onEvent: (event) => applyTapEvent(state, event) });
  const log = await open(join(dir, logName), "wx", 0o600);

  const wantLive = live ?? true;
  const liveEnabled = wantLive && Boolean(stdout?.isTTY) && !process.env.CI;
  const trueColor = supportsTrueColor(process.env);
  const render = () => {
    if (!liveEnabled) return;
    applyTick(state);
    stdout.write(`${CURSOR_HOME}${renderFrame(state, { columns: stdout.columns ?? 100, rows: stdout.rows ?? 30, colors: true, trueColor })}${ERASE_TO_END}`);
  };
  let renderTimer = null;
  let rawMode = false;
  let keyBuffer = "";
  let child = null;
  let interrupted = null;
  const interrupt = (sig) => {
    interrupted ??= sig;
    child?.kill(sig);
  };
  const onAbort = () => interrupt("SIGINT");
  const onSignal = (sig) => interrupt(sig);
  const onKey = (chunk) => {
    keyBuffer += chunk.toString("utf8");
    while (keyBuffer.length) {
      if (keyBuffer.startsWith("\x1b[")) {
        if (keyBuffer.length < 3) break;
        const seq = keyBuffer.slice(0, 3);
        keyBuffer = keyBuffer.slice(3);
        if (seq === "\x1b[A") moveRowSelection(state, -1);
        else if (seq === "\x1b[B") moveRowSelection(state, 1);
        render();
        continue;
      }
      const ch = keyBuffer[0];
      keyBuffer = keyBuffer.slice(1);
      if (ch === "\x03") { interrupt("SIGINT"); return; }
      if (ch === "\r" || ch === "\n") {
        const row = state.tests[state.selectedRow];
        state.expandedSeq = row && state.expandedSeq === row.seq ? null : row?.seq ?? null;
      } else if (ch === "\t") {
        cycleViewedModule(state);
      } else if (ch === "l" || ch === "L") {
        state.showLog = !state.showLog;
      }
      render();
    }
  };
  const onResize = () => render();

  let result = { exitCode: null, signal: null, launchFailed: false };
  let attemptedSteps = 0;
  try {
    if (liveEnabled) {
      stdout.write(ALT_SCREEN_ENTER + HIDE_CURSOR);
      if (typeof stdin.setRawMode === "function") { stdin.setRawMode(true); rawMode = true; }
      stdin.resume();
      stdin.on("data", onKey);
      process.on("SIGWINCH", onResize);
      renderTimer = setInterval(render, 100);
    }
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    abortSignal?.addEventListener("abort", onAbort, { once: true });
    for (const [cwd, ...args] of steps) {
      if (interrupted) break;
      attemptedSteps++;
      result = await new Promise((done) => {
        const next = spawn(process.execPath, args, { cwd: resolve(root, cwd), env, windowsHide: true });
        child = next;
        let launchFailed = false;
        const feed = (chunk) => {
          log.write(chunk).catch(() => {});
          parser.write(chunk);
          for (const rawLine of chunk.toString("utf8").split(/\r?\n/)) {
            const line = rawLine.replace(ANSI_RE, "");
            if (!line) continue;
            state.logTail.push(line);
            if (state.logTail.length > 50) state.logTail.shift();
          }
        };
        next.stdout.on("data", feed);
        next.stderr.on("data", feed);
        next.once("error", () => { launchFailed = true; });
        next.once("close", (exitCode, sig) => {
          child = null;
          done({ exitCode, signal: sig, launchFailed });
        });
      });
      // Flush the parser when the child closes, before deciding whether
      // to continue: a trailing partial line (and any detail block the
      // child was killed inside of) belongs to this step's stream and
      // must not be silently dropped or merged into the next step.
      parser.end();
      if (result.exitCode !== 0 || result.signal || result.launchFailed) break;
    }
  } finally {
    if (renderTimer) clearInterval(renderTimer);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("SIGWINCH", onResize);
    abortSignal?.removeEventListener("abort", onAbort);
    if (liveEnabled) {
      stdin.off("data", onKey);
      if (rawMode && typeof stdin.setRawMode === "function") stdin.setRawMode(false);
      stdin.pause();
    }
    await log.close();
  }
  const signal = interrupted ?? result.signal;
  let worktreeClean = false;
  try {
    worktreeClean = clean && readGit(root, env, ["rev-parse", "HEAD"]) === sha &&
      readGit(root, env, ["status", "--porcelain", "--untracked-files=normal"]) === "";
  } catch { /* checkout identity could not be verified after the run */ }
  let parsed;
  try {
    const info = await stat(join(dir, logName));
    if (info.size > 64 * 1024 * 1024) throw new Error("log_too_large");
    parsed = inspectTap(await readFile(join(dir, logName), "utf8"), result.exitCode, sections);
  } catch {
    parsed = { status: "unverified", logComplete: false, reason: "log_not_parsed" };
  }
  const status = signal ? "interrupted" : result.launchFailed ? "not_run" : result.exitCode !== null && result.exitCode !== 0 ? "failed" : parsed.status;
  const receipt = { ...parsed, status, module, profile, environment: "local", sha, worktreeClean,
    node: process.version, startedAt, endedAt: new Date().toISOString(),
    exitCode: result.exitCode, signal, log: logName, expectedTapSections: sections,
    command: commandReceipt(steps), launchFailed: result.launchFailed, attemptedSteps,
  };
  await writeFile(join(dir, "bundle.json"), JSON.stringify({
    schemaVersion: 1, module, environment: "local", sha, tests: [receipt],
  }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  finishLiveState(state, { exitCode: result.exitCode, signal, verdict: status === "not_run" ? "failed" : parsed.status });
  if (liveEnabled) {
    render();
    stdout.write(ALT_SCREEN_EXIT + SHOW_CURSOR);
  }
  return { dir, receipt, state };
}
