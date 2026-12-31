import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import {createReadOnlyMaterialHandoffControlStore} from "../services/edge/material-handoff-readonly-control-store.mjs";

const NOW = "2026-06-13T12:00:00.000Z";


test("read-only snapshot keeps successive projections on one SQLite read view", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "c1-readonly-snapshot-"));
  const dbPath = join(tempDir, "control.sqlite");
  let setup;
  let reader;
  let writer;
  try {
    setup = new Database(dbPath);
    setup.pragma("journal_mode = WAL");
    setup.exec(`
      CREATE TABLE platform_edge_registered_nodes (
        node_ref TEXT PRIMARY KEY,
        provider_ref TEXT NOT NULL,
        region_ref TEXT NOT NULL,
        role_ref TEXT NOT NULL,
        channel_refs_json TEXT NOT NULL,
        image_manifest_ref TEXT NOT NULL,
        release_ref TEXT NOT NULL,
        lifecycle TEXT NOT NULL,
        status TEXT NOT NULL,
        first_boot_packet_ref TEXT NOT NULL,
        registered_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        metadata_json TEXT NOT NULL
      );
    `);
    setup.prepare(`
      INSERT INTO platform_edge_registered_nodes (
        node_ref, provider_ref, region_ref, role_ref, channel_refs_json,
        image_manifest_ref, release_ref, lifecycle, status, first_boot_packet_ref,
        registered_at, updated_at, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "node-bwh-a", "provider-bwh", "region-bwh", "data-plane", '["channel-bwh-a"]',
      "image-manifest-test", "release-test", "registered", "active", "boot-packet-test",
      NOW, NOW, "{}"
    );
    setup.close();
    setup = null;

    reader = createReadOnlyMaterialHandoffControlStore({dbPath});
    writer = new Database(dbPath);

    const observed = reader.readSnapshot(() => {
      const before = reader.getEdgeRegisteredNode("node-bwh-a");
      writer.prepare(
        "UPDATE platform_edge_registered_nodes SET status = ?, updated_at = ? WHERE node_ref = ?"
      ).run("maintenance", "2026-06-13T12:01:00.000Z", "node-bwh-a");
      const during = reader.getEdgeRegisteredNode("node-bwh-a");
      return [before.status, during.status];
    });

    assert.deepEqual(observed, ["active", "active"]);
    assert.equal(reader.getEdgeRegisteredNode("node-bwh-a").status, "maintenance");
  } finally {
    reader?.close();
    writer?.close();
    setup?.close();
    rmSync(tempDir, {recursive: true, force: true, maxRetries: 3, retryDelay: 50});
  }
});

