import assert from "node:assert/strict";
import {generateKeyPairSync} from "node:crypto";
import Database from "better-sqlite3";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import {createReadOnlyMaterialHandoffControlStore} from "../services/edge/material-handoff-readonly-control-store.mjs";
import {createSqliteSubscriptionControlStore} from "../services/platform/subscription-control-db.mjs";
import {buildAgentPublicationCandidate} from "../services/platform/c1/c1-agent-publication-local.mjs";
import {
  C1_SOURCE_REQUIRED_TABLES,
  hasC1SourceReadbackSchema
} from "../services/platform/c1/c1-source-schema.mjs";

const NOW = "2026-06-13T12:00:00.000Z";
const VALID_UNTIL = "2099-07-13T12:00:00.000Z";
const SOURCE_DIGEST = "sha256:" + "a".repeat(64);
const G4_DIGEST = "c".repeat(64);

test("C1 source readiness requires the agent-scoped coordinator log tables", () => {
  const db = new Database(":memory:");
  try {
    for (const table of C1_SOURCE_REQUIRED_TABLES.filter((name) => !name.startsWith("d1_agent_"))) {
      db.exec('CREATE TABLE "' + table + '" (id INTEGER PRIMARY KEY)');
    }
    db.exec("CREATE TABLE d1_freeze_drain_coordinator_log (id INTEGER PRIMARY KEY)");
    db.exec("CREATE TABLE d1_snapshot_gate_log (id INTEGER PRIMARY KEY)");

    assert.equal(hasC1SourceReadbackSchema(db), false);

    for (const table of C1_SOURCE_REQUIRED_TABLES.filter((name) => name.startsWith("d1_agent_"))) {
      db.exec('CREATE TABLE "' + table + '" (id INTEGER PRIMARY KEY)');
    }
    assert.deepEqual(
      C1_SOURCE_REQUIRED_TABLES.filter((name) => name.startsWith("d1_agent_")),
      [
        "d1_agent_freeze_drain_coordinator_log",
        "d1_agent_snapshot_gate_log"
      ]
    );
    assert.equal(hasC1SourceReadbackSchema(db), true);
  } finally {
    db.close();
  }
});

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

