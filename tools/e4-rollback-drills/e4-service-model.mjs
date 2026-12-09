// E4 — BWH service boot model (D-8 drill child process).
//
// Models the production service's boot contract: on start it reads the
// durable writer-authority record, and refuses to serve unless the
// phase is BWH_ACTIVE. A state inconsistency (e.g. an unfreeze that was
// reported successful but never persisted — the 2026-11-28 accident)
// makes the boot fail fast with WriterAuthorityError instead of serving
// on a wrong authority; a supervisor restart cannot fix that state.
//
//   node tools/e4-rollback-drills/e4-service-model.mjs --db <sqlite-file>
//
// Exit 0: READY (phase BWH_ACTIVE, serving until SIGTERM).
// Exit 3: BOOT_REFUSED with a WriterAuthorityError code on stderr.

import Database from "better-sqlite3";
import { readWriterAuthority } from "../../server/services/platform/c1-agent-writer-authority.mjs";

const args = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i].startsWith("--")) args[argv[i].slice(2)] = argv[i + 1];
}
if (!args.db) {
  console.error(JSON.stringify({ ok: false, code: "service_model_missing_db" }));
  process.exit(2);
}

const db = new Database(args.db, { readonly: true });
let current;
try {
  current = readWriterAuthority(db);
} catch (error) {
  console.error(JSON.stringify({ ok: false, code: error?.code ?? "writer_authority_unavailable", message: error?.message ?? String(error) }));
  process.exit(3);
}
if (!current || current.phase !== "BWH_ACTIVE") {
  console.error(JSON.stringify({
    ok: false,
    code: "writer_authority_not_bwh",
    phase: current?.phase ?? null,
    epoch: current?.epoch ?? null,
    message: `BWH service boot refused: phase must be BWH_ACTIVE, current phase is ${current?.phase ?? "unknown"}`,
  }));
  process.exit(3);
}
console.log(JSON.stringify({ ok: true, status: "READY", phase: current.phase, epoch: current.epoch, pid: process.pid }));
const heartbeat = setInterval(() => {
  console.log(JSON.stringify({ ok: true, status: "HEARTBEAT", pid: process.pid }));
}, 5000);
process.on("SIGTERM", () => {
  clearInterval(heartbeat);
  try { db.close(); } catch {}
  process.exit(0);
});
