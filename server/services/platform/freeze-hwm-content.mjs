import { createHash } from "node:crypto";

export const HWM_CONTENT_DEFINITION = "sqlite-table-content-sha256-v1";

const TYPE_TAGS = Object.freeze({ null: 0, integer: 1, real: 2, text: 3, blob: 4 });

function quoteIdentifier(name) {
  return `"${name.replaceAll('"', '""')}"`;
}

// Frame each SQLite value by storage class and byte length. TEXT is read as
// bytes, so even non-UTF-8 text remains distinct. Safe integers preserve the
// full SQLite integer range, and REAL values use their binary representation.
function hashValue(hash, type, value) {
  let bytes;
  switch (type) {
    case "null":
      bytes = Buffer.alloc(0);
      break;
    case "integer":
      bytes = Buffer.from(value.toString(10));
      break;
    case "real":
      bytes = Buffer.allocUnsafe(8);
      bytes.writeDoubleBE(value);
      break;
    case "text":
    case "blob":
      bytes = value;
      break;
    default:
      throw new TypeError("Unsupported SQLite storage class in freeze HWM");
  }
  const frame = Buffer.allocUnsafe(9);
  frame[0] = TYPE_TAGS[type];
  frame.writeBigUInt64BE(BigInt(bytes.length), 1);
  hash.update(frame).update(bytes);
}

function visibleRowId(db, table) {
  const { wr } = db.prepare(
    "select wr from pragma_table_list where schema = 'main' and name = ?",
  ).safeIntegers(false).get(table);
  if (wr === 1) return null;
  const declared = new Set(db.prepare(
    "select lower(name) from pragma_table_xinfo(?, 'main')",
  ).pluck(true).all(table));
  return ["_rowid_", "rowid", "oid"].find((alias) => !declared.has(alias)) ?? null;
}

function readTableMark(db, table) {
  const source = `main.${quoteIdentifier(table)}`;
  const columns = db.prepare(`select * from ${source}`).columns().map(({ name }) => name);
  const rowId = visibleRowId(db, table);
  // Some business queries use an accessible rowid as a tie-breaker. Bind its
  // value to its row even when the table has a separate declared primary key.
  const rowColumns = rowId === null ? columns : [rowId, ...columns];
  const projection = rowColumns.map((name) => {
    const column = quoteIdentifier(name);
    return `typeof(${column}), case typeof(${column}) when 'text' then cast(${column} as blob) else ${column} end`;
  }).join(", ");
  const statement = db.prepare(`select ${projection} from ${source}`).raw(true).safeIntegers(true);
  const rowDigests = [];
  for (const row of statement.iterate()) {
    const rowHash = createHash("sha256").update("freeze-hwm-row-v1\0");
    for (let index = 0; index < row.length; index += 2) {
      hashValue(rowHash, row[index], row[index + 1]);
    }
    rowDigests.push(rowHash.digest("hex"));
  }
  // Sort fixed-width digests, never rows, to keep duplicate rows and make the
  // result independent of scan order. The column list binds the row layout.
  rowDigests.sort();
  const tableHash = createHash("sha256").update("freeze-hwm-table-v1\0");
  tableHash.update(JSON.stringify({ rowId, columns })).update("\0");
  for (const digest of rowDigests) tableHash.update(digest);
  const maxUpdatedAt = columns.includes("updated_at")
    ? db.prepare(`select max(updated_at) as m from ${source}`).safeIntegers(true).get().m
    : null;
  return {
    table,
    rowCount: rowDigests.length,
    maxUpdatedAt: maxUpdatedAt === null ? null : String(maxUpdatedAt),
    contentSha256: tableHash.digest("hex"),
  };
}

export function readContentHighWaterMark(db, excludedTables) {
  // A read transaction gives one SQLite snapshot when called directly by
  // A2 or the collector. Receipt builders already hold an immediate lock.
  return db.transaction(() => {
    const tables = db.prepare(
      `select name from main.sqlite_master
        where type = 'table'
          and name not like 'sqlite_%'
          and name not in (${excludedTables.map(() => "?").join(",")})
        order by name asc`,
    ).all(...excludedTables).map(({ name }) => readTableMark(db, name));
    return {
      contentDefinition: HWM_CONTENT_DEFINITION,
      tables,
      totalRows: tables.reduce((sum, entry) => sum + entry.rowCount, 0),
    };
  })();
}

export function hasHwmContent(mark, { allowLegacy = false } = {}) {
  if (!mark || !Array.isArray(mark.tables) || !mark.tables.every((entry) => entry && typeof entry === "object")) {
    return false;
  }
  if (!Object.hasOwn(mark, "contentDefinition")) {
    return allowLegacy && mark.tables.every((entry) => !Object.hasOwn(entry, "contentSha256"));
  }
  return mark.contentDefinition === HWM_CONTENT_DEFINITION && mark.tables.every((entry) =>
    typeof entry.contentSha256 === "string" && /^[0-9a-f]{64}$/.test(entry.contentSha256));
}
