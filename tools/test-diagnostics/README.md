# Test diagnostics (local / offline evidence)

This tool runs supported local test modules and summarizes test evidence.
It does not request credentials, fetch CI, connect to hosts, call Worker/Agent,
or access SQLite/D1. It never changes CI, release gates, or runtime state.
Treat the result as a summary of the supplied evidence, not a live certification.

## Pick the lane

| Lane | What to inspect | Existing entry point or evidence |
| --- | --- | --- |
| `server` | Server, SQLite, policies; run relevant Server tests first | Root `npm test`, not the full Worker suite |
| `worker` | Worker protocol and synthetic D1 | `npm --prefix workers/control-plane test` |
| `agent` | Agent wire contract; no real node apply | `node --test server/tests/agent-g4-contract.test.mjs` |
| `migration` | Migration, freeze, reconcile and parity; keep synthetic evidence separate from live evidence | Exact synthetic command and baseline from the PR/runbook |
| `integration` | Coordinator, Worker and Agent together; don't count the same run in each lane | Worker wire-acceptance suite or pinned synthetic rehearsal receipt |

See [validation baseline](../../docs/VALIDATION_BASELINE.md) for merge requirements.

## Usage

```text
node tools/test-diagnostics/diagnose.mjs --list
node tools/test-diagnostics/diagnose.mjs --module agent
node tools/test-diagnostics/diagnose.mjs --module worker
node tools/test-diagnostics/diagnose.mjs --module server
node tools/test-diagnostics/diagnose.mjs --bundle path/to/bundle.json
node tools/test-diagnostics/diagnose.mjs --bundle path/to/bundle.json --json
```

### Run one local module

Install the repository's normal dependencies first. The runner does not install
anything. `server` runs the existing server validation, C2 tests, C2 policy
check, and C1 pre-deploy tests in order, stopping on a failing phase. `worker` uses the existing Worker
test globs (including the Agent contract), in the Worker directory. `agent`
runs only the Agent contract, a focused check. Each Node test command uses TAP;
the tool never runs a shell command supplied by the caller. Migration and
integration remain pinned runbook work, not executable modules.

### Live terminal (`--live`)

From a local interactive terminal, `npm test` opens the live Server panel
and leaves a short result and log path when it finishes. Use `npm run test:server`
for the full streamed output. CI, redirected output, source exports without
a Git checkout, and `npm test` with extra arguments use the streamed command
automatically.

On an interactive terminal, `--live` renders the same run as a full-screen
live panel while it executes, then prints the same report, receipt, and exit
code as the plain run:

```text
node tools/test-diagnostics/diagnose.mjs --module server --live
node tools/test-diagnostics/diagnose.mjs --module worker --live
node tools/test-diagnostics/diagnose.mjs --module agent --live
```

The panel is driven only by real TAP events from the child process: a row
opens when TAP announces a test, closes on its result line, and only gains
duration and failure detail from the YAML block Node prints after the
result. Progress uses the TAP plan (`1..N`) as its only denominator; before
the plan arrives progress is shown as indeterminate, never estimated. The
five module tabs show the running module live; Worker and Agent stay
Pending until actually run, Migration stays Manual, and Integration stays
Not Run — a module with no execution evidence is never shown as passed or
failed, and nothing is counted twice.

Keys: Up/Down select a test, Enter expands its detail, Tab switches the
viewed module, L toggles the raw log tail, Ctrl+C interrupts the run
(status Interrupted, exit code and signal preserved). The panel uses the
alternate screen and restores the terminal on exit. On a non-TTY, or when
`CI` is set, `--live` falls back to the plain run automatically: no ANSI
output, same steps, same receipt, same exit-code rule. The CLI exit code,
the child exit code, and the report-read result are three different numbers
and are never mixed: a nonzero child exit is preserved, an interrupted run
exits 1, and a run whose TAP is incomplete exits 1 even when the child
exited 0.

