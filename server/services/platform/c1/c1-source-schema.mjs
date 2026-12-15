import {WRITER_AUTHORITY_TABLE} from "../c1-agent-writer-authority.mjs";
import {
  COORDINATOR_LOG_TABLE,
  SNAPSHOT_GATE_LOG_TABLE
} from "./d1-card9-freeze-drain-coordinator.mjs";

export const C1_SOURCE_REQUIRED_TABLES = Object.freeze([
  "c1_scoped_signed_basis",
  COORDINATOR_LOG_TABLE,
  SNAPSHOT_GATE_LOG_TABLE,
  WRITER_AUTHORITY_TABLE
]);

export function hasC1SourceReadbackSchema(db) {
  const has = db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?"
  );
  return C1_SOURCE_REQUIRED_TABLES.every((name) => Boolean(has.get(name)));
}
