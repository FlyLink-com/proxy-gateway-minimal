// E4 — sealed-export CLI (D-5 restore proof, D-6 sealed-export package).
//
//   node tools/e4-rollback-drills/seal-d1-export.mjs seal --db <sqlite-file> --out <dir> --label <label>
//     Reads a LOCAL SQLite file, dumps it to export.sql, writes
//     manifest.json (SHA-256, byte count, per-table row counts + row
//     hashes, schema hash, trigger list, authority readback).
//
//   node tools/e4-rollback-drills/seal-d1-export.mjs verify --export <dir> --target <sqlite-file>
//     Restores the sealed export into a fresh database file and verifies
//     the four D-5 items: (a) data, (b) DDL, (c) triggers, (d) authority.
//
// This CLI works on LOCAL SQLite files only. The production-D1 variant
// is documented in d6-sealed-export-package.md (wrangler d1 export +
// wrangler d1 time-travel info) and is NOT executed by this tool: it
// needs a Cloudflare token and a separate production-D1 authorization.

import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import Database from "better-sqlite3";
import { sealExport, verifySealedExport } from "./e4-drill-harness.mjs";

function usage() {
  console.error(`usage:
  seal   --db <sqlite-file> --out <dir> [--label <label>]
  verify --export <dir> --target <sqlite-file>`);
  process.exitCode = 2;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith("--")) args[argv[i].slice(2)] = argv[i + 1];
  }
  return args;
}

const [command, ...rest] = process.argv.slice(2);
const args = parseArgs(rest);

if (command === "seal") {
  if (!args.db || !args.out) usage();
  const db = new Database(resolve(args.db), { readonly: true });
  try {
    const outDir = resolve(args.out);
    mkdirSync(outDir, { recursive: true });
    const { manifest } = sealExport(db, outDir, args.label ?? "e4-sealed-export");
    console.log(JSON.stringify({ ok: true, command: "seal", sha256: manifest.sha256, byteCount: manifest.byteCount, tables: Object.keys(manifest.tables).length, triggers: manifest.triggers.length, authority: manifest.authority }, null, 2));
  } finally {
    db.close();
  }
} else if (command === "verify") {
  if (!args.export || !args.target) usage();
  const targetPath = resolve(args.target);
  mkdirSync(dirname(targetPath), { recursive: true });
  const result = verifySealedExport(resolve(args.export), targetPath);
  console.log(JSON.stringify({ ok: result.pass, command: "verify", checks: result.checks }, null, 2));
  if (!result.pass) process.exitCode = 1;
} else {
  usage();
}