test("agent publication candidate builds through the real read-only snapshot API", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "c1-agent-publication-candidate-"));
  const dbPath = join(tempDir, "control.sqlite");
  let store;
  try {
    store = createSqliteSubscriptionControlStore({dbPath});
    store.upsertEdgeRegisteredNode({
      nodeRef: "node-bwh-a",
      providerRef: "provider-bwh",
      regionRef: "region-bwh",
      roleRef: "data-plane",
      channelRefs: ["channel-bwh-a"],
      imageManifestRef: "node-image-manifest-test",
      releaseRef: "release-node-image-test",
      lifecycle: "registered",
      status: "active",
      firstBootPacketRef: "first-boot-bwh-test",
      registeredAt: NOW,
      updatedAt: NOW,
      metadata: {
        source: "node-image-first-boot-packet",
        receiptGateRequired: true,
        imageSafeConfirmed: true,
        artifactHashRecorded: true,
        wireguardPlanRef: "wg-plan-synthetic"
      }
    });
    store.createAccount({
      id: "acct_c1_publication_test",
      ownerRef: "portal_user_c1_publication_test",
      status: "active",
      createdAt: NOW,
      updatedAt: NOW,
      metadata: {source: "test"}
    });
    store.createEntitlement({
      id: "ent_c1_publication_test",
      accountId: "acct_c1_publication_test",
      plan: "monthly",
      status: "active",
      validFrom: NOW,
      validUntil: VALID_UNTIL,
      trafficLimitBytes: 1024,
      createdAt: NOW,
      updatedAt: NOW
    });
    store.upsertPortalAccessRequest({
      id: "pareq_c1_publication_test",
      portalUserRef: "portal_user_c1_publication_test",
      plan: "monthly",
      clientTarget: "clash",
      durationDays: 30,
      quantity: 1,
      status: "delivered",
      nextAction: "user_can_use_access",
      noteProvided: false,
      priorTrialState: "not_applicable",
      submittedAt: NOW,
      updatedAt: NOW,
      reviewedAt: NOW,
      reviewedByRef: "portal_auto_issuer",
      expiresAt: VALID_UNTIL,
      validUntil: VALID_UNTIL,
      entitlementRef: "ent_c1_publication_test",
      accessGrantRef: "grant_c1_publication_test",
      tenantId: "tenant_c1_publication_test",
      artifactId: "artifact_c1_publication_test",
      edgeCredentials: [{
        edgeChannelRef: "channel-bwh-a",
        edgeCredentialRef: "edgecred_c1_publication_test",
        edgeMaterialDigest: SOURCE_DIGEST
      }]
    });
    store.close();
    store = null;

    const pair = generateKeyPairSync("ed25519");
    const candidate = buildAgentPublicationCandidate({
      mode: "local-rehearsal",
      dbPath,
      scope: {
        nodeRef: "node-bwh-a",
        providerRef: "provider-bwh",
        channelRefs: ["channel-bwh-a"]
      },
      basis: {
        snapshotId: "snapshot_c1_publication_test",
        snapshotDigest: "b".repeat(64),
        releaseDigest: "d".repeat(64),
        targetRef: "target_c1_publication_test",
        epoch: 1,
        phase: "FROZEN",
        cutoff: NOW
      },
      key: pair.privateKey,
      findVerifiedMaterial(input) {
        return {...input, g4Digest: G4_DIGEST};
      }
    });

    assert.equal(candidate.payload.kind, "c1-agent-publication-v1");
    assert.equal(candidate.payload.rows.agent_nodes[0].node_ref, "node-bwh-a");
    assert.equal(candidate.payload.rows.agent_desired_state_materials[0].digest, G4_DIGEST);
    assert.match(candidate.digest, /^[0-9a-f]{64}$/);
    assert.ok(candidate.signature);
  } finally {
    store?.close();
    rmSync(tempDir, {recursive: true, force: true, maxRetries: 3, retryDelay: 50});
  }
});

function seedPublicationCandidateFixture(store, {requestId, validUntil = VALID_UNTIL, edgeCredentials}) {
  const accountId = `${requestId}_account`;
  const entitlementId = `${requestId}_entitlement`;
  store.upsertEdgeRegisteredNode({
    nodeRef: "node-bwh-a",
    providerRef: "provider-bwh",
    regionRef: "region-bwh",
    roleRef: "data-plane",
    channelRefs: ["channel-bwh-a"],
    imageManifestRef: "node-image-manifest-test",
    releaseRef: "release-node-image-test",
    lifecycle: "registered",
    status: "active",
    firstBootPacketRef: "first-boot-bwh-test",
    registeredAt: NOW,
    updatedAt: NOW,
    metadata: {
      source: "node-image-first-boot-packet",
      receiptGateRequired: true,
      imageSafeConfirmed: true,
      artifactHashRecorded: true,
      wireguardPlanRef: "wg-plan-synthetic"
    }
  });
  store.createAccount({
    id: accountId,
    ownerRef: `${requestId}_owner`,
    status: "active",
    createdAt: NOW,
    updatedAt: NOW,
    metadata: {source: "test"}
  });
  store.createEntitlement({
    id: entitlementId,
    accountId,
    plan: "monthly",
    status: "active",
    validFrom: NOW,
    validUntil: VALID_UNTIL,
    trafficLimitBytes: 1024,
    createdAt: NOW,
    updatedAt: NOW
  });
  store.upsertPortalAccessRequest({
    id: requestId,
    portalUserRef: `${requestId}_owner`,
    plan: "monthly",
    clientTarget: "clash",
    durationDays: 30,
    quantity: 1,
    status: "delivered",
    nextAction: "user_can_use_access",
    noteProvided: false,
    priorTrialState: "not_applicable",
    submittedAt: NOW,
    updatedAt: NOW,
    reviewedAt: NOW,
    reviewedByRef: "portal_auto_issuer",
    expiresAt: validUntil,
    validUntil,
    entitlementRef: entitlementId,
    accessGrantRef: `${requestId}_grant`,
    tenantId: `${requestId}_tenant`,
    artifactId: `${requestId}_artifact`,
    edgeCredentials
  });
}

