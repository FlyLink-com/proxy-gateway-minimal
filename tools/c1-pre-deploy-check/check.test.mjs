// Self-test for check.mjs — fixture-only, no live token, no live
// Cloudflare calls. Fixtures are the T03 raw API captures
// (t03-02-settings, t03-14-version-e5aa6718, t03-03-deployments,
// t03-11-version-7bec79b6) plus the approved bundle worker-build-only.js,
// shipped in ./fixtures/ (desensitized: author_email redacted; see
// fixtures/README.md). The negative fixture is derived in this test
// (authority swapped back to the superseded 01a225e2 value).
//
// Run: node --test check.test.mjs   (from this directory, or anywhere;
// fixture paths below are relative to this file, overridable by
// C1_CHECK_FIXTURES / C1_CHECK_BUNDLE for an external evidence tree)

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadTarget,
  compareVersionDetail,
  compareDeploymentsPreDeploy,
  compareDeploymentVsIntent,
  compareSourceTraceability,
  compareBundleSha,
  sha256File,
  observeSettings,
  verifyReadbackRecord,
  verifyReadbackPayload,
  verifyReadbackEnvelope,
} from "./check.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const T03_RAW = process.env.C1_CHECK_FIXTURES ?? join(HERE, "fixtures");
const BUNDLE = process.env.C1_CHECK_BUNDLE ?? join(HERE, "fixtures", "worker-build-only.js");
const TARGET_PATH = join(HERE, "approved-target.json");

const target = loadTarget(TARGET_PATH);
const versionDetail = JSON.parse(readFileSync(join(T03_RAW, "t03-14-version-e5aa6718.json"), "utf8"));
const deployments = JSON.parse(readFileSync(join(T03_RAW, "t03-03-deployments.json"), "utf8"));
const settings = JSON.parse(readFileSync(join(T03_RAW, "t03-02-settings.json"), "utf8"));

const hex64 = (n) => createHash("sha256").update(String(n)).digest("hex");
const statuses = (checks) => checks.map((c) => `${c.id}:${c.status}`).join(" | ");

// A version-detail record identical to the live e5aa6718 capture except for
// one added workers/message annotation carrying the approved source SHA.
// This is what a re-upload with attestation would look like; the live
// e5aa6718 record itself carries no such annotation (see the unattested
// cases below).
function attestedVersionDetail() {
  const copy = JSON.parse(JSON.stringify(versionDetail));
  copy.result.annotations["workers/message"] = `source ${target.sourceSha}; c1-l1-final-zero-traffic-20261130`;
  return copy;
}

function validRecord(overrides = {}) {
  const now = Date.now();
  return {
    intent: "c1-l1-final-zero-traffic-20261130",
    source: "bwh-us",
    target: "df4416ab-a22e-4d8c-a9e0-875155c3f0d3",
    scope: "agent-only",
    version: "e5aa6718-c594-4bb3-9041-195ce1534f0e",
    snapshot: "snap-1",
    checkpoint: "chk-1",
    t1: hex64("t1"),
    manifest: hex64("manifest"),
    delta: hex64("delta"),
    verification: hex64("verification"),
    frozenEpoch: 12,
    initialEpoch: 11,
    expiresAt: now + 20000,
    kind: "activate",
    sourceEpoch: 13,
    sourcePhase: "D1_ACTIVE",
    sourceProof: hex64("proof"),
    ...overrides,
  };
}

