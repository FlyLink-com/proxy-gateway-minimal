import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

const args = process.argv.slice(2);
// Windows console sessions, including ConPTY, can expose TERM=dumb.
const interactiveTerminal = process.stdin.isTTY && process.stdout.isTTY &&
  (process.platform === "win32" || process.env.TERM !== "dumb");
if (args.length === 0 && interactiveTerminal && !process.env.CI && existsSync(new URL("../.git", import.meta.url))) {
  const { runDiagnosticCli } = await import("../tools/test-diagnostics/diagnose.mjs");
  await runDiagnosticCli(["--module", "server", "--live"]);
} else {
  const npmCli = process.env.npm_execpath;
  if (!npmCli) {
    console.error("Run this script through npm test.");
    process.exitCode = 2;
  } else {
    const result = spawnSync(process.execPath, [npmCli, "run", "test:server", ...args], {
      stdio: "inherit",
    });
    if (result.error) console.error(result.error.message);
    process.exitCode = result.status ?? 1;
  }
}
