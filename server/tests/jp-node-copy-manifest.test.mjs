import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Guards the JP node onboarding runbook's copy manifest
// (docs/runbooks/jp-node-onboarding.md, section 0) against drift from
// the real static import closure of the two node-side entry points.
// Assembling /opt/flylink-node from a stale manifest starts the
// metering agent with ERR_MODULE_NOT_FOUND (PR #1271 Codex P1): the
// manifest must list exactly the files the closure reaches -- no
// missing shared/ implementation, no leftover server/ shim.

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RUNBOOK_PATH = join(REPOSITORY_ROOT, "docs/runbooks/jp-node-onboarding.md");
const ENTRY_POINTS = [
  "agent/credential-material-sync.mjs",
  "agent/node-metering-agent.mjs"
];
const MANIFEST_START = "<!-- node-copy-manifest:start -->";
const MANIFEST_END = "<!-- node-copy-manifest:end -->";

// Static import/export-from and side-effect imports, dynamic
// import("...") literals, and new URL("...", import.meta.url) sibling
// loads: every way a closure file can pull in another repo file.
const SPECIFIER_PATTERNS = [
  /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
  /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /new URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g
];

function toRepoRelative(absolutePath) {
  return relative(REPOSITORY_ROOT, absolutePath).split("\\").join("/");
}

function resolveRelativeSpecifier(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.mjs`,
    `${base}.js`,
    `${base}.json`,
    join(base, "index.mjs"),
    join(base, "index.js")
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function computeImportClosure() {
  const closure = new Set();
  const unresolved = [];
  const queue = ENTRY_POINTS.map((entry) => join(REPOSITORY_ROOT, entry));
  while (queue.length > 0) {
    const file = queue.pop();
    if (closure.has(file)) continue;
    closure.add(file);
    if (!file.endsWith(".mjs") && !file.endsWith(".js")) continue;
    const source = readFileSync(file, "utf8");
    for (const pattern of SPECIFIER_PATTERNS) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(source)) !== null) {
        const specifier = match[1];
        if (!specifier.startsWith("./") && !specifier.startsWith("../")) continue;
        const resolved = resolveRelativeSpecifier(file, specifier);
        if (resolved === null) {
          unresolved.push(`${toRepoRelative(file)} -> ${specifier}`);
        } else if (!closure.has(resolved)) {
          queue.push(resolved);
        }
      }
    }
  }
  assert.deepEqual(
    unresolved,
    [],
    `unresolved relative module specifiers in the node agent closure:\n${unresolved.join("\n")}`
  );
  return [...closure].map(toRepoRelative).sort();
}

function readCopyManifest() {
  const runbook = readFileSync(RUNBOOK_PATH, "utf8");
  const start = runbook.indexOf(MANIFEST_START);
  const end = runbook.indexOf(MANIFEST_END);
  assert.notEqual(start, -1, `runbook is missing the ${MANIFEST_START} marker`);
  assert.notEqual(end, -1, `runbook is missing the ${MANIFEST_END} marker`);
  assert.ok(start < end, "runbook copy manifest markers are out of order");
  const block = runbook.slice(start + MANIFEST_START.length, end);
  const paths = new Set();
  for (const match of block.matchAll(/`([^`]+\.mjs)`/g)) {
    paths.add(match[1]);
  }
  return [...paths].sort();
}

test("jp-node runbook copy manifest block exists and names real files", () => {
  const manifest = readCopyManifest();
  assert.ok(manifest.length > 0, "copy manifest is empty");
  for (const entry of ENTRY_POINTS) {
    assert.ok(manifest.includes(entry), `copy manifest omits entry point ${entry}`);
  }
  for (const path of manifest) {
    assert.ok(
      existsSync(join(REPOSITORY_ROOT, path)),
      `copy manifest names a file that does not exist: ${path}`
    );
  }
});

test("jp-node runbook copy manifest equals the sync+metering import closure", () => {
  const manifest = readCopyManifest();
  const closure = computeImportClosure();
  const onlyInManifest = manifest.filter((path) => !closure.includes(path));
  const onlyInClosure = closure.filter((path) => !manifest.includes(path));
  assert.deepEqual(
    { onlyInManifest, onlyInClosure },
    { onlyInManifest: [], onlyInClosure: [] },
    "runbook copy manifest and the agent import closure have drifted apart; " +
      "update docs/runbooks/jp-node-onboarding.md section 0 so the manifest " +
      "lists exactly the closure files"
  );
});