test("approved-target file loads and carries the ruled values", () => {
  assert.equal(target.authority, "01a22b6f-4bd5-7fa2-82de-593eede31620");
  assert.equal(target.dbUuid, "df4416ab-a22e-4d8c-a9e0-875155c3f0d3");
  assert.equal(target.policy.intent, "c1-l1-final-zero-traffic-20261130");
  assert.equal(target.policy.nodeRef, "node-bwh-us-a");
  assert.equal(target.policy.channelRef, "channel-bwh-us-a-hy2");
  assert.equal(target.policy.source, "bwh-us");
  assert.equal(target.policy.sourcePublicKey, "MCowBQYDK2VwAyEA0l0lMMxYkKHjkP1N3W9GOx_vS-JG3yuKUleFG_PU_GA");
  assert.equal(target.bundleSha256, "bee717020189bd400b0866e593e360cf2bab28187d50a22b4ea610fa516e1574");
  assert.equal(target.candidateVersionId, "e5aa6718-c594-4bb3-9041-195ce1534f0e");
  assert.equal(target.currentProductionVersionId, "7bec79b6-300e-4b19-a484-debacfcd50d6");
  assert.equal(target.workerName, "flylink-control-plane");
  assert.equal(target.accountId, "17d66c001f9d851fa0d5a88cd311c2c0");
  assert.equal(target.sourceShaAttestation.mode, "required");
});

test("positive fixture: version detail e5aa6718 matches the approved target on every hard check", () => {
  const checks = compareVersionDetail(versionDetail, target);
  assert.equal(checks.filter((c) => c.status === "fail").length, 0, statuses(checks));
  assert.ok(checks.some((c) => c.id === "control-db" && c.status === "pass"));
  assert.ok(checks.some((c) => c.id === "authority" && c.status === "pass"));
  assert.ok(checks.some((c) => c.id === "policy" && c.status === "pass"));
  assert.equal(checks.filter((c) => c.id === "secret-binding" && c.status === "pass").length, 2);
  assert.ok(checks.some((c) => c.id === "version-metadata" && c.status === "pass"));
});

test("positive fixture: deployments still show 7bec79b6 sole 100% and candidate at 0%", () => {
  const checks = compareDeploymentsPreDeploy(deployments, target);
  assert.equal(checks.filter((c) => c.status === "fail").length, 0, statuses(checks));
  assert.ok(checks.some((c) => c.id === "production-still-100" && c.status === "pass"));
  assert.ok(checks.some((c) => c.id === "candidate-traffic" && c.status === "pass"));
});

test("positive fixture: settings are observed, never a pass/fail input", () => {
  const observed = observeSettings(settings);
  assert.equal(observed.observed, true);
  assert.equal(observed.controlDb, "df4416ab-a22e-4d8c-a9e0-875155c3f0d3");
  assert.equal(observed.authority, "01a22b6f-4bd5-7fa2-82de-593eede31620");
});

test("positive fixture: bundle SHA reproduces bee71702...", async () => {
  const sha = await sha256File(BUNDLE);
  assert.equal(sha, "bee717020189bd400b0866e593e360cf2bab28187d50a22b4ea610fa516e1574");
  const checks = compareBundleSha(sha, target);
  assert.equal(checks[0].status, "pass");
});

test("source traceability: attested annotation passes; missing annotation fails closed under required mode", () => {
  const messages = deployments.result.deployments.map((d) => (d.annotations ?? {})["workers/message"]).filter(Boolean);
  // Attested: the same version record with a workers/message annotation
  // carrying the approved source SHA passes the hard gate.
  const attestedChecks = compareSourceTraceability(attestedVersionDetail(), target, messages);
  assert.ok(attestedChecks.some((c) => c.id === "source-sha-annotation" && c.status === "pass"), statuses(attestedChecks));
  assert.equal(attestedChecks.filter((c) => c.status === "fail").length, 0, statuses(attestedChecks));
  // Unattested: the live e5aa6718 record carries no source-SHA annotation,
  // so under mode "required" (Yi 2026-12-01 ruling, option (a); T03 SS4.1
  // step 5) it fails closed instead of passing with a warning. Until it is
  // re-uploaded with an attestation, e5aa6718 is not a formal release
  // candidate.
  const checks = compareSourceTraceability(versionDetail, target, messages);
  assert.ok(checks.some((c) => c.id === "etag" && c.status === "pass"), statuses(checks));
  const failCheck = checks.find((c) => c.id === "source-sha-not-attested");
  assert.ok(failCheck, statuses(checks));
  assert.equal(failCheck.status, "fail");
  assert.match(failCheck.detail, /NO annotation containing source SHA/);
  assert.equal(checks.filter((c) => c.status === "warn" && c.id === "source-sha-not-attested").length, 0, statuses(checks));
});

