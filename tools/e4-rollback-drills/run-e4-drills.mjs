// E4 — drill runner: executes the E4 rollback drills and writes the
// per-drill JSONL receipt.
//
//   node tools/e4-rollback-drills/run-e4-drills.mjs [--receipt <path>]
//
// Exit 0 only when all drills pass. The receipt file gets one JSON
// object per drill (D-1, D-2, D-3, D-5, D-6, D-7, D-8).

import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const receiptIndex = args.indexOf("--receipt");
const receipt = receiptIndex >= 0
  ? resolve(args[receiptIndex + 1])
  : join(repoRoot, "e4-drill-receipts.jsonl");
if (existsSync(receipt)) rmSync(receipt, { force: true });
const run = spawnSync(
  process.execPath,
  ["--test", join(repoRoot, "server", "tests", "e4-rollback-drills.test.mjs")],
  { cwd: repoRoot, env: { ...process.env, E4_DRILL_RECEIPT: receipt }, encoding: "utf8" },
);
process.stdout.write(run.stdout ?? "");
process.stderr.write(run.stderr ?? "");
console.log(`\n[e4-drills] receipt: ${receipt} (exists: ${existsSync(receipt)})`);
process.exit(run.status ?? 1);