function publicationCandidateInput(dbPath, findVerifiedMaterial = (input) => ({...input, g4Digest: G4_DIGEST})) {
  const pair = generateKeyPairSync("ed25519");
  return {
    mode: "local-rehearsal",
    dbPath,
    scope: {
      nodeRef: "node-bwh-a",
      providerRef: "provider-bwh",
      channelRefs: ["channel-bwh-a"]
    },
    basis: {
      snapshotId: "snapshot_c1_publication_test",
      snapshotDigest: "b".repeat(64),
      releaseDigest: "d".repeat(64),
      targetRef: "target_c1_publication_test",
      epoch: 1,
      phase: "FROZEN",
      cutoff: NOW
    },
    key: pair.privateKey,
    findVerifiedMaterial
  };
}

test("publication projection uses the frozen cutoff instead of wall-clock time", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "c1-agent-publication-cutoff-"));
  const dbPath = join(tempDir, "control.sqlite");
  let store;
  try {
    store = createSqliteSubscriptionControlStore({dbPath});
    const cutoffValidUntil = "2026-07-13T12:00:00.000Z";
    seedPublicationCandidateFixture(store, {
      requestId: "pareq_c1_cutoff_test",
      validUntil: cutoffValidUntil,
      edgeCredentials: [{
        edgeChannelRef: "channel-bwh-a",
        edgeCredentialRef: "edgecred_c1_cutoff_test",
        edgeMaterialDigest: SOURCE_DIGEST
      }]
    });
    store.close();
    store = null;

    const candidate = buildAgentPublicationCandidate(publicationCandidateInput(dbPath));
    assert.deepEqual(
      candidate.payload.rows.agent_desired_state_materials.map((row) => row.edge_credential_ref),
      ["edgecred_c1_cutoff_test"]
    );
    assert.equal(candidate.payload.rows.agent_desired_states[0].expires_at, cutoffValidUntil);
  } finally {
    store?.close();
    rmSync(tempDir, {recursive: true, force: true, maxRetries: 3, retryDelay: 50});
  }
});

test("publication refuses an active portal credential with a missing material digest", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "c1-agent-publication-incomplete-"));
  const dbPath = join(tempDir, "control.sqlite");
  let store;
  let corruptor;
  try {
    store = createSqliteSubscriptionControlStore({dbPath});
    seedPublicationCandidateFixture(store, {
      requestId: "pareq_c1_complete_test",
      edgeCredentials: [{
        edgeChannelRef: "channel-bwh-a",
        edgeCredentialRef: "edgecred_c1_complete_test",
        edgeMaterialDigest: SOURCE_DIGEST
      }]
    });
    seedPublicationCandidateFixture(store, {
      requestId: "pareq_c1_incomplete_test",
      edgeCredentials: [{
        edgeChannelRef: "channel-bwh-a",
        edgeCredentialRef: "edgecred_c1_missing_digest_test",
        edgeMaterialDigest: SOURCE_DIGEST
      }]
    });
    store.close();
    store = null;

    // The persisted column is NOT NULL, but an empty digest is still an
    // incomplete material attestation and must not be silently filtered out.
    corruptor = new Database(dbPath);
    corruptor.prepare(`
      update platform_portal_edge_credentials
         set edge_material_digest = ''
       where request_id = ? and edge_credential_ref = ?
    `).run("pareq_c1_incomplete_test", "edgecred_c1_missing_digest_test");
    corruptor.close();
    corruptor = null;

    let attestationCalls = 0;
    assert.throws(
      () => buildAgentPublicationCandidate(publicationCandidateInput(dbPath, (input) => {
        attestationCalls += 1;
        return {...input, g4Digest: G4_DIGEST};
      })),
      (error) => error?.code === "publication_source_incomplete"
    );
    assert.equal(attestationCalls, 0);
  } finally {
    corruptor?.close();
    store?.close();
    rmSync(tempDir, {recursive: true, force: true, maxRetries: 3, retryDelay: 50});
  }
});