test("negative fixture: authority swapped back to superseded 01a225e2 fails the version check", () => {
  const tampered = JSON.parse(JSON.stringify(versionDetail));
  const auth = tampered.result.resources.bindings.find((b) => b.name === "C1_SOURCE_AUTHORITY");
  auth.service_id = "01a225e2-d79f-7072-b82b-296441724241";
  const checks = compareVersionDetail(tampered, target);
  const failed = checks.filter((c) => c.status === "fail");
  assert.equal(failed.length, 1, statuses(checks));
  assert.equal(failed[0].id, "authority");
  assert.match(failed[0].detail, /01a225e2/);
});

test("negative fixture: wrong CONTROL_DB and wrong policy field each fail exactly their own check", () => {
  const wrongDb = JSON.parse(JSON.stringify(versionDetail));
  wrongDb.result.resources.bindings.find((b) => b.name === "CONTROL_DB").database_id = "7b8837ff-3770-46c6-817d-5f2a510134cd";
  let failed = compareVersionDetail(wrongDb, target).filter((c) => c.status === "fail");
  assert.equal(failed.length, 1);
  assert.equal(failed[0].id, "control-db");

  const wrongPolicy = JSON.parse(JSON.stringify(versionDetail));
  const policyBinding = wrongPolicy.result.resources.bindings.find((b) => b.name === "C1_WRITER_POLICY");
  const parsed = JSON.parse(policyBinding.text);
  parsed.nodeRef = "node-bwh-us-B";
  policyBinding.text = JSON.stringify(parsed);
  failed = compareVersionDetail(wrongPolicy, target).filter((c) => c.status === "fail");
  assert.equal(failed.length, 1);
  assert.equal(failed[0].id, "policy");
});

test("negative fixture: candidate carrying traffic fails the deployments check", () => {
  const tampered = JSON.parse(JSON.stringify(deployments));
  tampered.result.deployments[0].versions = [
    { version_id: "7bec79b6-300e-4b19-a484-debacfcd50d6", percentage: 90 },
    { version_id: "e5aa6718-c594-4bb3-9041-195ce1534f0e", percentage: 10 },
  ];
  const failed = compareDeploymentsPreDeploy(tampered, target).filter((c) => c.status === "fail");
  assert.equal(failed.length, 2);
});

test("post-deploy intent: latest deployment matches probe intent, not cutover intent", () => {
  const probe = compareDeploymentVsIntent(deployments, target, "probe");
  assert.equal(probe.filter((c) => c.status === "fail").length, 0, statuses(probe));
  const cutover = compareDeploymentVsIntent(deployments, target, "cutover");
  assert.ok(cutover.some((c) => c.id === "deployment-intent" && c.status === "fail"));
});

test("readback record: valid inner record passes verifyShape; tampered fields fail", () => {
  const good = verifyReadbackRecord(validRecord(), target, "e5aa6718-c594-4bb3-9041-195ce1534f0e");
  assert.equal(good.filter((c) => c.status === "fail").length, 0, statuses(good));
  assert.ok(good.some((c) => c.id === "readback-shape" && c.status === "pass"));

  const cases = [
    ["wrong target", validRecord({ target: "7b8837ff-3770-46c6-817d-5f2a510134cd" })],
    ["wrong version", validRecord({ version: "7bec79b6-300e-4b19-a484-debacfcd50d6" })],
    ["sourceEpoch != frozenEpoch + 1", validRecord({ sourceEpoch: 14 })],
    ["expired", validRecord({ expiresAt: Date.now() - 1000 })],
    ["wrong kind", validRecord({ kind: "prepare" })],
  ];
  for (const [label, record] of cases) {
    const checks = verifyReadbackRecord(record, target, "e5aa6718-c594-4bb3-9041-195ce1534f0e");
    assert.ok(checks.some((c) => c.status === "fail"), `${label} should fail: ${statuses(checks)}`);
  }
});