The terminal shows only the result, counters, first failed TAP line, and
paths to the local receipt and complete stdout/stderr log. Each run gets its
own OS temp directory. The receipt records the intended command(s), attempted
steps, Node version, checkout SHA, clean-state check, UTC timestamps, exit
code, signal, and log completeness. An interrupted process is not a pass. A
dirty or changed worktree may run, but its result is not exact-commit evidence.
Keep the raw log local, save it before temp cleanup if needed, and share only
sanitized results. A nonzero child exit is preserved; incomplete output or
an interrupted run without an exit code returns 1; input/setup errors return 2.

### Read existing evidence

Capture a check in its own log (stdout and stderr), with the original exit code
and the full checkout SHA. Use TAP, not an interactive reporter. Example on
PowerShell for one Agent check, from the repository root:

```powershell
node --test --test-reporter=tap server/tests/agent-g4-contract.test.mjs *> agent.log
$code = $LASTEXITCODE
$sha = (git rev-parse HEAD).Trim()
$node = (node --version).Trim()
@{
  schemaVersion = 1; module = 'agent'; environment = 'local'; sha = $sha
  tests = @(@{ module = 'agent'; profile = 'focused'; environment = 'local'; sha = $sha; node = $node; exitCode = $code; log = 'agent.log' })
} | ConvertTo-Json -Depth 5 | Set-Content -Encoding utf8 bundle.json
node tools/test-diagnostics/diagnose.mjs --bundle bundle.json
```

For full local Server or Worker evidence, use the generated bundle with the
fixed command list and a verified clean worktree. Read a full Server bundle
using the same test inventory and runner, because the suite is split into
TAP batches based on the command length. Manual Server, Worker and
Agent evidence may be labeled `focused`, with one TAP section. Migration and
integration must be labeled `manual` and supply the expected count explicitly.
Bundles without a matching test module and profile are unverified. Include the actual
exit code or omit it if it was lost. Missing summaries, missing exit codes,
invalid counters and mismatched evidence do not pass. A complete run whose
required TAP section has no passing tests is not a pass. Nonzero exit or a
visible test failure remains failed even when the log was cut off. The report
points to the original log entry by bundle index and line, never by printing
raw test names, stack traces, paths or output. CLI exit 0 means the **report
was read**, not that a test gate passed. Exit 2 is an input/usage error.

Optional arrays in the same bundle:

- `ci`: supply `environment: "ci"`, full `sha`, `lane` (`main`, `worker`,
  `codeql`, `governance`), `result` (such as `success`, `failure`, `skipped`,
  `in_progress`, or `not_run`), and the native GitHub Actions `runUrl`.
  These are claims only: a trusted-looking URL does not verify the run,
  so the offline report labels CI unverified. Check the native run and its
  actual head separately, not the target branch or a merge preview.
- `services`: supply the observed `environment`, full deployed source
  `sha`, `service` and UTC `observedAt`, with the following allowlisted
  values under `observed`. Put a receipt into this bundle only after
  verifying its origin. Use a separate bundle for a different environment
  or commit; unknown, mismatched, future-dated or over-24-hour-old service
  evidence is not treated as current. `recorded` is not `healthy`.

| Service | Fields |
| --- | --- |
| `bwh` | `process`: running/stopped; `health`: ok/unhealthy; `writer`: BWH_ACTIVE/FROZEN/D1_ACTIVE/RECOVERY |
| `worker` | `health`: ok/unhealthy; `d1Binding`: matches_expected/mismatch (never the raw database ID) |
| `agent` | `process`: running/stopped; `mode`: disabled/dry_run/apply |
| `d1` | `writer`: BWH_ACTIVE/FROZEN/D1_ACTIVE/RECOVERY |

Logs must be regular `.log`/`.tap` files inside the bundle directory, at most
64 MiB each. The offline viewer does not validate the origin of copied receipts,
infer missing results, or automatically reopen CI. Keep the raw
local log separate from the shareable report and share only sanitized evidence.
