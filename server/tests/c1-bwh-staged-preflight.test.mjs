// C1 staged preflight target pin (E2, FL-ENGINEERING-CLOSURE-002).
//
// The staged host preflight pins its expected L1 target in source
// (server/services/platform/c1/c1-bwh-staged-preflight.mjs). It was
// left pointing at the superseded L1 library 7b8837ff while the
// current l1-final is df4416ab-a22e-4d8c-a9e0-875155c3f0d3
// (ops/l1-source/l1-d1-receipt-bootstrap.mjs, the bootstrap record for
// the current target). A stale pin means the staged preflight can
// never match a host config bound to l1-final. This test pins the
// staged script to the bootstrap record, so the two can only drift
// together, and proves the script still refuses to run anywhere the
// staged host config is absent (fail-closed, no DB touched).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { target as bootstrapTarget } from "../../ops/l1-source/l1-d1-receipt-bootstrap.mjs";

const STAGED_PREFLIGHT_PATH = fileURLToPath(
  new URL("../../server/services/platform/c1/c1-bwh-staged-preflight.mjs", import.meta.url),
);
const OLD_L1_UUID = "7b8837ff-3770-46c6-817d-5f2a510134cd";

test("staged preflight pins the current l1-final target, not the superseded library", () => {
  assert.equal(bootstrapTarget.name, "flylink-control-migration-l1-final");
  assert.equal(bootstrapTarget.uuid, "df4416ab-a22e-4d8c-a9e0-875155c3f0d3");
  const source = readFileSync(STAGED_PREFLIGHT_PATH, "utf8");
  assert.equal(source.includes(OLD_L1_UUID), false, "old L1 uuid must not appear in the staged pin");
  const match = source.match(/target:'([0-9a-f-]{36})'/);
  assert.ok(match, "staged pin carries a target uuid");
  assert.equal(match[1], bootstrapTarget.uuid, "staged pin equals the bootstrap record for l1-final");
});

test("staged preflight refuses to run without its operator argument and without the staged host config", () => {
  // Match the receipt as an exact stderr line: Node may emit an
  // ExperimentalWarning for node:sqlite on stderr in CI (Node 22),
  // before or after the script's own fail-closed receipt, which is
  // not part of that receipt.
  const hasReceiptLine = (output, code) => output.split(/\r?\n/).map((line) => line.trim()).includes(code);
  const noArgs = spawnSync(process.execPath, [STAGED_PREFLIGHT_PATH], { encoding: "utf8" });
  assert.equal(noArgs.status, 1);
  assert.equal(hasReceiptLine(noArgs.stderr, "staged_operator_disabled"), true);
  assert.equal(noArgs.stdout, "");
  const noConfig = spawnSync(process.execPath, [STAGED_PREFLIGHT_PATH, "preflight"], { encoding: "utf8" });
  assert.equal(noConfig.status, 1);
  assert.equal(hasReceiptLine(noConfig.stderr, "staged_preflight_failed"), true);
  assert.equal(noConfig.stdout, "");
});