test("readback payload: valid outer payload passes; expired payload fails", () => {
  const now = Date.now();
  const payload = {
    type: "flylink-c1-writer-readback-v1",
    targetId: "df4416ab-a22e-4d8c-a9e0-875155c3f0d3",
    workerVersion: "e5aa6718-c594-4bb3-9041-195ce1534f0e",
    commitDigest: hex64("commit"),
    epoch: 13,
    phase: "D1_ACTIVE",
    nonce: "abcdefghij1234567890ABCDEFGH12",
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 30000).toISOString(),
  };
  const good = verifyReadbackPayload(payload, target, "e5aa6718-c594-4bb3-9041-195ce1534f0e");
  assert.equal(good.filter((c) => c.status === "fail").length, 0, statuses(good));
  const expired = verifyReadbackPayload({ ...payload, issuedAt: new Date(now - 60000).toISOString(), expiresAt: new Date(now - 30000).toISOString() }, target, "e5aa6718-c594-4bb3-9041-195ce1534f0e");
  assert.ok(expired.some((c) => c.status === "fail"));
});

test("readback envelope: Ed25519 signature verifies; tampered signature fails", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const testTarget = JSON.parse(JSON.stringify(target));
  testTarget.policy = { ...target.policy, sourcePublicKey: spkiDer.toString("base64url") };
  const record = validRecord();
  const wire = new TextEncoder().encode(JSON.stringify(Object.keys(record).sort().map((k) => [k, record[k]])));
  const signature = cryptoSign(null, wire, privateKey).toString("base64url");
  const good = await verifyReadbackEnvelope({ record, signature }, testTarget, "e5aa6718-c594-4bb3-9041-195ce1534f0e");
  assert.equal(good.filter((c) => c.status === "fail").length, 0, statuses(good));
  assert.ok(good.some((c) => c.id === "readback-signature" && c.status === "pass"));
  const badSig = Buffer.from(cryptoSign(null, wire, privateKey));
  badSig[0] ^= 1;
  const bad = await verifyReadbackEnvelope({ record, signature: badSig.toString("base64url") }, testTarget, "e5aa6718-c594-4bb3-9041-195ce1534f0e");
  assert.ok(bad.some((c) => c.id === "readback-signature" && c.status === "fail"));
});

function runCli(argv) {
  return new Promise((resolve) => {
    execFile(process.execPath, [join(HERE, "check.mjs"), ...argv], { timeout: 30000 }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code : 0, stdout, stderr });
    });
  });
}

test("CLI end-to-end (fixtures): attested pre-deploy exits 0 with a receipt; unattested e5aa6718 and wrong authority exit non-zero with no receipt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "c1-check-test-"));
  const outReceipt = join(dir, "receipt.json");
  // Positive: the same version record with an attesting annotation.
  const attestedPath = join(dir, "t03-14-version-e5aa6718-attested.json");
  writeFileSync(attestedPath, JSON.stringify(attestedVersionDetail(), null, 2));
  const pos = await runCli(["pre-deploy", "--target", TARGET_PATH, "--version-id", "e5aa6718-c594-4bb3-9041-195ce1534f0e", "--bundle", BUNDLE, "--version-detail", attestedPath, "--deployments", join(T03_RAW, "t03-03-deployments.json"), "--settings", join(T03_RAW, "t03-02-settings.json"), "--out", outReceipt]);
  assert.equal(pos.code, 0, pos.stderr);
  assert.match(pos.stdout, /PASS: all \d+ hard checks passed/);
  const receipt = JSON.parse(readFileSync(outReceipt, "utf8"));
  assert.equal(receipt.status, "pass");
  assert.equal(receipt.mode, "pre-deploy");
  assert.equal(receipt.versionId, "e5aa6718-c594-4bb3-9041-195ce1534f0e");
  assert.equal(receipt.failures.length, 0);
  assert.equal(receipt.warnings.filter((w) => w.startsWith("source-sha-not-attested")).length, 0);

  // Unattested live record: fails closed on source-sha-not-attested, no
  // receipt written. This is the live e5aa6718 fixture as captured.
  const unattestedOut = join(dir, "receipt-unattested.json");
  const unattested = await runCli(["pre-deploy", "--target", TARGET_PATH, "--version-id", "e5aa6718-c594-4bb3-9041-195ce1534f0e", "--bundle", BUNDLE, "--version-detail", join(T03_RAW, "t03-14-version-e5aa6718.json"), "--deployments", join(T03_RAW, "t03-03-deployments.json"), "--settings", join(T03_RAW, "t03-02-settings.json"), "--out", unattestedOut]);
  assert.notEqual(unattested.code, 0, unattested.stdout);
  assert.match(unattested.stderr + unattested.stdout, /source-sha-not-attested/);
  assert.match(unattested.stderr + unattested.stdout, /No receipt written/);
  assert.equal(existsSync(unattestedOut), false);

  // Wrong authority: fails on the authority check, no receipt written.
  const negDetail = JSON.parse(JSON.stringify(versionDetail));
  negDetail.result.resources.bindings.find((b) => b.name === "C1_SOURCE_AUTHORITY").service_id = "01a225e2-d79f-7072-b82b-296441724241";
  const negPath = join(dir, "t03-14-authority-01a225e2.json");
  writeFileSync(negPath, JSON.stringify(negDetail, null, 2));
  const neg = await runCli(["pre-deploy", "--target", TARGET_PATH, "--version-id", "e5aa6718-c594-4bb3-9041-195ce1534f0e", "--bundle", BUNDLE, "--version-detail", negPath, "--deployments", join(T03_RAW, "t03-03-deployments.json"), "--settings", join(T03_RAW, "t03-02-settings.json"), "--out", join(dir, "receipt-neg.json")]);
  assert.notEqual(neg.code, 0, neg.stdout);
  assert.match(neg.stderr + neg.stdout, /authority/);
  assert.match(neg.stderr + neg.stdout, /No receipt written/);
});

test("CLI end-to-end (fixtures): post-deploy probe intent passes; cutover intent fails on the same fixture", async () => {
  const dir = mkdtempSync(join(tmpdir(), "c1-check-test-"));
  writeFileSync(join(dir, "edge.json"), JSON.stringify({ status: 403, cfRay: "test-ray-123" }));
  const probe2 = await runCli(["post-deploy", "--target", TARGET_PATH, "--intent", "probe", "--deployments", join(T03_RAW, "t03-03-deployments.json"), "--version-detail", join(T03_RAW, "t03-11-version-7bec79b6.json"), "--edge-unauth-fixture", join(dir, "edge.json"), "--out", join(dir, "receipt-probe.json")]);
  assert.equal(probe2.code, 0, probe2.stderr);
  assert.match(probe2.stdout, /PASS: all \d+ hard checks passed/);
  const receipt = JSON.parse(readFileSync(join(dir, "receipt-probe.json"), "utf8"));
  assert.equal(receipt.status, "pass");
  assert.equal(receipt.mode, "post-deploy");
  assert.equal(receipt.intent, "probe");

  const cutover = await runCli(["post-deploy", "--target", TARGET_PATH, "--intent", "cutover", "--deployments", join(T03_RAW, "t03-03-deployments.json"), "--version-detail", join(T03_RAW, "t03-11-version-7bec79b6.json"), "--edge-unauth-fixture", join(dir, "edge.json")]);
  assert.notEqual(cutover.code, 0);
});
